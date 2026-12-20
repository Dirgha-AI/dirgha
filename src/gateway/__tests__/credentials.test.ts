import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_ENVIRONMENT_ENV,
  PROVIDER_CREDENTIALS_ENV,
  ProviderCredentialError,
  hasResolvableCredential,
  parseProviderCredentialMaps,
  providerCredentialMapsFromEnv,
  selectProviderCredential,
  type NamedCredentialEntry,
  type ProviderCredentialConfig,
} from "../hardening/credentials.js";

const SECRET_A = "sk-test-aaaa-not-a-real-key";
const SECRET_B = "sk-test-bbbb-not-a-real-key";
const SECRET_PROD = "sk-test-prod-not-a-real-key";
const SECRET_SHARED = "sk-test-shared-not-a-real-key";

function env(names: Record<string, string>): NodeJS.ProcessEnv {
  return names as NodeJS.ProcessEnv;
}

function map(config: ProviderCredentialConfig): ProviderCredentialConfig {
  return config;
}

describe("provider credential maps", () => {
  describe("parseProviderCredentialMaps", () => {
    it("accepts a valid map", () => {
      const parsed = parseProviderCredentialMaps({
        openai: {
          credentials: { main: { env: "OPENAI_MAIN_KEY" }, secondary: { env: "OPENAI_SECONDARY_KEY", tenants: ["acme"] } },
          selection: "tenant-then-environment-then-default",
          defaultCredential: "main",
        },
      });
      expect(Object.keys(parsed)).toEqual(["openai"]);
      expect(parsed.openai.credentials.main.env).toBe("OPENAI_MAIN_KEY");
      expect(parsed.openai.selection).toBe("tenant-then-environment-then-default");
      expect(parsed.openai.defaultCredential).toBe("main");
    });

    it("rejects entries without a secret source", () => {
      expect(() => parseProviderCredentialMaps({ openai: { credentials: { main: {} } } })).toThrow(
        /needs 'env' or 'value'/,
      );
    });

    it("rejects an unknown default credential", () => {
      expect(() =>
        parseProviderCredentialMaps({
          openai: { credentials: { main: { env: "X" } }, defaultCredential: "nope" },
        }),
      ).toThrow(/defaultCredential names an unknown credential/);
    });

    it("rejects an invalid selection rule and invalid names", () => {
      expect(() =>
        parseProviderCredentialMaps({ openai: { credentials: { main: { env: "X" } }, selection: "random" } }),
      ).toThrow(/invalid selection rule/);
      expect(() => parseProviderCredentialMaps({ "bad provider!": { credentials: { main: { env: "X" } } } })).toThrow(
        /provider id .* is invalid/,
      );
      expect(() => parseProviderCredentialMaps({ openai: { credentials: { "bad name!": { env: "X" } } } })).toThrow(
        /credential name .* is invalid/,
      );
    });

    it("rejects non-object shapes", () => {
      expect(() => parseProviderCredentialMaps([])).toThrow(/expected an object/);
      expect(() => parseProviderCredentialMaps({ openai: { credentials: {} } })).toThrow(/non-empty 'credentials'/);
    });
  });

  describe("providerCredentialMapsFromEnv", () => {
    it("returns undefined when unset, parses when set, and fails closed on bad JSON", () => {
      expect(providerCredentialMapsFromEnv(env({}))).toBeUndefined();
      const parsed = providerCredentialMapsFromEnv(
        env({ [PROVIDER_CREDENTIALS_ENV]: JSON.stringify({ openai: { credentials: { main: { env: "K" } } } }) }),
      );
      expect(parsed?.openai.credentials.main.env).toBe("K");
      expect(() =>
        providerCredentialMapsFromEnv(env({ [PROVIDER_CREDENTIALS_ENV]: "{not json" })),
      ).toThrow(/not valid JSON/);
    });
  });

  describe("selection rules", () => {
    it("selects the tenant-named credential", () => {
      const config = map({
        credentials: { acme: { value: SECRET_A }, main: { value: SECRET_B } },
        defaultCredential: "main",
      });
      const resolved = selectProviderCredential("openai", config, { tenant: "acme" });
      expect(resolved.credentialName).toBe("acme");
      expect(resolved.secret).toBe(SECRET_A);
    });

    it("selects a credential listing the tenant in its tenants array", () => {
      const shared: NamedCredentialEntry = { value: SECRET_SHARED, tenants: ["beta", "gamma"] };
      const config = map({ credentials: { shared, main: { value: SECRET_B } }, defaultCredential: "main" });
      const resolved = selectProviderCredential("openai", config, { tenant: "gamma" });
      expect(resolved.credentialName).toBe("shared");
      expect(resolved.secret).toBe(SECRET_SHARED);
    });

    it("prefers tenant, then environment, then default", () => {
      const config = map({
        credentials: {
          acme: { value: SECRET_A },
          prod: { value: SECRET_PROD },
          main: { value: SECRET_B },
        },
        defaultCredential: "main",
      });
      expect(selectProviderCredential("openai", config, { tenant: "acme", environment: "prod" }).credentialName).toBe("acme");
      expect(selectProviderCredential("openai", config, { environment: "prod" }).credentialName).toBe("prod");
      expect(selectProviderCredential("openai", config, {}).credentialName).toBe("main");
    });

    it("honours strict selection modes", () => {
      const config = map({
        credentials: { acme: { value: SECRET_A }, prod: { value: SECRET_PROD }, main: { value: SECRET_B } },
        defaultCredential: "main",
      });
      const tenantOnly = map({ ...config, selection: "tenant" });
      expect(() => selectProviderCredential("openai", tenantOnly, { environment: "prod" })).toThrow(
        ProviderCredentialError,
      );
      expect(
        selectProviderCredential("openai", map({ ...config, selection: "environment" }), { environment: "prod" })
          .credentialName,
      ).toBe("prod");
      expect(
        selectProviderCredential("openai", map({ ...config, selection: "default" }), { tenant: "acme" }).credentialName,
      ).toBe("main");
    });

    it("resolves secrets from the environment at selection time", () => {
      const config = map({
        credentials: { main: { env: "TEST_PROVIDER_KEY" } },
        defaultCredential: "main",
      });
      const resolved = selectProviderCredential("openai", config, {
        env: env({ TEST_PROVIDER_KEY: SECRET_A }),
      });
      expect(resolved.secret).toBe(SECRET_A);
    });

    it("fails closed when nothing matches", () => {
      const config = map({ credentials: { acme: { value: SECRET_A } } });
      try {
        selectProviderCredential("openai", config, { tenant: "other" });
        expect.unreachable("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ProviderCredentialError);
        expect((error as ProviderCredentialError).code).toBe("credential_not_configured");
      }
    });
  });

  describe("explicit credential requests", () => {
    it("uses the requested credential name", () => {
      const config = map({ credentials: { main: { value: SECRET_B }, alt: { value: SECRET_A } } });
      const resolved = selectProviderCredential("openai", config, { requested: "alt" });
      expect(resolved.credentialName).toBe("alt");
      expect(resolved.secret).toBe(SECRET_A);
    });

    it("fails closed on an unknown credential name without leaking secrets", () => {
      const config = map({ credentials: { main: { value: SECRET_B } } });
      try {
        selectProviderCredential("openai", config, { requested: "does-not-exist" });
        expect.unreachable("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ProviderCredentialError);
        const credentialError = error as ProviderCredentialError;
        expect(credentialError.code).toBe("unknown_credential");
        expect(credentialError.message).toContain("does-not-exist");
        expect(credentialError.message).not.toContain(SECRET_B);
      }
    });

    it("fails closed on a malformed credential name", () => {
      const config = map({ credentials: { main: { value: SECRET_B } } });
      try {
        selectProviderCredential("openai", config, { requested: "bad name!" });
        expect.unreachable("expected failure");
      } catch (error) {
        expect((error as ProviderCredentialError).code).toBe("invalid_credential_name");
      }
    });

    it("enforces tenant permissions on explicitly requested credentials", () => {
      const config = map({ credentials: { shared: { value: SECRET_SHARED, tenants: ["beta"] } } });
      expect(() => selectProviderCredential("openai", config, { requested: "shared", tenant: "evil" })).toThrow(
        /not permitted/,
      );
      expect(selectProviderCredential("openai", config, { requested: "shared", tenant: "beta" }).secret).toBe(
        SECRET_SHARED,
      );
    });
  });

  describe("missing secrets", () => {
    it("fails closed when the referenced environment variable is empty or unset", () => {
      const config = map({
        credentials: { main: { env: "TEST_MISSING_KEY" } },
        defaultCredential: "main",
      });
      for (const envVars of [env({}), env({ TEST_MISSING_KEY: "  " })]) {
        try {
          selectProviderCredential("openai", config, { env: envVars });
          expect.unreachable("expected failure");
        } catch (error) {
          expect((error as ProviderCredentialError).code).toBe("credential_secret_missing");
        }
      }
    });
  });

  describe("hasResolvableCredential", () => {
    it("is true only when a credential has a non-empty secret", () => {
      const config = map({ credentials: { main: { env: "TEST_RESOLVE_KEY" }, other: { value: "" } } });
      expect(hasResolvableCredential(config, env({}))).toBe(false);
      expect(hasResolvableCredential(config, env({ TEST_RESOLVE_KEY: SECRET_A }))).toBe(true);
      expect(hasResolvableCredential(undefined)).toBe(false);
    });
  });

  it("documents its environment selector variable", () => {
    expect(CREDENTIAL_ENVIRONMENT_ENV).toBe("DIRGHA_GATEWAY_CREDENTIAL_ENV");
  });
});

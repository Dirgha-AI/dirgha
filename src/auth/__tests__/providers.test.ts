/**
 * The provider registry had no test at all, which is how a security-critical
 * module sat at 57% function coverage while the rest of `src/auth` was covered.
 *
 * The registry is not just a lookup table: it indexes every env var into one
 * flat map, and that map decides which provider a credential is attributed to.
 * These tests pin the invariants that make that safe, and the shape the CLI
 * depends on for `login --provider=<id>` and `keys set`.
 */
import { describe, it, expect } from "vitest";
import {
  PROVIDERS,
  findProviderById,
  findProviderByEnv,
  listEnvVars,
  listProviders,
  listSignInFlows,
  providerSignIn,
} from "../providers.js";

const AUTH_TYPES = ["api_key", "oauth_external", "gateway"];

describe("provider registry", () => {
  it("exposes the same list through listProviders() as the constant", () => {
    expect(listProviders()).toBe(PROVIDERS);
    expect(listProviders().length).toBeGreaterThanOrEqual(16);
  });

  it("uses unique provider ids", () => {
    const ids = PROVIDERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  /**
   * `BY_ENV` is a flat map keyed by env var name. Two providers claiming the
   * same name would resolve to whichever was declared last, so a key minted for
   * one provider would authenticate another. This is the invariant that stops
   * that, and it is why the registry must never gain a duplicate.
   */
  it("never lets two providers claim the same env var", () => {
    const owner = new Map<string, string>();
    for (const provider of PROVIDERS) {
      for (const env of provider.envVars) {
        const previous = owner.get(env);
        expect(previous, `${env} is claimed by both ${previous} and ${provider.id}`).toBeUndefined();
        owner.set(env, provider.id);
      }
    }
    expect(owner.size).toBe(listEnvVars().length);
  });

  it("keeps every record complete and well-shaped", () => {
    for (const p of PROVIDERS) {
      expect(p.id, "id").toMatch(/^[a-z0-9-]+$/);
      expect(p.displayName.length, `${p.id} displayName`).toBeGreaterThan(0);
      expect(p.homepage, `${p.id} homepage`).toMatch(/^https:\/\//);
      expect(AUTH_TYPES, `${p.id} authType`).toContain(p.authType);
      expect(p.envVars.length, `${p.id} envVars`).toBeGreaterThan(0);
      for (const env of p.envVars) expect(env, `${p.id} env var`).toMatch(/^[A-Z0-9_]+$/);
    }
  });

  /**
   * A provider the CLI can log in to has to say where to send the request.
   * Without a base URL the login succeeds and every call fails later, at the
   * transport, which reads as a network fault rather than a registry one.
   */
  it("gives every non-OAuth provider a base URL", () => {
    for (const p of PROVIDERS.filter((x) => x.authType !== "oauth_external")) {
      expect(p.baseUrl, `${p.id} baseUrl`).toBeDefined();
      expect(p.baseUrl, `${p.id} baseUrl`).toMatch(/^https:\/\//);
    }
  });

  it("resolves a provider id case-insensitively", () => {
    expect(findProviderById("anthropic")?.id).toBe("anthropic");
    expect(findProviderById("ANTHROPIC")?.id).toBe("anthropic");
    expect(findProviderById("AnThRoPiC")?.id).toBe("anthropic");
  });

  it("returns undefined for an unknown provider id", () => {
    expect(findProviderById("not-a-provider")).toBeUndefined();
    expect(findProviderById("")).toBeUndefined();
  });

  it("resolves a canonical env var to its provider", () => {
    expect(findProviderByEnv("ANTHROPIC_API_KEY")?.id).toBe("anthropic");
    expect(findProviderByEnv("OPENAI_API_KEY")?.id).toBe("openai");
  });

  /**
   * Gemini accepts GEMINI_API_KEY or GOOGLE_API_KEY, and Z.AI accepts
   * ZAI_API_KEY or GLM_API_KEY. The alternate spelling has to resolve to the
   * same provider, or a user with only the alternate set sees "no key".
   */
  it("resolves an alternate env var to the same provider", () => {
    expect(findProviderByEnv("GOOGLE_API_KEY")?.id).toBe("gemini");
    expect(findProviderByEnv("GLM_API_KEY")?.id).toBe("zai");
  });

  it("resolves an env var case-insensitively", () => {
    expect(findProviderByEnv("openai_api_key")?.id).toBe("openai");
  });

  it("returns undefined for an env var no provider claims", () => {
    expect(findProviderByEnv("TOTALLY_UNKNOWN_KEY")).toBeUndefined();
    expect(findProviderByEnv("")).toBeUndefined();
  });

  it("keeps the first env var canonical, because login and keys set use it", () => {
    for (const p of PROVIDERS) {
      expect(findProviderByEnv(p.envVars[0] as string)?.id, `${p.id} canonical env`).toBe(p.id);
    }
  });

  it("lists every env var across every provider, in declaration order", () => {
    const expected = PROVIDERS.flatMap((p) => [...p.envVars]);
    expect(listEnvVars()).toEqual(expected);
  });

  it("advertises DeepSeek's self-hosted base URL override", () => {
    expect(findProviderById("deepseek")?.baseUrlEnv).toBe("DEEPSEEK_BASE_URL");
  });

  it("covers the providers the CLI documents in its own help", () => {
    for (const id of ["anthropic", "openai", "gemini", "openrouter", "groq", "deepseek"]) {
      expect(findProviderById(id), id).toBeDefined();
    }
  });

  it("includes cloud-hosted and plan sign-in entries", () => {
    for (const id of ["github-copilot", "azure-openai", "aws-bedrock", "google-vertex"]) {
      const provider = findProviderById(id);
      expect(provider, id).toBeDefined();
      expect(provider!.envVars.length, `${id} envVars`).toBeGreaterThan(0);
    }
    expect(findProviderById("github-copilot")?.authType).toBe("oauth_external");
    expect(findProviderById("azure-openai")?.baseUrlEnv).toBe("AZURE_OPENAI_ENDPOINT");
    expect(findProviderById("aws-bedrock")?.baseUrl).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com",
    );
  });

  it("describes the device-code sign-in flow for GitHub Copilot", () => {
    const signIn = providerSignIn("github-copilot");
    expect(signIn?.flow).toBe("device_code");
    expect(signIn?.deviceCodeUrl).toBe("https://github.com/login/device/code");
    expect(signIn?.tokenUrl).toBe("https://github.com/login/oauth/access_token");
    expect(signIn?.clientId).toBeTruthy();
    expect(signIn?.instruction).toContain("dirgha login --provider=github-copilot");
  });

  it("derives an api_key sign-in flow with the canonical env var for key providers", () => {
    const signIn = providerSignIn("anthropic");
    expect(signIn?.flow).toBe("api_key");
    expect(signIn?.instruction).toContain("ANTHROPIC_API_KEY");
  });

  it("returns undefined for an unknown provider sign-in", () => {
    expect(providerSignIn("not-a-provider")).toBeUndefined();
  });

  it("lists a sign-in flow for every provider", () => {
    const flows = listSignInFlows();
    expect(flows).toHaveLength(PROVIDERS.length);
    for (const f of flows) expect(["api_key", "device_code", "oauth_browser"]).toContain(f.flow);
  });
});

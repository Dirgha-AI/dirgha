import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { routeModel } from "../dispatch.js";
import { ProviderRegistry } from "../index.js";
import { isOpenAiCompatibleEntry, loadCustomProviders, ProviderConfigError, readProviderEntries, sharedProviderCredential, upsertProviderEntry, writeProviderEntries } from "../custom-provider.js";

const dirs: string[] = [];
const saved = new Map<string, string | undefined>();

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-shared-provider-"));
  dirs.push(dir);
  return join(dir, "providers.json");
}

function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function internals(provider: unknown): { baseUrl: string; apiKey: string } {
  return provider as unknown as { baseUrl: string; apiKey: string };
}

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});


describe("shared provider config (CLI side)", () => {
  it("refuses to overwrite a providers file that does not parse", () => {
    const path = tempPath();
    const broken =
      '{ "connections": [ { "id": "nim", "baseUrl": "https://integrate.api.nvidia.com/v1", } ] }\n';
    writeFileSync(path, broken, "utf8");
    expect(() => upsertProviderEntry({ id: "other", label: "Other", baseUrl: "https://other.example" }, path)).toThrow(ProviderConfigError);
    expect(() => writeProviderEntries([], path)).toThrow(ProviderConfigError);
    expect(readFileSync(path, "utf8")).toBe(broken);
    expect(readProviderEntries(path)).toEqual([]); // readers stay tolerant
  });

  it("never persists an environment key and merges updates into the legacy array", () => {
    const path = tempPath();
    setEnv("DIRGHA_TEST_NIM_KEY", "nvapi-from-env");
    upsertProviderEntry(
      { id: "nvidia", label: "NIM", baseUrl: "https://integrate.api.nvidia.com/v1", apiKeyEnv: "DIRGHA_TEST_NIM_KEY", apiKey: "nvapi-from-env" },
      path,
    );
    const raw = readFileSync(path, "utf8");
    expect(JSON.parse(raw)).toHaveLength(1);
    expect(raw).not.toContain("nvapi-from-env");
    upsertProviderEntry({ id: "nvidia", models: ["qwen/qwen4-35b-a3b"] }, path);
    expect(readProviderEntries(path)[0]).toMatchObject({ id: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1", models: ["qwen/qwen4-35b-a3b"] });
  });

  it("lets a rotated environment key beat the saved key", () => {
    const path = tempPath();
    upsertProviderEntry({ id: "nvidia", label: "NIM", baseUrl: "https://integrate.api.nvidia.com/v1", apiKey: "nvapi-old" }, path);
    expect(sharedProviderCredential("nvidia", path, { NVIDIA_API_KEY: "nvapi-env" })).toBe("nvapi-env");
    expect(sharedProviderCredential("nvidia", path, {})).toBe("nvapi-old");
    // The built-in variable is only honored on its own host.
    const proxyPath = tempPath();
    upsertProviderEntry({ id: "openai", label: "Proxy", baseUrl: "https://proxy.corp.example/v1", apiKey: "proxy-key" }, proxyPath);
    expect(sharedProviderCredential("openai", proxyPath, { OPENAI_API_KEY: "sk-must-not-leak" })).toBe("proxy-key");
  });

  it("sends a provider to the shared base URL and keeps the proxy key off built-in hosts", () => {
    const path = tempPath();
    upsertProviderEntry(
      { id: "openai", label: "Corp proxy", baseUrl: "https://proxy.corp.example/v1", apiKey: "proxy-key" },
      path,
    );
    setEnv("DIRGHA_PROVIDER_CONFIG", path);
    setEnv("OPENAI_API_KEY", undefined);
    const provider = new ProviderRegistry().forModel("gpt-5");
    expect(provider.id).toBe("openai");
    expect(internals(provider).baseUrl).toBe("https://proxy.corp.example/v1");
    expect(internals(provider).apiKey).toBe("proxy-key");

    // The built-in OpenAI variable belongs to api.openai.com, not the proxy.
    setEnv("OPENAI_API_KEY", "sk-openai-env");
    const withEnv = new ProviderRegistry({ openai: { apiKey: "sk-openai-env" } }).forModel("gpt-5");
    expect(internals(withEnv).baseUrl).toBe("https://proxy.corp.example/v1");
    expect(internals(withEnv).apiKey).toBe("proxy-key");

    // A direct OpenAI entry still accepts its rotated environment key.
    upsertProviderEntry({ id: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-saved-old" }, path);
    setEnv("OPENAI_API_KEY", "sk-env-new");
    expect(internals(new ProviderRegistry().forModel("gpt-5")).apiKey).toBe("sk-env-new");
  });

  it("re-reads a rotated shared key instead of serving the cached provider", () => {
    const path = tempPath();
    upsertProviderEntry(
      { id: "openai", label: "Corp proxy", baseUrl: "https://proxy.corp.example/v1", apiKey: "proxy-key-1" },
      path,
    );
    setEnv("DIRGHA_PROVIDER_CONFIG", path);
    setEnv("OPENAI_API_KEY", undefined);
    const registry = new ProviderRegistry();
    const first = registry.forModel("gpt-5");
    expect(internals(first).apiKey).toBe("proxy-key-1");
    upsertProviderEntry({ id: "openai", baseUrl: "https://proxy.corp.example/v1", apiKey: "proxy-key-2" }, path);
    const second = registry.forModel("gpt-5");
    expect(second).not.toBe(first);
    expect(internals(second).apiKey).toBe("proxy-key-2");
  });

  it("ignores a disabled shared connection", () => {
    const path = tempPath();
    upsertProviderEntry(
      { id: "openai", label: "Off", baseUrl: "https://proxy.corp.example/v1", apiKey: "proxy-key", enabled: false },
      path,
    );
    upsertProviderEntry({ id: "corp", label: "Corp", baseUrl: "https://corp.example/v1", enabled: false }, path);
    setEnv("DIRGHA_PROVIDER_CONFIG", path);
    expect(loadCustomProviders(path).has("corp")).toBe(false);
    expect(sharedProviderCredential("openai", path, {})).toBeUndefined();
    const provider = new ProviderRegistry({ openai: { apiKey: "sk-config" } }).forModel("gpt-5");
    expect(internals(provider).baseUrl).toBe("https://api.openai.com/v1");
    expect(internals(provider).apiKey).toBe("sk-config");
  });

  it("does not drive an anthropic-adapter connection through the OpenAI transport", () => {
    const path = tempPath();
    upsertProviderEntry(
      {
        id: "anthropic",
        label: "Anthropic",
        template: "anthropic",
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-shared",
        models: ["claude-sonnet-4.5", "anthropic/claude-sonnet-4.5"],
      },
      path,
    );
    expect(loadCustomProviders(path).size).toBe(0);
    expect(isOpenAiCompatibleEntry({ id: "anthropic", label: "Anthropic", baseUrl: "https://api.anthropic.com/v1", adapter: "anthropic" })).toBe(false);
    setEnv("DIRGHA_PROVIDER_CONFIG", path);
    setEnv("DIRGHA_MODELS_CACHE", join(dirname(path), "missing-cache.json"));
    expect(routeModel("anthropic/claude-sonnet-4.5")).toBe("openrouter");
    expect(routeModel("claude-sonnet-4.5")).toBe("anthropic");
    const provider = new ProviderRegistry({ openrouter: { apiKey: "sk-or-test" } }).forModel("anthropic/claude-sonnet-4.5");
    expect(provider.id).toBe("openrouter");
  });
});

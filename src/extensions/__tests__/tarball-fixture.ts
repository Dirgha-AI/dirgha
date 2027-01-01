import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { TarballFile } from "../npm-tarball.js";

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const text = `${value.toString(8).padStart(length - 1, "0")}\0`;
  target.write(text, offset, length, "ascii");
}

/** Build a gzipped ustar tarball whose entries live under `package/`. */
export function buildPackageTarball(files: TarballFile[]): Buffer {
  const chunks: Buffer[] = [];
  for (const file of files) {
    const header = Buffer.alloc(512, 0);
    header.write(`package/${file.path}`, 0, 100, "utf8");
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, file.data.length);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header, file.data);
    const pad = (512 - (file.data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

export function packageIntegrity(tarball: Buffer): string {
  return `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
}

export interface FakePackage {
  name: string;
  version: string;
  files: TarballFile[];
}

export interface FakeRegistry {
  fetchImpl: typeof fetch;
  calls: string[];
  addPackage(pkg: FakePackage): void;
}

/** In-memory npm registry: metadata + tarball downloads via a fake fetch. */
export function fakeNpmRegistry(registryUrl = "https://npm.test"): FakeRegistry {
  const packages = new Map<string, FakePackage[]>();
  const calls: string[] = [];
  const base = registryUrl.replace(/\/+$/, "");

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    void init;
    if (url.startsWith(`${base}/tarballs/`)) {
      const rest = url.slice(`${base}/tarballs/`.length);
      const slash = rest.lastIndexOf("/");
      const name = decodeURIComponent(rest.slice(0, slash));
      const version = rest.slice(slash + 1).replace(/\.tgz$/, "");
      const versions = packages.get(name) ?? [];
      const pkg = versions.find((v) => v.version === version);
      if (!pkg) return new Response("not found", { status: 404 });
      const tarball = buildPackageTarball(pkg.files);
      return new Response(new Uint8Array(tarball), { status: 200 });
    }
    const name = decodeURIComponent(url.slice(base.length + 1));
    const versions = packages.get(name);
    if (!versions || versions.length === 0) {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    const metadata = {
      "dist-tags": { latest: versions[versions.length - 1]!.version },
      versions: Object.fromEntries(
        versions.map((pkg) => [
          pkg.version,
          {
            dist: {
              tarball: `${base}/tarballs/${encodeURIComponent(pkg.name)}/${pkg.version}.tgz`,
              integrity: packageIntegrity(buildPackageTarball(pkg.files)),
            },
          },
        ]),
      ),
    };
    return new Response(JSON.stringify(metadata), { status: 200 });
  }) as typeof fetch;

  return {
    fetchImpl,
    calls,
    addPackage(pkg) {
      const list = packages.get(pkg.name) ?? [];
      list.push(pkg);
      packages.set(pkg.name, list);
    },
  };
}

export function pluginPackage(
  name: string,
  version: string,
  extra: Partial<{ manifestName: string; index: string; description: string }> = {},
): FakePackage {
  const manifest = {
    name: extra.manifestName ?? name.replace(/^@[^/]+\//, "").replace(/[^a-z0-9_-]/gi, "-"),
    version,
    ...(extra.description ? { description: extra.description } : {}),
    tools: [{ name: "ping", description: "Ping the service" }],
    permissions: ["fs:read"],
  };
  const files: TarballFile[] = [
    { path: "package.json", data: Buffer.from(JSON.stringify({ name, version })) },
    { path: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
  ];
  if (extra.index) {
    files.push({ path: "index.mjs", data: Buffer.from(extra.index) });
  }
  return { name, version, files };
}

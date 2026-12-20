/** Test fixture for the Repo Wiki panel. Not imported by production code. */

import type { WikiModel } from "../wikiModel";

export function sampleWikiModel(): WikiModel {
  return {
    schemaVersion: 1,
    generatedBy: "dirgha-wiki",
    repo: { name: "demo-repo" },
    techStack: {
      languages: ["typescript"],
      manifests: ["package.json"],
      frameworks: ["React"],
      packageManager: "npm",
    },
    modules: [
      {
        directory: "src/cli",
        files: [
          {
            path: "src/cli/main.ts",
            hash: "hash-cli",
            language: "typescript",
            exports: ["main"],
            imports: ["./args"],
          },
        ],
      },
      {
        directory: "src/auth",
        files: [
          {
            path: "src/auth/login.ts",
            hash: "hash-login",
            language: "typescript",
            exports: ["login", "logout"],
            imports: ["./token", "react"],
          },
        ],
      },
    ],
    architecture: {
      entryPoints: ["src/cli/main.ts"],
      externalDependencies: ["react"],
      summary: "Two modules with one entry point.",
      dependencyEdges: [
        {
          from: "src/cli/main.ts",
          to: "src/auth/login.ts",
          specifier: "../auth/login",
          kind: "local",
        },
        {
          from: "src/auth/login.ts",
          to: "missing-lib",
          specifier: "missing-lib",
          kind: "unresolved",
        },
      ],
    },
    files: {
      "src/cli/main.ts": "hash-cli",
      "src/auth/login.ts": "hash-login",
    },
  };
}

/** Raw artifact as the CLI writes it, for `parseWikiModel` tests. */
export function sampleArtifact(): unknown {
  return sampleWikiModel();
}

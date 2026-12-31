import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { classifyArtifact } from "./artifactMedia";
import { ArtifactPreview } from "./ArtifactPreview";

const loadModel = vi.fn();
const sceneAdd = vi.fn();

vi.mock("three", () => {
  class Vector3 {
    constructor(public x = 0, public y = 0, public z = 0) {}
  }
  class Box3 {
    setFromObject() {
      return this;
    }
    getSize() {
      return new Vector3(1, 1, 1);
    }
    getCenter() {
      return new Vector3();
    }
  }
  class Scene {
    add = sceneAdd;
  }
  class WebGLRenderer {
    domElement = document.createElement("canvas");
    setSize = vi.fn();
    setPixelRatio = vi.fn();
    render = vi.fn();
    dispose = vi.fn();
  }
  class PerspectiveCamera {
    position = new Vector3();
  }
  class HemisphereLight {}
  class DirectionalLight {}
  return {
    Box3,
    DirectionalLight,
    HemisphereLight,
    PerspectiveCamera,
    Scene,
    Vector3,
    WebGLRenderer,
  };
});

vi.mock("three/examples/jsm/loaders/GLTFLoader.js", () => ({
  GLTFLoader: class {
    load(url: string, onLoad: (gltf: { scene: object }) => void) {
      loadModel(url);
      onLoad({ scene: {} });
    }
  },
}));

vi.mock("three/examples/jsm/controls/OrbitControls.js", () => ({
  OrbitControls: class {
    target = { copy() {} };
    addEventListener() {}
    update() {}
    dispose() {}
  },
}));

initI18n();
__setLocaleForTests("en");

function modelArtifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    threadId: "thread-1",
    turnId: "turn-1",
    workflowRunId: "wf-1",
    kind: "artifact",
    name: "robot.glb",
    mediaType: "model/gltf-binary",
    storagePath: "runs/wf-1/robot.glb",
    byteSize: 42,
    metadata: {},
    createdAt: "2026-12-31T00:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  loadModel.mockClear();
  sceneAdd.mockClear();
  vi.restoreAllMocks();
});

describe("3D artifact viewer", () => {
  it("classifies glTF and GLB media as a 3D model", () => {
    expect(classifyArtifact("model/gltf-binary", "robot.glb")).toBe("model");
    expect(classifyArtifact("model/gltf+json", "scene.gltf")).toBe("model");
    expect(classifyArtifact("application/octet-stream", "robot.glb")).toBe(
      "model",
    );
  });

  it("renders a GLB artifact in the Three.js viewer from a blob URL", async () => {
    const createObjectURL = vi.fn(() => "blob:model");
    const revokeObjectURL = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    try {
      const target = modelArtifact();
      const request = vi.fn(async () => ({
        artifact: target,
        content: "Z2xURg==",
        directory: false,
        truncated: false,
        nextOffset: null,
      }));
      const runtime = { request } as unknown as ClientRuntime;
      const { container } = render(
        <ArtifactPreview runtime={runtime} artifact={target} />,
      );
      const viewer = await screen.findByRole("img", { name: "robot.glb" });
      expect(viewer).toBeTruthy();
      await waitFor(() => expect(loadModel).toHaveBeenCalledWith("blob:model"));
      expect(
        container.querySelector('[data-media-kind="model"]'),
      ).toBeTruthy();
      expect(sceneAdd).toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreate,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: originalRevoke,
      });
    }
  });
});

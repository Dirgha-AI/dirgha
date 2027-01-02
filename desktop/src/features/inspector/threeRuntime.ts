import {
  Box3,
  DirectionalLight,
  HemisphereLight,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

// Three.js is imported by name so the bundler can tree-shake it. The viewer
// loads this module on demand, so none of it is in the startup graph.
export function mountModel(
  host: HTMLElement,
  url: string,
  options: { onFail: () => void; isCancelled: () => boolean },
): () => void {
  const { onFail, isCancelled } = options;
  const width = host.clientWidth || 480;
  const height = host.clientHeight || 320;
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(width, height);
  host.appendChild(renderer.domElement);
  const scene = new Scene();
  const camera = new PerspectiveCamera(45, width / height, 0.01, 1000);
  scene.add(new HemisphereLight(0xffffff, 0x444444, 2));
  scene.add(new DirectionalLight(0xffffff, 2));
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.addEventListener("change", () => renderer.render(scene, camera));
  new GLTFLoader().load(
    url,
    (gltf) => {
      if (isCancelled()) return;
      URL.revokeObjectURL(url);
      scene.add(gltf.scene);
      const box = new Box3().setFromObject(gltf.scene);
      const size = box.getSize(new Vector3());
      const center = box.getCenter(new Vector3());
      const extent = Math.max(size.x, size.y, size.z, 0.01);
      camera.position.set(center.x, center.y, center.z + extent * 2.5);
      controls.target.copy(center);
      controls.update();
      renderer.render(scene, camera);
    },
    undefined,
    onFail,
  );
  return () => {
    controls.dispose();
    renderer.dispose();
    renderer.domElement.remove();
  };
}

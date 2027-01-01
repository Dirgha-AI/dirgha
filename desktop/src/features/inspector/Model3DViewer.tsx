import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { modelObjectUrl } from "./artifactMedia";
import styles from "./Inspector.module.css";

// glTF/GLB artifact viewer. Three.js loads on demand; a WebGL or parse
// failure says so instead of rendering blank.
export function Model3DViewer({
  content,
  mediaType,
  name,
}: {
  content: string;
  mediaType: string;
  name: string;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let stop = () => {};
    setFailed(false);
    void (async () => {
      try {
        const [THREE, { GLTFLoader }, { OrbitControls }] = await Promise.all([
          import("three"),
          import("three/examples/jsm/loaders/GLTFLoader.js"),
          import("three/examples/jsm/controls/OrbitControls.js"),
        ]);
        if (cancelled || !host.current) return;
        const width = host.current.clientWidth || 480;
        const height = host.current.clientHeight || 320;
        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(window.devicePixelRatio || 1);
        renderer.setSize(width, height);
        host.current.appendChild(renderer.domElement);
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 1000);
        scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
        scene.add(new THREE.DirectionalLight(0xffffff, 2));
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.addEventListener("change", () => renderer.render(scene, camera));
        const url = modelObjectUrl(content, mediaType);
        const fail = () => { URL.revokeObjectURL(url); if (!cancelled) setFailed(true); };
        new GLTFLoader().load(
          url,
          (gltf) => {
            if (cancelled) return;
            URL.revokeObjectURL(url);
            scene.add(gltf.scene);
            const box = new THREE.Box3().setFromObject(gltf.scene);
            const size = box.getSize(new THREE.Vector3());
            const center = box.getCenter(new THREE.Vector3());
            const extent = Math.max(size.x, size.y, size.z, 0.01);
            camera.position.set(center.x, center.y, center.z + extent * 2.5);
            controls.target.copy(center);
            controls.update();
            renderer.render(scene, camera);
          },
          undefined,
          fail,
        );
        stop = () => { controls.dispose(); renderer.dispose(); renderer.domElement.remove(); };
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      stop();
    };
  }, [content, mediaType]);

  return (
    <div className={styles.artifactModel} role="img" aria-label={name}>
      <div ref={host} className={styles.artifactModelHost} />
      {failed ? (
        <p className={styles.artifactNotice}>
          {t(
            "inspector.artifacts.modelFallback",
            "This 3D model could not be shown here (WebGL or glTF parse failed). Download it and open it in a 3D viewer.",
          )}
        </p>
      ) : null}
    </div>
  );
}

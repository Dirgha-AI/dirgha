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
        const { mountModel } = await import("./threeRuntime");
        if (cancelled || !host.current) return;
        const url = modelObjectUrl(content, mediaType);
        const fail = () => { URL.revokeObjectURL(url); if (!cancelled) setFailed(true); };
        stop = mountModel(host.current, url, { onFail: fail, isCancelled: () => cancelled });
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

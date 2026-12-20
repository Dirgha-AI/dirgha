import { lazy, Suspense } from "react";

import styles from "./MarkdownContent.module.css";

const MarkdownRenderer = lazy(() => import("./MarkdownRenderer"));

interface MarkdownContentProps {
  children: string;
  compact?: boolean;
}

export function MarkdownContent({
  children,
  compact = false,
}: MarkdownContentProps) {
  return (
    <div className={styles.markdown} data-compact={compact}>
      <Suspense fallback={null}>
        <MarkdownRenderer>{children}</MarkdownRenderer>
      </Suspense>
    </div>
  );
}

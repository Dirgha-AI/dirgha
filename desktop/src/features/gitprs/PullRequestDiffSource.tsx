// SPDX-License-Identifier: Apache-2.0
import { Diff, Hunk } from "react-diff-view";
import type { GitPullRequestDiffFile } from "../../generated/app-server";
import { renderHunks } from "./diffSource";
import styles from "./PullRequestDiff.module.css";

type View = "unified" | "split";
const STRUCTURAL_CHANGE = /\b(?:class|function|interface|type|def|fn|struct|trait|impl|enum)\b/;

export function PullRequestDiffSource({ file, view = "unified" }: { file: GitPullRequestDiffFile; view?: View }) {
  return <div className={styles.diff} data-view={view}>
    <div className="sr-only" aria-live="polite">Showing {view} diff for {file.path}.</div>
    {file.binary ? <div className={styles.empty}>No textual patch is available for this file. It may be binary or omitted by the forge. Open the pull request to review it.</div>
      : file.truncated ? <div className={styles.empty}>This patch exceeds the inline size limit. Open the pull request on the forge to review it.</div>
        : !file.hunks.length ? <div className={styles.empty}>No textual hunks for this file. Open the pull request on the forge for the complete change.</div>
          : <DiffSource file={file} view={view} />}
  </div>;
}

function DiffSource({ file, view }: { file: GitPullRequestDiffFile; view: View }) {
  const data = renderHunks(file);
  const diffType = file.status === "added" ? "add" : file.status === "deleted" ? "delete" : file.status === "renamed" ? "rename" : "modify";
  return <div className={styles.native} role="group" aria-label={`${view} diff for ${file.path}`}>
    {data.hunks.map((hunk, index) => <section className={styles.hunk} key={`${hunk.content}-${index}`}>
      <Diff viewType={view} diffType={diffType} hunks={[hunk]} codeClassName={styles.code}
        generateLineClassName={({ changes }) => {
          const changed = changes.filter((change) => change && change.type !== "normal");
          return changed.some((change) => STRUCTURAL_CHANGE.test(change.content)) ? styles.structure : undefined;
        }}>
        {(hunks) => hunks.map((item) => <Hunk hunk={item} key={item.content} />)}
      </Diff>
      {data.noNewline[index].map((note, noteIndex) => <p className={styles.note} key={noteIndex}>{note}</p>)}
    </section>)}
  </div>;
}

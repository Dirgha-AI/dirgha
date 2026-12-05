/**
 * Science run inspector (dirgha-M37) — the runs folder gets a face.
 *
 * A read-only page over a user-picked science runs folder
 * (`<root>/<task>/<run>/`). All reads go through {@link ScienceTransport};
 * the native side owns path confinement and the fixed filename allowlist, so
 * this component never composes a filename and never guesses a default root.
 *
 * Truthful states only:
 *  - no folder picked → a designed empty state that says so (no invented path);
 *  - running read → "reading", never a blank pane;
 *  - named refusal (`SCIENCE_PATH_ESCAPE`, `SCIENCE_MALFORMED_JSON`, …) →
 *    the code and its sentence, quoted verbatim, never colour alone;
 *  - a verified badge appears only after an actual verify result. Until then
 *    the run's verification state is literally "Unknown".
 *
 * Design view 3 (evidence viewer, dirgha-M39) is the `Evidence` section in the
 * run detail: the fixed files under `<run>/evidence/` render with a text
 * presence badge each, and a recognised external pack lifts only its real
 * `assumptions` / `limitations` / `claims` fields. An unrecognised pack stays
 * in a labelled raw-JSON block — no schema is invented.
 */

import {
  FileSearch,
  FolderOpen,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  createDesktopScienceTransport,
  parseEvidencePack,
  scienceErrorText,
  type EvidencePackView,
  type ScienceEvidence,
  type ScienceEvidenceFile,
  type ScienceRunDetail,
  type ScienceRunEntry,
  type ScienceTransport,
  type ScienceVerifyResult,
} from "./scienceTransport";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./SciencePanel.module.css";

const HASH_KEYS = ["task_sha256", "evaluator_sha256", "spec_sha256"] as const;

type VerifyState =
  | { status: "verifying" }
  | { status: "done"; result: ScienceVerifyResult }
  | { status: "failed"; error: unknown };

type VerifyMap = Record<string, VerifyState>;

export interface SciencePanelPageProps {
  /** Injected in tests; the desktop app builds the Tauri transport. */
  transport?: ScienceTransport;
  /** Injected in tests; the desktop app opens the native folder picker. */
  pickRoot?: () => Promise<string | null>;
}

const pickRunsFolder = async (): Promise<string | null> => {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    title: "Choose a science runs folder",
  });
  return typeof picked === "string" ? picked : null;
};

const runKey = (task: string, run: string): string => `${task}/${run}`;

function shortHash(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

function displayValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function payloadText(payload: unknown): string {
  try {
    const text = JSON.stringify(payload, null, 2) ?? "null";
    return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
  } catch {
    return String(payload);
  }
}

export function SciencePanelPage({
  transport,
  pickRoot,
}: SciencePanelPageProps) {
  const { t } = useTranslation();
  const resolvedTransport = useMemo(
    () => transport ?? createDesktopScienceTransport(),
    [transport],
  );
  const pick = pickRoot ?? pickRunsFolder;

  const [root, setRoot] = useState<string | null>(null);
  const [entries, setEntries] = useState<ScienceRunEntry[] | null>(null);
  const [listError, setListError] = useState<unknown>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [selected, setSelected] = useState<{
    task: string;
    run: string;
  } | null>(null);
  const [detail, setDetail] = useState<ScienceRunDetail | null>(null);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [evidence, setEvidence] = useState<ScienceEvidence | null>(null);
  const [evidenceError, setEvidenceError] = useState<unknown>(null);
  const [loadingEvidence, setLoadingEvidence] = useState(false);
  const [verifyByRun, setVerifyByRun] = useState<VerifyMap>({});
  const [pickError, setPickError] = useState<unknown>(null);

  const loadRuns = useCallback(async () => {
    if (!root) return;
    setLoadingList(true);
    setListError(null);
    try {
      setEntries(await resolvedTransport.listRuns(root));
    } catch (error) {
      setEntries(null);
      setListError(error);
    } finally {
      setLoadingList(false);
    }
  }, [resolvedTransport, root]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (!root || !selected) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setDetail(null);
    setDetailError(null);
    resolvedTransport
      .readRun(root, selected.task, selected.run)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDetail(null);
          setDetailError(error);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedTransport, root, selected]);

  useEffect(() => {
    if (!root || !selected) {
      setEvidence(null);
      setEvidenceError(null);
      return;
    }
    let cancelled = false;
    setLoadingEvidence(true);
    setEvidence(null);
    setEvidenceError(null);
    resolvedTransport
      .readEvidence(root, selected.task, selected.run)
      .then((next) => {
        if (!cancelled) setEvidence(next);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setEvidence(null);
          setEvidenceError(error);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingEvidence(false);
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedTransport, root, selected]);

  const chooseRoot = useCallback(async () => {
    setPickError(null);
    try {
      const picked = await pick();
      if (!picked) return;
      setRoot(picked);
      setEntries(null);
      setListError(null);
      setSelected(null);
      setDetail(null);
      setEvidence(null);
      setEvidenceError(null);
      setVerifyByRun({});
    } catch (error) {
      setPickError(error);
    }
  }, [pick]);

  const onVerify = useCallback(async () => {
    if (!root || !selected) return;
    const key = runKey(selected.task, selected.run);
    setVerifyByRun((current) => ({ ...current, [key]: { status: "verifying" } }));
    try {
      const result = await resolvedTransport.verifyRun(
        root,
        selected.task,
        selected.run,
      );
      setVerifyByRun((current) => ({
        ...current,
        [key]: { status: "done", result },
      }));
    } catch (error) {
      setVerifyByRun((current) => ({
        ...current,
        [key]: { status: "failed", error },
      }));
    }
  }, [resolvedTransport, root, selected]);

  const selectedKey = selected ? runKey(selected.task, selected.run) : null;
  const selectedVerify =
    selectedKey !== null ? verifyByRun[selectedKey] : undefined;

  return (
    <section
      className={page.page}
      aria-labelledby="science-title"
    >
      <header className={page.pageHeader}>
        <div>
          <h1 id="science-title">{t("science.title", "Science runs")}</h1>
          <p>
            {t(
              "science.description",
              "Read-only inspector for a science-kit runs folder: each run's scheme and chain head, its sealed-evaluation manifest, and its hash-chained event timeline. Verification is run on demand and its report is shown verbatim.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => void chooseRoot()}
          >
            <FolderOpen size={14} aria-hidden="true" />
            {t("science.choose", "Choose folder")}
          </button>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => void loadRuns()}
            disabled={!root || loadingList}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("science.refresh", "Refresh")}
          </button>
        </div>
      </header>

      {pickError ? (
        <p className={page.errorBanner} role="alert">
          {t("science.pick.failed", "The folder picker failed: {{detail}}", {
            detail: scienceErrorText(pickError),
          })}
        </p>
      ) : null}

      {root === null ? (
        <div className={page.emptyState}>
          <FolderOpen size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("science.root.title", "Choose a runs folder")}</h2>
          <p>
            {t(
              "science.root.body",
              "This inspector reads only the folder you pick, and only the fixed files science-kit writes there. There is no default path: choose the folder that contains <task>/<run>/receipt.json.",
            )}
          </p>
          <button
            className={page.primaryButton}
            type="button"
            onClick={() => void chooseRoot()}
          >
            <FolderOpen size={14} aria-hidden="true" />
            {t("science.root.action", "Choose runs folder")}
          </button>
        </div>
      ) : (
        <>
          <div className={page.contextBar}>
            <strong>{t("science.root.label", "Runs folder")}</strong>
            <span title={root}>{root}</span>
          </div>

          {listError !== null ? (
            <div className={page.emptyState} role="alert">
              <ShieldAlert size={22} strokeWidth={1.6} aria-hidden="true" />
              <h2>
                {t("science.list.failed.title", "The runs folder was refused")}
              </h2>
              <p>
                {t(
                  "science.list.failed.body",
                  "Nothing was substituted for the unreadable folder. The named refusal is quoted here:",
                )}
              </p>
              <code className={styles.errorCode}>{scienceErrorText(listError)}</code>
              <button
                className={page.secondaryButton}
                type="button"
                onClick={() => void chooseRoot()}
              >
                <FolderOpen size={14} aria-hidden="true" />
                {t("science.root.chooseAnother", "Choose another folder")}
              </button>
            </div>
          ) : loadingList && entries === null ? (
            <p role="status">{t("science.loading", "Reading runs…")}</p>
          ) : entries !== null && entries.length === 0 ? (
            <div className={page.emptyState}>
              <FileSearch size={22} strokeWidth={1.6} aria-hidden="true" />
              <h2>{t("science.empty.title", "No runs in this folder")}</h2>
              <p>
                {t(
                  "science.empty.body",
                  "A run appears here once science-kit has written <task>/<run>/receipt.json under the folder you picked. Refresh after a run finishes.",
                )}
              </p>
            </div>
          ) : (
            <div className={page.splitView}>
              <div className={page.listPane} aria-label={t("science.list.label", "Runs")}>
                {entries?.map((entry) => {
                  const key = runKey(entry.task, entry.run);
                  const active =
                    selected?.task === entry.task && selected.run === entry.run;
                  const state = verifyByRun[key];
                  let badge = {
                    status: "unknown",
                    label: t("science.badge.unknown", "Unknown"),
                  };
                  if (entry.error !== null) {
                    badge = { status: "failed", label: entry.error };
                  } else if (state?.status === "done") {
                    badge = state.result.ok
                      ? {
                          status: "verified",
                          label: t("science.badge.verified", "Verified"),
                        }
                      : {
                          status: "failed",
                          label: t("science.badge.failed", "Verification failed"),
                        };
                  }
                  return (
                    <button
                      key={`${key}:${entry.error ?? "ok"}`}
                      type="button"
                      data-active={active}
                      disabled={entry.run === ""}
                      onClick={() =>
                        entry.run !== "" &&
                        setSelected({ task: entry.task, run: entry.run })
                      }
                    >
                      <strong>{entry.task}</strong>
                      <span>{entry.run || t("science.list.taskOnly", "task folder")}</span>
                      <small>
                        {entry.error !== null
                          ? t("science.list.errorRow", "Receipt unreadable: {{code}}", {
                              code: entry.error,
                            })
                          : `${entry.scheme ?? t("science.unknownValue", "unknown")} · ${
                              entry.head
                                ? shortHash(entry.head)
                                : t("science.unknownValue", "unknown")
                            }`}
                      </small>
                      <span
                        className={`${page.badge} ${styles.badge}`}
                        data-status={badge.status}
                      >
                        {badge.label}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className={page.detailPane}>
                {!selected ? (
                  <div className={page.emptyCopy}>
                    <FileSearch size={22} strokeWidth={1.6} aria-hidden="true" />
                    <p>
                      {t(
                        "science.detail.pick",
                        "Select a run to read its manifest, receipt and event timeline.",
                      )}
                    </p>
                  </div>
                ) : loadingDetail ? (
                  <p role="status">
                    {t("science.detail.loading", "Reading run detail…")}
                  </p>
                ) : detailError !== null ? (
                  <div role="alert">
                    <h2>
                      {t("science.detail.failedTitle", "This run could not be read")}
                    </h2>
                    <code className={styles.errorCode}>
                      {scienceErrorText(detailError)}
                    </code>
                  </div>
                ) : detail !== null ? (
                  <RunDetail
                    detail={detail}
                    evidence={evidence}
                    evidenceError={evidenceError}
                    loadingEvidence={loadingEvidence}
                    verify={selectedVerify}
                    onVerify={() => void onVerify()}
                  />
                ) : null}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function RunDetail({
  detail,
  evidence,
  evidenceError,
  loadingEvidence,
  verify,
  onVerify,
}: {
  detail: ScienceRunDetail;
  evidence: ScienceEvidence | null;
  evidenceError: unknown;
  loadingEvidence: boolean;
  verify: VerifyState | undefined;
  onVerify(): void;
}) {
  const { t } = useTranslation();
  const manifest = detail.manifest;
  const receipt = detail.receipt;
  const taskId = displayValue(manifest["task_id"]);
  const budgetEvent = [...detail.events]
    .reverse()
    .find((event) => event.type === "budget");

  return (
    <article>
      <h2>{taskId ?? t("science.detail.untitled", "Unnamed run")}</h2>
      <dl className={page.metadata}>
        <MetaRow label={t("science.detail.scheme", "Scheme")} value={displayValue(receipt["scheme"])} />
        <MetaRow
          label={t("science.detail.head", "Head")}
          value={displayValue(receipt["head_hash"])}
        />
        <MetaRow
          label={t("science.detail.lastSeq", "Last seq")}
          value={displayValue(receipt["last_seq"])}
        />
        <MetaRow
          label={t("science.detail.issued", "Receipt issued")}
          value={displayValue(receipt["issued_at"])}
        />
        <MetaRow
          label={t("science.detail.signature", "Signature")}
          value={
            typeof receipt["signature"] === "string"
              ? t("science.detail.present", "present")
              : t("science.detail.unsigned", "none (unsigned scheme)")
          }
        />
        <MetaRow label={t("science.detail.agent", "Agent")} value={displayValue(manifest["agent"])} />
        <MetaRow label={t("science.detail.model", "Model")} value={displayValue(manifest["model"])} />
        <MetaRow
          label={t("science.detail.kit", "Kit version")}
          value={displayValue(manifest["science_kit_version"])}
        />
      </dl>

      <section className={page.sectionHeader}>
        <h2>{t("science.detail.hashes", "Pinned hashes")}</h2>
      </section>
      <dl className={page.metadata}>
        {HASH_KEYS.map((key) => (
          <MetaRow
            key={key}
            label={key}
            value={displayValue(manifest[key]) ?? t("science.unknownValue", "unknown")}
            mono
          />
        ))}
      </dl>

      <section className={page.sectionHeader}>
        <h2>{t("science.detail.budget", "Budget")}</h2>
      </section>
      {budgetEvent ? (
        <dl className={page.metadata}>
          {Object.entries(
            typeof budgetEvent.payload === "object" && budgetEvent.payload !== null
              ? (budgetEvent.payload as Record<string, unknown>)
              : {},
          ).map(([key, value]) => (
            <MetaRow
              key={key}
              label={key}
              value={displayValue(value) ?? payloadText(value)}
            />
          ))}
        </dl>
      ) : (
        <p className={page.note}>
          {t(
            "science.detail.noBudget",
            "No budget event is recorded in this run. Nothing is inferred.",
          )}
        </p>
      )}

      <EvidenceSection
        evidence={evidence}
        error={evidenceError}
        loading={loadingEvidence}
      />

      <section className={page.sectionHeader} aria-labelledby="science-verify-title">
        <div>
          <h2 id="science-verify-title">
            {t("science.verify.title", "Verification")}
          </h2>
          <p>
            {t(
              "science.verify.hint",
              "Runs `science verify` against this run. It recomputes the manifest hash, event chain and receipt; the report below is the CLI's own answer.",
            )}
          </p>
        </div>
        <button
          className={page.primaryButton}
          type="button"
          onClick={onVerify}
          disabled={verify?.status === "verifying"}
        >
          <ShieldCheck size={14} aria-hidden="true" />
          {verify?.status === "verifying"
            ? t("science.verify.running", "Verifying…")
            : t("science.verify.action", "Verify run")}
        </button>
      </section>

      {verify === undefined ? (
        <p className={page.note}>
          {t(
            "science.verify.unknown",
            "Verification state: unknown. This run has not been verified in this session.",
          )}
        </p>
      ) : verify.status === "verifying" ? (
        <p role="status">{t("science.verify.running", "Verifying…")}</p>
      ) : verify.status === "failed" ? (
        <p className={page.errorBanner} role="alert">
          <code>{scienceErrorText(verify.error)}</code>
        </p>
      ) : (
        <div
          className={
            verify.result.ok ? page.successBanner : page.errorBanner
          }
          role="status"
        >
          <strong>
            {verify.result.ok
              ? t("science.verify.ok", "Verified: the chain and receipt agree.")
              : t("science.verify.failed", "Verification failed.")}
          </strong>
          {verify.result.headHash ? (
            <p>
              <code>
                {t("science.verify.head", "Head {{head}}", {
                  head: verify.result.headHash,
                })}
              </code>
            </p>
          ) : null}
          {verify.result.errors.length > 0 ? (
            <ul>
              {verify.result.errors.map((error, index) => (
                <li key={`${index}:${error}`}>
                  <code>{error}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {t("science.verify.noErrors", "The verifier reported no errors.")}
            </p>
          )}
        </div>
      )}

      <section className={page.sectionHeader} aria-labelledby="science-events-title">
        <div>
          <h2 id="science-events-title">
            {t("science.events.title", "Event timeline")}
          </h2>
          <p>
            {t(
              "science.events.hint",
              "Hash-chained records in seq order. Payloads are shown as recorded; nothing here is recomputed.",
            )}
          </p>
        </div>
        <span>{detail.events.length}</span>
      </section>
      {detail.events.length === 0 ? (
        <p className={page.note}>
          {t("science.events.empty", "This run records no events.")}
        </p>
      ) : (
        <ol className={styles.timeline}>
          {detail.events.map((event) => (
            <li key={`${event.seq}:${event.type}`}>
              <div className={styles.eventHead}>
                <span className={styles.seq}>#{event.seq}</span>
                <strong>{event.type}</strong>
              </div>
              <pre>{payloadText(event.payload)}</pre>
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}

function MetaRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string | null;
  mono?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {value === null ? (
          t("science.unknownValue", "unknown")
        ) : mono ? (
          <code>{value}</code>
        ) : (
          value
        )}
      </dd>
    </div>
  );
}

/** Design view 3: the fixed evidence files, their presence, and a real pack. */
function EvidenceSection({
  evidence,
  error,
  loading,
}: {
  evidence: ScienceEvidence | null;
  error: unknown;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const packFile = evidence?.files.find((row) => row.file === "evidence.json");
  const pack =
    packFile?.status === "present" ? parseEvidencePack(packFile.json) : null;
  const present =
    evidence?.files.filter((row) => row.status === "present") ?? [];
  const allAbsent =
    evidence?.files.every((row) => row.status === "absent") ?? false;

  return (
    <section aria-labelledby="science-evidence-title">
      <div className={page.sectionHeader}>
        <div>
          <h2 id="science-evidence-title">
            {t("science.evidence.title", "Evidence")}
          </h2>
          <p>
            {t(
              "science.evidence.hint",
              "Fixed files under this run's evidence/ folder, shown as recorded. An absent file is named absent; a malformed or escaped file names its error without hiding the others.",
            )}
          </p>
        </div>
        {evidence && !allAbsent ? (
          <span>
            {t("science.evidence.count", "{{present}} of {{total}} present", {
              present: present.length,
              total: evidence.files.length,
            })}
          </span>
        ) : null}
      </div>

      {loading ? (
        <p role="status">
          {t("science.evidence.loading", "Reading evidence files…")}
        </p>
      ) : error !== null ? (
        <div role="alert">
          <p>
            {t("science.evidence.failed", "The evidence files could not be read")}
          </p>
          <code className={styles.errorCode}>{scienceErrorText(error)}</code>
        </div>
      ) : evidence === null ? null : allAbsent ? (
        <p className={page.note}>
          {t(
            "science.evidence.empty",
            "No fixed evidence file is present in this run (the evidence/ folder may be absent or empty). Nothing is inferred.",
          )}
        </p>
      ) : (
        <>
          <ul
            className={styles.evidenceFiles}
            aria-label={t("science.evidence.filesLabel", "Evidence files")}
          >
            {evidence.files.map((row) => (
              <EvidenceFileRow key={row.file} row={row} />
            ))}
          </ul>

          {pack ? <PackView pack={pack} /> : null}
          {packFile?.status === "present" ? (
            <RawEvidence
              file={packFile.file}
              json={packFile.json}
              open={pack === null}
            />
          ) : null}

          {evidence.files
            .filter(
              (row) => row.file !== "evidence.json" && row.status === "present",
            )
            .map((row) => (
              <RawEvidence key={row.file} file={row.file} json={row.json} />
            ))}
        </>
      )}
    </section>
  );
}

function EvidenceFileRow({ row }: { row: ScienceEvidenceFile }) {
  return (
    <li data-status={row.status}>
      <code>{row.file}</code>
      <span className={styles.evidenceStatus} data-status={row.status}>
        {row.status}
      </span>
      {row.error ? <code className={styles.errorCode}>{row.error}</code> : null}
    </li>
  );
}

function RawEvidence({
  file,
  json,
  open = false,
}: {
  file: string;
  json: unknown;
  open?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <details className={styles.evidenceRaw} open={open}>
      <summary>
        <code>{file}</code>{" "}
        {t(
          "science.evidence.raw",
          "as recorded (JSON); unrecognised fields are not interpreted",
        )}
      </summary>
      <pre>{payloadText(json)}</pre>
    </details>
  );
}

function PackView({ pack }: { pack: EvidencePackView }) {
  const { t } = useTranslation();
  return (
    <div>
      {pack.taskId ? (
        <p className={page.note}>
          <code>{pack.taskId}</code>
        </p>
      ) : null}

      <h3 className={styles.evidenceHeading}>
        {t("science.evidence.assumptions", "Assumptions")}
      </h3>
      {pack.assumptions.length === 0 ? (
        <p className={page.note}>
          {t("science.evidence.noAssumptions", "The pack cites no assumptions.")}
        </p>
      ) : (
        <ul className={styles.evidenceClaims}>
          {pack.assumptions.map((assumption, index) => (
            <li key={`${index}:${assumption.name}`}>
              <strong>{assumption.name}</strong>
              <span>
                {t("science.evidence.value", "value: {{value}}", {
                  value: assumption.value,
                })}
              </span>
              {assumption.sensitivity ? (
                <span>
                  {t("science.evidence.sensitivity", "sensitivity: {{range}}", {
                    range: assumption.sensitivity,
                  })}
                </span>
              ) : null}
              {assumption.source ? (
                <small>
                  {t("science.evidence.source", "source: {{source}}", {
                    source: assumption.source,
                  })}
                </small>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <h3 className={styles.evidenceHeading}>
        {t("science.evidence.limitations", "Limitations")}
      </h3>
      {pack.limitations.length === 0 ? (
        <p className={page.note}>
          {t("science.evidence.noLimitations", "The pack states no limitations.")}
        </p>
      ) : (
        <ul className={styles.evidenceClaims}>
          {pack.limitations.map((limitation, index) => (
            <li key={`${index}:${limitation}`}>
              <span>{limitation}</span>
            </li>
          ))}
        </ul>
      )}

      <h3 className={styles.evidenceHeading}>
        {t("science.evidence.claims", "Claims")}
      </h3>
      {pack.claims.length === 0 ? (
        <p className={page.note}>
          {t("science.evidence.noClaims", "The pack states no claims.")}
        </p>
      ) : (
        <ul className={styles.evidenceClaims}>
          {pack.claims.map((claim, index) => (
            <li key={`${index}:${claim.text}`}>
              <span>{claim.text}</span>
              {claim.refs.length === 0 ? (
                <small>
                  {t("science.evidence.noRefs", "no evidence refs cited")}
                </small>
              ) : (
                <small>
                  {t("science.evidence.refs", "refs:")}{" "}
                  {claim.refs.map((ref) => (
                    <span key={ref} className={styles.evidenceRef}>
                      {ref}
                    </span>
                  ))}
                </small>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * "Continue on another device" — export the open Session as a local handoff
 * bundle, or validate one arriving from another Dirgha surface.
 *
 * Everything here is local: the bundle is built from state already in the
 * client, copied to the clipboard or saved as a file, and an imported bundle
 * is checked in memory before anything is offered. No runtime call is made to
 * export or to validate, and a rejected bundle never starts a Session.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { ArrowRightLeft, Upload, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../components/Dialog";
import type { Item, Project, Thread, Turn } from "../../generated/app-server";
import {
  buildSessionHandoff,
  serializeSessionHandoff,
  type SessionHandoffBundle,
} from "./handoffBundle";
import { CloudHandoffPanel } from "./CloudHandoffPanel";
import type {
  CloudHandoffTarget,
  CloudHandoffTransport,
} from "./cloudHandoff";
import { HandoffReceivePanel } from "./HandoffReceivePanel";
import { HandoffSendPanel } from "./HandoffSendPanel";
import { messageOf } from "./handoffActions";
import styles from "./HandoffDialog.module.css";

export interface HandoffDialogProps {
  project: Project | null;
  thread: Thread | null;
  turns: readonly Turn[];
  items: readonly Item[];
  onClose(): void;
  /** Defaults to the browser clipboard. */
  copyText?: (text: string) => Promise<void> | void;
  /** Defaults to a browser download. */
  saveText?: (text: string, filename: string) => Promise<void> | void;
  /** Offered after a bundle validates; starts the local continuation. */
  onContinue?: (bundle: SessionHandoffBundle) => void | Promise<void>;
  /** Injected in tests so exports are deterministic. */
  now?: () => Date;
  /** Absent or null: no cloud target is configured, so the cloud leg says so. */
  cloudTarget?: CloudHandoffTarget | null;
  /** Absent or null: this build has no cloud transport. */
  cloudTransport?: CloudHandoffTransport | null;
}

type Tab = "send" | "receive";

export function HandoffDialog({
  project,
  thread,
  turns,
  items,
  onClose,
  copyText,
  saveText,
  onContinue,
  now,
  cloudTarget,
  cloudTransport,
}: HandoffDialogProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("send");
  const [busy, setBusy] = useState(false);

  const exported = useMemo(() => {
    if (!thread) return { bundle: null, text: null, error: null };
    try {
      const bundle = buildSessionHandoff({
        project,
        thread,
        turns,
        items,
        now: now?.() ?? new Date(),
      });
      return { bundle, text: serializeSessionHandoff(bundle), error: null };
    } catch (cause) {
      return { bundle: null, text: null, error: messageOf(cause) };
    }
  }, [project, thread, turns, items, now]);

  return (
    <Dialog
      className={styles.dialog}
      backdropClassName={styles.backdrop}
      labelledBy="handoff-title"
      onClose={onClose}
      busy={busy}
    >
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>
            {t("handoff.eyebrow", "Local handoff")}
          </p>
          <h1 id="handoff-title">
            {t("handoff.title", "Continue on another device")}
          </h1>
          <p className={styles.lede}>
            {t(
              "handoff.lede",
              "Carry this Session as one JSON file. It stays on your devices: nothing is uploaded, and credentials are removed before export.",
            )}
          </p>
        </div>
        <button
          className={styles.close}
          type="button"
          onClick={onClose}
          aria-label={t("handoff.close", "Close handoff")}
        >
          <X size={16} />
        </button>
      </header>

      <div
        className={styles.tabs}
        role="group"
        aria-label={t("handoff.direction", "Handoff direction")}
      >
        <button
          type="button"
          aria-pressed={tab === "send"}
          onClick={() => setTab("send")}
        >
          <ArrowRightLeft size={14} />
          {t("handoff.send", "Send from this device")}
        </button>
        <button
          type="button"
          aria-pressed={tab === "receive"}
          onClick={() => setTab("receive")}
        >
          <Upload size={14} />
          {t("handoff.receive", "Continue from another device")}
        </button>
      </div>

      <div className={styles.body}>
        {tab === "send" ? (
          !thread ? (
            <p className={styles.empty}>
              {t("handoff.noSession", "Open a Session to hand off.")}
            </p>
          ) : (
            <>
              <HandoffSendPanel
                bundle={exported.bundle}
                text={exported.text}
                error={exported.error}
                copyText={copyText}
                saveText={saveText}
              />
              {cloudTarget ? (
                <CloudHandoffPanel
                  bundle={exported.bundle}
                  target={cloudTarget}
                  transport={cloudTransport}
                  now={now}
                />
              ) : null}
            </>
          )
        ) : (          <HandoffReceivePanel
            copyText={copyText}
            onContinue={onContinue}
            busy={busy}
            onBusyChange={setBusy}
          />
        )}
      </div>

      <footer className={styles.footer}>
        <p className={styles.hint}>
          {t(
            "handoff.hint",
            "Handoffs carry conversation, model choices and workspace metadata. Files, terminals and credentials stay here.",
          )}
        </p>
      </footer>
    </Dialog>
  );
}

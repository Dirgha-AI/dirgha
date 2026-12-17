import {
  Keyboard,
  Loader2,
  Mic,
  OctagonAlert,
  Play,
  ShieldAlert,
  Square,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  Event,
  SavvyComputerUseActResult,
  SavvyComputerUsePlanResult,
  SavvyPlanTarget,
} from "../../generated/app-server";
import type { AnyRpcNotification, ClientRuntime } from "../../rpc/contracts";
import styles from "./DictationPanel.module.css";

/** Static provider list: ids the savvier voice bridge understands. */
const PROVIDERS = [
  { id: "openrouter", label: "OpenRouter" },
  { id: "openai-realtime", label: "OpenAI Realtime" },
  { id: "gemini-live", label: "Gemini Live" },
  { id: "localhost-moshi", label: "Local Moshi" },
] as const;

type VoiceMode = "hold" | "toggle";

/** One approval announced over the notification stream. */
interface PendingApproval {
  approvalId: string;
  reason: string | null;
  stepIndex: number | null;
}

type RiskTone = "read" | "write" | "spend" | "destructive" | "unknown";

/**
 * Map the server's risk word onto the four badge tones the design system
 * names. Unknown words stay neutral instead of borrowing urgency.
 */
export function riskTone(risk: string): RiskTone {
  const word = risk.toLowerCase();
  if (word.includes("destruct") || word.includes("irreversib")) return "destructive";
  if (word.includes("spend") || word.includes("pay") || word.includes("purchase")) return "spend";
  if (word.includes("write") || word.includes("mutat")) return "write";
  if (word.includes("read")) return "read";
  return "unknown";
}

/**
 * `approval.requested` carries a generic event envelope; the approval itself
 * lives in the JSON payload. Accept the plausible key shapes rather than
 * assuming one, and refuse to render a card with no id (it could not be
 * answered anyway).
 */
export function approvalFromEvent(event: Event): PendingApproval | null {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const nested =
    typeof payload.approval === "object" && payload.approval !== null
      ? (payload.approval as Record<string, unknown>)
      : null;
  const id = payload.approvalId ?? payload.approval_id ?? payload.id ?? nested?.id;
  if (typeof id !== "string" || id.length === 0) return null;
  const reason =
    typeof payload.reason === "string"
      ? payload.reason
      : typeof nested?.reason === "string"
        ? nested.reason
        : null;
  const stepIndex =
    typeof payload.stepIndex === "number"
      ? payload.stepIndex
      : typeof payload.step_index === "number"
        ? payload.step_index
        : null;
  return { approvalId: id, reason, stepIndex };
}

function describeTarget(target: SavvyPlanTarget): string {
  if (typeof target.ref === "number") return `ref ${target.ref}`;
  if (target.point) return `(${target.point[0]}, ${target.point[1]})`;
  return "—";
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function Spinner() {
  return <Loader2 className={styles.spinner} size={14} aria-hidden="true" />;
}

export interface DictationPanelProps {
  /** Absent or null means the desktop runtime is unavailable. */
  runtime?: ClientRuntime | null;
}

/**
 * Dictation and computer-use on the shared RPC surface.
 *
 * Every action is a plain `runtime.request`; live text and approval prompts
 * arrive through `runtime.onNotification`, subscribed once and torn down on
 * unmount. The panel never approves anything on its own: an approval card is
 * shown and only a click sends `approval/respond`.
 */
export function DictationPanel({ runtime }: DictationPanelProps) {
  const { t } = useTranslation();
  const available = Boolean(runtime);

  const [mode, setMode] = useState<VoiceMode>("toggle");
  const [provider, setProvider] = useState<string>("openrouter");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [partial, setPartial] = useState("");
  const [finalText, setFinalText] = useState("");
  const [instruction, setInstruction] = useState("");
  const [plan, setPlan] = useState<SavvyComputerUsePlanResult | null>(null);
  const [stepResults, setStepResults] = useState<Record<number, SavvyComputerUseActResult>>({});
  const [stepApprovals, setStepApprovals] = useState<Record<number, string>>({});
  const [awaitingStep, setAwaitingStep] = useState<number | null>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [approvalMessage, setApprovalMessage] = useState("");
  const [killed, setKilled] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // One subscription for the panel's lifetime: partials feed the live line,
  // approval events open the decision card. The unsubscribe is deferred until
  // the subscription promise settles, so an unmount in between still detaches.
  useEffect(() => {
    const client = runtime;
    if (!client || typeof client.onNotification !== "function") return;
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void client
      .onNotification((notification: AnyRpcNotification) => {
        if (notification.method === "savvy.voice.partial") {
          const { text, final } = notification.params;
          setPartial(text);
          if (final) setFinalText(text);
        } else if (notification.method === "approval.requested") {
          const approval = approvalFromEvent(notification.params);
          if (approval) {
            setPendingApproval(approval);
            setBusy((current) => (current?.startsWith("act:") ? null : current));
          }
        }
      })
      .then((off) => {
        if (disposed) off();
        else unsubscribe = off;
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(messageOf(cause));
      });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [runtime]);

  async function run<T>(key: string, action: () => Promise<T>): Promise<T | null> {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      return await action();
    } catch (cause) {
      setError(messageOf(cause));
      return null;
    } finally {
      setBusy((current) => (current === key ? null : current));
    }
  }

  const startVoice = () => {
    const client = runtime;
    if (!client || killed || sessionId) return;
    void run("start", async () => {
      const result = await client.request("savvy/voice/start", { mode, provider });
      setSessionId(result.sessionId);
      setPartial("");
      setFinalText("");
      setNotice(t("dictation.started", "Listening. Speak, then press Stop."));
    });
  };

  const stopVoice = () => {
    const client = runtime;
    if (!client || killed || !sessionId) return;
    void run("stop", async () => {
      const result = await client.request("savvy/voice/stop", { sessionId });
      setSessionId(null);
      setPartial("");
      setFinalText(result.text);
      if (result.refusedReason) {
        setError(result.refusedReason);
      } else {
        setNotice(
          t(
            "dictation.stopped",
            "Transcript ready in {{seconds}}s. Edit it, then type it.",
            { seconds: result.seconds },
          ),
        );
      }
    });
  };

  const writeTranscript = () => {
    const client = runtime;
    if (!client || killed || !finalText.trim()) return;
    void run("write", async () => {
      const result = await client.request("savvy/dictation/write", { text: finalText });
      if (result.ok) {
        setNotice(t("dictation.written", "Typed into {{sink}}.", { sink: result.sink }));
      } else {
        setError(result.reason ?? t("dictation.writeFailed", "The text could not be typed."));
      }
    });
  };

  const requestPlan = () => {
    const client = runtime;
    if (!client || killed || !instruction.trim()) return;
    void run("plan", async () => {
      const result = await client.request("savvy/computeruse/plan", {
        instruction: instruction.trim(),
        screen: { width: window.innerWidth, height: window.innerHeight },
      });
      setPlan(result);
      setStepResults({});
      setStepApprovals({});
      setAwaitingStep(null);
      setPendingApproval(null);
    });
  };

  const actOnStep = (stepIndex: number) => {
    const client = runtime;
    if (!client || killed || !plan) return;
    const approvalId = stepApprovals[stepIndex];
    void run(`act:${stepIndex}`, async () => {
      const result = await client.request("savvy/computeruse/act", {
        planId: plan.planId,
        stepIndex,
        ...(approvalId ? { approvalId } : {}),
      });
      setStepResults((current) => ({ ...current, [stepIndex]: result }));
      if (result.status === "needs-approval") {
        setAwaitingStep(stepIndex);
        setNotice(
          t("dictation.needsApproval", "Step {{step}} needs approval before it can run.", {
            step: stepIndex + 1,
          }),
        );
      } else if (result.status === "blocked") {
        setError(result.reason ?? t("dictation.blocked", "The step was blocked."));
      } else {
        setAwaitingStep((current) => (current === stepIndex ? null : current));
        setNotice(
          result.receiptHash
            ? t("dictation.executedReceipt", "Step executed. Receipt {{hash}}.", {
                hash: result.receiptHash,
              })
            : t("dictation.executed", "Step executed."),
        );
      }
    });
  };

  const respondToApproval = (decision: "approved_once" | "denied") => {
    const client = runtime;
    if (!client || killed || !pendingApproval) return;
    const approval = pendingApproval;
    const stepIndex = approval.stepIndex ?? awaitingStep;
    void run(decision === "approved_once" ? "approve" : "deny", async () => {
      await client.request("approval/respond", {
        approvalId: approval.approvalId,
        decision,
        ...(approvalMessage.trim() ? { message: approvalMessage.trim() } : {}),
      });
      if (decision === "approved_once" && stepIndex !== null) {
        setStepApprovals((current) => ({ ...current, [stepIndex]: approval.approvalId }));
      }
      setPendingApproval(null);
      setApprovalMessage("");
      setNotice(
        decision === "approved_once"
          ? t("dictation.approved", "Approved once. Act on the step to run it.")
          : t("dictation.denied", "Denied. The step stays blocked."),
      );
    });
  };

  const kill = () => {
    const client = runtime;
    if (!client || killed) return;
    void run("kill", async () => {
      const result = await client.request("savvy/kill", {});
      if (!result.stopped) return;
      setKilled(true);
      setSessionId(null);
      setPlan(null);
      setStepResults({});
      setStepApprovals({});
      setAwaitingStep(null);
      setPendingApproval(null);
      setPartial("");
      setNotice(
        t("dictation.killed", "Kill switch engaged. Every action stays disabled until acknowledged."),
      );
    });
  };

  const acknowledgeKill = () => {
    setKilled(false);
    setNotice(t("dictation.acknowledged", "Kill switch acknowledged."));
  };

  const locked = !available || killed;
  const anyBusy = busy !== null;
  const pendingApprovalStep = pendingApproval
    ? (pendingApproval.stepIndex ?? awaitingStep)
    : null;

  const buttonState = (key: string) => ({
    disabled: locked || anyBusy,
    "aria-busy": busy === key,
  });

  return (
    <section className={styles.panel} aria-labelledby="dictation-title">
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>
            {t("dictation.eyebrow", "Savvy · mediated voice and computer use")}
          </p>
          <h2 id="dictation-title">
            {t("dictation.title", "Dictation & Computer-Use")}
          </h2>
          <p className={styles.lede}>
            {t(
              "dictation.lede",
              "Speak instead of typing, or plan a short computer-use task. Every request and every approval goes through the runtime; nothing here approves itself.",
            )}
          </p>
        </div>
        <button
          type="button"
          className={styles.killButton}
          onClick={kill}
          disabled={!available || killed || busy === "kill"}
          aria-busy={busy === "kill"}
        >
          {busy === "kill" ? <Spinner /> : <OctagonAlert size={16} aria-hidden="true" />}
          {t("dictation.kill", "Kill")}
        </button>
      </header>

      {!available ? (
        <p className={styles.notice} role="status">
          {t(
            "dictation.runtimeUnavailable",
            "Runtime unavailable. Connect to the Dirgha service to dictate or drive computer use.",
          )}
        </p>
      ) : null}

      {killed ? (
        <div className={styles.killBanner} role="alert">
          <ShieldAlert size={16} aria-hidden="true" />
          <p>
            {t(
              "dictation.killBanner",
              "Kill switch engaged. No action can run until you acknowledge it.",
            )}
          </p>
          <button type="button" className={styles.secondary} onClick={acknowledgeKill}>
            {t("dictation.acknowledge", "Acknowledge")}
          </button>
        </div>
      ) : null}

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      ) : null}

      <section className={styles.card} aria-labelledby="dictation-voice-title">
        <h3 id="dictation-voice-title">{t("dictation.voiceTitle", "Voice")}</h3>
        <div className={styles.controls}>
          <label className={styles.field}>
            <span>{t("dictation.mode", "Mode")}</span>
            <select
              value={mode}
              onChange={(event) => setMode(event.target.value as VoiceMode)}
              disabled={locked || anyBusy || sessionId !== null}
            >
              <option value="toggle">{t("dictation.modeToggle", "Toggle")}</option>
              <option value="hold">{t("dictation.modeHold", "Hold")}</option>
            </select>
          </label>
          <label className={styles.field}>
            <span>{t("dictation.provider", "Provider")}</span>
            <select
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
              disabled={locked || anyBusy || sessionId !== null}
            >
              {PROVIDERS.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={styles.primary}
            onClick={startVoice}
            {...buttonState("start")}
            disabled={locked || anyBusy || sessionId !== null}
          >
            {busy === "start" ? <Spinner /> : <Mic size={14} aria-hidden="true" />}
            {sessionId
              ? t("dictation.live", "Live")
              : t("dictation.start", "Start")}
          </button>
          <button
            type="button"
            className={styles.secondary}
            onClick={stopVoice}
            {...buttonState("stop")}
            disabled={locked || anyBusy || !sessionId}
          >
            {busy === "stop" ? <Spinner /> : <Square size={14} aria-hidden="true" />}
            {t("dictation.stop", "Stop")}
          </button>
        </div>

        <p
          className={styles.partial}
          role="status"
          aria-label={t("dictation.liveTranscript", "Live transcript")}
          aria-live="polite"
          aria-atomic="true"
          data-empty={partial.length === 0}
        >
          {partial ||
            t("dictation.partialEmpty", "Live transcript appears here while you speak…")}
        </p>

        <label className={styles.field}>
          <span>{t("dictation.finalTranscript", "Final transcript")}</span>
          <textarea
            rows={3}
            value={finalText}
            onChange={(event) => setFinalText(event.target.value)}
            placeholder={t(
              "dictation.finalPlaceholder",
              "The stopped session lands here; edit it before typing it out.",
            )}
            disabled={!available}
          />
        </label>
        <div className={styles.row}>
          <button
            type="button"
            className={styles.secondary}
            onClick={writeTranscript}
            {...buttonState("write")}
            disabled={locked || anyBusy || !finalText.trim()}
          >
            {busy === "write" ? <Spinner /> : <Keyboard size={14} aria-hidden="true" />}
            {t("dictation.typeIt", "Type it")}
          </button>
        </div>
      </section>

      <section className={styles.card} aria-labelledby="dictation-computer-use-title">
        <h3 id="dictation-computer-use-title">
          {t("dictation.computerUseTitle", "Computer use")}
        </h3>
        <label className={styles.field}>
          <span>{t("dictation.instruction", "Instruction")}</span>
          <input
            type="text"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            placeholder={t(
              "dictation.instructionPlaceholder",
              "e.g. Open the settings page and turn on dark mode",
            )}
            disabled={!available}
          />
        </label>
        <div className={styles.row}>
          <button
            type="button"
            className={styles.primary}
            onClick={requestPlan}
            {...buttonState("plan")}
            disabled={locked || anyBusy || !instruction.trim()}
          >
            {busy === "plan" ? <Spinner /> : <Play size={14} aria-hidden="true" />}
            {t("dictation.plan", "Plan")}
          </button>
        </div>

        {plan ? (
          <ol className={styles.steps} aria-label={t("dictation.stepsLabel", "Planned steps")}>
            {plan.steps.map((step, index) => {
              const result = stepResults[index];
              return (
                <li key={index} className={styles.step}>
                  <span className={styles.stepIndex}>{index + 1}</span>
                  <span className={styles.risk} data-risk={riskTone(step.risk)}>
                    {step.risk}
                  </span>
                  <span className={styles.stepBody}>
                    <strong>{step.kind}</strong>
                    <small>{describeTarget(step.target)}</small>
                  </span>
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={() => actOnStep(index)}
                    {...buttonState(`act:${index}`)}
                    disabled={locked || anyBusy}
                  >
                    {busy === `act:${index}` ? (
                      <Spinner />
                    ) : (
                      <Play size={12} aria-hidden="true" />
                    )}
                    {t("dictation.act", "Act")}
                  </button>
                  {result ? (
                    <span className={styles.stepResult} data-status={result.status}>
                      {result.status}
                      {result.reason ? ` · ${result.reason}` : ""}
                      {result.receiptHash ? ` · ${result.receiptHash}` : ""}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>
        ) : (
          <p className={styles.empty}>
            {t(
              "dictation.emptyPlan",
              "No plan yet. Describe what the computer should do, then press Plan.",
            )}
          </p>
        )}
      </section>

      {pendingApproval ? (
        <section
          className={styles.approval}
          role="alert"
          aria-labelledby="dictation-approval-title"
        >
          <h3 id="dictation-approval-title">
            <ShieldAlert size={16} aria-hidden="true" />
            {t("dictation.approvalTitle", "Approval required")}
          </h3>
          <dl className={styles.facts}>
            <div>
              <dt>{t("dictation.approvalId", "Approval")}</dt>
              <dd>
                <code>{pendingApproval.approvalId}</code>
              </dd>
            </div>
            {pendingApprovalStep !== null ? (
              <div>
                <dt>{t("dictation.approvalStep", "Step")}</dt>
                <dd>{pendingApprovalStep + 1}</dd>
              </div>
            ) : null}
            {pendingApproval.reason ? (
              <div>
                <dt>{t("dictation.approvalReason", "Reason")}</dt>
                <dd>{pendingApproval.reason}</dd>
              </div>
            ) : null}
          </dl>
          <label className={styles.field}>
            <span>{t("dictation.approvalMessage", "Message (optional)")}</span>
            <input
              type="text"
              value={approvalMessage}
              onChange={(event) => setApprovalMessage(event.target.value)}
              placeholder={t("dictation.approvalMessagePlaceholder", "Why you decided this")}
            />
          </label>
          <div className={styles.row}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => respondToApproval("approved_once")}
              {...buttonState("approve")}
              disabled={locked || anyBusy}
            >
              {busy === "approve" ? <Spinner /> : null}
              {t("dictation.approve", "Approve once")}
            </button>
            <button
              type="button"
              className={styles.danger}
              onClick={() => respondToApproval("denied")}
              {...buttonState("deny")}
              disabled={locked || anyBusy}
            >
              {busy === "deny" ? <Spinner /> : null}
              {t("dictation.deny", "Deny")}
            </button>
          </div>
          <p className={styles.hint}>
            {t(
              "dictation.approvalHint",
              "Nothing runs until you decide. A denial leaves the step blocked.",
            )}
          </p>
        </section>
      ) : null}
    </section>
  );
}

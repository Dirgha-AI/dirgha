/**
 * First-run onboarding checklist state.
 *
 * Three steps take a fresh profile to its first Turn: connect a provider key,
 * open a workspace, and send the first message. Progress is persisted locally
 * (the same machine-local storage the other desktop preferences use) so a
 * restart resumes where the user stopped. Completion is monotonic: once a
 * step is done it never un-completes because a panel was closed, and a
 * skipped checklist stays dismissed until it is reset.
 */

export const ONBOARDING_STATE_KEY = "dirgha.desktop.onboarding.v1";

export type OnboardingStepId = "provider-key" | "workspace" | "first-message";

export interface OnboardingStepDefinition {
  id: OnboardingStepId;
  title: string;
  body: string;
  action: string;
}

export const ONBOARDING_STEPS: readonly OnboardingStepDefinition[] = [
  {
    id: "provider-key",
    title: "Connect a model provider",
    body: "Add an API key, or point Dirgha at a local model server.",
    action: "Configure provider",
  },
  {
    id: "workspace",
    title: "Open a workspace",
    body: "Pick the project folder the agent should work in.",
    action: "Open folder",
  },
  {
    id: "first-message",
    title: "Send your first message",
    body: "Ask for something small and watch the Turn run.",
    action: "Write a message",
  },
] as const;

export interface OnboardingState {
  version: 1;
  completed: OnboardingStepId[];
  skipped: boolean;
}

export interface OnboardingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type OnboardingSignals = Partial<Record<OnboardingStepId, boolean>>;

export interface OnboardingProgress {
  completed: number;
  total: number;
  percent: number;
  nextStep: OnboardingStepId | null;
  complete: boolean;
}

const STEP_IDS = new Set<string>(ONBOARDING_STEPS.map((step) => step.id));

export function emptyOnboardingState(): OnboardingState {
  return { version: 1, completed: [], skipped: false };
}

/** Tolerant read: corrupt or older values fall back to a fresh checklist. */
export function parseOnboardingState(raw: string | null): OnboardingState {
  if (!raw) return emptyOnboardingState();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return emptyOnboardingState();
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) return emptyOnboardingState();
    const completed = Array.isArray(record.completed)
      ? [...new Set(record.completed.filter(
          (value): value is OnboardingStepId =>
            typeof value === "string" && STEP_IDS.has(value),
        ))]
      : [];
    return { version: 1, completed, skipped: record.skipped === true };
  } catch {
    return emptyOnboardingState();
  }
}

export function loadOnboardingState(
  storage: OnboardingStorage | null | undefined,
): OnboardingState {
  try {
    return parseOnboardingState(storage?.getItem(ONBOARDING_STATE_KEY) ?? null);
  } catch {
    return emptyOnboardingState();
  }
}

export function saveOnboardingState(
  storage: OnboardingStorage | null | undefined,
  state: OnboardingState,
): void {
  try {
    storage?.setItem(ONBOARDING_STATE_KEY, JSON.stringify(state));
  } catch {
    // Storage can be unavailable (private mode, quota). The checklist still
    // works for this session; failing the click would be worse.
  }
}

export function resetOnboardingState(
  storage: OnboardingStorage | null | undefined,
): OnboardingState {
  const state = emptyOnboardingState();
  try {
    storage?.removeItem?.(ONBOARDING_STATE_KEY);
  } catch {
    // Ignore: the in-memory state is still fresh.
  }
  return state;
}

export function completeOnboardingStep(
  state: OnboardingState,
  step: OnboardingStepId,
): OnboardingState {
  if (state.completed.includes(step)) return state;
  return {
    ...state,
    completed: ONBOARDING_STEPS.map((definition) => definition.id).filter(
      (id) => id === step || state.completed.includes(id),
    ),
  };
}

/** Apply live app signals (a provider is configured, a folder is open…). */
export function mergeOnboardingSignals(
  state: OnboardingState,
  signals: OnboardingSignals,
): OnboardingState {
  let next = state;
  for (const step of ONBOARDING_STEPS) {
    if (signals[step.id] === true) next = completeOnboardingStep(next, step.id);
  }
  return next;
}

export function skipOnboarding(state: OnboardingState): OnboardingState {
  return { ...state, skipped: true };
}

export function onboardingProgress(state: OnboardingState): OnboardingProgress {
  const completed = state.completed.length;
  const total = ONBOARDING_STEPS.length;
  const next = ONBOARDING_STEPS.find((step) => !state.completed.includes(step.id));
  return {
    completed,
    total,
    percent: total === 0 ? 100 : Math.round((completed / total) * 100),
    nextStep: next?.id ?? null,
    complete: completed === total,
  };
}

/** The checklist hides itself once every step is done or the user skipped. */
export function isChecklistDismissed(state: OnboardingState): boolean {
  return state.skipped || onboardingProgress(state).complete;
}

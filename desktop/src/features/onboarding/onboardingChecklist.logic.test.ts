import { describe, expect, it } from "vitest";

import {
  ONBOARDING_STATE_KEY,
  ONBOARDING_STEPS,
  type OnboardingStorage,
  completeOnboardingStep,
  emptyOnboardingState,
  isChecklistDismissed,
  loadOnboardingState,
  mergeOnboardingSignals,
  onboardingProgress,
  parseOnboardingState,
  resetOnboardingState,
  saveOnboardingState,
  skipOnboarding,
} from "./onboardingChecklist.logic";

function memoryStorage(initial: Record<string, string> = {}): OnboardingStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("onboarding checklist state", () => {
  it("starts at zero of three with the provider step first", () => {
    const progress = onboardingProgress(emptyOnboardingState());
    expect(progress).toEqual({
      completed: 0,
      total: ONBOARDING_STEPS.length,
      percent: 0,
      nextStep: "provider-key",
      complete: false,
    });
  });

  it("persists completion and resumes it", () => {
    const storage = memoryStorage();
    let state = completeOnboardingStep(emptyOnboardingState(), "provider-key");
    state = completeOnboardingStep(state, "workspace");
    saveOnboardingState(storage, state);

    expect(loadOnboardingState(storage).completed).toEqual([
      "provider-key",
      "workspace",
    ]);
    expect(onboardingProgress(loadOnboardingState(storage)).nextStep).toBe(
      "first-message",
    );
    expect(onboardingProgress(loadOnboardingState(storage)).percent).toBe(67);
  });

  it("keeps canonical step order when the provider step completes last", () => {
    let state = completeOnboardingStep(emptyOnboardingState(), "workspace");
    state = completeOnboardingStep(state, "provider-key");
    expect(state.completed).toEqual(["provider-key", "workspace"]);
  });

  it("is idempotent when a step completes twice", () => {
    const once = completeOnboardingStep(emptyOnboardingState(), "workspace");
    const twice = completeOnboardingStep(once, "workspace");
    expect(twice).toBe(once);
    expect(twice.completed).toEqual(["workspace"]);
  });

  it("merges live signals monotonically", () => {
    const state = mergeOnboardingSignals(emptyOnboardingState(), {
      workspace: true,
      "first-message": false,
    });
    expect(state.completed).toEqual(["workspace"]);
    const later = mergeOnboardingSignals(state, { workspace: false });
    expect(later.completed).toEqual(["workspace"]);
  });

  it("hides after a skip and stays hidden until reset", () => {
    const storage = memoryStorage();
    const skipped = skipOnboarding(emptyOnboardingState());
    saveOnboardingState(storage, skipped);

    expect(isChecklistDismissed(skipped)).toBe(true);
    expect(loadOnboardingState(storage).skipped).toBe(true);

    const reset = resetOnboardingState(storage);
    expect(isChecklistDismissed(reset)).toBe(false);
    expect(storage.data.has(ONBOARDING_STATE_KEY)).toBe(false);
  });

  it("stays visible at two of three after a first Turn without a provider", () => {
    const state = mergeOnboardingSignals(emptyOnboardingState(), {
      workspace: true,
      "first-message": true,
    });
    expect(onboardingProgress(state)).toMatchObject({
      completed: 2,
      total: 3,
      complete: false,
    });
    expect(isChecklistDismissed(state)).toBe(false);
  });

  it("hides when every step is complete", () => {
    let state = emptyOnboardingState();
    for (const step of ONBOARDING_STEPS) state = completeOnboardingStep(state, step.id);
    expect(onboardingProgress(state)).toMatchObject({
      completed: 3,
      percent: 100,
      nextStep: null,
      complete: true,
    });
    expect(isChecklistDismissed(state)).toBe(true);
  });

  it("falls back to a fresh checklist for corrupt, unknown or old values", () => {
    for (const raw of [
      "{not json",
      "null",
      "[]",
      JSON.stringify({ version: 2, completed: ["workspace"] }),
      JSON.stringify({ version: 1, completed: ["nope", 7, "workspace", "workspace"] }),
    ]) {
      const state = parseOnboardingState(raw);
      expect(state.version).toBe(1);
      expect(state.skipped).toBe(false);
      expect(state.completed.every((id) => ONBOARDING_STEPS.some((s) => s.id === id))).toBe(true);
    }
    expect(parseOnboardingState(JSON.stringify({ version: 1, completed: ["workspace", "workspace"] })).completed)
      .toEqual(["workspace"]);
    expect(parseOnboardingState(null)).toEqual(emptyOnboardingState());
  });

  it("survives unavailable storage", () => {
    const broken: OnboardingStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadOnboardingState(broken)).toEqual(emptyOnboardingState());
    expect(() => saveOnboardingState(broken, emptyOnboardingState())).not.toThrow();
    expect(() => loadOnboardingState(null)).not.toThrow();
  });
});

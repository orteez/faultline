/**
 * Tutorial-as-First-Match v1: crisp, non-blocking contextual hints that advance as
 * the player performs each real gameplay action and persist completion in localStorage.
 */
import { UI } from "@faultline/art-tokens";
import type { KeyValueStore } from "../input/keybinds.ts";
import { TOP_STACK_ORDER, topStack } from "./top-stack.ts";

export type TutorialStepId = "select" | "move" | "build" | "train" | "terraform" | "power";

export interface TutorialStep {
  readonly id: TutorialStepId;
  readonly hint: string;
}

export const TUTORIAL_STORAGE_KEY = "faultline.tutorial.v1";

export const TUTORIAL_STEPS: readonly TutorialStep[] = [
  { id: "select", hint: "Drag a box or click units to select your squad." },
  { id: "move", hint: "Right-click ground to move, or Ctrl+Right-click to attack-move." },
  { id: "build", hint: "Press B, then 3, to build a Barracks." },
  { id: "train", hint: "When it's ready, press G then 1 to train." },
  { id: "terraform", hint: "Press R, then click ground to raise high ground." },
  { id: "power", hint: "When a power unlocks, press Z, then click." },
];

const VALID_STEP_IDS: ReadonlySet<string> = new Set(TUTORIAL_STEPS.map((step) => step.id));

export interface TutorialState {
  completed: TutorialStepId[];
  dismissed: boolean;
  enabled: boolean;
}

export interface TutorialGuideOptions {
  store?: KeyValueStore;
  enabled?: boolean;
  onDismiss?: () => void;
}

function defaultStorage(): KeyValueStore | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function createDefaultTutorialState(enabled = true): TutorialState {
  return { completed: [], dismissed: false, enabled };
}

export function loadTutorialState(store?: KeyValueStore): TutorialState {
  const target = store ?? defaultStorage();
  if (!target) return createDefaultTutorialState();
  try {
    const raw = target.getItem(TUTORIAL_STORAGE_KEY);
    if (!raw) return createDefaultTutorialState();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return createDefaultTutorialState();
    }
    const rec = parsed as Record<string, unknown>;
    const completed: TutorialStepId[] = [];
    const seen = new Set<string>();
    if (Array.isArray(rec.completed)) {
      for (const item of rec.completed) {
        if (typeof item === "string" && VALID_STEP_IDS.has(item) && !seen.has(item)) {
          seen.add(item);
          completed.push(item as TutorialStepId);
        }
      }
    }
    return {
      completed,
      dismissed: typeof rec.dismissed === "boolean" ? rec.dismissed : false,
      enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
    };
  } catch {
    return createDefaultTutorialState();
  }
}

export function saveTutorialState(state: TutorialState, store?: KeyValueStore): void {
  const target = store ?? defaultStorage();
  if (!target) return;
  try {
    target.setItem(TUTORIAL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or security errors.
  }
}

export function nextTutorialStep(state: TutorialState): TutorialStep | null {
  if (!state.enabled || state.dismissed) return null;
  const done = new Set<TutorialStepId>(state.completed);
  for (const step of TUTORIAL_STEPS) {
    if (!done.has(step.id)) return step;
  }
  return null;
}

export function completeTutorialStep(state: TutorialState, stepId: TutorialStepId): TutorialState {
  if (state.completed.includes(stepId)) return state;
  return {
    completed: [...state.completed, stepId],
    dismissed: state.dismissed,
    enabled: state.enabled,
  };
}

export class TutorialGuide {
  private readonly store?: KeyValueStore;
  private readonly onDismiss?: () => void;
  private readonly root: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly text: HTMLElement;
  private readonly dismissBtn: HTMLButtonElement;
  private state: TutorialState;

  constructor(options: TutorialGuideOptions = {}) {
    this.store = options.store;
    this.onDismiss = options.onDismiss;
    this.state = loadTutorialState(this.store);
    if (options.enabled !== undefined) {
      this.state = { ...this.state, enabled: options.enabled };
    }

    const root = document.createElement("div");
    root.id = "tutorial-banner";
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");
    Object.assign(root.style, {
      order: TOP_STACK_ORDER.tutorial,
      display: "none",
      alignItems: "center",
      gap: "10px",
      maxWidth: "min(640px, calc(100vw - 32px))",
      boxSizing: "border-box",
      padding: "6px 12px",
      borderRadius: "18px",
      background: "rgb(20 26 42 / 90%)",
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 8px 24px rgb(0 0 0 / 35%)",
      color: UI.text,
      font: "12.5px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
      pointerEvents: "none",
      backdropFilter: "blur(6px)",
    });

    const badge = document.createElement("span");
    Object.assign(badge.style, {
      flexShrink: "0",
      padding: "2px 7px",
      borderRadius: "999px",
      background: "rgb(255 176 32 / 18%)",
      border: `1px solid ${UI.accent}`,
      color: UI.accent,
      fontSize: "11px",
      fontWeight: "700",
      letterSpacing: "0.02em",
      fontVariantNumeric: "tabular-nums",
    });

    const text = document.createElement("span");
    Object.assign(text.style, {
      color: UI.text,
      fontWeight: "500",
      // A hint is the whole lesson: on a narrow screen it wraps rather than being cut off.
      minWidth: "0",
    });

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.setAttribute("aria-label", "Dismiss tutorial hints");
    Object.assign(dismissBtn.style, {
      flexShrink: "0",
      padding: "2px 9px",
      borderRadius: "999px",
      border: `1px solid ${UI.panelBorder}`,
      background: UI.panel,
      color: UI.textDim,
      font: "600 11px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
      cursor: "pointer",
      pointerEvents: "auto",
    });
    dismissBtn.addEventListener("click", () => {
      this.dismiss();
    });

    root.append(badge, text, dismissBtn);
    topStack().appendChild(root);

    this.root = root;
    this.badge = badge;
    this.text = text;
    this.dismissBtn = dismissBtn;
    this.render();
  }

  get currentStep(): TutorialStep | null {
    return nextTutorialStep(this.state);
  }

  getState(): TutorialState {
    return {
      completed: [...this.state.completed],
      dismissed: this.state.dismissed,
      enabled: this.state.enabled,
    };
  }

  complete(stepId: TutorialStepId): void {
    const next = completeTutorialStep(this.state, stepId);
    if (next === this.state) return;
    this.state = next;
    saveTutorialState(this.state, this.store);
    this.render();
  }

  dismiss(): void {
    if (this.state.dismissed) return;
    this.state = { ...this.state, dismissed: true };
    saveTutorialState(this.state, this.store);
    this.render();
    this.onDismiss?.();
  }

  setEnabled(enabled: boolean): void {
    this.state = { ...this.state, enabled };
    saveTutorialState(this.state, this.store);
    this.render();
  }

  reset(): void {
    this.state = { completed: [], dismissed: false, enabled: true };
    saveTutorialState(this.state, this.store);
    this.render();
  }

  private render(): void {
    const step = nextTutorialStep(this.state);
    if (!step) {
      this.root.style.display = "none";
      return;
    }
    const index = TUTORIAL_STEPS.findIndex((entry) => entry.id === step.id);
    this.badge.textContent = `${index + 1}/${TUTORIAL_STEPS.length}`;
    this.text.textContent = step.hint;
    this.dismissBtn.textContent = index === TUTORIAL_STEPS.length - 1 ? "Skip" : "Dismiss";
    this.root.style.display = "flex";
  }

  /** Gets the banner out of the way of the end screen. Nothing is saved. */
  hide(): void {
    this.root.style.visibility = "hidden";
  }

  dispose(): void {
    this.root.remove();
  }
}

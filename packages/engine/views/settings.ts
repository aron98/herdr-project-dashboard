/**
 * Effective settings (§12): built-in defaults < global config < project
 * settings. Only the values the read views need.
 */
import {
  CONFIG_DEFAULTS,
  type HumanReviewPolicy,
  type InboxKind,
  type Project,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";

export interface EffectiveSettings {
  maxRounds: number;
  humanReview: HumanReviewPolicy;
  dueWarning: string;
  maxAgents: number;
  maxReviewers: number;
}

export function effectiveSettings(store: Store, project: Project): EffectiveSettings {
  const global = store.global;
  return {
    maxRounds:
      project.review?.max_rounds ?? global?.review?.max_rounds ?? CONFIG_DEFAULTS.review.max_rounds,
    humanReview: project.review?.human ?? global?.review?.human ?? CONFIG_DEFAULTS.review.human,
    dueWarning: project.due_warning ?? global?.due_warning ?? CONFIG_DEFAULTS.due_warning,
    maxAgents: project.max_agents ?? global?.max_agents ?? CONFIG_DEFAULTS.max_agents,
    maxReviewers: project.max_reviewers ?? global?.max_reviewers ?? CONFIG_DEFAULTS.max_reviewers,
  };
}

/** `[inbox.weights]` from the global config (§11). */
export function inboxWeightSettings(
  store: Store,
): Partial<Record<InboxKind, number | undefined>> | undefined {
  return store.global?.inbox?.weights;
}

import type { WebhookEvent } from "../github/events.ts";
import type { Revision } from "../policy/decide_approval.ts";

export const isHistoryEvent = (event: WebhookEvent): event is HistoryEvent =>
  IS_KEPT_IN_HISTORY[event.name];

/* Helpers */

const IS_KEPT_IN_HISTORY = {
  pull_request: true,
  pull_request_review: true,
  merge_group: false,
  check_suite: false,
  status: false,
} as const satisfies Record<WebhookEvent["name"], boolean>;

/* Types */

export interface History {
  readonly events: ReadonlyArray<HistoryEvent>;
  readonly authors: ReadonlyArray<string>;
  readonly approvals: ReadonlyArray<GivenApproval>;
}

export type HistoryEvent = Extract<WebhookEvent, { readonly name: HistoryEventName }>;

type HistoryEventName = {
  [Name in keyof typeof IS_KEPT_IN_HISTORY]: (typeof IS_KEPT_IN_HISTORY)[Name] extends true
    ? Name
    : never;
}[keyof typeof IS_KEPT_IN_HISTORY];

export interface GivenApproval {
  readonly id: number;
  readonly revision: Revision;
  readonly rules: ReadonlyArray<string>;
}

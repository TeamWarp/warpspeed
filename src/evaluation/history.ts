import type { WebhookEvent } from "../github/events.ts";
import type { Review, Revision } from "../policy/decide_approval.ts";
import type { ReviewReport } from "../workflow/report.ts";

export const isHistoryEvent = (event: WebhookEvent): event is HistoryEvent =>
  IS_KEPT_IN_HISTORY[event.name];

/* Helpers */

const IS_KEPT_IN_HISTORY = {
  pull_request: true,
  pull_request_review: true,
  pull_request_review_comment: false,
  issue_comment: false,
  merge_group: false,
  check_suite: false,
  status: false,
} as const satisfies Record<WebhookEvent["name"], boolean>;

/* Types */

export interface History {
  readonly events: ReadonlyArray<HistoryEvent>;
  readonly authors: ReadonlyArray<string>;
  readonly approvals: ReadonlyArray<GivenApproval>;
  readonly withdrawnApprovals: ReadonlyArray<number>;
  readonly reviews: ReadonlyArray<Review>;
  readonly reportedReviews: ReadonlyArray<ReportedReview>;
  readonly hasOpenAppTag: boolean;
}

export type HistoryEvent = Extract<WebhookEvent, { readonly name: HistoryEventName }>;

type HistoryEventName = {
  [Name in keyof typeof IS_KEPT_IN_HISTORY]: (typeof IS_KEPT_IN_HISTORY)[Name] extends true
    ? Name
    : never;
}[keyof typeof IS_KEPT_IN_HISTORY];

export interface ReportedReview extends Review {
  readonly repository: string;
  readonly report: ReviewReport;
  readonly finishedAt: number;
  readonly findingComments: ReadonlyArray<FindingComment>;
}

export interface FindingComment {
  readonly findingIndex: number;
  readonly url: string;
}

export interface GivenApproval {
  readonly id: number;
  readonly revision: Revision;
  readonly rules: ReadonlyArray<string>;
  readonly skippedReview?: boolean;
}

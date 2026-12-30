import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import type { Withdrawal } from "../../evaluation/evaluate_pull_request.ts";
import {
  type FindingComment,
  type GivenApproval,
  type HistoryEvent,
  isHistoryEvent,
  type ReportedReview,
} from "../../evaluation/history.ts";
import type { PublishedCheck } from "../../github/client.ts";
import type { AppTag, WebhookEvent } from "../../github/events.ts";
import type { Approval, Decision, Facts, Review } from "../../policy/decide_approval.ts";
import type { ReviewOutcome, ReviewRequest } from "../../workflow/index.ts";
import type { ReviewReport } from "../../workflow/report.ts";

/** The mock reviewer's results are still saved under `review` and `past-review:`. Never read those. */
const LATEST_REVIEW = "latest-review";
const EARLIER_REVIEW = "earlier-review:";
const FINDING_COMMENTS = "finding-comments:";
const WITHDRAWN_APPROVAL = "withdrawn-approval:";

export const makeStore = Effect.gen(function* () {
  const { storage } = yield* Cloudflare.DurableObjectState;

  const recordEvent = (event: HistoryEvent) => storage.put(`event:${event.delivery}`, event);

  const readHistory = Effect.gen(function* () {
    const saved = yield* Effect.all(
      {
        events: storage.list<WebhookEvent>({ prefix: "event:" }),
        authors: storage.get<ReadonlyArray<string>>("authors"),
        approvals: storage.list<GivenApproval>({ prefix: "approval:" }),
        withdrawnApprovals: storage.list<number>({ prefix: WITHDRAWN_APPROVAL }),
        earlierReviews: storage.list<SavedReview>({ prefix: EARLIER_REVIEW }),
        latestReview: findReview,
        findingComments: storage.list<ReadonlyArray<FindingComment>>({ prefix: FINDING_COMMENTS }),
      },
      { concurrency: "unbounded" },
    );
    const { events, authors, approvals, withdrawnApprovals } = saved;
    const { earlierReviews, latestReview, findingComments } = saved;
    const savedReviews = [...earlierReviews.values(), ...Array.fromNullishOr(latestReview)];

    return {
      events: Array.filter(Array.fromIterable(events.values()), isHistoryEvent),
      authors: authors ?? [],
      approvals: Array.fromIterable(approvals.values()),
      withdrawnApprovals: Array.fromIterable(withdrawnApprovals.values()),
      reviews: Array.getSomes(Array.map(savedReviews, toFinishedReview)),
      reportedReviews: Array.getSomes(
        Array.map(savedReviews, (review) =>
          toReportedReview(
            review,
            findingComments.get(`${FINDING_COMMENTS}${review.request.reviewId}`),
          ),
        ),
      ),
      hasOpenAppTag: yield* hasOpenAppTag,
    };
  });

  const recordDecision = Effect.fnUntraced(function* (facts: Facts, decision: Decision) {
    const current = Array.filter(facts.approvals, ({ revision }) =>
      Equal.equals(revision, facts.revision),
    );

    const saveAuthors = storage.put("authors", facts.authors);
    const saveApprovals = Array.map(current, (approval) =>
      recordApproval(approval, facts, decision),
    );

    yield* Effect.all([saveAuthors, ...saveApprovals], { concurrency: "unbounded", discard: true });
  });

  const recordApproval = (
    approval: Pick<Approval, "id" | "isOurs" | "skippedReview">,
    { revision }: Facts,
    { requirements, skipsReview }: Decision,
  ) => {
    const { id } = approval;
    const rules = Array.map(requirements, ({ rule }) => rule);
    const skippedReview = approval.isOurs && (approval.skippedReview ?? skipsReview);

    return storage.put<GivenApproval>(`approval:${id}`, { id, revision, rules, skippedReview });
  };

  const recordWithdrawal = ({ approvals }: Withdrawal) =>
    Effect.forEach(
      approvals,
      ({ fullDatabaseId: id }) => storage.put(`${WITHDRAWN_APPROVAL}${id}`, id),
      { concurrency: "unbounded", discard: true },
    );

  const findCheck = (commit: string) => storage.get<PublishedCheck>(`check:${commit}`);

  const recordCheck = (commit: string, published: PublishedCheck) =>
    storage.put(`check:${commit}`, published);

  const findStatusComment = storage.get<StatusComment>("status-comment");

  const recordStatusComment = (comment: StatusComment) => storage.put("status-comment", comment);

  const findReview = storage.get<SavedReview>(LATEST_REVIEW);

  const recordReview = (review: SavedReview) => storage.put(LATEST_REVIEW, review);

  const archiveReview = (review: SavedReview) =>
    storage.put(`${EARLIER_REVIEW}${review.request.reviewId}`, review);

  const deleteReview = storage.delete(LATEST_REVIEW);

  const recordFindingComments = (reviewId: string, comments: ReadonlyArray<FindingComment>) =>
    storage.put(`${FINDING_COMMENTS}${reviewId}`, comments);

  const recordAppTag = (appTag: SavedAppTag) => storage.put(`app-tag:${appTag.commentId}`, appTag);

  const recordAppTagUnlessSeen = Effect.fnUntraced(function* (appTag: AppTag) {
    const seen = yield* storage.get<SavedAppTag>(`app-tag:${appTag.commentId}`);
    if (!seen) yield* recordAppTag({ ...appTag, status: "new" });
  });

  const findUnansweredAppTags = Effect.map(
    storage.list<SavedAppTag>({ prefix: "app-tag:" }),
    (appTags) => Array.filter(appTags.values(), ({ status }) => status !== "closed"),
  );

  const findOpenAppTags = Effect.map(
    findUnansweredAppTags,
    Array.filter(({ status }) => status === "open"),
  );

  const hasOpenAppTag = Effect.map(findOpenAppTags, Array.isReadonlyArrayNonEmpty);

  const closeOpenAppTags = Effect.flatMap(
    findOpenAppTags,
    Effect.forEach((appTag) => recordAppTag({ ...appTag, status: "closed" }), { discard: true }),
  );

  return {
    transaction: storage.transaction,
    recordEvent,
    readHistory,
    recordDecision,
    recordApproval,
    recordWithdrawal,
    findCheck,
    recordCheck,
    findStatusComment,
    recordStatusComment,
    findReview,
    recordReview,
    archiveReview,
    deleteReview,
    recordFindingComments,
    recordAppTag,
    recordAppTagUnlessSeen,
    findUnansweredAppTags,
    hasOpenAppTag,
    closeOpenAppTags,
  };
});

/* Helpers */

const toFinishedReview = ({ request, outcome }: SavedReview): Option.Option<Review> =>
  outcome === null ? Option.none() : Option.some({ revision: request.revision, outcome });

const toReportedReview = (
  saved: SavedReview,
  findingComments: ReadonlyArray<FindingComment> = [],
): Option.Option<ReportedReview> => {
  if (saved.outcome === null || saved.report === null) return Option.none();

  const { request, outcome, report, finishedAt } = saved;
  const { repository, revision } = request;
  return Option.some({ repository, revision, outcome, report, finishedAt, findingComments });
};

/* Types */

interface StatusComment {
  readonly body: string;
  readonly commentId: string | undefined;
}

type SavedReview = RunningReview | FinishedReview;

interface RunningReview {
  readonly request: ReviewRequest;
  readonly outcome: null;
}

interface FinishedReview {
  readonly request: ReviewRequest;
  readonly outcome: ReviewOutcome;
  readonly report: ReviewReport | null;
  readonly finishedAt: number;
}

export interface SavedAppTag extends AppTag {
  readonly status: "new" | "open" | "closed";
}

/* Logistics */
export class Store extends Context.Service<Store, Effect.Success<typeof makeStore>>()(
  "warpspeed/durable_objects/pull_request/Store",
) {}

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { type GivenApproval, type HistoryEvent, isHistoryEvent } from "../../evaluation/history.ts";
import type { PublishedCheck } from "../../github/client.ts";
import type { AppTag, WebhookEvent } from "../../github/events.ts";
import type { Decision, Facts, Review } from "../../policy/decide_approval.ts";
import type { ReviewOutcome, ReviewRequest } from "../../workflows/review/index.ts";

export const makeStore = Effect.gen(function* () {
  const { storage } = yield* Cloudflare.DurableObjectState;

  const recordEvent = (event: HistoryEvent) => storage.put(`event:${event.delivery}`, event);

  const readHistory = Effect.gen(function* () {
    const { events, authors, approvals, pastReviews, latestReview } = yield* Effect.all(
      {
        events: storage.list<WebhookEvent>({ prefix: "event:" }),
        authors: storage.get<ReadonlyArray<string>>("authors"),
        approvals: storage.list<GivenApproval>({ prefix: "approval:" }),
        pastReviews: storage.list<SavedReview>({ prefix: "past-review:" }),
        latestReview: findReview,
      },
      { concurrency: "unbounded" },
    );
    const savedReviews = [...pastReviews.values(), ...Array.fromNullishOr(latestReview)];

    return {
      events: Array.filter(Array.fromIterable(events.values()), isHistoryEvent),
      authors: authors ?? [],
      approvals: Array.fromIterable(approvals.values()),
      reviews: Array.getSomes(Array.map(savedReviews, toFinishedReview)),
      hasOpenAppTag: yield* hasOpenAppTag,
    };
  });

  const recordDecision = Effect.fnUntraced(function* (facts: Facts, decision: Decision) {
    const rules = Array.map(decision.requirements, ({ rule }) => rule);
    const current = Array.filter(facts.approvals, ({ revision }) =>
      Equal.equals(revision, facts.revision),
    );

    const saveAuthors = storage.put("authors", facts.authors);
    const saveApprovals = Array.map(current, ({ id, revision }) =>
      storage.put<GivenApproval>(`approval:${id}`, { id, revision, rules }),
    );

    yield* Effect.all([saveAuthors, ...saveApprovals], { concurrency: "unbounded", discard: true });
  });

  const findCheck = (commit: string) => storage.get<PublishedCheck>(`check:${commit}`);

  const recordCheck = (commit: string, published: PublishedCheck) =>
    storage.put(`check:${commit}`, published);

  const findStatusComment = storage.get<StatusComment>("status-comment");

  const recordStatusComment = (comment: StatusComment) => storage.put("status-comment", comment);

  const findReview = storage.get<SavedReview>("review");

  const recordReview = (review: SavedReview) => storage.put("review", review);

  const archiveReview = (review: SavedReview) =>
    storage.put(`past-review:${review.request.reviewId}`, review);

  const deleteReview = storage.delete("review");

  const recordAppTag = (appTag: SavedAppTag) =>
    storage.put(`app-tag:${appTag.commentId}`, appTag);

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
    findCheck,
    recordCheck,
    findStatusComment,
    recordStatusComment,
    findReview,
    recordReview,
    archiveReview,
    deleteReview,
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

/* Types */

interface StatusComment {
  readonly body: string;
  readonly commentId: string | undefined;
}

interface SavedReview {
  readonly request: ReviewRequest;
  readonly outcome: ReviewOutcome | null;
}

export interface SavedAppTag extends AppTag {
  readonly status: "new" | "open" | "closed";
}

/* Logistics */
export class Store extends Context.Service<Store, Effect.Success<typeof makeStore>>()(
  "warpspeed/durable_objects/pull_request/Store",
) {}

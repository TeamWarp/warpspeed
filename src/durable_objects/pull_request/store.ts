import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { type GivenApproval, type HistoryEvent, isHistoryEvent } from "../../evaluation/history.ts";
import type { PublishedCheck } from "../../github/client.ts";
import type { WebhookEvent } from "../../github/events.ts";
import type { Decision, Facts, Review } from "../../policy/decide_approval.ts";
import type { ReviewOutcome, ReviewRequest } from "../../workflows/review/index.ts";

export const makeStore = Effect.gen(function* () {
  const { storage } = yield* Cloudflare.DurableObjectState;

  const recordEvent = (event: HistoryEvent) => storage.put(`event:${event.delivery}`, event);

  const readHistory = Effect.gen(function* () {
    const { events, authors, approvals, review } = yield* Effect.all(
      {
        events: storage.list<WebhookEvent>({ prefix: "event:" }),
        authors: storage.get<ReadonlyArray<string>>("authors"),
        approvals: storage.list<GivenApproval>({ prefix: "approval:" }),
        review: findReview,
      },
      { concurrency: "unbounded" },
    );

    return {
      events: Array.filter(Array.fromIterable(events.values()), isHistoryEvent),
      authors: authors ?? [],
      approvals: Array.fromIterable(approvals.values()),
      review: Option.flatMap(Option.fromNullishOr(review), toFinishedReview),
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

  const findReview = storage.get<SavedReview>("review");

  const recordReview = (review: SavedReview) => storage.put("review", review);

  const deleteReview = storage.delete("review");

  return {
    transaction: storage.transaction,
    recordEvent,
    readHistory,
    recordDecision,
    findCheck,
    recordCheck,
    findReview,
    recordReview,
    deleteReview,
  };
});

/* Helpers */

const toFinishedReview = ({ request, outcome }: SavedReview): Option.Option<Review> =>
  outcome === null ? Option.none() : Option.some({ revision: request.revision, outcome });

/* Types */

interface SavedReview {
  readonly request: ReviewRequest;
  readonly outcome: ReviewOutcome | null;
}

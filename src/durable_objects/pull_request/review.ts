import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { WorkflowEngine } from "effect/workflow";
import type { Evaluation } from "../../evaluation/evaluate_pull_request.ts";
import { type ReviewRequest, ReviewWorkflow, toReviewAttributes } from "../../workflow/index.ts";
import { type ReviewReport, toReviewOutcome } from "../../workflow/report.ts";
import { Reviewer } from "../../workflow/reviewer.ts";
import type { JobScheduling, Target } from "./jobs.ts";
import { Store } from "./store.ts";

export const startReviewIfReady = Effect.fnUntraced(function* (
  { queuedCommit, ...pullRequest }: Target,
  outcome: Evaluation["outcome"],
  scheduleDeadline: (request: ReviewRequest) => JobScheduling,
) {
  if (queuedCommit || Option.isNone(outcome) || !outcome.value.isReadyForReview) return;

  const { revision } = outcome.value.facts;
  const request = yield* claimReview({ ...pullRequest, revision }, scheduleDeadline);
  yield* ReviewWorkflow.execute(request, { discard: true });
});

export const cancelReviewUnlessAllowed = Effect.fnUntraced(function* (
  { queuedCommit }: Target,
  outcome: Evaluation["outcome"],
) {
  const store = yield* Store;
  const request = yield* store.transaction(
    Effect.gen(function* () {
      const saved = yield* store.findReview;
      if (queuedCommit || saved?.outcome !== null || isReviewStillAllowed(saved.request, outcome)) {
        return null;
      }

      yield* store.deleteReview;
      return saved.request;
    }),
  );
  if (!request) return;

  yield* Effect.log("Review cancelled").pipe(Effect.annotateLogs(toReviewAttributes(request)));
  yield* stopReview(request);
});

export const finishReviewUnlessStale = Effect.fnUntraced(function* (
  request: ReviewRequest,
  report: ReviewReport | null,
  scheduleUpdate: JobScheduling,
) {
  const store = yield* Store;

  return yield* store.transaction(
    Effect.gen(function* () {
      const saved = yield* store.findReview;
      const isStale = saved?.request.reviewId !== request.reviewId || saved.outcome !== null;
      if (isStale) return false;

      yield* store.recordReview({
        request,
        outcome: toReviewOutcome(report),
        report,
        finishedAt: yield* Clock.currentTimeMillis,
      });
      yield* store.closeOpenAppTags;
      yield* scheduleUpdate;
      return true;
    }),
  );
});

export const giveUpOnReviewIfUnfinished = Effect.fnUntraced(function* (
  request: ReviewRequest,
  scheduleUpdate: JobScheduling,
) {
  const wasUnfinished = yield* finishReviewUnlessStale(request, null, scheduleUpdate);
  if (!wasUnfinished) return;

  yield* Effect.logWarning("Review never reported back").pipe(
    Effect.annotateLogs(toReviewAttributes(request)),
  );
  yield* stopReview(request);
});

/* Helpers */

const claimReview = Effect.fnUntraced(function* (
  unclaimed: Omit<ReviewRequest, "reviewId">,
  scheduleDeadline: (request: ReviewRequest) => JobScheduling,
) {
  const store = yield* Store;
  const saved = yield* store.findReview;
  const isSameRevision = saved && Equal.equals(saved.request.revision, unclaimed.revision);
  const isAskedForAgain = saved?.outcome !== null && (yield* store.hasOpenAppTag);
  if (isSameRevision && !isAskedForAgain) return saved.request;

  const random = yield* SecureRandom.SecureRandom;
  const request = { ...unclaimed, reviewId: yield* random.uuidV4() };
  yield* store.transaction(
    Effect.gen(function* () {
      if (saved) yield* store.archiveReview(saved);
      yield* store.recordReview({ request, outcome: null });
      yield* scheduleDeadline(request);
    }),
  );

  return request;
});

const stopReview = Effect.fnUntraced(function* (request: ReviewRequest) {
  const reviewer = yield* Reviewer;

  yield* terminateWorkflow(request).pipe(
    Effect.ignoreCause({ log: "Warn", message: "Couldn't stop a review" }),
  );
  yield* reviewer
    .destroyContainer(request)
    .pipe(Effect.ignoreCause({ log: "Warn", message: "Couldn't destroy a review's container" }));
});

/** A plain interrupt only reaches a run that's waiting for a signal or a timer. */
const terminateWorkflow = Effect.fnUntraced(function* (request: ReviewRequest) {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const executionId = yield* ReviewWorkflow.executionId(request);
  yield* engine.interruptUnsafe(ReviewWorkflow, executionId);
});

const isReviewStillAllowed = ({ revision }: ReviewRequest, outcome: Evaluation["outcome"]) =>
  Option.exists(
    outcome,
    ({ isReviewAllowed, facts }) => isReviewAllowed && Equal.equals(facts.revision, revision),
  );

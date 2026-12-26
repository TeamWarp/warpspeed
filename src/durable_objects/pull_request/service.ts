import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { WorkflowEngine } from "effect/workflow";
import { type Evaluation, evaluatePullRequest } from "../../evaluation/evaluate_pull_request.ts";
import { isHistoryEvent } from "../../evaluation/history.ts";
import { GitHubApp } from "../../github/app.ts";
import { type Check, GitHub, type RepositoryAccess } from "../../github/client.ts";
import { findAppTag, type WebhookEvent } from "../../github/events.ts";
import { Teams } from "../../policy/teams.ts";
import {
  type ReviewOutcome,
  type ReviewRequest,
  ReviewWorkflow,
} from "../../workflows/review/index.ts";
import { checkAppTags } from "./app_tags.ts";
import { makeStore, Store } from "./store.ts";

interface Target extends RepositoryAccess {
  readonly repositoryId: number;
  readonly pullRequestNumber: number;
  readonly queuedCommit: string | null;
}

const REVIEW_DEADLINE = Duration.minutes(30);

export const makePullRequest = Effect.gen(function* () {
  const store = yield* Store;
  const services = yield* Effect.context<
    | Store
    | GitHubApp
    | HttpClient.HttpClient
    | SecureRandom.SecureRandom
    | WorkflowEngine.WorkflowEngine
  >();

  return Effect.gen(function* () {
    
    /* Public */

    const receiveEvent = Effect.fn("PullRequest.receiveEvent")(function* (
      pullRequestNumber: number,
      event: WebhookEvent,
    ) {
      yield* store.transaction(
        Effect.gen(function* () {
          const { installation, repository } = event.payload;
          const appTag = findAppTag(event);

          if (isHistoryEvent(event)) yield* store.recordEvent(event);
          if (appTag) yield* store.recordAppTagUnlessSeen(appTag);

          // A scheduled job is retried if GitHub is down, and doesn't keep the webhook waiting.
          // The same ID replaces the pending job, so a burst of events becomes one evaluation.
          yield* scheduleEvaluation(
            {
              installationId: installation.id,
              repositoryId: repository.id,
              repository: repository.full_name,
              pullRequestNumber,
              queuedCommit: findQueuedCommit(event),
            },
            Duration.seconds(2),
          );
        }),
      );
    }, Effect.orDie);

    const receiveReview = Effect.fn("PullRequest.receiveReview")(function* (
      request: ReviewRequest,
      outcome: ReviewOutcome,
    ) {
      const isAccepted = yield* saveReviewOutcomeUnlessStale(request, outcome);

      const attributes = { ...toReviewAttributes(request), "warpspeed.review_outcome": outcome };
      yield* Effect.annotateCurrentSpan(attributes);
      yield* Effect.log(isAccepted ? "Review finished" : "Review ignored").pipe(
        Effect.annotateLogs(attributes),
      );
    }, Effect.orDie);

    /* Private */

    const evaluationJob: Alchemy.Callback<Target> = yield* Alchemy.makeCallback(
      "evaluate",
      (target: Target) =>
        evaluateAndPublishCheck(target).pipe(
          Effect.tap((outcome) => cancelReviewIfNotNeeded(target, outcome)),
          Effect.tap((outcome) => startReviewIfReady(target, outcome)),
          // Last, so that a tag we can't check never holds up an approval.
          Effect.flatMap(checkAppTags),
          Effect.repeat({ while: ({ hasOpenedAppTag }) => hasOpenedAppTag }),
          Effect.annotateLogs({
            "github.repository": target.repository,
            "github.pull_request": target.pullRequestNumber,
          }),
          Effect.provide(Teams.layer.pipe(Layer.provideMerge(GitHub.layer(target)))),
          Effect.provideContext(services),
          Effect.catchTag("GitHubRateLimitError", ({ wait }) => waitOutRateLimit(target, wait)),
          Effect.withErrorReporting,
          Effect.orDie,
        ),
    );

    const reviewDeadlineJob = yield* Alchemy.makeCallback(
      "review-deadline",
      (request: ReviewRequest) =>
        giveUpOnReviewIfUnfinished(request).pipe(
          Effect.provideContext(services),
          Effect.withErrorReporting,
          Effect.orDie,
        ),
    );

    /** Keeps a later time that's already set, because GitHub refuses everything until then. */
    const scheduleEvaluation = Effect.fnUntraced(function* (
      target: Target,
      delay: Duration.Duration,
    ) {
      const jobId = target.queuedCommit ?? "head";
      const pending = yield* evaluationJob.getStatus(jobId);
      const earliest = DateTime.toEpochMillis(DateTime.addDuration(yield* DateTime.now, delay));

      yield* evaluationJob.schedule(jobId, {
        at: Math.max(earliest, pending?.scheduledAt ?? 0),
        payload: target,
      });
    });

    const waitOutRateLimit = Effect.fnUntraced(function* (target: Target, wait: Duration.Duration) {
      yield* scheduleEvaluation(target, wait);
      yield* Effect.logWarning("GitHub's rate limit is holding up an evaluation").pipe(
        Effect.annotateLogs({
          "github.repository": target.repository,
          "github.pull_request": target.pullRequestNumber,
          "warpspeed.wait_seconds": Duration.toSeconds(wait),
        }),
      );
    });

    const evaluateAndPublishCheck = Effect.fn("PullRequest.evaluateAndPublishCheck")(function* ({
      repository,
      pullRequestNumber,
      queuedCommit,
    }: Target) {
      const evaluation = yield* store.readHistory.pipe(
        Effect.flatMap((history) => evaluatePullRequest(pullRequestNumber, history)),
        Effect.retry({ while: ({ _tag }) => _tag === "PullRequestMoved", times: 3 }),
      );
      if (Option.isNone(evaluation)) return Option.none();

      const { head, outcome } = evaluation.value;
      const commit = queuedCommit ?? head;
      const check = queuedCommit ? refuseIfPending(evaluation.value.check) : evaluation.value.check;
      if (Option.isSome(outcome)) {
        yield* store.recordDecision(outcome.value.facts, outcome.value.decision);
      }
      yield* publishCheckIfChanged(commit, check);

      const attributes = {
        "github.repository": repository,
        "github.pull_request": pullRequestNumber,
        "github.commit": commit,
        "warpspeed.state": check.state,
        "warpspeed.title": check.title,
      };
      yield* Effect.annotateCurrentSpan(attributes);
      yield* Effect.log("Pull request evaluated").pipe(Effect.annotateLogs(attributes));

      return outcome;
    });

    const publishCheckIfChanged = Effect.fnUntraced(function* (commit: string, check: Check) {
      const previous = yield* store.findCheck(commit);
      if (previous && Equal.equals(previous.check, check)) return;

      const github = yield* GitHub;
      const published = yield* github.publishCheck(commit, check, previous);
      yield* store.recordCheck(commit, published);
    });

    const cancelReviewIfNotNeeded = Effect.fnUntraced(function* (
      { queuedCommit }: Target,
      outcome: Evaluation["outcome"],
    ) {
      const request = yield* store.transaction(
        Effect.gen(function* () {
          const saved = yield* store.findReview;
          if (queuedCommit || saved?.outcome !== null || isReviewNeeded(saved.request, outcome)) {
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

    const giveUpOnReviewIfUnfinished = Effect.fnUntraced(function* (request: ReviewRequest) {
      const wasUnfinished = yield* saveReviewOutcomeUnlessStale(request, "errored");
      if (!wasUnfinished) return;

      yield* Effect.logWarning("Review never reported back").pipe(
        Effect.annotateLogs(toReviewAttributes(request)),
      );
      yield* stopReview(request);
    });

    const saveReviewOutcomeUnlessStale = Effect.fnUntraced(function* (
      request: ReviewRequest,
      outcome: ReviewOutcome,
    ) {
      const { reviewId, revision, ...pullRequest } = request;

      return yield* store.transaction(
        Effect.gen(function* () {
          const saved = yield* store.findReview;
          const isStale = saved?.request.reviewId !== reviewId || saved.outcome !== null;
          if (isStale) return false;

          yield* store.recordReview({ request, outcome });
          yield* store.closeOpenAppTags;
          yield* scheduleEvaluation({ ...pullRequest, queuedCommit: null }, Duration.zero);
          return true;
        }),
      );
    });

    /** A plain interrupt only reaches a run that's waiting for a signal or a timer. */
    const stopReview = Effect.fnUntraced(function* (request: ReviewRequest) {
      const engine = yield* WorkflowEngine.WorkflowEngine;
      const executionId = yield* ReviewWorkflow.executionId(request);
      yield* engine
        .interruptUnsafe(ReviewWorkflow, executionId)
        .pipe(Effect.ignoreCause({ log: "Warn", message: "Couldn't stop a review" }));
    });

    const startReviewIfReady = Effect.fnUntraced(function* (
      { queuedCommit, ...pullRequest }: Target,
      outcome: Evaluation["outcome"],
    ) {
      if (queuedCommit || Option.isNone(outcome) || !outcome.value.isReadyForReview) return;

      const { revision } = outcome.value.facts;
      const request = yield* claimReview({ ...pullRequest, revision });
      yield* ReviewWorkflow.execute(request, { discard: true });
    });

    const claimReview = Effect.fnUntraced(function* (unclaimed: Omit<ReviewRequest, "reviewId">) {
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
          yield* reviewDeadlineJob.schedule("review", { after: REVIEW_DEADLINE, payload: request });
        }),
      );

      return request;
    });

    return { receiveEvent, receiveReview };
  });
}).pipe(Effect.provideServiceEffect(Store, makeStore));

/* Helpers */

const findQueuedCommit = (event: WebhookEvent): string | null =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("name")({
      merge_group: ({ payload }) => payload.merge_group.head_sha,
      pull_request: () => null,
      pull_request_review: () => null,
      pull_request_review_comment: () => null,
      issue_comment: () => null,
      check_suite: () => null,
      status: () => null,
    }),
  );

/** The merge queue holds everyone up until a pending check finishes. */
const refuseIfPending = (check: Check): Check =>
  check.state === "pending" ? { ...check, state: "action_required" } : check;

const isReviewNeeded = ({ revision }: ReviewRequest, outcome: Evaluation["outcome"]) =>
  Option.exists(
    outcome,
    ({ needsReview, facts }) => needsReview && Equal.equals(facts.revision, revision),
  );

const toReviewAttributes = (request: ReviewRequest) => ({
  "github.repository": request.repository,
  "github.pull_request": request.pullRequestNumber,
  "github.commit": request.revision.head,
  "warpspeed.review_id": request.reviewId,
});

export const pullRequestObjectName = (repositoryId: number, pullRequestNumber: number) =>
  `${repositoryId}/${pullRequestNumber}`;

/* Logistics */

type Methods = Effect.Success<Effect.Success<typeof makePullRequest>>;
export class PullRequest extends Cloudflare.DurableObject<PullRequest, Methods>()("PullRequest") {}
export const PullRequestLive = PullRequest.make(
  makePullRequest.pipe(
    Effect.map(Effect.provide(Cloudflare.DurableObjectCallbacks)),
    Effect.provide(Layer.orDie(GitHubApp.layer)),
  ),
);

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
import type { WebhookEvent } from "../../github/events.ts";
import { Teams } from "../../policy/teams.ts";
import {
  type ReviewOutcome,
  type ReviewRequest,
  ReviewWorkflow,
} from "../../workflows/review/index.ts";
import { makeStore } from "./store.ts";

interface Target extends RepositoryAccess {
  readonly repositoryId: number;
  readonly pullRequestNumber: number;
  readonly queuedCommit: string | null;
}

export const makePullRequest = Effect.gen(function* () {
  const store = yield* makeStore;
  const externalServices = yield* Effect.context<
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

          if (isHistoryEvent(event)) yield* store.recordEvent(event);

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
      { reviewId, repository, pullRequestNumber, revision }: ReviewRequest,
      outcome: ReviewOutcome,
    ) {
      const attributes = {
        "github.repository": repository,
        "github.pull_request": pullRequestNumber,
        "github.commit": revision.head,
        "warpspeed.review_id": reviewId,
        "warpspeed.review_outcome": outcome,
      };
      yield* Effect.annotateCurrentSpan(attributes);
      yield* Effect.log("Review finished").pipe(Effect.annotateLogs(attributes));
    });

    /* Private */

    const evaluationJob: Alchemy.Callback<Target> = yield* Alchemy.makeCallback(
      "evaluate",
      (target: Target) =>
        evaluateAndPublishCheck(target).pipe(
          Effect.flatMap((outcome) => startReviewIfReady(target, outcome)),
          Effect.provide(Teams.layer.pipe(Layer.provideMerge(GitHub.layer(target)))),
          Effect.provideContext(externalServices),
          Effect.catchTag("GitHubRateLimitError", ({ wait }) => waitOutRateLimit(target, wait)),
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

    const startReviewIfReady = Effect.fnUntraced(function* (
      { repositoryId, repository, pullRequestNumber }: Target,
      outcome: Evaluation["outcome"],
    ) {
      if (Option.isNone(outcome) || !outcome.value.isReadyForReview) return;

      const { revision } = outcome.value.facts;
      const request = yield* claimReview({ repositoryId, repository, pullRequestNumber, revision });
      yield* ReviewWorkflow.execute(request, { discard: true });
    });

    const claimReview = Effect.fnUntraced(function* (unclaimed: Omit<ReviewRequest, "reviewId">) {
      const saved = yield* store.findReview;
      if (saved && Equal.equals(saved.request.revision, unclaimed.revision)) return saved.request;

      const random = yield* SecureRandom.SecureRandom;
      const request = { ...unclaimed, reviewId: yield* random.uuidV4() };
      yield* store.recordReview({ request, outcome: null });

      return request;
    });

    return { receiveEvent, receiveReview };
  });
});

/* Helpers */

const findQueuedCommit = (event: WebhookEvent): string | null =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("name")({
      merge_group: ({ payload }) => payload.merge_group.head_sha,
      pull_request: () => null,
      pull_request_review: () => null,
      check_suite: () => null,
      status: () => null,
    }),
  );

/** The merge queue holds everyone up until a pending check finishes. */
const refuseIfPending = (check: Check): Check =>
  check.state === "pending" ? { ...check, state: "action_required" } : check;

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

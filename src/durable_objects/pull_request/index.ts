import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type { WorkflowEngine } from "effect/workflow";
import { evaluatePullRequest } from "../../evaluation/evaluate_pull_request.ts";
import { isHistoryEvent } from "../../evaluation/history.ts";
import { AppSlug, GitHubApp } from "../../github/app.ts";
import { GitHub } from "../../github/client.ts";
import { findAppTag, type WebhookEvent } from "../../github/events.ts";
import { Teams } from "../../policy/teams.ts";
import { type ReviewRequest, toReviewAttributes } from "../../workflow/index.ts";
import { type ReviewReport, toReviewOutcome } from "../../workflow/report.ts";
import type { Reviewer } from "../../workflow/reviewer.ts";
import { checkAppTags } from "./app_tags.ts";
import { reconcileApproval } from "./approval.ts";
import { publishCheckIfChanged, toCommitCheck } from "./check.ts";
import {
  publishFindingComments,
  publishStatusComment,
  queueStatusCommentIfChanged,
} from "./comment.ts";
import { makeGitHubJob, type ScheduleGitHubJob, type Target } from "./jobs.ts";
import {
  cancelReviewUnlessAllowed,
  finishReviewUnlessStale,
  giveUpOnReviewIfUnfinished,
  startReviewIfReady,
} from "./review.ts";
import { makeStore, Store } from "./store.ts";

const REVIEW_DEADLINE = Duration.minutes(40);

export const makePullRequest = Effect.gen(function* () {
  const store = yield* Store;
  const services = yield* Effect.context<
    | Store
    | AppSlug
    | GitHubApp
    | HttpClient.HttpClient
    | SecureRandom.SecureRandom
    | Reviewer
    | WorkflowEngine.WorkflowEngine
  >();

  return Effect.gen(function* () {
    /* Public */

    const receiveGitHubWebhookEvent = Effect.fn(
      "PullRequest.receiveGitHubWebhookEvent",
    )(function* (pullRequestNumber: number, event: WebhookEvent) {
      yield* store.transaction(
        Effect.gen(function* () {
          const { installation, repository } = event.payload;
          const appTag = findAppTag(event);

          if (isHistoryEvent(event)) yield* store.recordEvent(event);
          if (appTag) yield* store.recordAppTagUnlessSeen(appTag);

          // A scheduled job is retried if GitHub is down, and doesn't keep the webhook waiting.
          // The same ID replaces the pending job, so a burst of events becomes one update.
          yield* scheduleStatusAndReviewUpdate(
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

    const receiveReviewEvent = Effect.fn("PullRequest.receiveReviewEvent")(
      function* (request: ReviewRequest, report: ReviewReport | null) {
        const isAccepted = yield* finishReviewUnlessStale(
          request,
          report,
          Effect.andThen(
            scheduleUpdateAfterReview(request),
            scheduleFindingComments(toHeadTarget(request), Duration.zero),
          ),
        );

        const attributes = {
          ...toReviewAttributes(request),
          "warpspeed.review_outcome": toReviewOutcome(report),
        };
        yield* Effect.annotateCurrentSpan(attributes);
        yield* Effect.log(
          isAccepted ? "Review finished" : "Review ignored",
        ).pipe(Effect.annotateLogs(attributes));
      },
      Effect.provideService(Store, store),
      Effect.orDie,
    );

    /* Private */

    const updateStatusAndReview = Effect.fnUntraced(
      function* (target: Target) {
        const evaluation = yield* evaluateAndReconcileApproval(target);
        if (Option.isSome(evaluation)) {
          yield* publishCheckIfChanged(target, evaluation.value);
          yield* queueStatusCommentIfChanged(
            evaluation.value,
            scheduleStatusComment(target, Duration.zero),
          );
        }

        const outcome = Option.flatMap(evaluation, ({ outcome }) => outcome);
        yield* cancelReviewUnlessAllowed(target, outcome);
        yield* startReviewIfReady(target, outcome, scheduleReviewDeadline);

        // Last, so that a tag we can't check never holds up an approval.
        return yield* checkAppTags(outcome);
      },
      Effect.repeat({ while: ({ hasOpenedAppTag }) => hasOpenedAppTag }),
    );

    const evaluateAndReconcileApproval = Effect.fn(
      "PullRequest.evaluateAndReconcileApproval",
    )(function* (target: Target) {
      const { repository, pullRequestNumber } = target;
      const evaluation = yield* evaluateAndRecordDecision(
        pullRequestNumber,
      ).pipe(
        Effect.flatMap((evaluated) => reconcileApproval(target, evaluated)),
        Effect.retry({
          while: ({ _tag }) => _tag === "PullRequestMoved",
          times: 3,
        }),
      );
      if (Option.isNone(evaluation)) return evaluation;

      const { commit, check } = toCommitCheck(target, evaluation.value);
      const attributes = {
        "github.repository": repository,
        "github.pull_request": pullRequestNumber,
        "github.commit": commit,
        "warpspeed.state": check.state,
        "warpspeed.title": check.title,
      };
      yield* Effect.annotateCurrentSpan(attributes);
      yield* Effect.log("Pull request evaluated").pipe(
        Effect.annotateLogs(attributes),
      );

      return evaluation;
    });

    const evaluateAndRecordDecision = Effect.fn(
      "PullRequest.evaluateAndRecordDecision",
    )(function* (pullRequestNumber: number) {
      const evaluated = yield* evaluatePullRequest(
        pullRequestNumber,
        yield* store.readHistory,
      );
      const outcome = Option.flatMap(
        evaluated.evaluation,
        ({ outcome }) => outcome,
      );

      if (Option.isSome(outcome)) {
        yield* store.recordDecision(
          outcome.value.facts,
          outcome.value.decision,
        );
      }
      if (Option.isSome(evaluated.withdrawal)) {
        yield* store.recordWithdrawal(evaluated.withdrawal.value);
      }

      return evaluated;
    });

    /* Jobs */

    const scheduleStatusAndReviewUpdate: ScheduleGitHubJob =
      yield* makeGitHubJob({
        // Pending jobs are stored under this name, so changing it would strand them.
        name: "evaluate",
        description: "an evaluation",
        toJobId: ({ queuedCommit }) => queuedCommit ?? "head",
        run: (target) =>
          updateStatusAndReview(target).pipe(
            Effect.provide(
              Teams.layer.pipe(Layer.provideMerge(GitHub.layer(target))),
            ),
            Effect.provideContext(services),
          ),
      });

    const scheduleStatusComment = yield* makeGitHubJob({
      name: "status-comment",
      description: "the status comment",
      toJobId: () => "status-comment",
      run: (target) =>
        publishStatusComment(target.pullRequestNumber).pipe(
          Effect.provide(GitHub.layer(target)),
          Effect.provideContext(services),
        ),
    });

    const scheduleFindingComments = yield* makeGitHubJob({
      name: "finding-comments",
      description: "the comments on the diff",
      toJobId: () => "finding-comments",
      run: (target) =>
        publishFindingComments(scheduleStatusAndReviewUpdate(target, Duration.zero)).pipe(
          Effect.provide(GitHub.layer(target)),
          Effect.provideContext(services),
        ),
    });

    const reviewDeadlineJob = yield* Alchemy.makeCallback(
      "review-deadline",
      (request: ReviewRequest) =>
        giveUpOnReviewIfUnfinished(
          request,
          scheduleUpdateAfterReview(request),
        ).pipe(
          Effect.provideContext(services),
          Effect.withErrorReporting,
          Effect.orDie,
        ),
    );

    const scheduleReviewDeadline = (request: ReviewRequest) =>
      reviewDeadlineJob.schedule("review", {
        after: REVIEW_DEADLINE,
        payload: request,
      });

    const scheduleUpdateAfterReview = (request: ReviewRequest) =>
      scheduleStatusAndReviewUpdate(toHeadTarget(request), Duration.zero);

    return { receiveGitHubWebhookEvent, receiveReviewEvent };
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

const toHeadTarget = ({
  reviewId,
  revision,
  ...pullRequest
}: ReviewRequest): Target => ({
  ...pullRequest,
  queuedCommit: null,
});

export const pullRequestObjectName = (
  repositoryId: number,
  pullRequestNumber: number,
) => `${repositoryId}/${pullRequestNumber}`;

/* Logistics */

type Methods = Effect.Success<Effect.Success<typeof makePullRequest>>;
export class PullRequest extends Cloudflare.DurableObject<
  PullRequest,
  Methods
>()("PullRequest") {}
export const PullRequestLive = PullRequest.make(
  makePullRequest.pipe(
    Effect.map(Effect.provide(Cloudflare.DurableObjectCallbacks)),
    Effect.provide(Layer.orDie(Layer.merge(GitHubApp.layer, AppSlug.layer))),
  ),
);

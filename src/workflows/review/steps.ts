import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Workflows from "alchemy/Workflows";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Activity } from "effect/workflow";
import {
  PullRequest,
  pullRequestObjectName,
} from "../../durable_objects/pull_request/service.ts";
import { ReviewOutcome, type ReviewRequest, ReviewWorkflow } from "./index.ts";
import { Reviewer } from "./reviewer.ts";

/**
 * Cloudflare's timeout only stops waiting for an attempt. The attempt itself keeps running next to
 * its retry, so we'd pay for both. Ours really stops it, so it has to go off first.
 */
const ATTEMPT_TIMEOUT = "10 minutes";
const CLOUDFLARE_LIMITS = { timeout: "11 minutes", retries: { limit: 1, delay: "10 seconds" } };

export const makeReviewWorkflow = Effect.gen(function* () {
  const reviewer = yield* Reviewer;
  const pullRequestObjects = yield* PullRequest;

  return Effect.fn("ReviewWorkflow.run")(function* (request: ReviewRequest) {
    const { repositoryId, pullRequestNumber } = request;

    const outcome = yield* Activity.make({
      name: "review",
      success: ReviewOutcome,
      execute: reviewer
        .review(request)
        .pipe(Effect.timeout(ATTEMPT_TIMEOUT), Effect.withErrorReporting, Effect.orDie),
    }).pipe(
      Cloudflare.Workflows.withStepConfig(CLOUDFLARE_LIMITS),
      Effect.catchDefect(() => Effect.succeed("errored" as const)),
    );

    yield* Activity.make({
      name: "report",
      execute: pullRequestObjects
        .getByName(pullRequestObjectName(repositoryId, pullRequestNumber))
        .receiveReviewEvent(request, outcome)
        // A call to another object can fail, even though its type says it can't.
        .pipe(Effect.withErrorReporting, Effect.orDie),
    });

    return outcome;
  });
});

/* Logistics */

export const ReviewWorkflowLive = Workflows.layer(ReviewWorkflow, makeReviewWorkflow).pipe(
  Layer.provide(Reviewer.layerMock),
);

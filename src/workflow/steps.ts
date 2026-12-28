import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Workflows from "alchemy/Workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Activity } from "effect/workflow";
import {
  PullRequest,
  pullRequestObjectName,
} from "../durable_objects/pull_request/index.ts";
import { type ReviewRequest, ReviewWorkflow } from "./index.ts";
import { ReviewReport, toReviewOutcome } from "./report.ts";
import { Reviewer } from "./reviewer.ts";

/**
 * Cloudflare's timeout only stops waiting for an attempt. The attempt itself keeps running next to
 * its retry, so we'd pay for both. Ours really stops it, so it has to go off first.
 */
const ATTEMPT_TIMEOUT = "17 minutes";
const CLOUDFLARE_LIMITS = { timeout: "18 minutes", retries: { limit: 1, delay: "10 seconds" } };

export const makeReviewWorkflow = Effect.gen(function* () {
  const reviewer = yield* Reviewer;
  const pullRequestObjects = yield* PullRequest;

  return Effect.fn("ReviewWorkflow.run")(function* (request: ReviewRequest) {
    const { repositoryId, pullRequestNumber } = request;

    const report = yield* Activity.make({
      name: "review",
      success: Schema.NullOr(ReviewReport),
      execute: reviewer.review(request).pipe(
        Effect.timeout(ATTEMPT_TIMEOUT),
        Effect.catchTag("ReviewStopped", () => Effect.succeed(null)),
        Effect.withErrorReporting,
        // Only a crash is worth retrying. The runner would give the same answer again.
        Effect.catchTag("UnfinishedReview", () => Effect.succeed(null)),
        Effect.orDie,
      ),
    }).pipe(
      Cloudflare.Workflows.withStepConfig(CLOUDFLARE_LIMITS),
      Effect.catchDefect(() => Effect.succeed(null)),
    );

    yield* Activity.make({
      name: "report",
      execute: pullRequestObjects
        .getByName(pullRequestObjectName(repositoryId, pullRequestNumber))
        .receiveReviewEvent(request, report)
        // A call to another object can fail, even though its type says it can't.
        .pipe(Effect.withErrorReporting, Effect.orDie),
    });

    return toReviewOutcome(report);
  });
});

/* Logistics */

export const ReviewWorkflowLive = Workflows.layer(ReviewWorkflow, makeReviewWorkflow);

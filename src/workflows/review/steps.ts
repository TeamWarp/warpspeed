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

export const makeReviewWorkflow = Effect.gen(function* () {
  const reviewer = yield* Reviewer;
  const pullRequestObjects = yield* PullRequest;

  return Effect.fn("ReviewWorkflow.run")(function* (request: ReviewRequest) {
    const { repositoryId, pullRequestNumber } = request;

    const outcome = yield* Activity.make({
      name: "review",
      success: ReviewOutcome,
      execute: reviewer.review(request).pipe(Effect.withErrorReporting, Effect.orDie),
    }).pipe(Effect.catchDefect(() => Effect.succeed("errored" as const)));

    yield* Activity.make({
      name: "report",
      execute: pullRequestObjects
        .getByName(pullRequestObjectName(repositoryId, pullRequestNumber))
        .receiveReview(request, outcome)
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

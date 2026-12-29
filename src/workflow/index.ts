import * as Schema from "effect/Schema";
import { Workflow } from "effect/workflow";
import { Review, Revision } from "../policy/decide_approval.ts";

/* Public */

export const toReviewAttributes = (request: ReviewRequest) => ({
  "github.repository": request.repository,
  "github.pull_request": request.pullRequestNumber,
  "github.commit": request.revision.head,
  "warpspeed.review_id": request.reviewId,
});

/* Schemas */

export const ReviewOutcome = Review.fields.outcome;

const ReviewRequest = Schema.Struct({
  reviewId: Schema.String,
  installationId: Schema.Int,
  repositoryId: Schema.Int,
  repository: Schema.String,
  pullRequestNumber: Schema.Int,
  revision: Revision,
});

/* Types */

export type ReviewOutcome = typeof ReviewOutcome.Type;
export type ReviewRequest = typeof ReviewRequest.Type;

/* Logistics */

/** With `CaptureDefects` on, a crashed step is saved as finished, so nothing would retry it. */
export const ReviewWorkflow = Workflow.make("Review", {
  payload: ReviewRequest,
  success: ReviewOutcome,
  idempotencyKey: ({ reviewId }) => reviewId,
}).annotate(Workflow.CaptureDefects, false);

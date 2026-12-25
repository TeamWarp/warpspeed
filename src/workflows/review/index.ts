import * as Schema from "effect/Schema";
import { Workflow } from "effect/workflow";
import { Revision } from "../../policy/decide_approval.ts";

export const ReviewOutcome = Schema.Literals(["passed", "rejected", "errored"]);

const ReviewRequest = Schema.Struct({
  reviewId: Schema.String,
  repositoryId: Schema.Int,
  repository: Schema.String,
  pullRequestNumber: Schema.Int,
  revision: Revision,
});

/** With `CaptureDefects` on, a crashed step is saved as finished, so nothing would retry it. */
export const ReviewWorkflow = Workflow.make("Review", {
  payload: ReviewRequest,
  success: ReviewOutcome,
  idempotencyKey: ({ reviewId }) => reviewId,
}).annotate(Workflow.CaptureDefects, false);

export type ReviewOutcome = typeof ReviewOutcome.Type;
export type ReviewRequest = typeof ReviewRequest.Type;

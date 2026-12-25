import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { ReviewOutcome, ReviewRequest } from "./index.ts";

export type Verdict = Exclude<ReviewOutcome, "errored">;

export class Reviewer extends Context.Service<
  Reviewer,
  {
    review(request: ReviewRequest): Effect.Effect<Verdict, ReviewerError>;
  }
>()("warpspeed/workflows/review/Reviewer") {
  static readonly layerMock = Layer.succeed(
    Reviewer,
    Reviewer.of({ review: () => Effect.delay(Effect.succeed("rejected"), "5 seconds") }),
  );
}

/* Errors */

export class ReviewerError extends Schema.TaggedError<ReviewerError>()("ReviewerError", {
  message: Schema.String,
}) {}

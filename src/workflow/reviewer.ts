import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ReviewRunner, type ReviewStopped } from "../durable_objects/review_runner/index.ts";
import type { ReviewRequest } from "./index.ts";
import type { ReviewReport, UnfinishedReview } from "./report.ts";

/* Public */

export class Reviewer extends Context.Service<
  Reviewer,
  {
    review(
      request: ReviewRequest,
    ): Effect.Effect<ReviewReport, UnfinishedReview | ReviewStopped, RuntimeContext>;
    destroyContainer(request: ReviewRequest): Effect.Effect<void, never, RuntimeContext>;
  }
>()("warpspeed/workflow/Reviewer") {
  static readonly layer = Layer.effect(
    Reviewer,
    Effect.gen(function* () {
      const reviewRunners = yield* ReviewRunner;

      return Reviewer.of({
        review: (request) => reviewRunners.getByName(request.reviewId).runReview(request),
        destroyContainer: ({ reviewId }) => reviewRunners.getByName(reviewId).destroyContainer(),
      });
    }),
  );
}

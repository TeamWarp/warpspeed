import { expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ReviewRequest } from "../../src/workflow/index.ts";
import { Reviewer } from "../../src/workflow/reviewer.ts";
import { effect } from "../support/effect.ts";
import { provideRuntime } from "../support/in_memory.ts";
import { reportThat } from "../support/reports.ts";

const requestFor = (reviewId: string): ReviewRequest => ({
  reviewId,
  installationId: 7,
  repositoryId: 42,
  repository: "acme/app",
  pullRequestNumber: 1,
  revision: { base: "main", mergeBase: "m1", head: "h1" },
});

test(
  "every review has a runner of its own, which is also the one that's stopped",
  effect(function* () {
    const calls: Array<string> = [];
    const getByName = (runner: string) => ({
      runReview: ({ reviewId }: ReviewRequest) =>
        Effect.sync(() => {
          calls.push(`${runner} runs ${reviewId}`);
          return reportThat("passed");
        }),
      destroyContainer: () => Effect.sync(() => void calls.push(`${runner} stops`)),
    });
    const runners = Context.makeUnsafe<Layer.Services<typeof Reviewer.layer>>(
      new Map([["ReviewRunner", { getByName }]]),
    );

    yield* Effect.gen(function* () {
      const { review, destroyContainer } = yield* Reviewer;
      expect(yield* review(requestFor("review-1"))).toEqual(reportThat("passed"));
      yield* review(requestFor("review-2"));
      yield* destroyContainer(requestFor("review-1"));
    }).pipe(
      Effect.provide(Layer.provide(Reviewer.layer, Layer.succeedContext(runners))),
      provideRuntime,
    );

    expect(calls).toEqual(["review-1 runs review-1", "review-2 runs review-2", "review-1 stops"]);
  }),
);

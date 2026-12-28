import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ReviewProgress } from "../../src/container/index.ts";
import { makeReviewMethods } from "../../src/container/runtime.ts";
import { effect } from "../support/effect.ts";
import { callTools, makeFakeModel, report, submit } from "../support/fake_model.ts";
import { makeOrigin } from "../support/origin_repository.ts";

const CLAIMS = { title: "Fix refunds", body: "Caps them at the charge" };

const makeRunningContainer = Effect.fnUntraced(function* (
  model: ReturnType<typeof makeFakeModel>["layer"],
) {
  const methods = yield* makeReviewMethods.pipe(
    Effect.provide(Layer.merge(BunServices.layer, model)),
  );
  const { url, revision, goOffline } = yield* makeOrigin({
    mergeBase: { "app.ts": "old\n" },
    head: { "app.ts": "new\n" },
  }).pipe(Effect.provide(BunServices.layer));
  const source = { url, mergeBase: revision.mergeBase, head: revision.head };

  const waitFor = (tag: ReviewProgress["_tag"]) =>
    Effect.sleep("5 millis").pipe(
      Effect.andThen(methods.getReviewProgress()),
      Effect.repeat({ until: ({ _tag }) => _tag === tag }),
      Effect.timeout("5 seconds"),
    );

  return { ...methods, source, goOffline, waitFor };
});

test(
  "a review waits for the author's claims after fetching, then ends with its report",
  effect(function* () {
    const { layer, requests } = makeFakeModel([
      callTools(fauxToolCall("getDiff", {})),
      callTools(submit()),
    ]);
    const container = yield* makeRunningContainer(layer);
    expect(yield* container.getReviewProgress()).toEqual({ _tag: "Idle" });

    yield* container.startRepositorySetup(container.source);
    expect(yield* container.getReviewProgress()).toEqual({ _tag: "Working" });
    yield* container.waitFor("ReadyToReview");
    yield* container.goOffline;
    expect(requests).toEqual([]);

    yield* container.startReviewSession(CLAIMS);
    const ending = yield* container.waitFor("Reported");

    expect(ending).toMatchObject({ report, usage: { model: "fake-model", changedFilesRead: 1 } });
    expect(JSON.stringify(requests[0]?.conversation)).toContain("Caps them at the charge");
    expect(Schema.is(ReviewProgress)(JSON.parse(JSON.stringify(ending)))).toBe(true);
  }),
);

test(
  "asking twice doesn't start anything twice",
  effect(function* () {
    const { layer, requests } = makeFakeModel([callTools(submit()), callTools(submit())]);
    const container = yield* makeRunningContainer(layer);

    yield* container.startRepositorySetup(container.source);
    yield* container.startRepositorySetup({ ...container.source, url: "file:///elsewhere" });
    yield* container.waitFor("ReadyToReview");
    yield* container.startReviewSession(CLAIMS);
    yield* container.startReviewSession({ ...CLAIMS, title: "Something else" });
    yield* container.waitFor("Reported");
    yield* container.startRepositorySetup(container.source);

    expect(yield* container.getReviewProgress()).toMatchObject({ _tag: "Reported" });
    expect(requests).toHaveLength(1);
  }),
);

test(
  "a review without a report says why, and what it took",
  effect(function* () {
    const container = yield* makeRunningContainer(
      makeFakeModel([fauxAssistantMessage("Looks good to me.")]).layer,
    );
    yield* container.startRepositorySetup(container.source);
    yield* container.startReviewSession(CLAIMS);

    expect(yield* container.waitFor("Unfinished")).toMatchObject({
      reason: "Pi stopped without submitting a report",
      usage: { turns: 1 },
    });
  }),
);

test(
  "a repository that can't be fetched breaks the container before the model is asked",
  effect(function* () {
    const { layer, requests } = makeFakeModel([callTools(submit())]);
    const container = yield* makeRunningContainer(layer);
    yield* container.goOffline;
    yield* container.startRepositorySetup(container.source);
    yield* container.startReviewSession(CLAIMS);

    expect(yield* container.waitFor("Broken")).toEqual({
      _tag: "Broken",
      reason: "git fetch failed: exit code 128",
    });
    expect(requests).toEqual([]);
  }),
);

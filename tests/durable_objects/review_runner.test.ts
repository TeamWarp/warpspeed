import { describe, expect, test } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type { ReviewEnding, ReviewProgress } from "../../src/container/index.ts";
import { makeReviewRunner } from "../../src/durable_objects/review_runner/index.ts";
import type { ReviewRequest } from "../../src/workflow/index.ts";
import type { ReviewUsage } from "../../src/workflow/report.ts";
import { effectAt, errorsReportedDuring, logsDuring } from "../support/effect.ts";
import {
  INSTALLATION_ID,
  makeFakeGitHub,
  REPOSITORY,
  REPOSITORY_ID,
  type World,
} from "../support/fake_github.ts";
import { report } from "../support/fake_model.ts";
import { inMemoryNamespace, provideRuntime } from "../support/in_memory.ts";

const NOON = new Date("2026-01-01T12:00:00Z");

const request: ReviewRequest = {
  reviewId: "review-1",
  installationId: INSTALLATION_ID,
  repositoryId: REPOSITORY_ID,
  repository: REPOSITORY,
  pullRequestNumber: 1,
  revision: { base: "main", mergeBase: "m1", head: "h1" },
};

const usage: ReviewUsage = {
  model: "claude-opus-5-6",
  durationMs: 240_000,
  turns: 9,
  gitCalls: 30,
  submissions: 1,
  inputTokens: 100,
  outputTokens: 200,
  cacheReadTokens: 300,
  cacheWriteTokens: 400,
  costUsd: 1.5,
  changedFiles: 4,
  changedFilesRead: 3,
};

const reported: ReviewEnding = { _tag: "Reported", report, usage };
const unfinished: ReviewEnding = {
  _tag: "Unfinished",
  reason: "the model failed (529)",
  usage,
};

/** Starting takes 3 seconds, fetching 20 seconds and reviewing 4 minutes. */
const makeFakeContainer = (ending: ReviewEnding | "breaks" | "crashes") => {
  const calls: Array<string> = [];
  const egress = new Map<string, unknown>();
  let isRunning = false;
  let progress: ReviewProgress = { _tag: "Idle" };
  let readyAt = Infinity;
  let endsAt = Infinity;

  const answer = <A>(name: string, run: (now: number) => A) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      if (!isRunning) {
        return Effect.fail(new Cloudflare.RpcCallError({ method: name, cause: "not running" }));
      }

      return Effect.sync(() => run(now));
    });

  const container = {
    running: Effect.sync(() => isRunning),
    start: Effect.fnUntraced(function* (options: object) {
      if (isRunning) return;
      calls.push(`start ${JSON.stringify(options)}`);
      yield* Effect.sleep("3 seconds");
      isRunning = true;
      progress = { _tag: "Idle" };
    }),
    destroy: () =>
      Effect.sync(() => {
        calls.push("destroy");
        isRunning = false;
      }),
    setInactivityTimeout: () => Effect.void,
    interceptOutboundHttp: (host: string, { props }: { props: unknown }) =>
      Effect.sync(() => void egress.set(host, props)),
    startRepositorySetup: (source: object) =>
      answer("startRepositorySetup", (now) => {
        calls.push(`fetch ${JSON.stringify(source)}`);
        progress = { _tag: "Working" };
        readyAt = now + 20_000;
      }),
    startReviewSession: (claims: object) =>
      answer("startReviewSession", (now) => {
        calls.push(`review ${JSON.stringify(claims)} with ${JSON.stringify([...egress])}`);
        progress = { _tag: "Working" };
        endsAt = now + 240_000;
      }),
    getReviewProgress: () =>
      answer("getReviewProgress", (now) => {
        if (now >= readyAt) {
          readyAt = Infinity;
          if (ending === "crashes") isRunning = false;
          progress =
            ending === "breaks"
              ? { _tag: "Broken", reason: "git fetch failed: returned error: 502" }
              : { _tag: "ReadyToReview" };
        }
        if (now >= endsAt && typeof ending === "object") progress = ending;

        return JSON.parse(JSON.stringify(progress));
      }),
  };

  return {
    container: container as unknown as Parameters<typeof makeReviewRunner>[0],
    calls,
    starts: () => calls.filter((call) => call.startsWith("start")).length,
    sessions: () => calls.filter((call) => call.startsWith("review")).length,
    isRunning: () => isRunning,
    egress,
  };
};

const makeRunner = Effect.fnUntraced(function* (
  ending: Parameters<typeof makeFakeContainer>[0] = reported,
  world: Partial<World> = {},
) {
  const github = makeFakeGitHub(world);
  const services = yield* Layer.build(github.layer);
  const fake = makeFakeContainer(ending);
  const runners = inMemoryNamespace(
    makeReviewRunner(fake.container).pipe(Effect.provideContext(services)),
  );
  const { runReview, destroyContainer } = runners.objectNamed("review-1");

  return {
    ...fake,
    github,
    runReview: provideRuntime(runReview(request)),
    destroyContainer: provideRuntime(destroyContainer()),
  };
});

const letSecondsPass = (seconds: number) =>
  Effect.repeat(TestClock.adjust("1 second"), { times: seconds - 1 });

const letTimePassUntilDone = Effect.fnUntraced(function* <A, E>(fiber: Fiber.Fiber<A, E>) {
  while (!fiber.pollUnsafe()) yield* TestClock.adjust("1 second");
  return yield* Fiber.join(fiber);
});

const finish = <A, E>(running: Effect.Effect<A, E>) =>
  Effect.flatMap(Effect.forkChild(running), letTimePassUntilDone);

describe("running a review", () => {
  test(
    "fetches with access to GitHub, then reviews without it",
    effectAt(NOON, function* () {
      const { runReview, calls, isRunning } = yield* makeRunner();

      expect(yield* finish(runReview)).toEqual(report);
      expect(calls).toEqual([
        `start {"instance":"standard-4","enableInternet":false}`,
        `fetch {"url":"http://github.internal/acme/app.git","mergeBase":"m1","head":"h1"}`,
        `review {"title":"Fix refunds","body":"Caps them at the charge"} with ${JSON.stringify([
          ["model.internal", { _tag: "Model" }],
          ["github.internal", { _tag: "Blocked" }],
        ])}`,
        "destroy",
      ]);
      expect(isRunning()).toBe(false);
    }),
  );

  test(
    "only ever gives access to the repository under review",
    effectAt(NOON, function* () {
      const { runReview, egress } = yield* makeRunner();
      const review = yield* Effect.forkChild(runReview);
      yield* letSecondsPass(10);

      expect(egress.get("github.internal")).toEqual({
        _tag: "GitHub",
        installationId: INSTALLATION_ID,
        repositoryId: REPOSITORY_ID,
        repository: REPOSITORY,
      });
      yield* letTimePassUntilDone(review);
    }),
  );

  test(
    "returns the saved report when it's asked again, without a container",
    effectAt(NOON, function* () {
      const { runReview, starts } = yield* makeRunner();
      yield* finish(runReview);

      expect(yield* runReview).toEqual(report);
      expect(starts()).toBe(1);
    }),
  );

  test(
    "shares one session between calls that overlap",
    effectAt(NOON, function* () {
      const { runReview, starts, sessions } = yield* makeRunner();
      const both = Effect.all([runReview, runReview], { concurrency: "unbounded" });

      expect(yield* finish(both)).toEqual([report, report]);
      expect([starts(), sessions()]).toEqual([1, 1]);
    }),
  );

  test(
    "goes back to the same session after losing touch with it",
    effectAt(NOON, function* () {
      const { runReview, starts, sessions } = yield* makeRunner();
      const interrupted = yield* Effect.forkChild(runReview);
      yield* letSecondsPass(120);
      expect(sessions()).toBe(1);
      yield* Fiber.interrupt(interrupted);

      expect(yield* finish(runReview)).toEqual(report);
      expect([starts(), sessions()]).toEqual([1, 1]);
    }),
  );

  test(
    "doesn't pay again for a review that ended without a report",
    effectAt(NOON, function* () {
      const { runReview, starts, isRunning } = yield* makeRunner(unfinished);
      const first = yield* finish(Effect.flip(runReview));
      const second = yield* Effect.flip(runReview);

      expect(first).toMatchObject({ _tag: "UnfinishedReview", reason: "the model failed (529)" });
      expect(second).toMatchObject({ _tag: "UnfinishedReview", usage });
      expect(starts()).toBe(1);
      expect(isRunning()).toBe(false);
    }),
  );
});

describe("a container that fails", () => {
  test.each(["breaks", "crashes"] as const)(
    "that %s is replaced when the Workflow asks again",
    effectAt(NOON, function* (failure) {
      const { runReview, starts, sessions, isRunning } = yield* makeRunner(failure);
      const errors = yield* finish(errorsReportedDuring(Effect.ignore(runReview)));

      expect(errors).toHaveLength(1);
      expect(isRunning()).toBe(false);

      const secondAttempt = yield* finish(Effect.exit(runReview));
      expect(Exit.hasDies(secondAttempt)).toBe(true);
      expect(starts()).toBe(2);
      expect(sessions()).toBe(0);
    }),
  );

  test(
    "keeps its container when only GitHub fails, so the next attempt doesn't fetch again",
    effectAt(NOON, function* () {
      const { runReview, github, starts, calls } = yield* makeRunner(reported, {
        answersInstead: { AuthorClaims: () => new Response(null, { status: 500 }) },
      });
      expect(Exit.hasDies(yield* finish(Effect.exit(runReview)))).toBe(true);

      github.world.answersInstead = {};
      const logs = yield* finish(logsDuring(runReview));
      expect(logs).toMatchObject([{ "warpspeed.review_setup_ms": 23_000 }]);
      expect(yield* runReview).toEqual(report);
      expect(starts()).toBe(1);
      expect(calls.filter((call) => call.startsWith("fetch"))).toHaveLength(1);
    }),
  );
});

describe("stopping a review", () => {
  test(
    "destroys its container, and never starts another",
    effectAt(NOON, function* () {
      const { runReview, destroyContainer, starts, isRunning } = yield* makeRunner();
      const review = yield* Effect.forkChild(Effect.flip(runReview));
      yield* letSecondsPass(60);
      yield* destroyContainer;
      expect(isRunning()).toBe(false);

      expect(yield* letTimePassUntilDone(review)).toMatchObject({ _tag: "ReviewStopped" });
      expect(yield* Effect.flip(runReview)).toMatchObject({ _tag: "ReviewStopped" });
      expect(starts()).toBe(1);
    }),
  );

  test(
    "isn't an error, so nobody is told about it",
    effectAt(NOON, function* () {
      const { runReview, destroyContainer } = yield* makeRunner();
      const review = yield* Effect.forkChild(errorsReportedDuring(Effect.ignore(runReview)));
      yield* letSecondsPass(60);
      yield* destroyContainer;

      expect(yield* letTimePassUntilDone(review)).toEqual([]);
    }),
  );

  test(
    "while its container is starting destroys it once it has",
    effectAt(NOON, function* () {
      const { runReview, destroyContainer, calls, isRunning } = yield* makeRunner();
      const review = yield* Effect.forkChild(Effect.flip(runReview));
      yield* letSecondsPass(1);
      yield* destroyContainer;

      expect(yield* letTimePassUntilDone(review)).toMatchObject({ _tag: "ReviewStopped" });
      expect(isRunning()).toBe(false);
      expect(calls).toEqual([expect.stringContaining("start"), "destroy"]);
    }),
  );

  test(
    "before it starts keeps it from ever starting",
    effectAt(NOON, function* () {
      const { runReview, destroyContainer, calls } = yield* makeRunner();
      yield* destroyContainer;

      expect(yield* Effect.flip(runReview)).toMatchObject({ _tag: "ReviewStopped" });
      expect(calls).toEqual([]);
    }),
  );

  test(
    "after it ended doesn't lose the report",
    effectAt(NOON, function* () {
      const { runReview, destroyContainer } = yield* makeRunner();
      yield* finish(runReview);
      yield* destroyContainer;

      expect(yield* runReview).toEqual(report);
    }),
  );
});

describe("what a review took", () => {
  const attributes = {
    "github.repository": REPOSITORY,
    "github.pull_request": 1,
    "github.commit": "h1",
    "warpspeed.review_id": "review-1",
    "warpspeed.review_container_id": "id-of-review-1",
    "warpspeed.review_setup_ms": 23_000,
    "warpspeed.review_model": "claude-opus-5-6",
    "warpspeed.review_duration_ms": 240_000,
    "warpspeed.review_turns": 9,
    "warpspeed.review_git_calls": 30,
    "warpspeed.review_submissions": 1,
    "warpspeed.review_input_tokens": 100,
    "warpspeed.review_output_tokens": 200,
    "warpspeed.review_cache_read_tokens": 300,
    "warpspeed.review_cache_write_tokens": 400,
    "warpspeed.review_cost_usd": 1.5,
    "warpspeed.review_changed_files": 4,
    "warpspeed.review_changed_files_read": 3,
  };

  test.each<[string, ReviewEnding, object]>([
    ["a report", reported, { "warpspeed.review_verdict": "human_review_required" }],
    [
      "a review without one",
      unfinished,
      { "warpspeed.review_unfinished_reason": "the model failed (529)" },
    ],
  ])(
    "is logged once for %s, without anything it says",
    effectAt(NOON, function* (_, ending, howItEnded) {
      const { runReview } = yield* makeRunner(ending);
      const logs = yield* finish(
        logsDuring(Effect.andThen(Effect.exit(runReview), Effect.exit(runReview))),
      );

      expect(logs).toEqual([{ message: "Review ended", ...attributes, ...howItEnded }]);
    }),
  );
});

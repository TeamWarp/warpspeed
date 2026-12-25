import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import type { ReviewOutcome } from "../../src/workflows/review/index.ts";
import { ReviewerError, type Verdict } from "../../src/workflows/review/reviewer.ts";
import { effect, errorsReportedDuring } from "../support/effect.ts";
import type { World } from "../support/fake_github.ts";
import { makeWorld } from "../support/world.ts";

const policyWith = ({ mode = "enforce", run = "every_push" } = {}) => `
version: 1
mode: ${mode}
review: { run: ${run} }
rules:
  - { name: Every change, paths: ["**"], auto_approve: { max_lines: 250 } }
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`;

const ciWith = (conclusion: string) => ({ checkRuns: [{ name: "Test", conclusion }] });

const makeReviewWorld = Effect.fnUntraced(function* (
  changes: Partial<World> = {},
  verdict?: Effect.Effect<Verdict, ReviewerError>,
) {
  const { github, pullRequests, reviewedCommits, reviewIds, sendWebhook } = yield* makeWorld(
    {
      policy: policyWith(),
      teams: { "acme/payments": ["pat"] },
      requiredChecks: ["Test"],
      ...ciWith("success"),
      ...changes,
    },
    verdict,
  );
  const { world } = github;

  const pushCommit = Effect.fnUntraced(function* (head: string) {
    world.head = head;
    yield* sendWebhook("pull_request", {
      pull_request: {
        number: 1,
        updated_at: "2026-01-01T00:00:00Z",
        head: { sha: head },
        base: { ref: world.base },
      },
    });
    yield* pullRequests.runJobs;
  });
  const finishCi = Effect.fnUntraced(function* () {
    Object.assign(world, ciWith("success"));
    yield* sendWebhook("check_suite", { check_suite: { head_sha: world.head } });
    yield* pullRequests.runJobs;
  });

  return { github, pullRequests, reviewedCommits, reviewIds, pushCommit, finishCi };
});

const logsDuring = Effect.fnUntraced(function* (run: Effect.Effect<unknown, unknown>) {
  const logs: Array<object> = [];
  const logger = Logger.map(Logger.formatStructured, ({ message, annotations }) =>
    logs.push({ message, ...annotations }),
  );
  yield* Effect.provide(run, Logger.layer([logger]));

  return logs;
});

describe("a review", () => {
  test(
    "starts once CI passes",
    effect(function* () {
      const { reviewedCommits, pushCommit, finishCi } = yield* makeReviewWorld({ checkRuns: [] });
      yield* pushCommit("h1");
      expect(reviewedCommits).toEqual([]);

      yield* finishCi();
      expect(reviewedCommits).toEqual(["h1"]);
    }),
  );

  test(
    "starts once per commit, however many events arrive",
    effect(function* () {
      const { reviewedCommits, pushCommit, finishCi } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* finishCi();
      yield* pushCommit("h2");
      yield* finishCi();

      expect(reviewedCommits).toEqual(["h1", "h2"]);
    }),
  );

  test(
    "gets its own ID for each commit",
    effect(function* () {
      const { reviewIds, pushCommit } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* pushCommit("h2");

      expect(new Set(reviewIds).size).toBe(2);
    }),
  );

  test(
    "starts if it was saved but a crash stopped it from starting",
    effect(function* () {
      const { pullRequests, reviewIds, pushCommit } = yield* makeReviewWorld();
      const request = {
        reviewId: "saved before the crash",
        repositoryId: 42,
        repository: "acme/app",
        pullRequestNumber: 1,
        revision: { base: "main", mergeBase: "merge-base-with-main", head: "h1" },
      };
      pullRequests.saveIn("42/1", "review", { request, outcome: null });
      yield* pushCommit("h1");

      expect(reviewIds).toEqual(["saved before the crash"]);
    }),
  );

  test(
    "starts in observe mode too",
    effect(function* () {
      const { reviewedCommits, pushCommit } = yield* makeReviewWorld({
        policy: policyWith({ mode: "observe" }),
      });
      yield* pushCommit("h1");

      expect(reviewedCommits).toEqual(["h1"]);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["CI failed", ciWith("failure")],
    ["people already approved", { reviews: [{ id: 1, login: "ana" }] }],
    ["a rule needs a person", { files: [{ filename: "payments/refund.ts" }] }],
    ["reviews are manual", { policy: policyWith({ run: "manual" }) }],
  ])(
    "doesn't start when %s",
    effect(function* (_, changes) {
      const { reviewedCommits, pushCommit } = yield* makeReviewWorld(changes);
      yield* pushCommit("h1");

      expect(reviewedCommits).toEqual([]);
    }),
  );
});

describe("the outcome of a review", () => {
  const crash = Effect.fail(new ReviewerError({ message: "The container crashed" }));

  test.each<[ReviewOutcome, Effect.Effect<Verdict, ReviewerError>]>([
    ["passed", Effect.succeed("passed")],
    ["rejected", Effect.succeed("rejected")],
    ["errored", crash],
  ])(
    "reaches its pull request without changing the check: %s",
    effect(function* (outcome, verdict) {
      const { github, pullRequests, reviewIds, pushCommit } = yield* makeReviewWorld({}, verdict);
      const logs = yield* logsDuring(pushCommit("h1"));

      expect(pullRequests.names()).toEqual(["42/1"]);
      expect(logs).toContainEqual({
        message: "Review finished",
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "github.commit": "h1",
        "warpspeed.review_id": reviewIds[0],
        "warpspeed.review_outcome": outcome,
      });
      expect(github.checks()).toMatchObject([
        { status: "queued", title: "Waiting for approval from anyone who isn't an author" },
      ]);
    }),
  );

  test(
    "is reported as an error when the reviewer crashes",
    effect(function* () {
      const { pushCommit } = yield* makeReviewWorld({}, crash);

      expect(yield* errorsReportedDuring(Effect.orDie(pushCommit("h1")))).toMatchObject([
        { _tag: "ReviewerError", message: "The container crashed" },
      ]);
    }),
  );
});

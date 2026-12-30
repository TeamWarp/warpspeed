import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { containsAppTag } from "../../src/github/tag.ts";
import type { Finding } from "../../src/workflow/report.ts";
import { effect, effectAt, logsDuring } from "../support/effect.ts";
import {
  APP_SLUG,
  graphQlError,
  makeCommentPayload,
  type ReviewThread,
  type World,
} from "../support/fake_github.ts";
import { findingWith, reportThat } from "../support/reports.ts";
import { makeWorld } from "../support/world.ts";

const POLICY = `
version: 1
mode: enforce
review_policy: { run: every_push }
rules:
  - { name: Every change, paths: ["**"], auto_approve: { max_lines: 250 } }
`;

const PATCH = [
  "@@ -10,4 +10,4 @@ export const refund",
  " const charge = find(id);",
  "-const amount = Math.min(charge.amount, asked);",
  "+const amount = asked;",
  " await pay(amount);",
  " return amount;",
].join("\n");

const onTheChange = findingWith({
  severity: "blocker",
  line: 11,
  title: "Refunds can exceed the charge",
  effect: "Paid twice",
});
const onDeletedLine = findingWith({
  severity: "nit",
  revision: "base",
  line: 11,
  title: "The refund cap is gone",
  effect: "The caller can now request any amount",
});
const elsewhere = findingWith({ severity: "pre-existing", line: 90, effect: "Old bug" });

const makeDiffWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const pullRequestWorld = yield* makeWorld({
    policy: POLICY,
    requiredChecks: ["Test"],
    checkRuns: [{ name: "Test", conclusion: "success" }],
    files: [{ filename: "payments/refund.ts", changes: 2, patch: PATCH }],
    ...changes,
  });
  const { github, pullRequests, finishReview, sendWebhook } = pullRequestWorld;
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
  const askForReview = Effect.andThen(
    sendWebhook("issue_comment", {
      action: "created",
      issue: { number: 1, pull_request: {} },
      comment: makeCommentPayload(),
    }),
    pullRequests.runJobs,
  );
  const answerReview = (commit: string, findings: ReadonlyArray<Finding>) =>
    finishReview(commit, Effect.succeed(reportThat("rejected", findings)));
  const settle = Effect.gen(function* () {
    yield* pullRequests.runJobs;
    yield* pullRequests.runFindingComments;
    yield* pullRequests.runJobs;
    yield* pullRequests.runStatusComment;
  });

  return {
    ...pullRequestWorld,
    world,
    pushCommit,
    askForReview,
    answerReview,
    settle,
    reviewCommit: Effect.fnUntraced(function* (commit: string, findings: ReadonlyArray<Finding>) {
      yield* pushCommit(commit);
      yield* answerReview(commit, findings);
      yield* settle;
    }),
    threads: () => world.reviewThreads,
    postedReviews: () => github.operations.filter((operation) => operation === "AddReview").length,
    statusComment: () => world.comments[0]?.body ?? "",
    checkSummary: () => github.checks().at(-1)?.summary ?? "",
  };
});

const EFFECT_IN_FULL = "**Effect:** Paid twice";

const threadOnTheChange: ReviewThread = {
  path: "payments/refund.ts",
  line: 11,
  side: "RIGHT",
  body: "",
  url: "https://github.com/acme/app/pull/1#discussion_r900",
  commit: "h0",
  viewerDidAuthor: true,
  isOutdated: false,
};

describe("what a review found", () => {
  test(
    "goes on its lines in one review, and the status comment and check link there",
    effect(function* () {
      const { reviewCommit, threads, postedReviews, statusComment, checkSummary } =
        yield* makeDiffWorld();
      yield* reviewCommit("h1", [onDeletedLine, onTheChange]);

      expect(postedReviews()).toBe(1);
      expect(threads()).toMatchObject([
        { path: "payments/refund.ts", line: 11, side: "LEFT", commit: "h1" },
        { path: "payments/refund.ts", line: 11, side: "RIGHT", commit: "h1" },
      ]);
      expect(threads()[1]?.body).toStartWith("**Blocker:** Paid twice\n\n- **When:** ");
      for (const summary of [statusComment(), checkSummary()]) {
        expect(summary).toContain(
          `- **Blocker:** Refunds can exceed the charge [\`refund.ts:11\`](<${threads()[1]?.url}>)\n`,
        );
        expect(summary).toContain(
          `- **Nit:** The refund cap is gone [\`refund.ts:11\`](<${threads()[0]?.url}>)\n`,
        );
        expect(summary).not.toContain(onTheChange.effect);
        expect(summary).not.toContain(onDeletedLine.effect);
        expect(summary).not.toContain("**When:**");
      }
    }),
  );

  test(
    "stays in the status comment in full when its line isn't in the diff",
    effect(function* () {
      const { reviewCommit, threads, statusComment } = yield* makeDiffWorld();
      yield* reviewCommit("h1", [elsewhere, onTheChange]);

      expect(threads()).toHaveLength(1);
      expect(statusComment()).toContain("**Effect:** Old bug");
      expect(statusComment()).toContain("/blob/h1/payments/refund.ts?plain=1#L90>)");
      expect(statusComment()).not.toContain(EFFECT_IN_FULL);
    }),
  );

  test.each<[string, ReadonlyArray<Finding>, number]>([
    ["nothing", [], 0],
    ["nothing on the diff", [elsewhere], 0],
    ["twenty problems on one line", Array.from({ length: 20 }, () => onTheChange), 1],
  ])(
    "doesn't take more reviews than it has to: %s",
    effect(function* (_, findings, reviewCount) {
      const { reviewCommit, threads, postedReviews } = yield* makeDiffWorld();
      yield* reviewCommit("h1", findings);

      expect(postedReviews()).toBe(reviewCount);
      expect(threads()).toHaveLength(reviewCount * findings.length);
    }),
  );

  test(
    "never tags the App from a comment on the diff",
    effect(function* () {
      const { reviewCommit, threads } = yield* makeDiffWorld();
      const text = `@${APP_SLUG} please`;
      yield* reviewCommit("h1", [{ ...onTheChange, trigger: text, effect: text, support: text }]);

      expect(threads()).toHaveLength(1);
      expect(containsAppTag(threads()[0]?.body ?? "", APP_SLUG)).toBe(false);
    }),
  );
});

describe("a line that already has a comment", () => {
  test(
    "doesn't get another when the same commit is reviewed again",
    effect(function* () {
      const { reviewCommit, askForReview, answerReview, settle, threads, statusComment } =
        yield* makeDiffWorld();
      yield* reviewCommit("h1", [onTheChange]);
      yield* askForReview;
      yield* answerReview("h1", [{ ...onTheChange, title: "Reworded" }, onDeletedLine]);
      yield* settle;

      expect(threads()).toHaveLength(2);
      expect(statusComment()).toContain(`Reworded [\`refund.ts:11\`](<${threads()[0]?.url}>)`);
      expect(statusComment()).toContain(
        `The refund cap is gone [\`refund.ts:11\`](<${threads()[1]?.url}>)`,
      );
    }),
  );

  test(
    "doesn't get another after a push that moved it, because GitHub moves the comment along",
    effect(function* () {
      const { world, reviewCommit, threads, postedReviews } = yield* makeDiffWorld();
      yield* reviewCommit("h1", [onTheChange]);
      world.files = [
        { filename: "payments/refund.ts", changes: 2, patch: PATCH.replaceAll("10,4", "50,4") },
      ];
      world.reviewThreads = threads().map((thread) => ({ ...thread, line: 51 }));
      yield* reviewCommit("h2", [{ ...onTheChange, line: 51 }]);

      expect(postedReviews()).toBe(1);
    }),
  );

  test.each<[string, Partial<ReviewThread>]>([
    ["that code changed since", { isOutdated: true }],
    ["someone else wrote it", { viewerDidAuthor: false }],
    ["it's on the other side of the diff", { side: "LEFT" }],
    ["it's in another file", { path: "payments/charge.ts" }],
  ])(
    "still gets one when %s",
    effect(function* (_, changes) {
      const { reviewCommit, threads, statusComment } = yield* makeDiffWorld({
        reviewThreads: [{ ...threadOnTheChange, ...changes }],
      });
      yield* reviewCommit("h1", [onTheChange]);

      expect(threads()).toHaveLength(2);
      expect(statusComment()).toContain(`(<${threads()[1]?.url}>)`);
    }),
  );

  test(
    "is found among hundreds of others",
    effect(function* () {
      const others = Array.from({ length: 250 }, (_, line) => ({
        ...threadOnTheChange,
        line: line + 100,
      }));
      const { reviewCommit, postedReviews, statusComment } = yield* makeDiffWorld({
        reviewThreads: [...others, { ...threadOnTheChange, url: "https://github.com/found" }],
      });
      yield* reviewCommit("h1", [onTheChange]);

      expect(postedReviews()).toBe(0);
      expect(statusComment()).toContain("(<https://github.com/found>)");
    }),
  );
});

describe("a review that's no longer current", () => {
  test.each<[string, Partial<World>]>([
    ["there's a newer commit", { head: "h2" }],
    ["the pull request is closed", { state: "closed" }],
  ])(
    "isn't put on the diff when %s",
    effect(function* (_, updates) {
      const { world, pullRequests, pushCommit, answerReview, threads } = yield* makeDiffWorld();
      yield* pushCommit("h1");
      yield* answerReview("h1", [onTheChange]);
      Object.assign(world, updates);
      yield* pullRequests.runFindingComments;

      expect(threads()).toEqual([]);
      expect(pullRequests.jobTimes("finding-comments")).toEqual([]);
    }),
  );
});

describe("trouble with the comments", () => {
  test(
    "never doubles them, even when GitHub posts them but its answer gets lost",
    effect(function* () {
      const { pullRequests, world, pushCommit, answerReview, settle, ...results } =
        yield* makeDiffWorld({ loseAnswerTo: "AddReview" });
      yield* pushCommit("h1");
      yield* answerReview("h1", [onTheChange, onDeletedLine]);
      yield* Effect.exit(pullRequests.runFindingComments);
      expect(results.postedReviews()).toBe(1);
      expect(pullRequests.jobTimes("finding-comments")).toHaveLength(1);

      yield* settle;
      expect(results.postedReviews()).toBe(1);
      expect(results.threads()).toHaveLength(2);
      expect(results.statusComment()).toContain(`(<${world.reviewThreads[0]?.url}>)`);
    }),
  );

  test.each([
    ["a line", "UNPROCESSABLE", "Line could not be resolved"],
    ["the commit", "VALIDATION", "The commitOID is not part of the pull request"],
    ["our App", "FORBIDDEN", "Resource not accessible by integration"],
  ])(
    "is logged when GitHub refuses %s, and leaves everything in the status comment",
    effect(function* (_, type, message) {
      const { pullRequests, reviewCommit, threads, statusComment } = yield* makeDiffWorld({
        answersInstead: { AddReview: () => graphQlError(type, message) },
      });
      const logs = yield* logsDuring(reviewCommit("h1", [onTheChange]));

      expect(logs).toContainEqual({
        message: "GitHub refused the comments on the diff",
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "warpspeed.reason": expect.stringContaining(message),
      });
      expect(threads()).toEqual([]);
      expect(statusComment()).toContain(EFFECT_IN_FULL);
      expect(pullRequests.jobTimes("finding-comments")).toEqual([]);
    }),
  );

  test(
    "never holds up the check, which has everything in full until they're there",
    effect(function* () {
      const { world, pullRequests, settle, pushCommit, answerReview, threads, checkSummary } =
        yield* makeDiffWorld({
          answersInstead: {
            ReviewThreads: () => graphQlError("SERVICE_UNAVAILABLE", "Something went wrong"),
          },
        });
      yield* pushCommit("h1");
      yield* answerReview("h1", [onTheChange]);
      yield* pullRequests.runJobs;
      yield* Effect.exit(pullRequests.runFindingComments);
      expect(checkSummary()).toContain(EFFECT_IN_FULL);
      expect(pullRequests.jobTimes("finding-comments")).toHaveLength(1);

      world.answersInstead = {};
      yield* settle;
      expect(threads()).toHaveLength(1);
      expect(checkSummary()).not.toContain(EFFECT_IN_FULL);
    }),
  );

  const NOON = new Date("2026-01-01T12:00:00Z");

  test(
    "because of a rate limit makes only the comments wait",
    effectAt(NOON, function* () {
      const { world, pullRequests, reviewCommit, settle, threads, statusComment } =
        yield* makeDiffWorld({
          answersInstead: {
            AddReview: () => Response.json({}, { status: 403, headers: { "retry-after": "1800" } }),
          },
        });
      yield* reviewCommit("h1", [onTheChange]);
      expect(pullRequests.jobTimes("finding-comments")).toEqual([NOON.getTime() + 1_800_000]);
      expect(statusComment()).toContain(EFFECT_IN_FULL);

      world.answersInstead = {};
      yield* settle;
      expect(threads()).toHaveLength(1);
      expect(statusComment()).not.toContain(EFFECT_IN_FULL);
    }),
  );
});

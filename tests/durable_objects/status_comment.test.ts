import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { containsAppTag } from "../../src/github/tag.ts";
import type { ReviewOutcome } from "../../src/workflow/index.ts";
import { decodeReviewReport, type Finding } from "../../src/workflow/report.ts";
import { effect, effectAt, logsDuring } from "../support/effect.ts";
import {
  APP_SLUG,
  graphQlError,
  makeCommentPayload,
  type World,
} from "../support/fake_github.ts";
import { findingWith, reportThat } from "../support/reports.ts";
import { makeWorld } from "../support/world.ts";

const policyWith = ({ mode = "enforce", run = "manual" } = {}) => `
version: 1
mode: ${mode}
review_policy: { run: ${run} }
rules:
  - { name: Every change, paths: ["**"], auto_approve: { max_lines: 250 } }
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`;

const makeCommentWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const pullRequestWorld = yield* makeWorld({
    policy: policyWith(),
    teams: { "acme/payments": ["pat"] },
    ...changes,
  });
  const { github, pullRequests, finishReview, sendWebhook } = pullRequestWorld;
  const { world } = github;
  const { runJobs, runStatusComment } = pullRequests;

  const receiveUpdate = Effect.fnUntraced(function* (updates: Partial<World> = {}) {
    Object.assign(world, updates);
    yield* sendWebhook("pull_request", {
      pull_request: {
        number: 1,
        updated_at: "2026-01-01T00:00:00Z",
        head: { sha: world.head },
        base: { ref: world.base },
      },
    });
  });
  const receiveTagIn = (commentId: string) =>
    sendWebhook("issue_comment", {
      action: "created",
      issue: { number: 1, pull_request: {} },
      comment: makeCommentPayload({ node_id: commentId }),
    });
  const answerReview = (outcome: ReviewOutcome, findings?: ReadonlyArray<Finding>) =>
    finishReview(
      "h1",
      outcome === "errored"
        ? Effect.die(new Error("The container crashed"))
        : Effect.succeed(reportThat(outcome, findings)),
    );
  const settle = Effect.andThen(runJobs, runStatusComment);
  let tags = 0;

  return {
    ...pullRequestWorld,
    world,
    settle,
    receiveUpdate,
    receiveTag: receiveTagIn("IC_1"),
    updatePullRequest: (updates?: Partial<World>) =>
      Effect.andThen(receiveUpdate(updates), settle),
    reviewWith: (outcome: ReviewOutcome, findings?: ReadonlyArray<Finding>) =>
      Effect.gen(function* () {
        yield* receiveTagIn(`IC_${++tags}`);
        yield* runJobs;
        yield* answerReview(outcome, findings);
        yield* settle;
      }),
    comments: () =>
      world.comments.map(({ body }) => body.replace("<!-- warpspeed:status -->\n", "")),
    commentRequests: () => github.operations.filter((operation) => operation.includes("Comment")),
  };
});

const approvedByBen = { reviews: [{ id: 1, login: "ben" }] };
const SUGGESTION = "Tag `@acme-reviewer` in a comment to ask for a review.";

describe("the status comment", () => {
  test(
    "says what the check says, and is edited when that changes",
    effect(function* () {
      const { github, comments, commentRequests, updatePullRequest } = yield* makeCommentWorld();
      yield* updatePullRequest();
      const { title, summary } = github.checks()[0] ?? {};
      expect(comments()).toEqual([`### ⏳ ${title}\n\n${summary}\n\n${SUGGESTION}`]);

      yield* updatePullRequest(approvedByBen);
      expect(comments()).toEqual([`### ✅ Approved\n\n${github.checks()[0]?.summary}`]);
      expect(commentRequests()).toEqual(["Comments", "AddComment", "UpdateComment"]);
    }),
  );

  test(
    "isn't touched while nothing changes",
    effect(function* () {
      const { commentRequests, updatePullRequest } = yield* makeCommentWorld();
      yield* updatePullRequest();
      yield* updatePullRequest();

      expect(commentRequests()).toEqual(["Comments", "AddComment"]);
    }),
  );

  test(
    "only shows where a burst of changes ended up",
    effect(function* () {
      const { pullRequests, comments, commentRequests, ...actions } = yield* makeCommentWorld();
      yield* actions.receiveUpdate();
      yield* pullRequests.runJobs;
      yield* actions.receiveTag;
      yield* actions.settle;

      expect(commentRequests()).toEqual(["Comments", "AddComment"]);
      expect(comments()[0]).toStartWith("### ⏳ Reviewing\n\nA review of `h1` is running.");
    }),
  );

  test.each<[string, Partial<World>, string]>([
    ["on a draft", { draft: true }, "### ⏳ Waiting for approval"],
    ["in observe mode", { policy: policyWith({ mode: "observe" }) }, "### ℹ️ Observe mode: "],
    ["when the policy is broken", { policy: "version: 1" }, "### ❌ warpspeed.yml can't be used"],
  ])(
    "is written %s too",
    effect(function* (_, changes, start) {
      const { comments, updatePullRequest } = yield* makeCommentWorld(changes);
      yield* updatePullRequest();

      expect(comments()).toEqual([expect.stringMatching(new RegExp(`^${start}`))]);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["the pull request is closed", { state: "closed" }],
    ["the repository has no policy", { policy: undefined }],
  ])(
    "isn't written when %s",
    effect(function* (_, changes) {
      const { comments, updatePullRequest } = yield* makeCommentWorld(changes);
      yield* updatePullRequest();

      expect(comments()).toEqual([]);
    }),
  );

  test(
    "keeps its last state when the pull request closes",
    effect(function* () {
      const { comments, commentRequests, updatePullRequest } =
        yield* makeCommentWorld(approvedByBen);
      yield* updatePullRequest();
      yield* updatePullRequest({ state: "closed", reviews: [] });

      expect(comments()).toEqual([expect.stringContaining("Approved")]);
      expect(commentRequests()).toEqual(["Comments", "AddComment"]);
    }),
  );

  test(
    "isn't changed by the merge queue, whose check can say something else",
    effect(function* () {
      const { github, comments, settle, sendWebhook, ...actions } = yield* makeCommentWorld();
      yield* actions.updatePullRequest();
      const before = comments();
      yield* sendWebhook("merge_group", {
        merge_group: {
          head_sha: "queued",
          head_ref: "refs/heads/gh-readonly-queue/main/pr-1-929f8209",
        },
      });
      yield* settle;

      expect(github.checks().at(-1)).toMatchObject({ conclusion: "action_required" });
      expect(comments()).toEqual(before);
    }),
  );

  test(
    "comes back at the next change if someone deletes it",
    effect(function* () {
      const { world, comments, updatePullRequest } = yield* makeCommentWorld();
      yield* updatePullRequest();
      world.comments = [];
      yield* updatePullRequest();
      expect(comments()).toEqual([]);

      yield* updatePullRequest(approvedByBen);
      expect(comments()).toEqual([expect.stringContaining("Approved")]);
    }),
  );
});

describe("what a review found", () => {
  const capped = findingWith({ severity: "blocker", effect: "The customer is paid twice" });
  const renamed = findingWith({ severity: "nit", effect: "The name is misleading" });

  test(
    "is in the check and the comment, until there's a new commit",
    effect(function* () {
      const { github, comments, reviewWith, updatePullRequest } = yield* makeCommentWorld();
      yield* reviewWith("rejected", [capped]);
      expect(github.checks()[0]?.summary).toContain("The customer is paid twice");
      expect(comments()).toEqual([expect.stringContaining("The customer is paid twice")]);

      yield* updatePullRequest({ head: "h2" });
      expect(comments()).toEqual([expect.not.stringContaining("The customer is paid twice")]);
      expect(github.checks()).toMatchObject([
        { commit: "h1", summary: expect.stringContaining("The customer is paid twice") },
        { commit: "h2", summary: expect.not.stringContaining("The customer is paid twice") },
      ]);

      yield* updatePullRequest({ head: "h1" });
      expect(comments()).toEqual([expect.stringContaining("The customer is paid twice")]);
    }),
  );

  test(
    "is still why it was rejected after a later review passes",
    effect(function* () {
      const { comments, reviewWith } = yield* makeCommentWorld();
      yield* reviewWith("rejected", [capped]);
      yield* reviewWith("passed", [renamed]);

      expect(comments()).toEqual([expect.stringContaining("The customer is paid twice")]);
      expect(comments()).toEqual([expect.not.stringContaining("The name is misleading")]);
    }),
  );

  test(
    "never gets too long for GitHub, and doesn't tag the App",
    effect(function* () {
      const text = `@${APP_SLUG} `.repeat(60);
      const findings = Array.from({ length: 20 }, () =>
        findingWith({ severity: "blocker", trigger: text, effect: text, support: text }),
      );
      yield* decodeReviewReport(reportThat("rejected", findings));
      const { github, comments, reviewWith } = yield* makeCommentWorld();
      yield* reviewWith("rejected", findings);

      expect(github.checks()[0]?.summary).toContain("more didn't fit here.");
      expect(comments()).toEqual([expect.stringContaining("more didn't fit here.")]);
      expect(containsAppTag(comments()[0] ?? "", APP_SLUG)).toBe(false);
    }),
  );
});

describe("it suggests tagging the App", () => {
  test(
    "without tagging it itself, which would start a review",
    effect(function* () {
      const { comments, updatePullRequest } = yield* makeCommentWorld();
      yield* updatePullRequest();

      expect(comments()[0]).toEndWith(SUGGESTION);
      expect(containsAppTag(comments()[0] ?? "", APP_SLUG)).toBe(false);
    }),
  );

  test(
    "before there's a review, or after one that didn't finish",
    effect(function* () {
      const { comments, reviewWith, updatePullRequest } = yield* makeCommentWorld();
      yield* updatePullRequest();
      expect(comments()[0]).toEndWith(SUGGESTION);

      yield* reviewWith("errored");
      expect(comments()[0]).toEndWith(SUGGESTION);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["people already approved", approvedByBen],
    ["it's on a fork", { headRepositoryId: 99 }],
    [
      "a review will start by itself",
      { policy: policyWith({ run: "every_push" }), requiredChecks: ["Test"] },
    ],
    ["the policy is broken", { policy: "version: 1" }],
  ])(
    "but not when %s",
    effect(function* (_, changes) {
      const { comments, updatePullRequest } = yield* makeCommentWorld(changes);
      yield* updatePullRequest();

      expect(comments()).toHaveLength(1);
      expect(comments()[0]).not.toContain("Tag `@");
    }),
  );

  test.each<[string, ReviewOutcome, Partial<World>]>([
    ["passed", "passed", {}],
    ["passed, but needs a person", "passed", { files: [{ filename: "payments/a.ts" }] }],
    ["asked for a person", "rejected", {}],
  ])(
    "but not after a review that %s, because another can't change that",
    effect(function* (_, outcome, changes) {
      const { comments, reviewWith } = yield* makeCommentWorld(changes);
      yield* reviewWith(outcome);

      expect(comments()).toHaveLength(1);
      expect(comments()[0]).not.toContain("Tag `@");
    }),
  );
});

describe("trouble with the comment", () => {
  test(
    "never leaves it out of date, even when an edit's answer gets lost and the text changes back",
    effect(function* () {
      const { world, comments, updatePullRequest } = yield* makeCommentWorld();
      yield* updatePullRequest();
      const before = comments();
      const loseEveryAnswer = () => {
        world.comments = world.comments.map((comment) => ({ ...comment, body: "Edited" }));
        return new Response(null, { status: 501 });
      };
      world.answersInstead = { UpdateComment: loseEveryAnswer };
      yield* Effect.exit(updatePullRequest(approvedByBen));
      expect(comments()).toEqual(["Edited"]);

      world.answersInstead = {};
      yield* updatePullRequest({ reviews: [] });
      expect(comments()).toEqual(before);
    }),
  );

  const forbidden = () => graphQlError("FORBIDDEN", "Resource not accessible by integration");
  const isUnavailable = () => graphQlError("SERVICE_UNAVAILABLE", "Something went wrong");

  test(
    "never holds up a check, a tag or a review",
    effect(function* () {
      const { github, startedReviews, ...actions } = yield* makeCommentWorld({
        answersInstead: { AddComment: isUnavailable },
      });
      yield* Effect.exit(actions.updatePullRequest());
      yield* actions.receiveTag;
      yield* Effect.exit(actions.settle);

      expect(github.checks()[0]?.title).toBe("Reviewing");
      expect(github.commentsWith("EYES")).toEqual(["IC_1"]);
      expect(startedReviews()).toHaveLength(1);
    }),
  );

  test(
    "is retried when GitHub has a hiccup, and never doubles the comment",
    effect(function* () {
      const { world, pullRequests, comments, ...actions } = yield* makeCommentWorld({
        answersInstead: { Comments: isUnavailable },
      });
      yield* Effect.exit(actions.updatePullRequest());
      expect(pullRequests.jobTimes("status-comment")).toHaveLength(1);

      Object.assign(world, { answersInstead: {}, loseAnswerTo: "AddComment" });
      yield* Effect.exit(pullRequests.runStatusComment);
      expect(pullRequests.jobTimes("status-comment")).toHaveLength(1);

      yield* pullRequests.runStatusComment;
      expect(pullRequests.jobTimes("status-comment")).toEqual([]);
      expect(comments()).toHaveLength(1);
    }),
  );

  test(
    "is logged and left alone when GitHub refuses it, until something changes",
    effect(function* () {
      const { world, pullRequests, comments, commentRequests, updatePullRequest } =
        yield* makeCommentWorld({ answersInstead: { AddComment: forbidden } });
      const logs = yield* logsDuring(Effect.andThen(updatePullRequest(), updatePullRequest()));
      expect(logs).toContainEqual({
        message: "GitHub refused the status comment",
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "warpspeed.reason": expect.stringContaining("Resource not accessible by integration"),
      });
      expect(pullRequests.jobTimes("status-comment")).toEqual([]);
      expect(commentRequests()).toEqual(["Comments", "AddComment"]);

      world.answersInstead = {};
      yield* updatePullRequest(approvedByBen);
      expect(comments()).toEqual([expect.stringContaining("Approved")]);
    }),
  );

  const NOON = new Date("2026-01-01T12:00:00Z");
  const secondsAfterNoon = (seconds: number) => NOON.getTime() + seconds * 1000;

  test.each<[string, () => Response, number]>([
    [
      "a rate limit",
      () => Response.json({}, { status: 403, headers: { "retry-after": "1800" } }),
      1800,
    ],
    [
      "too many comments at once",
      () => graphQlError("UNPROCESSABLE", "was submitted too quickly"),
      60,
    ],
  ])(
    "because of %s makes only the comment wait, even if something changes meanwhile",
    effectAt(NOON, function* (_, refusal, wait) {
      const { world, github, pullRequests, comments, ...actions } = yield* makeCommentWorld({
        answersInstead: { AddComment: refusal },
      });
      yield* actions.updatePullRequest();
      expect(pullRequests.jobTimes("status-comment")).toEqual([secondsAfterNoon(wait)]);

      yield* actions.receiveUpdate(approvedByBen);
      expect(pullRequests.jobTimes()).toEqual([secondsAfterNoon(2)]);
      yield* pullRequests.runJobs;
      expect(github.checks()[0]?.title).toBe("Approved");
      expect(pullRequests.jobTimes("status-comment")).toEqual([secondsAfterNoon(wait)]);

      world.answersInstead = {};
      yield* pullRequests.runStatusComment;
      expect(comments()).toEqual([expect.stringContaining("Approved")]);
    }),
  );
});

import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { effect } from "../support/effect.ts";
import { makeCommentPayload, type World } from "../support/fake_github.ts";
import { reportThat } from "../support/reports.ts";
import { makeWorld, type ReviewerAnswer as Answer } from "../support/world.ts";

const policyWith = (reviewPolicy: string) => `
version: 1
mode: enforce
review_policy: { ${reviewPolicy} }
rules:
  - { name: Every change, paths: ["**"], auto_approve: { max_lines: 250 } }
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`;

const makeTagWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const reviewWorld = yield* makeWorld({
    policy: policyWith("run: manual"),
    teams: { "acme/payments": ["pat"] },
    requiredChecks: ["Test"],
    checkRuns: [{ name: "Test", conclusion: "success" }],
    ...changes,
  });
  const { github, pullRequests, startedReviews, stoppedReviews, finishReview, sendWebhook } =
    reviewWorld;
  const { world } = github;

  const receiveTag = (commentId: string) =>
    sendWebhook("issue_comment", {
      action: "created",
      issue: { number: 1, pull_request: {} },
      comment: makeCommentPayload({ node_id: commentId }),
    });
  const receiveUpdate = Effect.fnUntraced(function* (updates: Partial<World>) {
    Object.assign(world, updates);
    yield* sendWebhook("pull_request", { pull_request: pullRequestPayload(world) });
  });
  const enterMergeQueue = sendWebhook("merge_group", {
    merge_group: {
      head_sha: "queued",
      head_ref: "refs/heads/gh-readonly-queue/main/pr-1-929f8209",
    },
  });

  return {
    ...reviewWorld,
    reviewedCommits: () => startedReviews().map(({ revision }) => revision.head),
    stoppedCommits: () => stoppedReviews().map(({ revision }) => revision.head),
    titleOn: (sha: string) => github.checks().findLast(({ commit }) => commit === sha)?.title,
    receiveTag,
    receiveUpdate,
    tagApp: (commentId: string) => Effect.andThen(receiveTag(commentId), pullRequests.runJobs),
    updatePullRequest: (updates: Partial<World>) =>
      Effect.andThen(receiveUpdate(updates), pullRequests.runJobs),
    enterMergeQueue: Effect.andThen(enterMergeQueue, pullRequests.runJobs),
    answerReview: (commit: string, answer: Answer) =>
      Effect.andThen(finishReview(commit, answer), pullRequests.runJobs),
  };
});

const pullRequestPayload = ({ head, base }: Pick<World, "head" | "base">) => ({
  number: 1,
  updated_at: "2026-01-01T00:00:00Z",
  head: { sha: head },
  base: { ref: base },
});

const REVIEWING = "Reviewing";
const APPROVED = "Approved";
const WAITING = "Waiting for approval from anyone who isn't an author";

const passes: Answer = Effect.succeed(reportThat("passed"));
const rejects: Answer = Effect.succeed(reportThat("rejected"));
const crashes: Answer = Effect.die(new Error("The container crashed"));

const approvedByBen = { reviews: [{ id: 1, login: "ben" }] };

describe("a tag gets 👀 and starts a review", () => {
  const pull_request = pullRequestPayload({ head: "h1", base: "main" });

  test.each<[string, object]>([
    [
      "issue_comment",
      { action: "created", issue: { number: 1, pull_request: {} }, comment: makeCommentPayload() },
    ],
    [
      "pull_request_review_comment",
      { action: "created", pull_request, comment: makeCommentPayload() },
    ],
    ["pull_request_review", { action: "submitted", pull_request, review: makeCommentPayload() }],
  ])(
    "wherever it's written: %s",
    effect(function* (name, fields) {
      const { github, pullRequests, sendWebhook, ...results } = yield* makeTagWorld();
      yield* sendWebhook(name, fields);
      yield* pullRequests.runJobs;

      expect(github.commentsWith("EYES")).toEqual(["IC_1"]);
      expect(results.reviewedCommits()).toEqual(["h1"]);
      expect(results.titleOn("h1")).toBe(REVIEWING);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["reviews are manual", {}],
    ["it's a draft", { draft: true }],
    ["reviews skip its branch", { policy: policyWith("run: every_push, branches: [release]") }],
    ["reviews skip its files", { policy: policyWith('run: every_push, ignore_paths: ["src/**"]') }],
    ["the change is too large", { files: [{ filename: "a.ts", changes: 9000 }] }],
    ["its files need a person", { files: [{ filename: "payments/a.ts" }] }],
    ["people already approved it", approvedByBen],
    ["CI is still running", { policy: policyWith("run: every_push"), checkRuns: [] }],
    ["CI failed", { checkRuns: [{ name: "Test", conclusion: "failure" }] }],
  ])(
    "even when %s",
    effect(function* (_, changes) {
      const { github, reviewedCommits, tagApp } = yield* makeTagWorld(changes);
      yield* tagApp("IC_1");

      expect(github.commentsWith("EYES")).toEqual(["IC_1"]);
      expect(reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "even if its comment is gone by then, though that can't get 👀",
    effect(function* () {
      const { github, pullRequests, reviewedCommits, tagApp } = yield* makeTagWorld({
        deletedComments: ["IC_1"],
      });
      yield* tagApp("IC_1");

      expect(github.commentsWith("EYES")).toEqual([]);
      expect(reviewedCommits()).toEqual(["h1"]);
      expect(pullRequests.pendingJobs()).toBe(0);
    }),
  );
});

test.each<[string, Partial<World>]>([
  ["its author doesn't have write access", { readers: ["ana"] }],
  ["it's on a fork", { headRepositoryId: 99 }],
  ["the pull request is closed", { state: "closed" }],
])(
  "a tag gets no 👀 and starts nothing when %s",
  effect(function* (_, changes) {
    const { github, reviewedCommits, tagApp } = yield* makeTagWorld(changes);
    yield* tagApp("IC_1");

    expect(github.commentsWith("EYES")).toEqual([]);
    expect(reviewedCommits()).toEqual([]);
  }),
);

describe("a tag doesn't change who can approve:", () => {
  test.each<[string, Partial<World>, string]>([
    ["a small change only needs the review to pass", {}, APPROVED],
    [
      "payments still need their team",
      { files: [{ filename: "payments/a.ts" }] },
      "Waiting for approval from acme/payments",
    ],
    [
      "a large change still needs a person",
      { files: [{ filename: "a.ts", changes: 251 }] },
      WAITING,
    ],
  ])(
    "%s",
    effect(function* (_, changes, title) {
      const { answerReview, tagApp, titleOn } = yield* makeTagWorld(changes);
      yield* tagApp("IC_1");
      yield* answerReview("h1", passes);

      expect(titleOn("h1")).toBe(title);
    }),
  );

  test(
    "a manual review can raise concerns without revoking a policy approval",
    effect(function* () {
      const { github, titleOn, reviewedCommits, ...actions } = yield* makeTagWorld({
        policy:
          policyWith("run: manual") +
          '  - { name: Tools, paths: ["tools/**"], auto_approve: { skip_review: true } }',
        files: [{ filename: "tools/script.ts" }],
      });
      yield* actions.updatePullRequest({});
      expect(titleOn("h1")).toBe(APPROVED);
      expect(reviewedCommits()).toEqual([]);

      yield* actions.tagApp("IC_1");
      yield* actions.answerReview("h1", rejects);

      expect(reviewedCommits()).toEqual(["h1"]);
      expect(titleOn("h1")).toBe(APPROVED);
      expect(github.checks().at(-1)?.summary).toContain("This review doesn't affect approval.");
      expect(github.operations).not.toContain("DismissReview");
      expect(github.world.reviews).toHaveLength(1);
    }),
  );

  test(
    "what people approved stays approved, whatever the review says",
    effect(function* () {
      const { titleOn, ...actions } = yield* makeTagWorld(approvedByBen);
      yield* actions.tagApp("IC_1");
      expect(titleOn("h1")).toBe(APPROVED);

      yield* actions.enterMergeQueue;
      expect(titleOn("queued")).toBe(APPROVED);

      yield* actions.answerReview("h1", rejects);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );
});

describe("tagging a commit that's being reviewed", () => {
  test(
    "keeps that review and doesn't start another",
    effect(function* () {
      const { github, pullRequests, ...world } = yield* makeTagWorld();
      yield* world.receiveTag("IC_1");
      yield* world.receiveTag("IC_2");
      yield* pullRequests.runJobs;
      yield* world.tagApp("IC_3");

      expect(github.commentsWith("EYES")).toEqual(["IC_1", "IC_2", "IC_3"]);
      expect(world.reviewedCommits()).toEqual(["h1"]);
      expect(world.stoppedCommits()).toEqual([]);

      yield* world.answerReview("h1", rejects);
      yield* world.updatePullRequest({});
      expect(world.reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "keeps an automatic review going when the policy would stop it",
    effect(function* () {
      const { reviewedCommits, stoppedCommits, tagApp, updatePullRequest } = yield* makeTagWorld({
        policy: policyWith("run: every_push"),
      });
      yield* updatePullRequest({});
      yield* tagApp("IC_1");
      yield* updatePullRequest({ draft: true });
      yield* updatePullRequest(approvedByBen);

      expect(reviewedCommits()).toEqual(["h1"]);
      expect(stoppedCommits()).toEqual([]);
    }),
  );
});

describe("tagging a commit that was already reviewed", () => {
  test.each<[string, Answer, Answer, string, string]>([
    ["was rejected, so passing now isn't enough", rejects, passes, REVIEWING, WAITING],
    ["crashed, so passing now is enough", crashes, passes, REVIEWING, APPROVED],
    ["passed, which stands until a rejection", passes, rejects, APPROVED, WAITING],
    ["passed, which a crash doesn't undo", passes, crashes, APPROVED, APPROVED],
  ])(
    "reviews it again when it %s",
    effect(function* (_, firstAnswer, secondAnswer, titleDuring, titleAfter) {
      const { answerReview, reviewedCommits, tagApp, titleOn } = yield* makeTagWorld();
      yield* tagApp("IC_1");
      yield* answerReview("h1", firstAnswer);
      yield* tagApp("IC_2");
      expect(reviewedCommits()).toEqual(["h1", "h1"]);
      expect(titleOn("h1")).toBe(titleDuring);

      yield* answerReview("h1", secondAnswer);
      expect(titleOn("h1")).toBe(titleAfter);
    }),
  );

  test(
    "doesn't happen when GitHub only delivers the same tag again",
    effect(function* () {
      const { github, answerReview, reviewedCommits, tagApp } = yield* makeTagWorld();
      yield* tagApp("IC_1");
      yield* answerReview("h1", rejects);
      yield* tagApp("IC_1");

      expect(github.commentsWith("EYES")).toEqual(["IC_1"]);
      expect(reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "can't undo a rejection, even after pushing something else and going back",
    effect(function* () {
      const { answerReview, tagApp, titleOn, updatePullRequest } = yield* makeTagWorld();
      yield* tagApp("IC_1");
      yield* answerReview("h1", rejects);
      yield* updatePullRequest({ head: "h2" });
      yield* updatePullRequest({ head: "h1" });
      yield* tagApp("IC_2");
      yield* answerReview("h1", passes);

      expect(titleOn("h1")).toBe(WAITING);
    }),
  );
});

describe("a tagged review", () => {
  test(
    "restarts when something is pushed, but not once it's finished",
    effect(function* () {
      const { titleOn, reviewedCommits, stoppedCommits, ...actions } = yield* makeTagWorld();
      yield* actions.tagApp("IC_1");
      yield* actions.updatePullRequest({ head: "h2" });
      expect(reviewedCommits()).toEqual(["h1", "h2"]);
      expect(stoppedCommits()).toEqual(["h1"]);
      expect(titleOn("h2")).toBe(REVIEWING);

      yield* actions.answerReview("h2", passes);
      yield* actions.updatePullRequest({ head: "h3" });
      expect(reviewedCommits()).toEqual(["h1", "h2"]);
      expect(titleOn("h3")).toBe(WAITING);
    }),
  );

  test(
    "still restarts if we crash after stopping the old one",
    effect(function* () {
      const { pullRequests, reviewedCommits, tagApp, updatePullRequest } = yield* makeTagWorld();
      yield* tagApp("IC_1");
      pullRequests.saveIn("42/1", "latest-review", undefined);
      yield* updatePullRequest({ head: "h2" });

      expect(reviewedCommits()).toEqual(["h1", "h2"]);
    }),
  );

  test(
    "keeps its tag open when the review it replaced reports back late",
    effect(function* () {
      const { refuseToStopReviews, reviewedCommits, ...actions } = yield* makeTagWorld();
      refuseToStopReviews();
      yield* actions.tagApp("IC_1");
      yield* actions.updatePullRequest({ head: "h2" });
      yield* actions.answerReview("h1", passes);
      yield* actions.updatePullRequest({ head: "h3" });

      expect(reviewedCommits()).toEqual(["h1", "h2", "h3"]);
    }),
  );

  test(
    "is only stopped by closing the pull request, and doesn't come back when that's reopened",
    effect(function* () {
      const { reviewedCommits, stoppedCommits, tagApp, updatePullRequest } = yield* makeTagWorld();
      yield* tagApp("IC_1");
      yield* updatePullRequest({ draft: true });
      yield* updatePullRequest({ ...approvedByBen, checkRuns: [] });
      expect(stoppedCommits()).toEqual([]);

      yield* updatePullRequest({ state: "closed" });
      expect(stoppedCommits()).toEqual(["h1"]);

      yield* updatePullRequest({ state: "open" });
      expect(reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "isn't repeated when its result arrives in the middle of an evaluation",
    effect(function* () {
      const { github, pullRequests, finishReview, reviewedCommits, ...actions } =
        yield* makeTagWorld();
      yield* actions.tagApp("IC_1");
      yield* actions.receiveUpdate({});
      github.world.beforeEach = (request) => {
        if (!request.includes("/compare/")) return;
        github.world.beforeEach = () => {};
        Effect.runFork(Effect.orDie(finishReview("h1", passes)));
      };
      yield* pullRequests.runJobs;
      yield* pullRequests.runJobs;

      expect(reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "is given up on like any other, and can be asked for again",
    effect(function* () {
      const { pullRequests, reviewedCommits, tagApp, titleOn } = yield* makeTagWorld();
      yield* tagApp("IC_1");
      yield* pullRequests.runReviewDeadline;
      yield* pullRequests.runJobs;
      expect(reviewedCommits()).toEqual(["h1"]);
      expect(titleOn("h1")).toBe(WAITING);

      yield* tagApp("IC_2");
      expect(reviewedCommits()).toEqual(["h1", "h1"]);
    }),
  );

  test.each<[string, Answer, Array<string>]>([
    ["counts as the only one", passes, ["h1"]],
    ["that crashes doesn't count as the only one", crashes, ["h1", "h2"]],
  ])(
    "%s when the policy reviews once",
    effect(function* (_, answer, expected) {
      const { answerReview, reviewedCommits, tagApp, updatePullRequest } = yield* makeTagWorld({
        policy: policyWith("run: once"),
        draft: true,
      });
      yield* tagApp("IC_1");
      yield* answerReview("h1", answer);
      yield* updatePullRequest({ head: "h2", draft: false });

      expect(reviewedCommits()).toEqual(expected);
    }),
  );
});

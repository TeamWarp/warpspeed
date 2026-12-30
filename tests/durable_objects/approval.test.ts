import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { effect, effectAt, logsDuring } from "../support/effect.ts";
import { APP_SLUG, graphQlError, makeCommentPayload, type World } from "../support/fake_github.ts";
import { reportThat } from "../support/reports.ts";
import { makeWorld, type ReviewerAnswer } from "../support/world.ts";

const policyWith = ({ mode = "enforce", drafts = false, dismissesApp = true } = {}) => `
version: 1
mode: ${mode}
review_policy: { run: every_push, drafts: ${drafts} }
rules:
  - name: Every change
    paths: ["**"]
    auto_approve: { max_lines: 250 }
    dismiss_stale: { app: ${dismissesApp} }
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`;

const keepsApprovals = { policy: policyWith({ dismissesApp: false }) };

const makeApprovalWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const pullRequestWorld = yield* makeWorld({
    policy: policyWith(),
    teams: { "acme/payments": ["pat"] },
    ...changes,
  });
  const { github, pullRequests, startedReviews, finishReview, sendWebhook } = pullRequestWorld;
  const { world } = github;

  const pullRequestPayload = () => ({
    number: 1,
    updated_at: "2026-01-01T00:00:00Z",
    head: { sha: world.head },
    base: { ref: world.base },
  });
  const receiveUpdate = Effect.fnUntraced(function* (updates: Partial<World> = {}) {
    Object.assign(world, updates);
    yield* sendWebhook("pull_request", { pull_request: pullRequestPayload() });
  });
  const receiveReviewEvent = (action: string, id: number) =>
    sendWebhook("pull_request_review", {
      action,
      pull_request: pullRequestPayload(),
      review: makeCommentPayload({ id, body: null }),
    });
  const tagApp = Effect.andThen(
    sendWebhook("issue_comment", {
      action: "created",
      issue: { number: 1, pull_request: {} },
      comment: makeCommentPayload(),
    }),
    pullRequests.runJobs,
  );
  const updatePullRequest = (updates?: Partial<World>) =>
    Effect.andThen(receiveUpdate(updates), pullRequests.runJobs);
  const pushCommit = (head: string, updates: Partial<World> = {}) =>
    updatePullRequest({ head, ...updates });
  const answerReview = (commit: string, answer: ReviewerAnswer) =>
    Effect.andThen(finishReview(commit, answer), pullRequests.runJobs);
  const dismissByHand = Effect.fnUntraced(function* (id: number) {
    world.reviews = world.reviews.map((review) =>
      review.id === id ? { ...review, state: "DISMISSED" } : review,
    );
    yield* receiveReviewEvent("dismissed", id);
    yield* pullRequests.runJobs;
  });
  const enterMergeQueue = Effect.andThen(
    sendWebhook("merge_group", {
      merge_group: {
        head_sha: "queued",
        head_ref: "refs/heads/gh-readonly-queue/main/pr-1-929f8209",
      },
    }),
    pullRequests.runJobs,
  );
  const latestCheckOn = (sha: string) => github.checks().findLast(({ commit }) => commit === sha);

  return {
    ...pullRequestWorld,
    world,
    receiveUpdate,
    receiveReviewEvent,
    tagApp,
    updatePullRequest,
    pushCommit,
    answerReview,
    dismissByHand,
    enterMergeQueue,
    reviewedCommits: () => startedReviews().map(({ revision }) => revision.head),
    latestCheckOn,
    titleOn: (sha: string) => latestCheckOn(sha)?.title,
    approvalWrites: () =>
      github.operations.filter((name) => name === "ApprovePullRequest" || name === "DismissReview"),
  };
});

const makeApprovedWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const approvalWorld = yield* makeApprovalWorld(changes);
  yield* approvalWorld.pushCommit("h1");
  yield* approvalWorld.answerReview("h1", passes);
  expect(approvalWorld.world.reviews.at(-1)).toMatchObject({ login: OUR_LOGIN, commit: "h1" });
  expect(approvalWorld.titleOn("h1")).toBe(APPROVED);

  return approvalWorld;
});

const passes = Effect.succeed(reportThat("passed"));
const rejects = Effect.succeed(reportThat("rejected"));

const OUR_LOGIN = `${APP_SLUG}[bot]`;
const APPROVED = "Approved";
const REVIEWING = "Reviewing";
const WAITING = "Waiting for approval from anyone who isn't an author";
const REFUSED = "GitHub refused the App's approval";

const byAna = { id: 50, login: "ana" };
const isUnavailable = () => graphQlError("SERVICE_UNAVAILABLE", "Something went wrong");
const forbidden = () => graphQlError("FORBIDDEN", "Resource not accessible by integration");

describe("approval without review", () => {
  const toolsRule = `  - name: Tools
    paths: ["tools/**"]
    auto_approve: { skip_review: true }
    dismiss_stale: false
`;
  const toolsFile = { filename: "tools/script.ts" };
  const trusted = {
    policy: policyWith({ dismissesApp: false }) + toolsRule,
    files: [toolsFile],
  };

  test(
    "approves once without a workflow, even after repeated events",
    effect(function* () {
      const { reviewedCommits, approvalWrites, latestCheckOn, ...actions } =
        yield* makeApprovalWorld({ ...trusted, files: [{ ...toolsFile, changes: 10_000 }] });
      yield* actions.pushCommit("h1");
      yield* actions.updatePullRequest();

      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
      expect(reviewedCommits()).toEqual([]);
      expect(latestCheckOn("h1")).toMatchObject({ conclusion: "success", title: APPROVED });
      expect(latestCheckOn("h1")?.summary).toContain("✅ Every change | Covered by policy");
      expect(latestCheckOn("h1")?.summary).toContain("✅ Tools | Covered by policy");
    }),
  );

  test(
    "withdraws the approval on a mixed push even when every rule keeps stale approvals",
    effect(function* () {
      const { world, reviewedCommits, titleOn, ...actions } = yield* makeApprovalWorld({
        ...trusted,
        policy: trusted.policy.replace("every_push", "once"),
      });
      yield* actions.pushCommit("h1");
      yield* actions.updatePullRequest();
      yield* actions.pushCommit("h2", { files: [toolsFile, { filename: "src/app.ts" }] });

      expect(world.reviews).toMatchObject([
        {
          commit: "h1",
          state: "DISMISSED",
          dismissalMessage: "This change no longer qualifies for approval without review.",
        },
      ]);
      expect(titleOn("h2")).toBe(REVIEWING);
      expect(reviewedCommits()).toEqual(["h2"]);

      yield* actions.answerReview("h2", passes);
      expect(world.reviews.at(-1)).toMatchObject({ commit: "h2", login: OUR_LOGIN });
      expect(titleOn("h2")).toBe(APPROVED);
    }),
  );

  test(
    "recovers a lost approval response without letting it cover a later untrusted change",
    effect(function* () {
      const { pullRequests, approvalWrites, pushCommit, titleOn } = yield* makeApprovalWorld({
        ...trusted,
        loseAnswerTo: "ApprovePullRequest",
      });
      yield* Effect.exit(pushCommit("h1"));
      yield* pullRequests.runJobs;
      expect(titleOn("h1")).toBe(APPROVED);

      yield* pushCommit("h2", { files: [toolsFile, { filename: "src/app.ts" }] });
      expect(approvalWrites()).toEqual(["ApprovePullRequest", "DismissReview"]);
      expect(titleOn("h2")).toBe(REVIEWING);
    }),
  );

  test(
    "withdraws the approval when a human-only path is added",
    effect(function* () {
      const { approvalWrites, pushCommit, reviewedCommits, titleOn } =
        yield* makeApprovalWorld(trusted);
      yield* pushCommit("h1");
      yield* pushCommit("h2", { files: [toolsFile, { filename: "payments/a.ts" }] });

      expect(approvalWrites()).toEqual(["ApprovePullRequest", "DismissReview"]);
      expect(reviewedCommits()).toEqual([]);
      expect(titleOn("h2")).toBe("Waiting for approval from acme/payments");
    }),
  );

  test(
    "stops an obsolete review when a push leaves only trusted files",
    effect(function* () {
      const { pushCommit, reviewedCommits, commitsWithDestroyedContainers, titleOn } =
        yield* makeApprovalWorld({ policy: trusted.policy });
      yield* pushCommit("h1");
      yield* pushCommit("h2", { files: [toolsFile] });

      expect(reviewedCommits()).toEqual(["h1"]);
      expect(commitsWithDestroyedContainers()).toEqual(["h1"]);
      expect(titleOn("h2")).toBe(APPROVED);
    }),
  );

  test(
    "waits for a draft to be ready and respects a dismissal until a new commit",
    effect(function* () {
      const { approvalWrites, reviewedCommits, titleOn, ...actions } = yield* makeApprovalWorld({
        ...trusted,
        draft: true,
      });
      yield* actions.pushCommit("h1");
      expect(approvalWrites()).toEqual([]);
      expect(titleOn("h1")).toBe("Ready to approve once this isn't a draft");

      yield* actions.updatePullRequest({ draft: false });
      yield* actions.dismissByHand(1);
      yield* actions.updatePullRequest();
      expect(titleOn("h1")).toBe(WAITING);
      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);

      yield* actions.pushCommit("h2");
      expect(approvalWrites()).toEqual(["ApprovePullRequest", "ApprovePullRequest"]);
      expect(reviewedCommits()).toEqual([]);
    }),
  );

  test(
    "only previews the approval in observe mode",
    effect(function* () {
      const { pushCommit, reviewedCommits, approvalWrites, latestCheckOn } =
        yield* makeApprovalWorld({
          ...trusted,
          policy: policyWith({ mode: "observe" }) + toolsRule,
        });
      yield* pushCommit("h1");

      expect(approvalWrites()).toEqual([]);
      expect(reviewedCommits()).toEqual([]);
      expect(latestCheckOn("h1")).toMatchObject({
        conclusion: "neutral",
        title: "Observe mode: Approved",
      });
    }),
  );
});

describe("a review that passes", () => {
  test(
    "makes the App approve that commit once, however many events follow",
    effect(function* () {
      const { world, pullRequests, approvalWrites, ...actions } = yield* makeApprovedWorld();
      yield* actions.receiveReviewEvent("submitted", 1);
      yield* pullRequests.runJobs;
      yield* actions.updatePullRequest();

      expect(world.reviews).toEqual([{ id: 1, login: OUR_LOGIN, commit: "h1" }]);
      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
    }),
  );

  test(
    "approves alongside a person who was faster",
    effect(function* () {
      const { world, titleOn, ...actions } = yield* makeApprovalWorld();
      yield* actions.pushCommit("h1");
      yield* actions.updatePullRequest({ reviews: [byAna] });
      expect(titleOn("h1")).toBe(APPROVED);

      yield* actions.answerReview("h1", passes);
      expect(world.reviews).toEqual([byAna, { id: 51, login: OUR_LOGIN, commit: "h1" }]);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "isn't paid for when people approved before it could start",
    effect(function* () {
      const { reviewedCommits, approvalWrites, pushCommit } = yield* makeApprovalWorld({
        reviews: [byAna],
      });
      yield* pushCommit("h1");

      expect(reviewedCommits()).toEqual([]);
      expect(approvalWrites()).toEqual([]);
    }),
  );

  test(
    "never makes the App approve what needs an owner",
    effect(function* () {
      const { approvalWrites, titleOn, ...actions } = yield* makeApprovalWorld({
        files: [{ filename: "payments/refund.ts" }],
      });
      yield* actions.pushCommit("h1");
      yield* actions.tagApp;
      yield* actions.answerReview("h1", passes);

      expect(approvalWrites()).toEqual([]);
      expect(titleOn("h1")).toBe("Waiting for approval from acme/payments");
    }),
  );
});

describe("a push after the App approved", () => {
  test(
    "dismisses that approval and says why, then the App approves the new commit",
    effect(function* () {
      const { world, titleOn, pushCommit, answerReview } = yield* makeApprovedWorld();
      yield* pushCommit("h2");
      expect(world.reviews).toMatchObject([
        {
          id: 1,
          state: "DISMISSED",
          dismissalMessage: "This approval was for an earlier version of the change.",
        },
      ]);
      expect(titleOn("h2")).toBe(REVIEWING);

      yield* answerReview("h2", passes);
      expect(world.reviews).toMatchObject([{ id: 1 }, { id: 2, commit: "h2" }]);
      expect(titleOn("h2")).toBe(APPROVED);
    }),
  );

  test(
    "keeps it if the policy says so, and the check passes all along",
    effect(function* () {
      const { world, github, approvalWrites, ...actions } =
        yield* makeApprovedWorld(keepsApprovals);
      yield* actions.pushCommit("h2");
      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
      expect(actions.titleOn("h2")).toBe(APPROVED);

      yield* actions.answerReview("h2", passes);
      expect(world.reviews).toEqual([
        { id: 1, login: OUR_LOGIN, commit: "h1" },
        { id: 2, login: OUR_LOGIN, commit: "h2" },
      ]);
      expect(github.checks().filter(({ commit }) => commit === "h2")).toMatchObject([
        { conclusion: "success", title: APPROVED },
      ]);
    }),
  );

  test(
    "dismisses every approval that was kept once a review rejects it",
    effect(function* () {
      const { world, titleOn, ...actions } = yield* makeApprovedWorld(keepsApprovals);
      yield* actions.pushCommit("h2");
      yield* actions.answerReview("h2", passes);
      yield* actions.pushCommit("h3");
      yield* actions.answerReview("h3", rejects);

      const dismissed = {
        state: "DISMISSED",
        dismissalMessage: "The review of `h3` asked for a person to look at it.",
      };
      expect(world.reviews).toMatchObject([dismissed, dismissed]);
      expect(titleOn("h3")).toBe(WAITING);
    }),
  );

  test.each<[string, Partial<World>, string]>([
    ["reaches files that need an owner", { files: [{ filename: "payments/a.ts" }] }, "payments"],
    ["gets too large", { files: [{ filename: "a.ts", changes: 300 }] }, "anyone"],
    ["changes the policy", { files: [{ filename: "warpspeed.yml" }] }, "anyone"],
  ])(
    "dismisses it even if the policy keeps approvals when the change %s",
    effect(function* (_, updates, approver) {
      const { world, titleOn, pushCommit } = yield* makeApprovedWorld({
        ...keepsApprovals,
        proposedPolicy: policyWith(),
      });
      yield* pushCommit("h2", updates);

      expect(world.reviews).toMatchObject([
        {
          state: "DISMISSED",
          dismissalMessage: "This change now needs a person to approve it.",
        },
      ]);
      expect(titleOn("h2")).toContain(approver);
    }),
  );

  test(
    "never dismisses anyone else's approval",
    effect(function* () {
      const byHelper = { id: 60, login: "helper[bot]", commit: "h1" };
      const byAnaToo = { ...byAna, commit: "h1" };
      const { world, pushCommit } = yield* makeApprovedWorld({ reviews: [byHelper] });
      const [, ours] = world.reviews;
      world.reviews = [...world.reviews, byAnaToo];
      yield* pushCommit("h2", { files: [{ filename: "payments/a.ts" }] });

      expect(world.reviews).toEqual([
        byHelper,
        {
          ...ours!,
          state: "DISMISSED",
          dismissalMessage: "This change now needs a person to approve it.",
        },
        byAnaToo,
      ]);
    }),
  );
});

describe("when someone dismisses the App's approval", () => {
  test(
    "it stays dismissed until there's a new commit, even if someone asks for another review",
    effect(function* () {
      const { world, approvalWrites, titleOn, latestCheckOn, ...actions } =
        yield* makeApprovedWorld();
      yield* actions.dismissByHand(1);
      yield* actions.updatePullRequest();
      expect(titleOn("h1")).toBe(WAITING);
      expect(latestCheckOn("h1")?.summary).toContain("someone dismissed the App's approval");

      yield* actions.tagApp;
      yield* actions.answerReview("h1", passes);
      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
      expect(titleOn("h1")).toBe(WAITING);

      yield* actions.pushCommit("h2");
      yield* actions.answerReview("h2", passes);
      expect(world.reviews).toMatchObject([
        { state: "DISMISSED", commit: "h1" },
        { id: 2, commit: "h2" },
      ]);
      expect(titleOn("h2")).toBe(APPROVED);
    }),
  );

  test(
    "its earlier approvals are dismissed too",
    effect(function* () {
      const { world, titleOn, ...actions } = yield* makeApprovedWorld(keepsApprovals);
      yield* actions.pushCommit("h2");
      yield* actions.answerReview("h2", passes);
      yield* actions.dismissByHand(2);

      expect(world.reviews).toMatchObject([
        { id: 1, dismissalMessage: "Someone dismissed the App's latest approval." },
        { id: 2, state: "DISMISSED" },
      ]);
      expect(titleOn("h2")).toBe(WAITING);
    }),
  );

  test(
    "that's told apart from our own dismissals, so going back to a commit approves it again",
    effect(function* () {
      const { world, titleOn, pushCommit } = yield* makeApprovedWorld();
      yield* pushCommit("h2");
      yield* pushCommit("h1");

      expect(world.reviews).toMatchObject([
        { id: 1, state: "DISMISSED" },
        { id: 2, commit: "h1" },
      ]);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );
});

describe("the App never approves", () => {
  test(
    "in observe mode, though the check shows it would",
    effect(function* () {
      const { approvalWrites, titleOn, ...actions } = yield* makeApprovalWorld({
        policy: policyWith({ mode: "observe" }),
      });
      yield* actions.pushCommit("h1");
      yield* actions.answerReview("h1", passes);

      expect(approvalWrites()).toEqual([]);
      expect(titleOn("h1")).toBe("Observe mode: Approved");
    }),
  );

  test(
    "a draft, until it's ready",
    effect(function* () {
      const { world, approvalWrites, titleOn, ...actions } = yield* makeApprovalWorld({
        policy: policyWith({ drafts: true }),
        draft: true,
      });
      yield* actions.pushCommit("h1");
      yield* actions.answerReview("h1", passes);
      expect(approvalWrites()).toEqual([]);
      expect(titleOn("h1")).toBe("Ready to approve once this isn't a draft");

      yield* actions.updatePullRequest({ draft: false });
      expect(world.reviews).toMatchObject([{ login: OUR_LOGIN, commit: "h1" }]);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["a closed pull request", { state: "closed" }],
    ["a merged pull request", { state: "merged" }],
    ["a fork", { headRepositoryId: 99 }],
  ])(
    "%s, even if its review had already passed",
    effect(function* (_, changes) {
      const { world, pullRequests, approvalWrites, ...actions } = yield* makeApprovalWorld();
      yield* actions.pushCommit("h1");
      yield* actions.finishReview("h1", passes);
      Object.assign(world, changes);
      yield* pullRequests.runJobs;

      expect(approvalWrites()).toEqual([]);
    }),
  );
});

describe("approvals are left as they are", () => {
  test.each<[string, Partial<World>]>([
    [
      "in observe mode",
      { policy: policyWith({ mode: "observe" }), files: [{ filename: "payments/a.ts" }] },
    ],
    ["when the pull request closes", { state: "closed", head: "h2" }],
    ["when it's merged", { state: "merged", head: "h2" }],
    ["while the policy is broken", { policy: "version: 1", head: "h2" }],
  ])(
    "%s",
    effect(function* (_, updates) {
      const { world, updatePullRequest, approvalWrites } = yield* makeApprovedWorld();
      yield* updatePullRequest(updates);

      expect(world.reviews).toEqual([{ id: 1, login: OUR_LOGIN, commit: "h1" }]);
      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
    }),
  );

  test(
    "by the merge queue, which refuses what GitHub doesn't have an approval for",
    effect(function* () {
      const { world, approvalWrites, titleOn, latestCheckOn, ...actions } =
        yield* makeApprovalWorld({ answersInstead: { ApprovePullRequest: forbidden } });
      yield* actions.pushCommit("h1");
      yield* actions.answerReview("h1", passes);
      world.answersInstead = {};
      yield* actions.enterMergeQueue;

      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
      expect(latestCheckOn("queued")).toMatchObject({ conclusion: "action_required" });
    }),
  );
});

test(
  "removing the policy dismisses the App's approvals, and writes nothing else",
  effect(function* () {
    const { world, github, updatePullRequest, approvalWrites } = yield* makeApprovedWorld();
    const checksBefore = github.checks();
    yield* updatePullRequest({ policy: undefined });
    yield* updatePullRequest();

    expect(world.reviews).toMatchObject([
      { dismissalMessage: "This repository doesn't have a warpspeed.yml anymore." },
    ]);
    expect(approvalWrites()).toEqual(["ApprovePullRequest", "DismissReview"]);
    expect(github.checks()).toEqual(checksBefore);
  }),
);

describe("something changes while the App is about to approve", () => {
  test.each<[string, Partial<World>, string, string]>([
    ["a push", { head: "h2" }, "h2", REVIEWING],
    ["a new target branch", { base: "release" }, "h1", REVIEWING],
    ["it becomes a draft", { draft: true }, "h1", "Ready to approve once this isn't a draft"],
  ])(
    "so it looks again instead of approving: %s",
    effect(function* (_, updates, commit, title) {
      const { world, pullRequests, approvalWrites, titleOn, ...actions } =
        yield* makeApprovalWorld();
      yield* actions.pushCommit("h1");
      yield* actions.finishReview("h1", passes);
      let queries = 0;
      world.beforeEach = (request) => {
        if (request === "POST /graphql" && ++queries === 2) Object.assign(world, updates);
      };
      yield* pullRequests.runJobs;

      expect(approvalWrites()).toEqual([]);
      expect(titleOn(commit)).toBe(title);
    }),
  );
});

describe("when GitHub's answer gets lost", () => {
  test(
    "the App doesn't approve twice",
    effect(function* () {
      const { world, pullRequests, approvalWrites, titleOn, ...actions } = yield* makeApprovalWorld(
        { loseAnswerTo: "ApprovePullRequest" },
      );
      yield* actions.pushCommit("h1");
      yield* Effect.exit(actions.answerReview("h1", passes));
      expect(titleOn("h1")).toBe(REVIEWING);
      expect(pullRequests.pendingJobs()).toBe(1);

      yield* pullRequests.runJobs;
      expect(world.reviews).toHaveLength(1);
      expect(approvalWrites()).toEqual(["ApprovePullRequest"]);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "a dismissal isn't mistaken for someone else's",
    effect(function* () {
      const { world, pullRequests, approvalWrites, titleOn, ...actions } =
        yield* makeApprovedWorld();
      world.loseAnswerTo = "DismissReview";
      yield* Effect.exit(actions.pushCommit("h2"));
      yield* pullRequests.runJobs;
      expect(approvalWrites()).toEqual(["ApprovePullRequest", "DismissReview"]);
      expect(titleOn("h2")).toBe(REVIEWING);

      yield* actions.pushCommit("h1");
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );
});

describe("while GitHub can't dismiss an approval", () => {
  test(
    "the check already stops passing",
    effect(function* () {
      const { world, pullRequests, titleOn, ...actions } = yield* makeApprovedWorld({
        answersInstead: { DismissReview: isUnavailable },
      });
      yield* actions.tagApp;
      yield* Effect.exit(actions.answerReview("h1", rejects));
      expect(world.reviews[0]?.state).toBeUndefined();
      expect(titleOn("h1")).toBe(WAITING);

      world.answersInstead = {};
      yield* pullRequests.runJobs;
      expect(world.reviews[0]?.state).toBe("DISMISSED");
      expect(pullRequests.pendingJobs()).toBe(0);
    }),
  );

  test(
    "it never counts again, even for a later commit that would have kept it",
    effect(function* () {
      const { world, titleOn, ...actions } = yield* makeApprovedWorld(keepsApprovals);
      yield* actions.pushCommit("h2");
      expect(titleOn("h2")).toBe(APPROVED);

      world.answersInstead = { DismissReview: isUnavailable };
      yield* Effect.exit(actions.answerReview("h2", rejects));
      yield* Effect.exit(actions.pushCommit("h3"));
      expect(world.reviews[0]?.state).toBeUndefined();
      expect(titleOn("h3")).not.toBe(APPROVED);

      world.answersInstead = {};
      yield* actions.updatePullRequest();
      expect(world.reviews[0]?.state).toBe("DISMISSED");
      expect(titleOn("h3")).toBe(REVIEWING);
    }),
  );
});

describe("when GitHub refuses", () => {
  test(
    "an approval, the check asks for a person, doesn't flicker, and recovers",
    effect(function* () {
      const { world, github, latestCheckOn, titleOn, ...actions } = yield* makeApprovalWorld({
        answersInstead: { ApprovePullRequest: forbidden },
      });
      yield* actions.pushCommit("h1");
      const logs = yield* logsDuring(actions.answerReview("h1", passes));
      expect(latestCheckOn("h1")).toMatchObject({ conclusion: "action_required", title: REFUSED });
      expect(latestCheckOn("h1")?.summary).toContain("Resource not accessible by integration");
      expect(logs).toContainEqual({
        message: "GitHub refused an approval",
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "warpspeed.reason": expect.stringContaining("Resource not accessible by integration"),
      });

      const checkWrites = () => github.requests.filter((request) => request.includes("check-runs"));
      const writesBefore = checkWrites().length;
      yield* actions.updatePullRequest();
      expect(checkWrites()).toHaveLength(writesBefore);

      world.answersInstead = {};
      yield* actions.updatePullRequest();
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "an approval that nobody needed, the check still passes",
    effect(function* () {
      const { latestCheckOn, ...actions } = yield* makeApprovalWorld({
        answersInstead: { ApprovePullRequest: forbidden },
      });
      yield* actions.pushCommit("h1");
      yield* actions.updatePullRequest({ reviews: [byAna] });
      yield* actions.answerReview("h1", passes);

      expect(latestCheckOn("h1")).toMatchObject({ conclusion: "success", title: APPROVED });
      expect(latestCheckOn("h1")?.summary).toContain("GitHub refused the App's approval.");
    }),
  );

  test(
    "a dismissal, the check says someone has to do it",
    effect(function* () {
      const { world, latestCheckOn, pushCommit } = yield* makeApprovedWorld({
        answersInstead: { DismissReview: forbidden },
      });
      yield* pushCommit("h2");
      expect(latestCheckOn("h2")).toMatchObject({ status: "queued", title: REVIEWING });
      expect(latestCheckOn("h2")?.summary).toContain("someone has to dismiss it by hand");

      world.answersInstead = {};
      yield* pushCommit("h2");
      expect(latestCheckOn("h2")?.summary).not.toContain("by hand");
    }),
  );

  test(
    "a dismissal because someone was faster, there's nothing to report",
    effect(function* () {
      const { world, latestCheckOn, pushCommit } = yield* makeApprovedWorld();
      const alreadyDismissed = () => {
        world.reviews = world.reviews.map((review) => ({ ...review, state: "DISMISSED" }));
        return graphQlError("UNPROCESSABLE", "Can not dismiss a dismissed pull request review");
      };
      world.answersInstead = { DismissReview: alreadyDismissed };
      yield* pushCommit("h2");

      expect(latestCheckOn("h2")?.title).toBe(REVIEWING);
      expect(latestCheckOn("h2")?.summary).not.toContain("refused");
    }),
  );
});

test(
  "a rate limit on the App's approval doesn't hold up what people approved",
  effectAt(new Date("2026-01-01T12:00:00Z"), function* () {
    const limited = () => Response.json({}, { status: 403, headers: { "retry-after": "120" } });
    const { world, pullRequests, titleOn, ...actions } = yield* makeApprovalWorld({
      answersInstead: { ApprovePullRequest: limited },
    });
    yield* actions.pushCommit("h1");
    yield* actions.finishReview("h1", passes);
    world.reviews = [byAna];
    yield* pullRequests.runJobs;
    expect(titleOn("h1")).toBe(APPROVED);
    expect(pullRequests.jobTimes()).toEqual([Date.parse("2026-01-01T12:02:00Z")]);

    world.answersInstead = {};
    yield* pullRequests.runJobs;
    expect(world.reviews).toMatchObject([byAna, { login: OUR_LOGIN, commit: "h1" }]);
  }),
);

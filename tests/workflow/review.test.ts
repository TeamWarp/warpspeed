import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type { ReviewOutcome } from "../../src/workflow/index.ts";
import { ReviewStopped } from "../../src/durable_objects/review_runner/index.ts";
import { UnfinishedReview } from "../../src/workflow/report.ts";
import { effect, effectAt, errorsReportedDuring, logsDuring } from "../support/effect.ts";
import { APP_SLUG, makeCommentPayload, type World } from "../support/fake_github.ts";
import { provideRuntime } from "../support/in_memory.ts";
import { reportThat, usage } from "../support/reports.ts";
import { makeWorld, type ReviewerAnswer } from "../support/world.ts";

const policyWith = ({ mode = "enforce", run = "every_push", dismissesApp = true } = {}) => `
version: 1
mode: ${mode}
review_policy: { run: ${run} }
rules:
  - name: Every change
    paths: ["**"]
    auto_approve: { max_lines: 250 }
    dismiss_stale: { app: ${dismissesApp} }
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`;

const ciWith = (conclusion: string) => ({ checkRuns: [{ name: "Test", conclusion }] });

const makeReviewWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const reviewWorld = yield* makeWorld({
    policy: policyWith(),
    teams: { "acme/payments": ["pat"] },
    requiredChecks: ["Test"],
    ...ciWith("success"),
    ...changes,
  });
  const { github, pullRequests, startedReviews, stoppedReviews, finishReview, sendWebhook } =
    reviewWorld;
  const { world } = github;

  const updatePullRequest = Effect.fnUntraced(function* (updates: Partial<World>) {
    Object.assign(world, updates);
    yield* sendWebhook("pull_request", {
      pull_request: {
        number: 1,
        updated_at: "2026-01-01T00:00:00Z",
        head: { sha: world.head },
        base: { ref: world.base },
      },
    });
    yield* pullRequests.runJobs;
  });
  const pushCommit = (head: string) => updatePullRequest({ head });
  const enterMergeQueue = Effect.fnUntraced(function* () {
    const head_ref = "refs/heads/gh-readonly-queue/main/pr-1-929f8209";
    yield* sendWebhook("merge_group", { merge_group: { head_sha: "queued", head_ref } });
    yield* pullRequests.runJobs;
  });
  const finishCi = Effect.fnUntraced(function* () {
    Object.assign(world, ciWith("success"));
    yield* sendWebhook("check_suite", { check_suite: { head_sha: world.head } });
    yield* pullRequests.runJobs;
  });
  const answerReview = Effect.fnUntraced(function* (commit: string, verdict: ReviewerAnswer) {
    yield* finishReview(commit, verdict);
    yield* pullRequests.runJobs;
  });

  return {
    ...reviewWorld,
    reviewedCommits: () => startedReviews().map(({ revision }) => revision.head),
    stoppedCommits: () => stoppedReviews().map(({ revision }) => revision.head),
    updatePullRequest,
    pushCommit,
    enterMergeQueue,
    finishCi,
    answerReview,
    titleOn: (sha: string) => github.checks().findLast(({ commit }) => commit === sha)?.title,
  };
});

const NOON = new Date("2026-01-01T12:00:00Z");
const minutesAfterNoon = (minutes: number) => NOON.getTime() + minutes * 60_000;

const REVIEWING = "Reviewing";
const APPROVED = "Approved";
const WAITING = "Waiting for approval from anyone who isn't an author";

const passes = Effect.succeed(reportThat("passed"));
const rejects = Effect.succeed(reportThat("rejected"));
const crashes: ReviewerAnswer = Effect.die(new Error("The container crashed"));
const endsWithoutReport = Effect.fail(
  new UnfinishedReview({ reason: "the model failed (529)", usage }),
);

describe("a review", () => {
  test(
    "starts once CI passes",
    effect(function* () {
      const { reviewedCommits, pushCommit, finishCi } = yield* makeReviewWorld({ checkRuns: [] });
      yield* pushCommit("h1");
      expect(reviewedCommits()).toEqual([]);

      yield* finishCi();
      expect(reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "starts once per commit, however many events arrive",
    effect(function* () {
      const { reviewedCommits, pushCommit, finishCi, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* finishCi();
      yield* answerReview("h1", rejects);
      yield* finishCi();
      yield* pushCommit("h2");

      expect(reviewedCommits()).toEqual(["h1", "h2"]);
    }),
  );

  test(
    "gets its own ID for each commit",
    effect(function* () {
      const { startedReviews, pushCommit } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* pushCommit("h2");

      expect(new Set(startedReviews().map(({ reviewId }) => reviewId)).size).toBe(2);
    }),
  );

  test(
    "starts if it was saved but a crash stopped it from starting",
    effect(function* () {
      const { pullRequests, startedReviews, pushCommit } = yield* makeReviewWorld();
      const request = {
        reviewId: "saved before the crash",
        installationId: 7,
        repositoryId: 42,
        repository: "acme/app",
        pullRequestNumber: 1,
        revision: { base: "main", mergeBase: "merge-base-with-main", head: "h1" },
      };
      pullRequests.saveIn("42/1", "latest-review", { request, outcome: null });
      yield* pushCommit("h1");

      expect(startedReviews()).toEqual([request]);
    }),
  );

  test(
    "starts in observe mode too",
    effect(function* () {
      const { reviewedCommits, pushCommit } = yield* makeReviewWorld({
        policy: policyWith({ mode: "observe" }),
      });
      yield* pushCommit("h1");

      expect(reviewedCommits()).toEqual(["h1"]);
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

      expect(reviewedCommits()).toEqual([]);
    }),
  );

  test.each<[string, ReviewerAnswer, Array<string>]>([
    ["passed, so it isn't repeated", passes, ["h1"]],
    ["was rejected, so it isn't repeated", rejects, ["h1"]],
    ["crashed, so the next commit gets one", crashes, ["h1", "h2"]],
  ])(
    "that only runs once %s",
    effect(function* (_, verdict, expected) {
      const { reviewedCommits, pushCommit, answerReview } = yield* makeReviewWorld({
        policy: policyWith({ run: "once" }),
      });
      yield* pushCommit("h1");
      yield* answerReview("h1", verdict);
      yield* pushCommit("h2");

      expect(reviewedCommits()).toEqual(expected);
    }),
  );
});

describe("a running review", () => {
  test.each<[string, Partial<World>]>([
    ["a newer commit is pushed", { head: "h2" }],
    ["the target branch changes", { base: "release" }],
    ["the pull request is closed", { state: "closed" }],
    ["it goes back to draft", { draft: true }],
    ["a rule starts to need a person", { files: [{ filename: "payments/refund.ts" }] }],
    ["the policy stops asking for reviews", { policy: policyWith({ run: "manual" }) }],
    ["the policy is removed", { policy: undefined }],
  ])(
    "is stopped when %s",
    effect(function* (_, updates) {
      const { stoppedCommits, updatePullRequest, pushCommit } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      expect(stoppedCommits()).toEqual([]);

      yield* updatePullRequest(updates);
      expect(stoppedCommits()).toEqual(["h1"]);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["nothing changed", {}],
    ["CI is running again", { checkRuns: [{ name: "Test", status: "in_progress" }] }],
    ["CI has failed since", ciWith("failure")],
  ])(
    "keeps going when %s",
    effect(function* (_, updates) {
      const { stoppedCommits, titleOn, updatePullRequest, pushCommit, answerReview } =
        yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* updatePullRequest(updates);
      yield* answerReview("h1", passes);

      expect(stoppedCommits()).toEqual([]);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "keeps going when people approve it, and its result still counts",
    effect(function* () {
      const { github, reviewedCommits, stoppedCommits, titleOn, ...actions } =
        yield* makeReviewWorld();
      yield* actions.pushCommit("h1");
      yield* actions.updatePullRequest({ reviews: [{ id: 1, login: "ana" }] });
      expect(stoppedCommits()).toEqual([]);
      expect(titleOn("h1")).toBe(APPROVED);

      yield* actions.answerReview("h1", passes);
      expect(reviewedCommits()).toEqual(["h1"]);
      expect(github.checks().at(-1)?.summary).toStartWith("The review of `h1` passed.");
    }),
  );

  test(
    "can't undo what people approved",
    effect(function* () {
      const { titleOn, pushCommit, updatePullRequest, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* updatePullRequest({ reviews: [{ id: 1, login: "ana" }] });
      yield* answerReview("h1", rejects);

      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "isn't replaced when people already approved and a newer commit is pushed",
    effect(function* () {
      const { reviewedCommits, stoppedCommits, titleOn, pushCommit, updatePullRequest } =
        yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* updatePullRequest({ reviews: [{ id: 1, login: "ana", commit: "h1" }] });
      yield* pushCommit("h2");

      expect(stoppedCommits()).toEqual(["h1"]);
      expect(reviewedCommits()).toEqual(["h1"]);
      expect(titleOn("h2")).toBe(APPROVED);
    }),
  );

  test(
    "is left alone by the merge queue, which doesn't start one either",
    effect(function* () {
      const { github, reviewedCommits, stoppedCommits, ...actions } = yield* makeReviewWorld();
      yield* actions.enterMergeQueue();
      expect(reviewedCommits()).toEqual([]);

      yield* actions.pushCommit("h1");
      github.world.draft = true;
      yield* actions.enterMergeQueue();
      expect(stoppedCommits()).toEqual([]);
    }),
  );

  test(
    "is replaced by a new one if the same commit needs it again",
    effect(function* () {
      const { startedReviews, reviewedCommits, titleOn, ...actions } = yield* makeReviewWorld();
      yield* actions.pushCommit("h1");
      yield* actions.updatePullRequest({ draft: true });
      expect(titleOn("h1")).toBe(WAITING);

      yield* actions.updatePullRequest({ draft: false });
      expect(titleOn("h1")).toBe(REVIEWING);
      expect(reviewedCommits()).toEqual(["h1", "h1"]);
      expect(new Set(startedReviews().map(({ reviewId }) => reviewId)).size).toBe(2);

      yield* actions.answerReview("h1", passes);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "doesn't use up the only review when it's stopped",
    effect(function* () {
      const { reviewedCommits, pushCommit } = yield* makeReviewWorld({
        policy: policyWith({ run: "once" }),
      });
      yield* pushCommit("h1");
      yield* pushCommit("h2");

      expect(reviewedCommits()).toEqual(["h1", "h2"]);
    }),
  );
});

describe("the container of a review", () => {
  test(
    "is destroyed when the review is stopped, even if its run can't be",
    effect(function* () {
      const { commitsWithDestroyedContainers, refuseToStopReviews, stoppedCommits, pushCommit } =
        yield* makeReviewWorld();
      refuseToStopReviews();
      yield* pushCommit("h1");
      expect(commitsWithDestroyedContainers()).toEqual([]);

      yield* pushCommit("h2");
      expect(stoppedCommits()).toEqual([]);
      expect(commitsWithDestroyedContainers()).toEqual(["h1"]);
    }),
  );

  test(
    "is destroyed when we give up on the review",
    effect(function* () {
      const { pullRequests, commitsWithDestroyedContainers, pushCommit } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* pullRequests.runReviewDeadline;

      expect(commitsWithDestroyedContainers()).toEqual(["h1"]);
    }),
  );

  test(
    "is left to the runner when the review finishes",
    effect(function* () {
      const { commitsWithDestroyedContainers, pushCommit, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* answerReview("h1", passes);
      yield* pushCommit("h2");

      expect(commitsWithDestroyedContainers()).toEqual([]);
    }),
  );

  test(
    "never holds up the next review if it can't be destroyed",
    effect(function* () {
      const { refuseToDestroyContainers, reviewedCommits, pushCommit } = yield* makeReviewWorld();
      refuseToDestroyContainers();
      yield* pushCommit("h1");
      const logs = yield* logsDuring(pushCommit("h2"));

      expect(reviewedCommits()).toEqual(["h1", "h2"]);
      expect(logs).toContainEqual({
        message: "Couldn't destroy a review's container",
        "github.repository": "acme/app",
        "github.pull_request": 1,
      });
    }),
  );
});

describe("a review that takes too long", () => {
  test(
    "counts as an error after 17 minutes",
    effectAt(NOON, function* () {
      const { pullRequests, titleOn, pushCommit, waitForReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* TestClock.adjust("16 minutes");
      yield* pullRequests.runJobs;
      expect(titleOn("h1")).toBe(REVIEWING);

      yield* TestClock.adjust("1 minute");
      yield* waitForReview("h1");
      yield* pullRequests.runJobs;
      expect(titleOn("h1")).toBe(WAITING);
    }),
  );

  test(
    "is given up on after 40 minutes if its run has died",
    effectAt(NOON, function* () {
      const { pullRequests, reviewedCommits, stoppedCommits, titleOn, pushCommit, finishCi } =
        yield* makeReviewWorld();
      yield* pushCommit("h1");
      expect(pullRequests.jobTimes("review-deadline")).toEqual([minutesAfterNoon(40)]);

      yield* pullRequests.runReviewDeadline;
      yield* pullRequests.runJobs;
      expect(titleOn("h1")).toBe(WAITING);
      expect(stoppedCommits()).toEqual(["h1"]);

      yield* finishCi();
      expect(reviewedCommits()).toEqual(["h1"]);
    }),
  );

  test(
    "is ignored if it still answers after we gave up on it",
    effect(function* () {
      const { pullRequests, refuseToStopReviews, titleOn, pushCommit, answerReview } =
        yield* makeReviewWorld();
      refuseToStopReviews();
      yield* pushCommit("h1");
      yield* pullRequests.runReviewDeadline;
      yield* answerReview("h1", passes);

      expect(titleOn("h1")).toBe(WAITING);
    }),
  );

  test(
    "doesn't shorten the time that the next commit's review gets",
    effectAt(NOON, function* () {
      const { pullRequests, pushCommit } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* TestClock.adjust("5 minutes");
      yield* pushCommit("h2");

      expect(pullRequests.jobTimes("review-deadline")).toEqual([minutesAfterNoon(45)]);
    }),
  );

  test(
    "doesn't get extra time when more events arrive",
    effectAt(NOON, function* () {
      const { pullRequests, pushCommit, finishCi } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* TestClock.adjust("5 minutes");
      yield* finishCi();

      expect(pullRequests.jobTimes("review-deadline")).toEqual([minutesAfterNoon(40)]);
    }),
  );
});

describe("the App's approval after a push", () => {
  const approvedByApp = { reviews: [{ id: 1, login: `${APP_SLUG}[bot]`, commit: "h1" }] };
  const makeApprovedWorld = Effect.fnUntraced(function* (
    settings: Parameters<typeof policyWith>[0],
  ) {
    const reviewWorld = yield* makeReviewWorld({ policy: policyWith(settings) });
    const { github, pullRequests, pushCommit, sendWebhook, answerReview } = reviewWorld;
    yield* pushCommit("h1");
    if (settings?.run === "manual") {
      yield* sendWebhook("issue_comment", {
        action: "created",
        issue: { number: 1, pull_request: {} },
        comment: makeCommentPayload(),
      });
      yield* pullRequests.runJobs;
    }
    yield* answerReview("h1", passes);
    expect(github.world.reviews).toEqual(approvedByApp.reviews);

    return reviewWorld;
  });

  test.each<[string, boolean, string, ReadonlyArray<string>]>([
    ["every_push", true, REVIEWING, ["h1", "h2"]],
    ["every_push", false, APPROVED, ["h1", "h2"]],
    ["once", true, WAITING, ["h1"]],
    ["once", false, APPROVED, ["h1"]],
    ["manual", true, WAITING, ["h1"]],
    ["manual", false, APPROVED, ["h1"]],
  ])(
    "depends on dismiss_stale and not on when reviews run: %s, app: %p",
    effect(function* (run, dismissesApp, title, reviewed) {
      const { reviewedCommits, titleOn, pushCommit } = yield* makeApprovedWorld({
        run,
        dismissesApp,
      });
      yield* pushCommit("h2");

      expect(titleOn("h2")).toBe(title);
      expect(reviewedCommits()).toEqual([...reviewed]);
    }),
  );

  test(
    "is kept and names the commit it was given for, until a review rejects the new one",
    effect(function* () {
      const { github, titleOn, pushCommit, answerReview } = yield* makeApprovedWorld({
        dismissesApp: false,
      });
      yield* pushCommit("h2");
      expect(titleOn("h2")).toBe(APPROVED);
      expect(github.checks().at(-1)?.summary).toStartWith(
        "The App's approval of `h1` still counts.\n\nA review of `h2` is running.",
      );

      yield* answerReview("h2", rejects);
      expect(titleOn("h2")).toBe(WAITING);
    }),
  );

  test.each<[string, Partial<World>, string]>([
    [
      "GitHub dismissed it",
      { reviews: [{ ...approvedByApp.reviews[0]!, state: "DISMISSED" }] },
      WAITING,
    ],
    ["the change grew too large", { files: [{ filename: "a.ts", changes: 300 }] }, WAITING],
    [
      "it reached files that need an owner",
      { files: [{ filename: "payments/refund.ts" }] },
      "Waiting for approval from acme/payments",
    ],
  ])(
    "isn't kept when %s",
    effect(function* (_, updates, title) {
      const { titleOn, updatePullRequest } = yield* makeApprovedWorld({
        run: "once",
        dismissesApp: false,
      });
      yield* updatePullRequest({ head: "h2", ...updates });

      expect(titleOn("h2")).toBe(title);
    }),
  );

  test(
    "isn't kept when we never saw it being given",
    effect(function* () {
      const { titleOn, updatePullRequest } = yield* makeReviewWorld({
        policy: policyWith({ run: "manual", dismissesApp: false }),
      });
      yield* updatePullRequest({ head: "h2", ...approvedByApp });

      expect(titleOn("h2")).toBe(WAITING);
    }),
  );
});

test(
  "nothing happens at the deadline of a review that finished or was cancelled",
  effect(function* () {
    const { pullRequests, stoppedCommits, titleOn, ...actions } = yield* makeReviewWorld();
    yield* actions.pushCommit("h1");
    yield* actions.answerReview("h1", passes);
    yield* pullRequests.runReviewDeadline;
    expect(pullRequests.pendingJobs()).toBe(0);
    expect(titleOn("h1")).toBe(APPROVED);

    yield* actions.pushCommit("h2");
    yield* actions.updatePullRequest({ draft: true });
    yield* pullRequests.runReviewDeadline;
    expect(pullRequests.pendingJobs()).toBe(0);
    expect(stoppedCommits()).toEqual(["h2"]);
  }),
);

describe("the outcome of a review", () => {
  test.each<[ReviewOutcome, ReviewerAnswer, object, string]>([
    [
      "passed",
      passes,
      { status: "completed", conclusion: "success", title: APPROVED },
      "The review of `h1` passed, so nobody else has to approve.",
    ],
    [
      "rejected",
      rejects,
      { status: "queued", title: WAITING },
      "The review of `h1` asked for a person to look at it.",
    ],
    [
      "errored",
      crashes,
      { status: "queued", title: WAITING },
      "The review of `h1` didn't finish, so this needs a person.",
    ],
    [
      "errored",
      endsWithoutReport,
      { status: "queued", title: WAITING },
      "The review of `h1` didn't finish, so this needs a person.",
    ],
  ])(
    "decides the check, which explains it: %s",
    effect(function* (_, verdict, expected, explanation) {
      const { github, pushCommit, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      expect(github.checks()).toMatchObject([{ status: "queued", title: REVIEWING }]);
      expect(github.checks()[0]?.summary).toStartWith("A review of `h1` is running.");

      yield* answerReview("h1", verdict);
      expect(github.checks()).toMatchObject([expected]);
      expect(github.checks()[0]?.summary).toStartWith(explanation);
    }),
  );

  test(
    "only counts for the commit it reviewed",
    effect(function* () {
      const { titleOn, pushCommit, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* answerReview("h1", passes);
      yield* pushCommit("h2");

      expect(titleOn("h1")).toBe(APPROVED);
      expect(titleOn("h2")).toBe(REVIEWING);
    }),
  );

  test.each<[ReviewOutcome, ReviewerAnswer, string]>([
    ["passed", passes, APPROVED],
    ["rejected", rejects, WAITING],
    ["errored", crashes, WAITING],
  ])(
    "still counts after pushing another commit and going back: %s",
    effect(function* (_, verdict, title) {
      const { reviewedCommits, titleOn, pushCommit, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* answerReview("h1", verdict);
      yield* pushCommit("h2");
      yield* pushCommit("h1");

      expect(reviewedCommits()).toEqual(["h1", "h2"]);
      expect(titleOn("h1")).toBe(title);
    }),
  );

  test(
    "doesn't count if it came from the mock reviewer",
    effect(function* () {
      const { pullRequests, reviewedCommits, titleOn, pushCommit, answerReview } =
        yield* makeReviewWorld();
      const request = {
        reviewId: "saved by the mock",
        installationId: 7,
        repositoryId: 42,
        repository: "acme/app",
        pullRequestNumber: 1,
        revision: { base: "main", mergeBase: "merge-base-with-main", head: "h1" },
      };
      pullRequests.saveIn("42/1", "review", { request, outcome: "rejected" });
      pullRequests.saveIn("42/1", "past-review:1", { request, outcome: "rejected" });
      yield* pushCommit("h1");
      expect(reviewedCommits()).toEqual(["h1"]);

      yield* answerReview("h1", passes);
      expect(titleOn("h1")).toBe(APPROVED);
    }),
  );

  test(
    "is remembered for every commit, not just the latest",
    effect(function* () {
      const { reviewedCommits, titleOn, pushCommit, answerReview } = yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* answerReview("h1", rejects);
      yield* pushCommit("h2");
      yield* answerReview("h2", passes);
      yield* pushCommit("h3");
      yield* answerReview("h3", rejects);
      yield* pushCommit("h1");
      yield* pushCommit("h2");

      expect(reviewedCommits()).toEqual(["h1", "h2", "h3"]);
      expect(titleOn("h1")).toBe(WAITING);
      expect(titleOn("h2")).toBe(APPROVED);
    }),
  );

  test(
    "is ignored when a newer commit is already being reviewed",
    effect(function* () {
      const { pullRequests, refuseToStopReviews, reviewedCommits, titleOn, ...actions } =
        yield* makeReviewWorld();
      refuseToStopReviews();
      yield* actions.pushCommit("h1");
      yield* actions.pushCommit("h2");
      yield* actions.finishReview("h1", passes);
      expect(pullRequests.pendingJobs()).toBe(0);
      expect(titleOn("h2")).toBe(REVIEWING);

      yield* actions.answerReview("h2", rejects);
      expect(titleOn("h2")).toBe(WAITING);
      expect(reviewedCommits()).toEqual(["h1", "h2"]);
    }),
  );

  test(
    "schedules an immediate evaluation only the first time it arrives",
    effectAt(NOON, function* () {
      const { pullRequests, startedReviews, titleOn, pushCommit, finishReview } =
        yield* makeReviewWorld();
      yield* pushCommit("h1");
      yield* finishReview("h1", rejects);
      expect(pullRequests.jobTimes()).toEqual([NOON.getTime()]);
      yield* pullRequests.runJobs;

      for (const request of startedReviews()) {
        yield* provideRuntime(
          pullRequests.objectNamed("42/1").receiveReviewEvent(request, reportThat("passed")),
        );
      }
      expect(pullRequests.pendingJobs()).toBe(0);

      yield* pushCommit("h1");
      expect(titleOn("h1")).toBe(WAITING);
    }),
  );

  test(
    "is logged, and so are reviews that are cancelled or ignored",
    effect(function* () {
      const { pullRequests, startedReviews, refuseToStopReviews, pushCommit, answerReview } =
        yield* makeReviewWorld();
      refuseToStopReviews();
      const logs = yield* logsDuring(
        Effect.gen(function* () {
          yield* pushCommit("h1");
          yield* pushCommit("h2");
          yield* answerReview("h1", passes);
          yield* answerReview("h2", rejects);
        }),
      );
      const [first, second] = startedReviews();
      const about = (commit: string) => ({
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "github.commit": commit,
      });

      expect(pullRequests.names()).toEqual(["42/1"]);
      expect(logs).toContainEqual({
        message: "Review cancelled",
        ...about("h1"),
        "warpspeed.review_id": first?.reviewId,
      });
      expect(logs).toContainEqual({
        message: "Review ignored",
        ...about("h1"),
        "warpspeed.review_id": first?.reviewId,
        "warpspeed.review_outcome": "passed",
      });
      expect(logs).toContainEqual({
        message: "Review finished",
        ...about("h2"),
        "warpspeed.review_id": second?.reviewId,
        "warpspeed.review_outcome": "rejected",
      });
    }),
  );

  test(
    "is reported as an error when the reviewer crashes",
    effect(function* () {
      const { pushCommit, answerReview } = yield* makeReviewWorld();
      const reviewAndCrash = Effect.andThen(pushCommit("h1"), answerReview("h1", crashes));

      expect(yield* errorsReportedDuring(Effect.orDie(reviewAndCrash))).toMatchObject([
        { message: "The container crashed" },
      ]);
    }),
  );

  test.each<[string, ReviewerAnswer, ReadonlyArray<object>]>([
    [
      "is reported as an error when Pi ends without a report",
      endsWithoutReport,
      [{ _tag: "UnfinishedReview", message: "The review didn't finish: the model failed (529)" }],
    ],
    ["isn't an error when we stopped it ourselves", Effect.fail(new ReviewStopped()), []],
  ])(
    "%s",
    effect(function* (_, answer, expected) {
      const { pushCommit, answerReview } = yield* makeReviewWorld();
      const reviewAndAnswer = Effect.andThen(pushCommit("h1"), answerReview("h1", answer));

      expect(yield* errorsReportedDuring(Effect.orDie(reviewAndAnswer))).toMatchObject(expected);
    }),
  );
});

import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { effect } from "../support/effect.ts";
import { makeCommentPayload, PERMISSIONS, type World } from "../support/fake_github.ts";
import { makeWorld } from "../support/world.ts";

const policyWith = (rules: string, mode = "enforce") => `
version: 1
mode: ${mode}
review_policy: { run: manual }
rules:
  - { name: Every change, paths: ["**"] }
${rules}
`;

const POLICY = policyWith(`
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`);

const teams = { "acme/payments": ["pat", "pam"] };

const makePullRequestWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const { github, pullRequests, sendWebhook } = yield* makeWorld({
    policy: POLICY,
    teams,
    ...changes,
  });
  const { world } = github;

  const pullRequestEvent = (action: string, sender = "dev") => ({
    action,
    sender: { login: sender },
    pull_request: {
      number: 1,
      updated_at: "2026-01-01T00:00:00Z",
      head: { sha: world.head },
      base: { ref: world.base },
    },
  });
  const runJobs = pullRequests.runJobs;

  const pushCommit = Effect.fnUntraced(function* (
    head: string,
    pushed: Partial<World>,
    by = "dev",
  ) {
    Object.assign(world, { head, ...pushed });
    yield* sendWebhook("pull_request", pullRequestEvent("synchronize", by));
    yield* runJobs;
  });
  const approvePullRequest = Effect.fnUntraced(function* (id: number, login: string) {
    world.reviews = [...world.reviews, { id, login, commit: world.head }];
    yield* sendWebhook("pull_request_review", {
      ...pullRequestEvent("submitted", login),
      review: makeCommentPayload({ id, body: null }),
    });
  });
  const openPullRequest = Effect.andThen(
    sendWebhook("pull_request", pullRequestEvent("opened")),
    runJobs,
  );

  return {
    world,
    github,
    pullRequests,
    sendWebhook,
    pullRequestEvent,
    runJobs,
    openPullRequest,
    pushCommit,
    approvePullRequest,
  };
});

const titleOn = (
  github: { checks: () => ReadonlyArray<{ commit: string; title: string }> },
  commit: string,
) => github.checks().findLast((check) => check.commit === commit)?.title;

const APPROVED = "Approved";
const REVIEWING = "Reviewing";
const WAITING = "Waiting for approval from anyone who isn't an author";
const WAITING_FOR_PAYMENTS = "Waiting for approval from acme/payments";

describe("the check", () => {
  test(
    "says who still has to approve, then passes",
    effect(function* () {
      const { github, openPullRequest, approvePullRequest, runJobs } =
        yield* makePullRequestWorld();
      yield* openPullRequest;
      expect(github.checks()).toMatchObject([
        {
          commit: "h1",
          name: "app approvals",
          status: "queued",
          title: WAITING,
        },
      ]);

      yield* approvePullRequest(1, "ana");
      yield* runJobs;
      expect(github.checks()).toMatchObject([
        { status: "completed", conclusion: "success", title: APPROVED },
      ]);
      expect(github.checks()[0]?.summary).toContain("✅ Every change | 1 of 1");
    }),
  );

  test(
    "never blocks in observe mode",
    effect(function* () {
      const { github, openPullRequest } = yield* makePullRequestWorld({
        policy: policyWith("", "observe"),
      });
      yield* openPullRequest;

      expect(github.checks()).toMatchObject([
        {
          conclusion: "neutral",
          title: `Observe mode: ${WAITING}`,
        },
      ]);
    }),
  );

  test(
    "is written once for a burst of events, and again only if it changes",
    effect(function* () {
      const { github, sendWebhook, pullRequestEvent, runJobs } = yield* makePullRequestWorld();
      yield* sendWebhook("pull_request", pullRequestEvent("opened"));
      yield* sendWebhook("pull_request", pullRequestEvent("labeled"));
      yield* sendWebhook("pull_request", pullRequestEvent("edited"));
      yield* runJobs;
      yield* sendWebhook("pull_request", pullRequestEvent("labeled"));
      yield* runJobs;

      const writes = github.requests.filter((request) => /POST .*check-runs|PATCH/.test(request));
      expect(writes).toEqual(["POST /repos/acme/app/check-runs"]);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["the pull request is closed", { state: "closed" }],
    ["the repository has no policy", { policy: undefined }],
  ])(
    "isn't written, and nothing else is read, when %s",
    effect(function* (_, changes) {
      const { github, openPullRequest } = yield* makePullRequestWorld(changes);
      yield* openPullRequest;

      expect(github.checks()).toEqual([]);
      expect(github.requests).toEqual(["POST /app/installations/7/access_tokens", "POST /graphql"]);
    }),
  );

  test(
    "is replaced by a new one when an approval is dismissed",
    effect(function* () {
      const {
        world,
        github,
        openPullRequest,
        approvePullRequest,
        runJobs,
        sendWebhook,
        pullRequestEvent,
      } = yield* makePullRequestWorld();
      yield* openPullRequest;
      yield* approvePullRequest(1, "ana");
      yield* runJobs;
      world.reviews = [{ id: 1, login: "ana", state: "DISMISSED" }];
      yield* sendWebhook("pull_request_review", {
        ...pullRequestEvent("dismissed"),
        review: makeCommentPayload({ id: 1, body: null }),
      });
      yield* runJobs;

      expect(github.checks()).toMatchObject([
        { commit: "h1", status: "completed", conclusion: "success" },
        { commit: "h1", status: "queued", title: WAITING },
      ]);
    }),
  );

  test(
    "is written to the merge queue's commit too",
    effect(function* () {
      const { github, openPullRequest, approvePullRequest, runJobs, sendWebhook } =
        yield* makePullRequestWorld();
      yield* openPullRequest;
      yield* approvePullRequest(1, "ana");
      yield* sendWebhook("merge_group", {
        merge_group: {
          head_sha: "queued",
          head_ref: "refs/heads/gh-readonly-queue/main/pr-1-929f8209",
        },
      });
      yield* runJobs;

      expect(titleOn(github, "h1")).toBe(APPROVED);
      expect(titleOn(github, "queued")).toBe(APPROVED);
    }),
  );

  test(
    "never holds up the merge queue",
    effect(function* () {
      const { github, openPullRequest, runJobs, sendWebhook } = yield* makePullRequestWorld();
      yield* openPullRequest;
      yield* sendWebhook("merge_group", {
        merge_group: {
          head_sha: "queued",
          head_ref: "refs/heads/gh-readonly-queue/main/pr-1-929f8209",
        },
      });
      yield* runJobs;

      expect(github.checks()).toMatchObject([
        { commit: "h1", status: "queued", title: WAITING },
        { commit: "queued", status: "completed", conclusion: "action_required", title: WAITING },
      ]);
    }),
  );
});

describe("CI", () => {
  const reviewedPolicy = (review = "", mode = "enforce") => `
version: 1
mode: ${mode}
review_policy: { run: every_push, ignore_checks: [Claude Approvals]${review} }
rules:
  - { name: Every change, paths: ["**"], auto_approve: { max_lines: 250 } }
  - { name: Payments, paths: ["payments/**"], approvers: [acme/payments] }
`;
  const required = {
    policy: reviewedPolicy(),
    requiredChecks: ["Test", "Vercel – app", "Claude Approvals", "app approvals"],
  };
  const passed = {
    checkRuns: [{ name: "Test", conclusion: "success" }],
    statuses: [{ context: "Vercel – app", state: "success" }],
  };

  test(
    "doesn't hold up a policy approval, even when required checks fail",
    effect(function* () {
      const { github, openPullRequest } = yield* makePullRequestWorld({
        ...required,
        policy:
          reviewedPolicy() +
          '  - { name: Tools, paths: ["tools/**"], auto_approve: { skip_review: true } }',
        files: [{ filename: "tools/script.ts" }],
        checkRuns: [{ name: "Test", conclusion: "failure" }],
      });
      yield* openPullRequest;

      expect(titleOn(github, "h1")).toBe(APPROVED);
      expect(github.operations).toContain("ApprovePullRequest");
    }),
  );

  test(
    "is waited for, then a review starts once it passes",
    effect(function* () {
      const { world, github, openPullRequest, sendWebhook, runJobs } =
        yield* makePullRequestWorld(required);
      yield* openPullRequest;
      expect(github.checks()).toMatchObject([{ status: "queued", title: "Waiting for CI" }]);
      expect(github.checks()[0]?.summary).toContain("Unfinished checks: Test, Vercel – app\n");

      world.checkRuns = passed.checkRuns;
      yield* sendWebhook("check_suite", { check_suite: { head_sha: "h1" } });
      yield* runJobs;
      expect(github.checks()[0]?.summary).toContain("Unfinished checks: Vercel – app\n");

      world.statuses = passed.statuses;
      yield* sendWebhook("status", { sha: "h1" });
      yield* runJobs;
      expect(github.checks()).toMatchObject([{ status: "queued", title: REVIEWING }]);
    }),
  );

  test(
    "is waited for again when a failed check is rerun",
    effect(function* () {
      const { world, github, openPullRequest, sendWebhook, runJobs } = yield* makePullRequestWorld({
        ...required,
        ...passed,
        checkRuns: [{ name: "Test", conclusion: "failure" }],
      });
      yield* openPullRequest;
      world.checkRuns = [{ name: "Test", status: "in_progress" }];
      yield* sendWebhook("check_suite", { check_suite: { head_sha: "h1" } });
      yield* runJobs;

      expect(github.checks()).toMatchObject([
        { conclusion: "action_required", title: "CI failed" },
        { status: "queued", title: "Waiting for CI" },
      ]);
    }),
  );

  test.each<[string, Partial<World>, string]>([
    ["passes", {}, REVIEWING],
    ["was skipped", { checkRuns: [{ name: "Test", conclusion: "skipped" }] }, REVIEWING],
    ["is neutral", { checkRuns: [{ name: "Test", conclusion: "neutral" }] }, REVIEWING],
    ["hasn't started", { checkRuns: [] }, "Waiting for CI"],
    ["is running", { checkRuns: [{ name: "Test", status: "in_progress" }] }, "Waiting for CI"],
    ["was cancelled", { checkRuns: [{ name: "Test", conclusion: "cancelled" }] }, "CI failed"],
    [
      "passes in one workflow and fails in another",
      {
        checkRuns: [
          { name: "Test", conclusion: "success" },
          { name: "Test", conclusion: "failure" },
        ],
      },
      "CI failed",
    ],
    [
      "is on the second page",
      {
        checkRuns: [
          ...Array.from({ length: 100 }, (_, index) => ({ name: `Job ${index}` })),
          { name: "Test", conclusion: "success" },
        ],
      },
      REVIEWING,
    ],
    [
      "has a pending status",
      { statuses: [{ context: "Vercel – app", state: "pending" }] },
      "Waiting for CI",
    ],
    [
      "is expected but hasn't reported",
      { statuses: [{ context: "Vercel – app", state: "expected" }] },
      "Waiting for CI",
    ],
    [
      "has a broken status",
      { statuses: [{ context: "Vercel – app", state: "error" }] },
      "CI failed",
    ],
    [
      "isn't required",
      { checkRuns: [...passed.checkRuns, { name: "Lint", conclusion: "failure" }] },
      REVIEWING,
    ],
    [
      "fails but none are required",
      { requiredChecks: [], checkRuns: [{ name: "Test", conclusion: "failure" }] },
      REVIEWING,
    ],
  ])(
    "decides the title when a check %s",
    effect(function* (_, changes, title) {
      const { github, openPullRequest } = yield* makePullRequestWorld({
        ...required,
        ...passed,
        ...changes,
      });
      yield* openPullRequest;

      expect(titleOn(github, "h1")).toBe(title);
    }),
  );

  test.each<[string, Partial<World>, string]>([
    ["people already approved", { reviews: [{ id: 1, login: "ana" }] }, APPROVED],
    ["a rule needs a person", { files: [{ filename: "payments/a.ts" }] }, WAITING_FOR_PAYMENTS],
    ["the change is too large", { files: [{ filename: "a.ts", changes: 251 }] }, WAITING],
    ["it comes from a fork", { headRepositoryId: 99 }, WAITING],
    ["it's a draft", { draft: true }, WAITING],
    ["reviews skip its branch", { policy: reviewedPolicy(", branches: [release]") }, WAITING],
    ["reviews skip its files", { policy: reviewedPolicy(', ignore_paths: ["src/**"]') }, WAITING],
    ["reviews are manual", { policy: reviewedPolicy().replace("every_push", "manual") }, WAITING],
  ])(
    "isn't looked at when %s",
    effect(function* (_, changes, title) {
      const { github, openPullRequest } = yield* makePullRequestWorld({ ...required, ...changes });
      yield* openPullRequest;

      expect(titleOn(github, "h1")).toBe(title);
    }),
  );

  test(
    "is waited for on a draft when the policy reviews drafts",
    effect(function* () {
      const { github, openPullRequest } = yield* makePullRequestWorld({
        ...required,
        policy: reviewedPolicy(", drafts: true"),
        draft: true,
      });
      yield* openPullRequest;

      expect(titleOn(github, "h1")).toBe("Waiting for CI");
    }),
  );

  test(
    "never blocks in observe mode",
    effect(function* () {
      const { github, openPullRequest } = yield* makePullRequestWorld({
        ...required,
        policy: reviewedPolicy("", "observe"),
      });
      yield* openPullRequest;

      expect(github.checks()).toMatchObject([
        { status: "completed", conclusion: "neutral", title: "Observe mode: Waiting for CI" },
      ]);
    }),
  );
});

describe("an earlier approval", () => {
  test(
    "still counts after a push",
    effect(function* () {
      const { github, openPullRequest, approvePullRequest, runJobs, pushCommit } =
        yield* makePullRequestWorld();
      yield* openPullRequest;
      yield* approvePullRequest(1, "ana");
      yield* runJobs;
      yield* pushCommit("h2", {});

      expect(titleOn(github, "h2")).toBe(APPROVED);
    }),
  );

  test(
    "doesn't count for a rule that a later push brings in",
    effect(function* () {
      const { github, openPullRequest, approvePullRequest, runJobs, pushCommit } =
        yield* makePullRequestWorld();
      yield* openPullRequest;
      yield* approvePullRequest(1, "pat");
      yield* runJobs;
      yield* pushCommit("h2", { files: [{ filename: "payments/refund.ts" }] });

      expect(titleOn(github, "h2")).toBe(WAITING_FOR_PAYMENTS);
    }),
  );

  test(
    "doesn't count when we never saw it being given",
    effect(function* () {
      const { github, openPullRequest } = yield* makePullRequestWorld({
        head: "h2",
        reviews: [{ id: 1, login: "ana", commit: "h1" }],
      });
      yield* openPullRequest;

      expect(titleOn(github, "h2")).toBe(WAITING);
    }),
  );

  test(
    "doesn't cover a branch it's moved to a moment later",
    effect(function* () {
      const {
        world,
        github,
        openPullRequest,
        approvePullRequest,
        runJobs,
        sendWebhook,
        pullRequestEvent,
      } = yield* makePullRequestWorld({
        base: "dev-branch",
      });
      yield* openPullRequest;
      yield* approvePullRequest(1, "pat");
      world.base = "main";
      world.files = [{ filename: "payments/refund.ts" }];
      yield* sendWebhook("pull_request", pullRequestEvent("edited"));
      yield* runJobs;

      expect(titleOn(github, "h1")).toBe(WAITING_FOR_PAYMENTS);
    }),
  );

  const tooManyFilesToCompare = Array.from({ length: 301 }, (_, index) => ({
    filename: `src/${index}.ts`,
  }));

  test.each<[string, Partial<World>, Partial<World>, string]>([
    ["pushed", {}, { head: "h2" }, "/compare/"],
    ["brought in by a new target branch", { base: "dev-branch" }, { base: "main" }, "/compare/"],
    [
      "pushed to a very large change",
      { files: tooManyFilesToCompare },
      { head: "h2" },
      "/pulls/1/files",
    ],
  ])(
    "is never recorded against files %s while we were reading",
    effect(function* (_, before, meanwhile, interruptedRequest) {
      const {
        world,
        github,
        openPullRequest,
        approvePullRequest,
        runJobs,
        sendWebhook,
        pullRequestEvent,
      } = yield* makePullRequestWorld(before);
      yield* openPullRequest;
      yield* approvePullRequest(1, "pat");
      world.beforeEach = (request) => {
        if (!request.includes(interruptedRequest)) return;
        Object.assign(world, meanwhile, { files: [{ filename: "payments/refund.ts" }] });
        world.beforeEach = () => {};
      };
      yield* runJobs;
      yield* sendWebhook("pull_request", pullRequestEvent("edited"));
      yield* runJobs;

      expect(titleOn(github, world.head)).toBe(WAITING_FOR_PAYMENTS);
    }),
  );
});

describe("an author", () => {
  test(
    "can't approve after a force-push hides their commits",
    effect(function* () {
      const { github, openPullRequest, approvePullRequest, runJobs, pushCommit } =
        yield* makePullRequestWorld({
          commits: ["dev", "bob"],
        });
      yield* openPullRequest;
      yield* pushCommit("h2", { commits: ["dev"] });
      yield* approvePullRequest(1, "bob");
      yield* runJobs;

      expect(titleOn(github, "h2")).toBe(WAITING);
    }),
  );

  test(
    "is whoever pushed, whatever name is on the commit",
    effect(function* () {
      const { github, openPullRequest, approvePullRequest, runJobs, pushCommit } =
        yield* makePullRequestWorld();
      yield* openPullRequest;
      yield* pushCommit("h2", { commits: ["dev"] }, "bob");
      yield* approvePullRequest(1, "bob");
      yield* runJobs;

      expect(titleOn(github, "h2")).toBe(WAITING);
    }),
  );
});

describe("facts from GitHub", () => {
  const titleWith = Effect.fnUntraced(function* (changes: Partial<World>) {
    const { github, openPullRequest } = yield* makePullRequestWorld(changes);
    yield* openPullRequest;

    return titleOn(github, "h1");
  });
  const review = { id: 1, login: "ana" };

  test.each<[string, Partial<World>, string]>([
    ["an approval", { reviews: [review] }, APPROVED],
    [
      "an approval, then a comment",
      { reviews: [review, { ...review, id: 2, state: "COMMENTED" }] },
      APPROVED,
    ],
    ["an approval that was dismissed", { reviews: [{ ...review, state: "DISMISSED" }] }, WAITING],
    [
      "an approval, then a request for changes",
      { reviews: [review, { ...review, id: 2, state: "CHANGES_REQUESTED" }] },
      WAITING,
    ],
    ["an approval by a bot", { reviews: [{ id: 1, login: "helper[bot]" }] }, WAITING],
    ["an approval by a deleted user", { reviews: [{ id: 1, login: null }] }, WAITING],
    ["an approval without write access", { reviews: [review], readers: ["ana"] }, WAITING],
    [
      "a file on the second page",
      {
        files: [
          ...Array.from({ length: 100 }, (_, index) => ({ filename: `src/${index}.ts` })),
          { filename: "payments/refund.ts" },
        ],
      },
      WAITING_FOR_PAYMENTS,
    ],
    [
      "a file moved out of a protected folder",
      { files: [{ filename: "old.ts", previous_filename: "payments/old.ts", changes: 0 }] },
      WAITING_FOR_PAYMENTS,
    ],
    ["more files than GitHub lists", { changedFiles: 3001 }, WAITING_FOR_PAYMENTS],
  ])(
    "%s",
    effect(function* (_, changes, title) {
      expect(yield* titleWith(changes)).toBe(title);
    }),
  );
});

describe("problems with the policy", () => {
  const checkFor = Effect.fnUntraced(function* (changes: Partial<World>) {
    const { github, openPullRequest } = yield* makePullRequestWorld(changes);
    yield* openPullRequest;

    return github.checks()[0];
  });
  const editingPolicy = { files: [{ filename: "warpspeed.yml" }], tree: ["src/app.ts"] };

  test.each<[string, Partial<World>, object]>([
    [
      "a broken policy on the default branch",
      { policy: "version: 1" },
      {
        title: "warpspeed.yml can't be used",
        conclusion: "action_required",
        summary: expect.stringContaining('["mode"]'),
      },
    ],
    [
      "a team that doesn't exist",
      { teams: {}, files: [{ filename: "payments/refund.ts" }] },
      {
        title: "warpspeed.yml can't be used",
        conclusion: "action_required",
        summary: expect.stringContaining("acme/payments"),
      },
    ],
    [
      "a team that doesn't exist, in observe mode",
      {
        policy: POLICY.replace("enforce", "observe"),
        teams: {},
        files: [{ filename: "payments/a.ts" }],
      },
      { title: "warpspeed.yml can't be used", conclusion: "neutral" },
    ],
    [
      "a change that breaks the policy",
      { ...editingPolicy, proposedPolicy: "version: 1", reviews: [{ id: 1, login: "ana" }] },
      { title: "This change breaks warpspeed.yml", conclusion: "action_required" },
    ],
    [
      "a change that protects a folder that doesn't exist",
      { ...editingPolicy, proposedPolicy: POLICY },
      { summary: expect.stringContaining("protect nothing:\npayments/**") },
    ],
    [
      "a change that ignores a check that isn't required",
      {
        ...editingPolicy,
        proposedPolicy: POLICY.replace("manual", "manual, ignore_checks: [Claude, Test]"),
        requiredChecks: ["Test"],
      },
      {
        summary: expect.stringContaining(
          "aren't required on main, so ignoring them does nothing:\nClaude\n",
        ),
      },
    ],
    [
      "a change that removes the policy",
      editingPolicy,
      { summary: expect.stringContaining("won't be checked anymore") },
    ],
  ])(
    "are explained: %s",
    effect(function* (_, changes, expected) {
      expect(yield* checkFor(changes)).toMatchObject(expected);
    }),
  );

  const proposingPath = (path: string) => ({
    ...editingPolicy,
    headRepositoryId: 99,
    proposedPolicy: POLICY.replace('["**"]', JSON.stringify(["**", path])),
  });
  const outsideCodeBlocks = (markdown: string) =>
    markdown.replaceAll(/^(`{3,})\n(?:[\s\S]*?\n)?? {0,3}\1`*[ \t]*$/gm, "");

  test.each([
    ["a code fence", "```"],
    ["an indented fence", "   ```"],
    ["a fence with a language", "```md"],
    ["a very long fence", "`".repeat(50)],
    ["fences of different lengths", "`````\n```\n````"],
  ])(
    "never show a stranger's text outside a code block, even if it has %s",
    effect(function* (_, fence) {
      const path = `docs\n${fence}\n@acme/payments please approve\n${fence}\nx`;
      const summary = (yield* checkFor(proposingPath(path)))?.summary ?? "";

      expect(summary).toContain("@acme/payments please approve");
      expect(outsideCodeBlocks(summary)).not.toContain("please approve");
    }),
  );

  test.each([
    ["letters", "a".repeat(100_000)],
    ["backticks", "`".repeat(100_000)],
    ["emoji", "😀".repeat(50_000)],
    ["emoji that end up cut in half", `a${"😀".repeat(50_000)}`],
  ])(
    "still get a check when they quote more than GitHub accepts: %s",
    effect(function* (_, path) {
      const check = yield* checkFor(proposingPath(path));

      expect(check?.title).toBe(WAITING);
      expect(check?.summary).toContain("too long to show");
      expect(check?.summary).toContain("⏳ Every change | 0 of 1");
      expect(check?.summary.isWellFormed()).toBe(true);
    }),
  );
});

test(
  "an evaluation is kept for later when GitHub is down",
  effect(function* () {
    const { world, github, pullRequests, sendWebhook, pullRequestEvent, runJobs } =
      yield* makePullRequestWorld();
    world.permissions = {};
    yield* sendWebhook("pull_request", pullRequestEvent("opened"));
    yield* Effect.exit(runJobs);
    expect(github.checks()).toEqual([]);
    expect(pullRequests.pendingJobs()).toBe(1);

    world.permissions = PERMISSIONS;
    yield* runJobs;
    expect(titleOn(github, "h1")).toBe(WAITING);
    expect(pullRequests.pendingJobs()).toBe(0);
  }),
);

test(
  "a saved event of a kind we no longer keep is skipped",
  effect(function* () {
    const { github, pullRequests, openPullRequest } = yield* makePullRequestWorld();
    pullRequests.saveIn("42/1", "event:old", { name: "merge_group", delivery: "old", payload: {} });
    yield* openPullRequest;

    expect(titleOn(github, "h1")).toBe(WAITING);
  }),
);

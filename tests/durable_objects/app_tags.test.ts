import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { effect, effectAt, logsDuring } from "../support/effect.ts";
import { APP_SLUG, makeCommentPayload, type World } from "../support/fake_github.ts";
import { makeWorld } from "../support/world.ts";

const POLICY = `
version: 1
mode: enforce
review_policy: { run: manual }
rules:
  - { name: Every change, paths: ["**"] }
`;

const makeTagWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const { github, pullRequests, sendWebhook } = yield* makeWorld({ policy: POLICY, ...changes });
  const { world } = github;

  const receiveTag = (comment: object = {}, pullRequestNumber = 1) =>
    sendWebhook("issue_comment", {
      action: "created",
      issue: { number: pullRequestNumber, pull_request: {} },
      comment: makeCommentPayload(comment),
    });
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
  const refuseToCheckAccess = (refusal: number | (() => Response)) => {
    world.beforeEach = (request) => {
      if (request.endsWith("/permission")) world.outages.unshift(refusal);
    };
  };

  return {
    github,
    sendWebhook,
    receiveTag,
    updatePullRequest,
    refuseToCheckAccess,
    stopRefusing: () => {
      world.beforeEach = () => {};
    },
    runJobs: pullRequests.runJobs,
    jobTimes: pullRequests.jobTimes,
    savedTags: (pullRequestNumber = 1) =>
      pullRequests.valuesIn(`42/${pullRequestNumber}`, "app-tag:"),
    savedValues: () => pullRequests.valuesIn("42/1"),
  };
});

const pull_request = {
  number: 1,
  updated_at: "2026-01-01T00:00:00Z",
  head: { sha: "h1" },
  base: { ref: "main" },
};

const NEW = { commentId: "IC_1", author: "ana", status: "new" };
const OPEN = { ...NEW, status: "open" };
const CLOSED = { ...NEW, status: "closed" };

describe("a tag", () => {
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
    "is saved when it arrives, and opened once we know its author has write access: %s",
    effect(function* (name, fields) {
      const { sendWebhook, runJobs, savedTags } = yield* makeTagWorld();
      yield* sendWebhook(name, fields);
      expect(savedTags()).toEqual([NEW]);

      yield* runJobs;
      expect(savedTags()).toEqual([OPEN]);
    }),
  );

  test.each<[string, Partial<World>, object]>([
    ["opened", {}, OPEN],
    ["dropped", { readers: ["ana"] }, CLOSED],
  ])(
    "that was already %s isn't looked at again when GitHub delivers it twice",
    effect(function* (_, changes, expected) {
      const { github, receiveTag, runJobs, savedTags } = yield* makeTagWorld(changes);
      yield* receiveTag();
      yield* receiveTag();
      yield* runJobs;
      yield* receiveTag();
      yield* runJobs;

      expect(savedTags()).toEqual([expected]);
      expect(github.requests.filter((request) => request.endsWith("/permission"))).toHaveLength(1);
    }),
  );

  test(
    "is kept apart from other people's tags",
    effect(function* () {
      const { receiveTag, runJobs, savedTags } = yield* makeTagWorld({ readers: ["ben"] });
      yield* receiveTag();
      yield* receiveTag({ node_id: "IC_2", user: { login: "ben", type: "User" } });
      yield* runJobs;

      expect(savedTags()).toEqual([OPEN, { commentId: "IC_2", author: "ben", status: "closed" }]);
    }),
  );

  test(
    "is only saved with its own pull request",
    effect(function* () {
      const { receiveTag, savedTags } = yield* makeTagWorld();
      yield* receiveTag();
      yield* receiveTag({ node_id: "IC_2" }, 2);

      expect(savedTags(1)).toEqual([NEW]);
      expect(savedTags(2)).toEqual([{ ...NEW, commentId: "IC_2" }]);
    }),
  );

  test.each<[string, Partial<World>]>([
    ["a new commit is pushed", { head: "h2" }],
    ["the pull request becomes a draft", { draft: true }],
    ["people approve", { reviews: [{ id: 1, login: "ben" }] }],
    ["its author loses access", { readers: ["ana"] }],
  ])(
    "stays open when %s",
    effect(function* (_, updates) {
      const { receiveTag, runJobs, savedTags, updatePullRequest } = yield* makeTagWorld();
      yield* receiveTag();
      yield* runJobs;
      yield* updatePullRequest(updates);

      expect(savedTags()).toEqual([OPEN]);
    }),
  );

  test(
    "is closed with its pull request, and stays closed when that's reopened",
    effect(function* () {
      const { receiveTag, runJobs, savedTags, updatePullRequest } = yield* makeTagWorld();
      yield* receiveTag();
      yield* runJobs;
      yield* updatePullRequest({ state: "closed" });
      expect(savedTags()).toEqual([CLOSED]);

      yield* updatePullRequest({ state: "open" });
      expect(savedTags()).toEqual([CLOSED]);
    }),
  );

  test(
    "is saved without what its author wrote",
    effect(function* () {
      const { sendWebhook, runJobs, savedTags, savedValues } = yield* makeTagWorld();
      const review = makeCommentPayload({ body: `@${APP_SLUG} secret` });
      yield* sendWebhook("pull_request_review", { action: "submitted", pull_request, review });
      yield* runJobs;

      expect(savedTags()).toEqual([OPEN]);
      expect(JSON.stringify(savedValues())).not.toContain("secret");
    }),
  );
});

describe("a tag is dropped, and we log why, when", () => {
  const CANT_BE_REVIEWED = "The pull request is closed, or the repository has no usable policy";

  test.each<[string, Partial<World>, string]>([
    [
      "its author doesn't have write access",
      { readers: ["ana"] },
      "Its author can't write to the repository",
    ],
    ["it's on a fork", { headRepositoryId: 99 }, "The pull request comes from a fork"],
    ["the pull request is closed", { state: "closed" }, CANT_BE_REVIEWED],
    ["the repository has no policy", { policy: undefined }, CANT_BE_REVIEWED],
    ["the policy is broken", { policy: "version: 1" }, CANT_BE_REVIEWED],
  ])(
    "%s",
    effect(function* (_, changes, reason) {
      const { receiveTag, runJobs, savedTags } = yield* makeTagWorld(changes);
      const logs = yield* logsDuring(Effect.andThen(receiveTag(), runJobs));

      expect(savedTags()).toEqual([CLOSED]);
      expect(logs).toContainEqual({
        message: "Tag dropped",
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "github.comment": "IC_1",
        "github.comment_author": "ana",
        "warpspeed.reason": reason,
      });
    }),
  );
});

test(
  "a tag that's opened is logged once, however many events follow",
  effect(function* () {
    const { receiveTag, runJobs, updatePullRequest } = yield* makeTagWorld();
    const logs = yield* logsDuring(
      Effect.gen(function* () {
        yield* receiveTag();
        yield* runJobs;
        yield* updatePullRequest({ head: "h2" });
      }),
    );

    expect(logs.filter((log) => JSON.stringify(log).includes("Tag"))).toEqual([
      {
        message: "Tag accepted",
        "github.repository": "acme/app",
        "github.pull_request": 1,
        "github.comment": "IC_1",
        "github.comment_author": "ana",
      },
    ]);
  }),
);

describe("while GitHub can't say who has write access", () => {
  const titleOf = (github: { checks: () => ReadonlyArray<{ title: string }> }) =>
    github.checks().at(-1)?.title;

  test(
    "a tag waits, and approvals still count",
    effect(function* () {
      const { github, savedTags, ...actions } = yield* makeTagWorld();
      actions.refuseToCheckAccess(403);
      yield* actions.receiveTag();
      yield* Effect.exit(actions.runJobs);
      expect(savedTags()).toEqual([NEW]);
      expect(titleOf(github)).toBe("Waiting for approval from anyone who isn't an author");

      github.world.reviews = [{ id: 1, login: "ben" }];
      yield* Effect.exit(actions.updatePullRequest({}));
      expect(savedTags()).toEqual([NEW]);
      expect(titleOf(github)).toBe("Approved");

      actions.stopRefusing();
      yield* actions.runJobs;
      expect(savedTags()).toEqual([OPEN]);
    }),
  );

  const NOON = new Date("2026-01-01T12:00:00Z");

  test(
    "because of its rate limit, a tag waits as long as GitHub asks",
    effectAt(NOON, function* () {
      const { savedTags, jobTimes, ...actions } = yield* makeTagWorld();
      actions.refuseToCheckAccess(() =>
        Response.json({}, { status: 403, headers: { "retry-after": "120" } }),
      );
      yield* actions.receiveTag();
      yield* actions.runJobs;
      expect(savedTags()).toEqual([NEW]);
      expect(jobTimes()).toEqual([NOON.getTime() + 120_000]);

      actions.stopRefusing();
      yield* actions.runJobs;
      expect(savedTags()).toEqual([OPEN]);
    }),
  );
});

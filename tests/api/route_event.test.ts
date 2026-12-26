import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { isHandledEvent, type WebhookEvent } from "../../src/github/events.ts";
import { effect } from "../support/effect.ts";
import { APP_SLUG, makeCommentPayload } from "../support/fake_github.ts";
import { makeWorld } from "../support/world.ts";

const pullRequestPayload = (
  pullRequestNumber: number,
  sha: string,
  updated_at = "2026-01-01T00:00:00Z",
) => ({
  pull_request: { number: pullRequestNumber, updated_at, head: { sha }, base: { ref: "main" } },
});

const mergeGroupPayload = (base: string, pullRequestNumber: number) => ({
  merge_group: {
    head_sha: "queued",
    head_ref: `refs/heads/gh-readonly-queue/${base}/pr-${pullRequestNumber}-929f8209d40f77f4abc622a499c93a83`,
  },
});

const issueCommentPayload = (body: string) => ({
  action: "created",
  issue: { number: 1, pull_request: {} },
  comment: makeCommentPayload({ body }),
});

const diffCommentPayload = (body: string) => ({
  ...pullRequestPayload(1, "aaa"),
  action: "created",
  comment: makeCommentPayload({ body }),
});

const TAG = `@${APP_SLUG}`;

const samplePayloads: Record<WebhookEvent["name"], object> = {
  pull_request: pullRequestPayload(1, "aaa"),
  pull_request_review: {
    ...pullRequestPayload(1, "aaa"),
    review: makeCommentPayload({ body: null }),
  },
  pull_request_review_comment: diffCommentPayload(TAG),
  issue_comment: issueCommentPayload(TAG),
  merge_group: mergeGroupPayload("main", 1),
  check_suite: { check_suite: { head_sha: "aaa" } },
  status: { sha: "aaa" },
};

describe("every event we handle", () => {
  const readme = Bun.file(new URL("../../README.md", import.meta.url));

  test.each(Object.entries(samplePayloads))(
    "is accepted and reaches its pull request: %s",
    effect(function* (name, fields) {
      const { sendWebhook } = yield* makeWorld();
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa"));

      expect(isHandledEvent(name)).toBe(true);
      expect(yield* sendWebhook(name, fields)).toEqual([1]);
    }),
  );

  test.each(Object.keys(samplePayloads))(
    "is listed in the README, so the App gets subscribed to it: %s",
    async (name) => {
      expect(await readme.text()).toContain(`\`${name}\``);
    },
  );
});

describe("an event about a pull request", () => {
  test.each([
    ["main", mergeGroupPayload("main", 1)],
    ["release/1.2", mergeGroupPayload("release/1.2", 1)],
  ])(
    "reaches it from the merge queue for %s, and isn't stored",
    effect(function* (_, fields) {
      const { sendWebhook, pullRequests } = yield* makeWorld();

      expect(yield* sendWebhook("merge_group", fields)).toEqual([1]);
      expect(pullRequests.keysIn("42/1")).toEqual([]);
    }),
  );

  test.each([
    ["pull_request", samplePayloads.pull_request],
    ["pull_request_review", samplePayloads.pull_request_review],
  ])(
    "is stored with it: %s",
    effect(function* (name, fields) {
      const { sendWebhook, pullRequests } = yield* makeWorld();

      expect(yield* sendWebhook(name, fields)).toEqual([1]);
      expect(pullRequests.keysIn("42/1")).toEqual(["event:delivery-1"]);
    }),
  );

  test(
    "is stored once when GitHub delivers it twice",
    effect(function* () {
      const { sendWebhook, pullRequests } = yield* makeWorld();
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa"), { delivery: "same" });
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa"), { delivery: "same" });

      expect(pullRequests.keysIn("42/1")).toEqual(["event:same"]);
    }),
  );

  test(
    "is kept apart from the same number in another repository",
    effect(function* () {
      const { sendWebhook, pullRequests } = yield* makeWorld();
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa"));
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa"), { repositoryId: 43 });

      expect(pullRequests.names()).toEqual(["42/1", "43/1"]);
    }),
  );
});

describe("a comment", () => {
  test.each([
    ["issue_comment", issueCommentPayload(TAG)],
    ["pull_request_review_comment", diffCommentPayload(TAG)],
  ])(
    "reaches its pull request if it tags the App, which only saves the tag: %s",
    effect(function* (name, fields) {
      const { sendWebhook, pullRequests } = yield* makeWorld();

      expect(yield* sendWebhook(name, fields)).toEqual([1]);
      expect(pullRequests.keysIn("42/1")).toEqual(["app-tag:IC_1"]);
    }),
  );

  test.each<[string, (body: string) => object]>([
    ["issue_comment", issueCommentPayload],
    ["pull_request_review_comment", diffCommentPayload],
  ])(
    "never reaches its pull request without a tag, or if it tags someone else: %s",
    effect(function* (name, payloadWith) {
      const { sendWebhook, pullRequests } = yield* makeWorld();

      expect(yield* sendWebhook(name, payloadWith("Looks good"))).toEqual([]);
      expect(yield* sendWebhook(name, payloadWith("@ana can you look?"))).toEqual([]);
      expect(yield* sendWebhook(name, payloadWith("@some-other-app review"))).toEqual([]);
      expect(pullRequests.names()).toEqual([]);
    }),
  );
});

describe("an event about a commit", () => {
  test.each([
    ["status", { sha: "aaa" }],
    ["check_suite", { check_suite: { head_sha: "aaa" } }],
  ])(
    "reaches every pull request at that commit, and isn't stored: %s",
    effect(function* (name, fields) {
      const { sendWebhook, pullRequests } = yield* makeWorld();
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa"));
      yield* sendWebhook("pull_request", pullRequestPayload(2, "aaa"));
      yield* sendWebhook("pull_request", pullRequestPayload(3, "bbb"));

      expect(yield* sendWebhook(name, fields, { delivery: "ci" })).toEqual([1, 2]);
      expect(pullRequests.keysIn("42/1")).not.toContain("event:ci");
    }),
  );

  test(
    "doesn't reach a pull request that has moved on",
    effect(function* () {
      const { sendWebhook } = yield* makeWorld();
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa", "2026-01-01T00:00:00Z"));
      yield* sendWebhook("pull_request", pullRequestPayload(1, "bbb", "2026-01-01T00:01:00Z"));

      expect(yield* sendWebhook("status", { sha: "aaa" })).toEqual([]);
      expect(yield* sendWebhook("status", { sha: "bbb" })).toEqual([1]);
    }),
  );

  test(
    "still finds the latest commit when pushes arrive out of order",
    effect(function* () {
      const { sendWebhook } = yield* makeWorld();
      yield* sendWebhook("pull_request", pullRequestPayload(1, "bbb", "2026-01-01T00:01:00Z"));
      yield* sendWebhook("pull_request", pullRequestPayload(1, "aaa", "2026-01-01T00:00:00Z"));

      expect(yield* sendWebhook("status", { sha: "bbb" })).toEqual([1]);
    }),
  );
});

test("other events are ignored", () => {
  expect(isHandledEvent("pull_request")).toBe(true);
  expect(isHandledEvent("ping")).toBe(false);
  expect(isHandledEvent(undefined)).toBe(false);
});

test.each([
  ["the App's installation", { installation: undefined }],
  ["who pushed", { sender: undefined }],
  ["the commit", { pull_request: { ...pullRequestPayload(1, "aaa").pull_request, head: {} } }],
])(
  "a payload without %s is refused",
  effect(function* (_, missing) {
    const { sendWebhook } = yield* makeWorld();
    const error = yield* Effect.flip(
      sendWebhook("pull_request", { ...pullRequestPayload(1, "aaa"), ...missing }),
    );

    expect(error).toMatchObject({ _tag: "SchemaError" });
  }),
);

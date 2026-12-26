import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { AppSlug } from "../../src/github/app.ts";
import { decodeEvent, findAppTag } from "../../src/github/events.ts";
import { effect } from "../support/effect.ts";
import { APP_SLUG, makeCommentPayload } from "../support/fake_github.ts";

const pull_request = {
  number: 1,
  updated_at: "2026-01-01T00:00:00Z",
  head: { sha: "h1" },
  base: { ref: "main" },
};

const decodeWebhook = (name: string, fields: object) =>
  decodeEvent({
    name,
    delivery: "delivery-1",
    payload: JSON.stringify({
      installation: { id: 7 },
      repository: { id: 42, full_name: "acme/app" },
      ...fields,
    }),
  }).pipe(Effect.provideService(AppSlug, APP_SLUG));

const issueComment = (comment: object = {}) => ({
  action: "created",
  issue: { number: 1, pull_request: {} },
  comment: makeCommentPayload(comment),
});
const diffComment = (comment: object = {}) => ({
  action: "created",
  pull_request,
  comment: makeCommentPayload(comment),
});
const submittedReview = (review: object = {}) => ({
  action: "submitted",
  pull_request,
  review: makeCommentPayload(review),
});

describe("a tag", () => {
  test.each([
    ["issue_comment", issueComment()],
    ["pull_request_review_comment", diffComment()],
    ["pull_request_review", submittedReview()],
  ])(
    "says who asked, and in which comment: %s",
    effect(function* (name, fields) {
      const event = yield* decodeWebhook(name, fields);

      expect(findAppTag(event)).toEqual({ commentId: "IC_1", author: "ana" });
    }),
  );

  test.each<[string, string, object]>([
    ["the text doesn't have one", "issue_comment", issueComment({ body: "Looks good" })],
    ["it's for another App", "issue_comment", issueComment({ body: "@warpspeed-reviewer" })],
    ["a review has no text", "pull_request_review", submittedReview({ body: null })],
    ["it was added by an edit", "issue_comment", { ...issueComment(), action: "edited" }],
    ["its comment was deleted", "issue_comment", { ...issueComment(), action: "deleted" }],
    [
      "it was added to the diff by an edit",
      "pull_request_review_comment",
      { ...diffComment(), action: "edited" },
    ],
    [
      "it was added to a review by an edit",
      "pull_request_review",
      { ...submittedReview(), action: "edited" },
    ],
    [
      "its review was dismissed",
      "pull_request_review",
      { ...submittedReview(), action: "dismissed" },
    ],
    ["it's on an issue", "issue_comment", { ...issueComment(), issue: { number: 1 } }],
    [
      "a bot wrote it",
      "issue_comment",
      issueComment({ user: { login: "claude[bot]", type: "Bot" } }),
    ],
    ["its author is gone", "issue_comment", issueComment({ user: null })],
    ["it might be from a bot", "issue_comment", issueComment({ user: { login: "ana" } })],
  ])(
    "is ignored when %s",
    effect(function* (_, name, fields) {
      expect(findAppTag(yield* decodeWebhook(name, fields))).toBeNull();
    }),
  );
});

test.each<[string, (comment: object) => object]>([
  ["issue_comment", issueComment],
  ["pull_request_review_comment", diffComment],
  ["pull_request_review", submittedReview],
])(
  "what people write is dropped as soon as it's been checked for a tag: %s",
  effect(function* (name, fieldsWith) {
    const event = yield* decodeWebhook(name, fieldsWith({ body: `@${APP_SLUG} secret` }));

    expect(JSON.stringify(event)).not.toContain("secret");
  }),
);

test.each<[string, object]>([
  ["has no text", { body: null }],
  ["is by a deleted account", { user: null }],
  ["doesn't say what kind of account it's by", { user: { login: "ana" } }],
])(
  "a review that %s is still accepted, because it could be an approval",
  effect(function* (_, review) {
    const event = yield* decodeWebhook("pull_request_review", submittedReview(review));

    expect(event).toMatchObject({ payload: { review: { id: 1 } } });
  }),
);

test(
  "a comment without its ID is refused",
  effect(function* () {
    const fields = issueComment({ node_id: undefined });

    expect(yield* Effect.flip(decodeWebhook("issue_comment", fields))).toMatchObject({
      _tag: "SchemaError",
    });
  }),
);

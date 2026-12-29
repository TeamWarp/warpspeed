import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { AppSlug } from "./app.ts";
import { containsAppTag } from "./tag.ts";

/* Public */

export const queuedPullRequestNumber = ([, , , pullRequestNumber]: typeof QueueRef.Type) =>
  pullRequestNumber;

export const findAppTag = (event: WebhookEvent): AppTag | null =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("name")({
      issue_comment: ({ payload: { action, issue, comment } }) =>
        action === "created" && issue.pull_request ? toAppTag(comment) : null,
      pull_request_review_comment: ({ payload: { action, comment } }) =>
        action === "created" ? toAppTag(comment) : null,
      pull_request_review: ({ payload: { action, review } }) =>
        action === "submitted" ? toAppTag(review) : null,
      pull_request: () => null,
      merge_group: () => null,
      check_suite: () => null,
      status: () => null,
    }),
  );

/* Helpers */

const toAppTag = ({ node_id, user, isAppTagged }: typeof Comment.Type): AppTag | null =>
  isAppTagged && user?.type === "User" ? { commentId: node_id, author: user.login } : null;

/* Schemas */

const PullRequest = Schema.Struct({
  number: Schema.Int,
  updated_at: Schema.String,
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
});

const IsAppTagged = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transformEffect((text) =>
      Effect.map(AppSlug, (appSlug) => text !== null && containsAppTag(text, appSlug)),
    ),
    encode: SchemaGetter.forbiddenEncoding,
  }),
);

const Comment = Schema.Struct({
  id: Schema.Int,
  node_id: Schema.String,
  user: Schema.NullOr(
    Schema.Struct({ login: Schema.String, type: Schema.optionalKey(Schema.String) }),
  ),
  isAppTagged: IsAppTagged,
}).pipe(Schema.encodeKeys({ isAppTagged: "body" }));

const QueueRef = Schema.TemplateLiteralParser([
  "refs/heads/gh-readonly-queue/",
  Schema.NonEmptyString,
  "/pr-",
  Schema.FiniteFromString,
  "-",
  Schema.NonEmptyString,
]);

const webhookEvent = <const Name extends string, Fields extends Schema.Struct.Fields>(
  name: Name,
  fields: Fields,
) =>
  Schema.Struct({
    name: Schema.Literal(name),
    delivery: Schema.NonEmptyString,
    payload: Schema.fromJsonString(
      Schema.Struct({
        installation: Schema.Struct({ id: Schema.Int }),
        repository: Schema.Struct({ id: Schema.Int, full_name: Schema.String }),
        ...fields,
      }),
    ),
  });

const WebhookEvent = Schema.Union([
  webhookEvent("pull_request", {
    action: Schema.String,
    pull_request: PullRequest,
    sender: Schema.Struct({ login: Schema.String }),
  }),
  webhookEvent("pull_request_review", {
    action: Schema.String,
    pull_request: PullRequest,
    review: Comment,
  }),
  webhookEvent("pull_request_review_comment", {
    action: Schema.String,
    pull_request: PullRequest,
    comment: Comment,
  }),
  webhookEvent("issue_comment", {
    action: Schema.String,
    issue: Schema.Struct({
      number: Schema.Int,
      pull_request: Schema.optionalKey(Schema.Struct({})),
    }),
    comment: Comment,
  }),
  webhookEvent("check_suite", {
    action: Schema.String,
    check_suite: Schema.Struct({ head_sha: Schema.String }),
  }),
  webhookEvent("status", {
    sha: Schema.String,
  }),
  webhookEvent("merge_group", {
    action: Schema.String,
    merge_group: Schema.Struct({ head_sha: Schema.String, head_ref: QueueRef }),
  }),
]);

export const isHandledEvent = Schema.is(
  Schema.Literals(Array.map(WebhookEvent.members, ({ fields }) => fields.name.literal)),
);

export const decodeEvent = Schema.decodeUnknownEffect(WebhookEvent);

/* Types */

export type WebhookEvent = typeof WebhookEvent.Type;

export interface AppTag {
  readonly commentId: string;
  readonly author: string;
}

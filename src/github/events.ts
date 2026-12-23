import * as Array from "effect/Array";
import * as Schema from "effect/Schema";

const PullRequest = Schema.Struct({
  number: Schema.Int,
  updated_at: Schema.String,
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ ref: Schema.String }),
});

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
    review: Schema.Struct({ id: Schema.Int }),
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

export type WebhookEvent = typeof WebhookEvent.Type;

export const isHandledEvent = Schema.is(
  Schema.Literals(Array.map(WebhookEvent.members, ({ fields }) => fields.name.literal)),
);

export const queuedPullRequestNumber = ([, , , pullRequestNumber]: typeof QueueRef.Type) =>
  pullRequestNumber;

export const decodeEvent = Schema.decodeUnknownEffect(WebhookEvent);

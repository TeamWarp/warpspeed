import * as Schema from "effect/Schema";

const WebhookPayload = Schema.fromJsonString(
  Schema.Struct({
    action: Schema.optional(Schema.String),
    repository: Schema.optional(Schema.Struct({ full_name: Schema.String })),
  }),
);

export const decodePayload = Schema.decodeUnknownEffect(WebhookPayload);

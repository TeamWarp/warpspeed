import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AuthorClaims } from "../github/client.ts";
import type { Revision } from "../policy/decide_approval.ts";
import { ReviewReport, ReviewUsage } from "../workflow/report.ts";

/** Pi builds its own requests, so changing the provider also means checking what egress lets through. */
export const REVIEW_MODEL = {
  provider: "anthropic",
  id: "claude-opus-5-6",
  origin: "https://api.anthropic.com",
  route: "POST /v1/messages?beta=true",
};

/**
 * Neither is a real host. The container has no internet access and no secrets, so Cloudflare passes
 * its requests for these two to our Worker, which adds the credentials and forwards them.
 */
export const EGRESS_HOSTS = {
  GitHub: "github.internal",
  Model: "model.internal",
} satisfies Record<EgressAccess["_tag"], string>;

/* Schemas */

const EgressAccess = Schema.Union([
  Schema.TaggedStruct("GitHub", {
    installationId: Schema.Int,
    repositoryId: Schema.Int,
    repository: Schema.String,
  }),
  Schema.TaggedStruct("Model", {}),
]);

export const EgressRule = Schema.Union([EgressAccess, Schema.TaggedStruct("Blocked", {})]);

const Reported = Schema.TaggedStruct("Reported", { report: ReviewReport, usage: ReviewUsage });
const Unfinished = Schema.TaggedStruct("Unfinished", { reason: Schema.String, usage: ReviewUsage });

export const ReviewEnding = Schema.Union([Reported, Unfinished]);

export const ReviewProgress = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Working", {}),
  Schema.TaggedStruct("ReadyToReview", {}),
  Schema.TaggedStruct("Broken", { reason: Schema.String }),
  Reported,
  Unfinished,
]);

/* Types */

export type EgressAccess = typeof EgressAccess.Type;
export type EgressRule = typeof EgressRule.Type;
export type ReviewEnding = typeof ReviewEnding.Type;
export type ReviewProgress = typeof ReviewProgress.Type;

export interface RepositorySource extends Pick<Revision, "mergeBase" | "head"> {
  readonly url: string;
}

interface Methods {
  startRepositorySetup(source: RepositorySource): Effect.Effect<void, Cloudflare.RpcCallError>;
  startReviewSession(claims: AuthorClaims): Effect.Effect<void, Cloudflare.RpcCallError>;
  getReviewProgress(): Effect.Effect<unknown, Cloudflare.RpcCallError>;
}

/* Logistics */

/** The Worker imports this file, so nothing here can import Pi. `runtime.ts` runs inside. */
export class ReviewContainer extends Cloudflare.Container<ReviewContainer, Methods>()(
  "ReviewContainer",
) {}

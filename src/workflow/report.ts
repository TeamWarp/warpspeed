import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ReviewOutcome } from "./index.ts";

/* Public */

export const decodeReviewReport = Effect.fn("decodeReviewReport")(
  function* (input: unknown) {
    return yield* Schema.decodeUnknownEffect(SubmittedReviewReport, {
      onExcessProperty: "error",
      errors: "all",
    })(input);
  },
  Effect.mapError(({ message }) => new InvalidReviewReport({ message })),
);

export const toReviewOutcome = (report: ReviewReport | null): ReviewOutcome =>
  report ? toReviewVerdict(report) : "errored";

export const needsFixing = ({ severity }: Finding) =>
  severity === "blocker" || severity === "should-fix";

/* Helpers */

export const toReviewVerdict = ({ verdict, findings }: ReviewReport): Verdict =>
  verdict === "no_concerns" && !Array.some(findings, needsFixing) ? "passed" : "rejected";

const countJsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

/* Schemas */

const MAX_FINDINGS = 20;
const MAX_NOTES = 50;
const MAX_TEXT_CODE_POINTS = 2_000;
const MAX_REPORT_BYTES = 64 * 1024;

const Text = Schema.String.check(Schema.isMaxCodePoints(MAX_TEXT_CODE_POINTS));
const Notes = Schema.Array(Text).check(Schema.isMaxLength(MAX_NOTES));

const FindingTitle = Schema.String.check(
  Schema.isPattern(/^\S.*$/, { message: "Give the finding a short title on one line" }),
  Schema.isMaxCodePoints(100),
);

const Finding = Schema.Struct({
  severity: Schema.Literals(["blocker", "should-fix", "nit", "pre-existing"]),
  title: Schema.optionalKey(FindingTitle),
  path: Text,
  revision: Schema.Literals(["head", "base"]),
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  code: Text,
  trigger: Text,
  effect: Text,
  support: Text,
  base: Schema.NullOr(Text),
  head: Schema.NullOr(Text),
  introduced: Schema.NullOr(Schema.Boolean),
});

const reportWithFindings = <F extends Schema.Top>(finding: F) =>
  Schema.Struct({
    verdict: Schema.Literals(["no_concerns", "human_review_required", "inconclusive"]),
    findings: Schema.Array(finding).check(Schema.isMaxLength(MAX_FINDINGS)),
    checked: Notes,
    uncertainty: Notes,
  }).check(
    Schema.makeFilter((report) => countJsonBytes(report) <= MAX_REPORT_BYTES, {
      message: `Keep the whole report within ${MAX_REPORT_BYTES} bytes of JSON`,
    }),
  );

export const ReviewReport = reportWithFindings(Finding);
export const SubmittedReviewReport = reportWithFindings(
  Schema.Struct({ ...Finding.fields, title: FindingTitle }),
);

export const ReviewUsage = Schema.Struct({
  model: Schema.String,
  durationMs: Schema.Number,
  turns: Schema.Int,
  gitCalls: Schema.Int,
  submissions: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cacheReadTokens: Schema.Int,
  cacheWriteTokens: Schema.Int,
  costUsd: Schema.Number,
  changedFiles: Schema.Int,
  changedFilesRead: Schema.Int,
});

/* Types */

export type Verdict = Exclude<ReviewOutcome, "errored">;
export type Finding = typeof Finding.Type;
export type ReviewReport = typeof ReviewReport.Type;
export type SubmittedReviewReport = typeof SubmittedReviewReport.Type;
export type ReviewUsage = typeof ReviewUsage.Type;

/* Errors */

export class InvalidReviewReport extends Schema.TaggedError<InvalidReviewReport>()(
  "InvalidReviewReport",
  { message: Schema.String },
) {}

/** The model has been paid for, so asking again would cost as much as another review. */
export class UnfinishedReview extends Schema.TaggedError<UnfinishedReview>()("UnfinishedReview", {
  reason: Schema.String,
  usage: ReviewUsage,
}) {
  override get message() {
    return `The review didn't finish: ${this.reason}`;
  }
}

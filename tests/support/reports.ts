import type { ReportedReview } from "../../src/evaluation/history.ts";
import {
  type Finding,
  type ReviewReport,
  type ReviewUsage,
  toReviewVerdict,
  type Verdict,
} from "../../src/workflow/report.ts";

/* Public */

export const usage: ReviewUsage = {
  model: "claude-opus-5-6",
  durationMs: 240_000,
  turns: 9,
  gitCalls: 30,
  submissions: 1,
  inputTokens: 100,
  outputTokens: 200,
  cacheReadTokens: 300,
  cacheWriteTokens: 400,
  costUsd: 1.5,
  changedFiles: 4,
  changedFilesRead: 3,
};

export const findingWith = (changes: Partial<Finding> = {}): Finding => ({
  severity: "nit",
  title: "Refunds can exceed the original charge",
  path: "payments/refund.ts",
  revision: "head",
  line: 12,
  code: "await refund(charge, amount);",
  trigger: "A refund for more than the original charge",
  effect: "The customer is paid twice",
  support: "The ledger doesn't check the amount either",
  base: "Refunds were capped at the charge",
  head: "Refunds have no cap",
  introduced: true,
  ...changes,
});

export const reportThat = (
  verdict: Verdict,
  findings: ReadonlyArray<Finding> = [],
): ReviewReport => ({
  verdict: verdict === "passed" ? "no_concerns" : "human_review_required",
  findings,
  checked: [],
  uncertainty: [],
});

export const reviewWith = (
  report: ReviewReport,
  changes: Partial<ReportedReview> = {},
): ReportedReview => ({
  repository: "acme/app",
  revision: { base: "main", mergeBase: "m1", head: "h1" },
  outcome: toReviewVerdict(report),
  finishedAt: 1,
  report,
  findingComments: [],
  ...changes,
});

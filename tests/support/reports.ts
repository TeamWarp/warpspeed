import type { Finding, ReviewReport, ReviewUsage, Verdict } from "../../src/workflow/report.ts";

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
  path: "payments/refund.ts",
  line: 12,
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

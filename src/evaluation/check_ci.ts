import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import {
  type CheckRun,
  GitHub,
  type PullRequest,
  type StatusCheck,
  type StatusContext,
} from "../github/client.ts";
import type { Policy } from "../policy/schema.ts";

const PASSING_CONCLUSIONS = ["SUCCESS", "NEUTRAL", "SKIPPED"];
const UNFINISHED_STATES = ["PENDING", "EXPECTED"];

/* Public */

export const checkCi = Effect.fn("checkCi")(function* (
  policy: Policy,
  { requiredChecks, checks }: Pick<PullRequest, "requiredChecks" | "checks">,
) {
  const github = yield* GitHub;
  const prerequisites = prerequisiteChecks(requiredChecks, github.checkName, policy);
  const reported = Array.map(checks, toReportedCheck);
  const prerequisitesWithProgress = (progress: Progress) =>
    Array.filter(prerequisites, (name) => progressOfCheck(name, reported) === progress);

  return {
    failed: prerequisitesWithProgress("failed"),
    waiting: prerequisitesWithProgress("waiting"),
  } satisfies Ci;
});

export const hasCiPassed = ({ failed, waiting }: Ci) =>
  Array.isReadonlyArrayEmpty(failed) && Array.isReadonlyArrayEmpty(waiting);

/* Helpers */

const prerequisiteChecks = (
  required: ReadonlyArray<string>,
  ownCheck: string,
  { review_policy }: Policy,
) => Array.difference(required, [ownCheck, ...review_policy.ignore_checks]);

const toReportedCheck = (check: StatusCheck): ReportedCheck =>
  Match.value(check).pipe(
    Match.discriminatorsExhaustive("__typename")({
      CheckRun: checkRunToReportedCheck,
      StatusContext: statusToReportedCheck,
    }),
  );

const checkRunToReportedCheck = ({ name, status, conclusion }: CheckRun): ReportedCheck => {
  if (status !== "COMPLETED") return { name, progress: "waiting" };

  const isPassing = conclusion !== null && Array.contains(PASSING_CONCLUSIONS, conclusion);
  return { name, progress: isPassing ? "passed" : "failed" };
};

const statusToReportedCheck = ({ context, state }: StatusContext): ReportedCheck => {
  if (Array.contains(UNFINISHED_STATES, state)) return { name: context, progress: "waiting" };

  return { name: context, progress: state === "SUCCESS" ? "passed" : "failed" };
};

const progressOfCheck = (name: string, reported: ReadonlyArray<ReportedCheck>): Progress => {
  const matching = Array.filter(reported, (check) => check.name === name);
  if (Array.some(matching, ({ progress }) => progress === "failed")) return "failed";

  const isPassed =
    Array.isReadonlyArrayNonEmpty(matching) &&
    Array.every(matching, ({ progress }) => progress === "passed");
  return isPassed ? "passed" : "waiting";
};

/* Types */

export interface Ci {
  readonly failed: ReadonlyArray<string>;
  readonly waiting: ReadonlyArray<string>;
}

interface ReportedCheck {
  readonly name: string;
  readonly progress: Progress;
}

type Progress = "passed" | "waiting" | "failed";

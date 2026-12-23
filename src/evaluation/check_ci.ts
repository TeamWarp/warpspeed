import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { type CheckRun, GitHub, type Status } from "../github/client.ts";
import type { Revision } from "../policy/decide_approval.ts";
import type { Policy } from "../policy/schema.ts";
interface ReportedCheck {
  readonly name: string;
  readonly progress: Progress;
}

export interface Ci {
  readonly failed: ReadonlyArray<string>;
  readonly waiting: ReadonlyArray<string>;
}

type Progress = "passed" | "waiting" | "failed";
const PASSING_CONCLUSIONS = ["success", "neutral", "skipped"];

export const checkCi = Effect.fn("checkCi")(function* (policy: Policy, { base, head }: Revision) {
  const github = yield* GitHub;
  const { required, checkRuns, statuses } = yield* Effect.all(
    {
      required: github.listRequiredChecks(base),
      checkRuns: github.listCheckRuns(head),
      statuses: github.listStatuses(head),
    },
    { concurrency: "unbounded" },
  );
  const prerequisites = prerequisiteChecks(required, github.checkName, policy);
  const reported = [
    ...Array.map(checkRuns, checkRunToReportedCheck),
    ...Array.map(statuses, statusToReportedCheck),
  ];
  const prerequisitesWithProgress = (progress: Progress) =>
    Array.filter(prerequisites, (name) => progressOfCheck(name, reported) === progress);

  return {
    failed: prerequisitesWithProgress("failed"),
    waiting: prerequisitesWithProgress("waiting"),
  } satisfies Ci;
});

/* Helpers */

const prerequisiteChecks = (
  required: ReadonlyArray<string>,
  ownCheck: string,
  { review }: Policy,
) => Array.difference(required, [ownCheck, ...review.ignore_checks]);

const checkRunToReportedCheck = ({ name, status, conclusion }: CheckRun): ReportedCheck => {
  if (status !== "completed") return { name, progress: "waiting" };

  const isPassing = conclusion !== null && Array.contains(PASSING_CONCLUSIONS, conclusion);
  return { name, progress: isPassing ? "passed" : "failed" };
};

const statusToReportedCheck = ({ context, state }: Status): ReportedCheck => {
  if (state === "pending") return { name: context, progress: "waiting" };

  return { name: context, progress: state === "success" ? "passed" : "failed" };
};

const progressOfCheck = (name: string, reported: ReadonlyArray<ReportedCheck>): Progress => {
  const matching = Array.filter(reported, (check) => check.name === name);
  if (Array.some(matching, ({ progress }) => progress === "failed")) return "failed";

  const isPassed =
    Array.isReadonlyArrayNonEmpty(matching) &&
    Array.every(matching, ({ progress }) => progress === "passed");
  return isPassed ? "passed" : "waiting";
};

import * as Array from "effect/Array";
import * as Equal from "effect/Equal";
import { pipe } from "effect/Function";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as String from "effect/String";
import * as Struct from "effect/Struct";
import {
  type Decision,
  type Facts,
  type Requirement,
  type Review,
  reviewsOfRevision,
} from "../policy/decide_approval.ts";
import { type Policy, POLICY_PATH } from "../policy/schema.ts";
import { type Ci, hasCiPassed } from "./check_ci.ts";
import { describeReport } from "./describe_report.ts";
import type { ReportedReview } from "./history.ts";
import { codeBlock } from "./markdown.ts";
import type { Proposal } from "./policy_file.ts";

export interface Description {
  readonly state: "pending" | "success" | "neutral" | "action_required";
  readonly title: string;
  readonly summary: string;
}

type TitleAndState = Pick<Description, "title" | "state">;

export const describeDecision = (
  facts: Facts,
  decision: Decision,
  mode: Policy["mode"],
  proposal: Option.Option<Proposal>,
  ci: Option.Option<Ci>,
  reportedReviews: ReadonlyArray<ReportedReview>,
): Description => {
  const { title, state } = chooseTitleAndState(decision, proposal, ci);

  return {
    state: stateForMode(mode, state),
    title: mode === "observe" ? `Observe mode: ${title}` : title,
    summary: Array.getSomes([
      mode === "observe" ? Option.some("Observe mode: this shows what the policy would decide, and never blocks a merge.") : Option.none(),
      Option.map(proposal, ({ message }) => codeBlock(message)),
      Option.flatMap(ci, describeCi),
      describeReview(facts, decision, Option.exists(ci, hasCiPassed), reportedReviews),
      Option.some(requirementsTable(decision)),
    ]).join("\n\n"),
  };
};

export const describeUnusablePolicy = (
  details: string,
  mode: Policy["mode"] = "enforce",
): Description => ({
  state: stateForMode(mode, "action_required"),
  title: `${POLICY_PATH} can't be used`,
  summary: codeBlock(details),
});

/* Helpers */

const describeReview = (
  facts: Facts,
  { status }: Decision,
  isReviewing: boolean,
  reportedReviews: ReadonlyArray<ReportedReview>,
) => {
  const outcomes = Array.map(reviewsOfRevision(facts), Struct.get("outcome"));
  const commit = `\`${String.takeLeft(facts.revision.head, 7)}\``;
  if (Array.isReadonlyArrayEmpty(outcomes)) {
    return isReviewing ? Option.some(`A review of ${commit} is running.`) : Option.none();
  }

  const outcome = chooseDecidingOutcome(outcomes);
  const result = `The review of ${commit} ${describeOutcome(outcome, status, isReviewing)}`;
  const reasons = Option.flatMap(
    findLatestReport(reportedReviews, facts.revision, outcome),
    ({ report }) => describeReport(report),
  );

  return Option.some(
    [
      isReviewing ? `${result} It's being reviewed again.` : result,
      ...Option.toArray(reasons),
    ].join("\n\n"),
  );
};

const chooseDecidingOutcome = (outcomes: ReadonlyArray<Review["outcome"]>): Review["outcome"] => {
  if (Array.contains(outcomes, "rejected")) return "rejected";

  return Array.contains(outcomes, "passed") ? "passed" : "errored";
};

const findLatestReport = (
  reportedReviews: ReadonlyArray<ReportedReview>,
  revision: Facts["revision"],
  outcome: Review["outcome"],
) =>
  pipe(
    reportedReviews,
    Array.filter(
      (review) => review.outcome === outcome && Equal.equals(review.revision, revision),
    ),
    Array.sortWith(({ finishedAt }) => finishedAt, Order.Number),
    Array.last,
  );

const describeOutcome = (
  outcome: Review["outcome"],
  status: Decision["status"],
  isReviewing: boolean,
) => {
  if (outcome === "rejected") {
    const stands = status === "waiting" ? " That stands until there's a new commit." : "";
    return `asked for a person to look at it.${stands}`;
  }
  if (outcome === "passed") {
    return Match.value(status).pipe(
      Match.when("approved_by_bot", () => "passed, so nobody else has to approve."),
      Match.when("waiting", () => "passed, but this change still needs a person."),
      Match.when("approved_by_people", () => "passed."),
      Match.exhaustive,
    );
  }

  const needsPerson = status === "waiting" && !isReviewing;
  return needsPerson ? "didn't finish, so this needs a person." : "didn't finish.";
};

const requirementsTable = ({ status, requirements }: Decision) => {
  const rows = Array.map(requirements, (requirement) =>
    status === "approved_by_bot" && requirement.status !== "met"
      ? coveredRow(requirement)
      : requirementRow(requirement),
  );

  return ["| Rule | Approvals |", "| --- | --- |", ...rows].join("\n");
};

const stateForMode = (mode: Policy["mode"], state: Description["state"]) =>
  mode === "observe" ? "neutral" : state;

const chooseTitleAndState = (
  { status, requirements }: Decision,
  proposal: Option.Option<Proposal>,
  ci: Option.Option<Ci>,
): TitleAndState => {
  if (Option.exists(proposal, ({ isBroken }) => isBroken)) {
    return { title: `This change breaks ${POLICY_PATH}`, state: "action_required" };
  }
  if (status !== "waiting") return { title: "Approved", state: "success" };
  if (Option.exists(ci, ({ failed }) => Array.isReadonlyArrayNonEmpty(failed))) {
    return { title: "CI failed", state: "action_required" };
  }
  if (Option.exists(ci, ({ waiting }) => Array.isReadonlyArrayNonEmpty(waiting))) {
    return { title: "Waiting for CI", state: "pending" };
  }
  if (Option.exists(ci, hasCiPassed)) return { title: "Reviewing", state: "pending" };

  return describeMissingApprovals(requirements);
};

const describeMissingApprovals = (requirements: ReadonlyArray<Requirement>): TitleAndState => {
  const unmet = Array.filter(requirements, (requirement) => requirement.status !== "met");
  if (Array.some(unmet, (requirement) => requirement.status === "unreachable")) {
    return { title: "Nobody left who can approve", state: "action_required" };
  }

  const named = Array.filter(unmet, ({ from }) => from !== "anyone");
  const shown = Array.isReadonlyArrayNonEmpty(named) ? named : unmet;
  const people = Array.dedupe(Array.map(shown, approversStillNeeded));

  return { title: `Waiting for approval from ${people.join(", and ")}`, state: "pending" };
};

const describeCi = ({ failed, waiting }: Ci) => {
  const lines = Array.getSomes([
    listWithLabel("Failed checks", failed),
    listWithLabel("Unfinished checks", waiting),
  ]);

  return Array.isReadonlyArrayNonEmpty(lines) ? Option.some(lines.join("\n\n")) : Option.none();
};

const listWithLabel = (label: string, names: ReadonlyArray<string>) =>
  Array.isReadonlyArrayNonEmpty(names)
    ? Option.some(`${label}: ${names.join(", ")}`)
    : Option.none();

const approversStillNeeded = ({ from, needed, approvedBy }: Requirement) => {
  const remaining = needed - approvedBy.length;
  const people = nameApprovers(from);

  return remaining > 1 ? `${remaining} of ${people}` : people;
};

const nameApprovers = (from: Requirement["from"]) =>
  from === "anyone" ? "anyone who isn't an author" : from.join(" or ");

const coveredRow = ({ rule }: Requirement) => `| ✅ ${tableCell(rule)} | Covered by the review |`;

const requirementRow = ({ rule, from, needed, approvedBy, status }: Requirement) => {
  const icon = Match.value(status).pipe(
    Match.when("met", () => "✅"),
    Match.when("waiting", () => "⏳"),
    Match.when("unreachable", () => "🚫"),
    Match.exhaustive,
  );
  const progress =
    status === "unreachable"
      ? `Needs ${needed}, but too few people are left who didn't write part of this change`
      : `${approvedBy.length} of ${needed} from ${nameApprovers(from)}`;
  const names = approvedBy.length > 0 ? ` (${approvedBy.join(", ")})` : "";

  return `| ${icon} ${tableCell(rule)} | ${progress}${names} |`;
};

const tableCell = String.replaceAll("|", "\\|");

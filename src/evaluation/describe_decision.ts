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
  findAppApproval,
  isApprovedByApp,
  isPullRequestApproved,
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

/* Public */

export const describeDecision = (evaluated: DecisionContext): Description => {
  const context = evaluated.mode === "observe" ? assumeSubmitted(evaluated) : evaluated;
  const { mode, facts, decision, proposal, ci, refusals } = context;
  const { title, state } = chooseTitleAndState(context);

  return {
    state: stateForMode(mode, state),
    title: mode === "observe" ? `Observe mode: ${title}` : title,
    summary: Array.getSomes([
      mode === "observe"
        ? Option.some(
            "Observe mode: this shows what the policy would decide, and never blocks a merge.",
          )
        : Option.none(),
      Option.map(proposal, ({ message }) => codeBlock(message)),
      Option.flatMap(ci, describeCi),
      ...Array.map(refusals, (refusal) => Option.some(describeRefusal(refusal, decision))),
      describePolicyApproval(context),
      describeRetainedApproval(facts, decision),
      describeReview(context),
      Option.some(requirementsTable(decision)),
    ]).join("\n\n"),
  };
};

export const describeWithdrawal = (facts: Facts, { appApproval, skipsReview }: Decision) => {
  const rejected = Array.some(reviewsOfRevision(facts), ({ outcome }) => outcome === "rejected");
  if (!skipsReview && rejected) {
    return `The review of ${shortCommit(facts.revision)} asked for a person to look at it.`;
  }
  if (appApproval === "ineligible") return "This change now needs a person to approve it.";
  if (appApproval === "dismissed") return "Someone dismissed the App's latest approval.";

  const earlierApproval = Option.getOrUndefined(findAppApproval(facts));
  if (!skipsReview && earlierApproval?.skippedReview) {
    return "This change no longer qualifies for approval without review.";
  }

  return "This approval was for an earlier version of the change.";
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

const assumeSubmitted = ({ decision, ...context }: DecisionContext): DecisionContext => ({
  ...context,
  decision: decision.appApproval === "due" ? { ...decision, appApproval: "approved" } : decision,
});

const describeRefusal = ({ action, reason }: Refusal, decision: Decision) => {
  const explanation = action === "approve" ? describeRefusedApproval(decision) : REFUSED_DISMISSAL;

  return `${explanation}\n\n${codeBlock(reason)}`;
};

const describeRefusedApproval = (decision: Decision) => {
  const consequence = isPullRequestApproved(decision)
    ? "This change is approved without it."
    : "Someone else has to approve this change, or fix what GitHub refused.";

  return `GitHub refused the App's approval. ${consequence}`;
};

const REFUSED_DISMISSAL =
  "GitHub refused to dismiss the App's earlier approval. It doesn't count here anymore, but GitHub still shows it, so someone has to dismiss it by hand. If the branch limits who can dismiss reviews, add the App there.";

const describePolicyApproval = ({ mode, decision }: DecisionContext) => {
  if (!decision.skipsReview) return Option.none();
  if (decision.appApproval === "dismissed") {
    return Option.some("Someone dismissed the App's approval for this commit.");
  }
  if (mode === "observe") {
    return Option.some("This change would be automatically approved without review.");
  }

  return Option.some("All changed files qualify for automatic approval without review.");
};

const describeRetainedApproval = (facts: Facts, { appApproval }: Decision) =>
  appApproval === "retained"
    ? Option.map(
        findAppApproval(facts),
        ({ revision }) => `The App's approval of ${shortCommit(revision)} still counts.`,
      )
    : Option.none();

const describeReview = (context: DecisionContext) => {
  const { facts, ci, reportedReviews } = context;
  const isReviewing = Option.exists(ci, hasCiPassed);
  const outcomes = Array.map(reviewsOfRevision(facts), Struct.get("outcome"));
  const commit = shortCommit(facts.revision);
  if (Array.isReadonlyArrayEmpty(outcomes)) {
    return isReviewing ? Option.some(`A review of ${commit} is running.`) : Option.none();
  }

  const outcome = chooseDecidingOutcome(outcomes);
  const result = `The review of ${commit} ${describeOutcome(outcome, context, isReviewing)}`;
  const reasons = Option.flatMap(
    findLatestReport(reportedReviews, facts.revision, outcome),
    describeReport,
  );

  return Option.some(
    [
      isReviewing ? `${result} It's being reviewed again.` : result,
      ...Option.toArray(reasons),
    ].join("\n\n"),
  );
};

const shortCommit = ({ head }: Facts["revision"]) => `\`${String.takeLeft(head, 7)}\``;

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
    Array.filter((review) => review.outcome === outcome && Equal.equals(review.revision, revision)),
    Array.sortWith(({ finishedAt }) => finishedAt, Order.Number),
    Array.last,
  );

const describeOutcome = (
  outcome: Review["outcome"],
  context: DecisionContext,
  isReviewing: boolean,
) => {
  const { decision } = context;
  if (decision.skipsReview) {
    if (outcome === "rejected") return "raised concerns. This review doesn't affect approval.";
    return outcome === "passed" ? "passed." : "didn't finish.";
  }
  if (outcome === "rejected") {
    const stands = decision.approvedByPeople ? "" : " That stands until there's a new commit.";
    return `asked for a person to look at it.${stands}`;
  }
  if (outcome === "passed") return `passed${describeWhatPassingMeans(context)}`;

  const needsPerson = !isPullRequestApproved(decision) && !isReviewing;
  return needsPerson ? "didn't finish, so this needs a person." : "didn't finish.";
};

const describeWhatPassingMeans = ({ facts, decision, refusals }: DecisionContext) => {
  if (decision.approvedByPeople) return ".";
  if (isApprovedByApp(decision)) return ", so nobody else has to approve.";
  if (decision.appApproval === "dismissed") {
    return ", but someone dismissed the App's approval, so this commit needs a person.";
  }
  if (decision.appApproval !== "due" || isApprovalRefused(refusals)) {
    return ", but this change still needs a person.";
  }

  return facts.isDraft
    ? ", so the App approves once this is ready for review."
    : ", so the App is about to approve.";
};

const isApprovalRefused = (refusals: ReadonlyArray<Refusal>) =>
  Array.some(refusals, ({ action }) => action === "approve");

const requirementsTable = (decision: Decision) => {
  const rows = Array.map(decision.requirements, (requirement) =>
    isApprovedByApp(decision) && requirement.status !== "met"
      ? coveredRow(requirement, decision)
      : requirementRow(requirement),
  );

  return ["| Rule | Approvals |", "| --- | --- |", ...rows].join("\n");
};

const stateForMode = (mode: Policy["mode"], state: Description["state"]) =>
  mode === "observe" ? "neutral" : state;

const chooseTitleAndState = (context: DecisionContext): TitleAndState => {
  const { decision, proposal, ci } = context;
  if (Option.exists(proposal, ({ isBroken }) => isBroken)) {
    return { title: `This change breaks ${POLICY_PATH}`, state: "action_required" };
  }
  if (isPullRequestApproved(decision)) return { title: "Approved", state: "success" };
  if (decision.appApproval === "due") return describeDueApproval(context);
  if (Option.exists(ci, ({ failed }) => Array.isReadonlyArrayNonEmpty(failed))) {
    return { title: "CI failed", state: "action_required" };
  }
  if (Option.exists(ci, ({ waiting }) => Array.isReadonlyArrayNonEmpty(waiting))) {
    return { title: "Waiting for CI", state: "pending" };
  }
  if (Option.exists(ci, hasCiPassed)) return { title: "Reviewing", state: "pending" };

  return describeMissingApprovals(decision.requirements);
};

const describeDueApproval = ({ facts, refusals }: DecisionContext): TitleAndState => {
  if (isApprovalRefused(refusals)) {
    return { title: "GitHub refused the App's approval", state: "action_required" };
  }

  return {
    title: facts.isDraft ? "Ready to approve once this isn't a draft" : "Approving",
    state: "pending",
  };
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

const coveredRow = ({ rule }: Requirement, { appApproval, skipsReview }: Decision) => {
  const source = skipsReview ? "policy" : "the review";
  const coveredBy = appApproval === "retained" ? "the App's earlier approval" : source;

  return `| ✅ ${tableCell(rule)} | Covered by ${coveredBy} |`;
};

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

/* Types */

export interface Description {
  readonly state: "pending" | "success" | "neutral" | "action_required";
  readonly title: string;
  readonly summary: string;
}

export interface DecisionContext {
  readonly mode: Policy["mode"];
  readonly facts: Facts;
  readonly decision: Decision;
  readonly proposal: Option.Option<Proposal>;
  readonly ci: Option.Option<Ci>;
  readonly reportedReviews: ReadonlyArray<ReportedReview>;
  readonly refusals: ReadonlyArray<Refusal>;
}

export interface Refusal {
  readonly action: "approve" | "dismiss";
  readonly reason: string;
}

type TitleAndState = Pick<Description, "title" | "state">;

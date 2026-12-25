import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type { Check } from "../github/client.ts";
import type { Decision, Requirement } from "../policy/decide_approval.ts";
import { type Policy, POLICY_PATH } from "../policy/schema.ts";
import { type Ci, hasCiPassed } from "./check_ci.ts";
import type { Proposal } from "./policy_file.ts";

type TitleAndState = Pick<Check, "title" | "state">;

export const describeDecision = (
  decision: Decision,
  mode: Policy["mode"],
  proposal: Option.Option<Proposal>,
  ci: Option.Option<Ci>,
): Check => {
  const { title, state } = chooseTitleAndState(decision, proposal, ci);

  return {
    state: stateForMode(mode, state),
    title: mode === "observe" ? `Observe mode: ${title}` : title,
    summary: Array.getSomes([
      mode === "observe" ? Option.some("Observe mode: this shows what the policy would decide, and never blocks a merge.") : Option.none(),
      Option.map(proposal, ({ message }) => codeBlock(message)),
      Option.flatMap(ci, describeCi),
      Option.some(requirementsTable(decision.requirements)),
    ]).join("\n\n"),
  };
};

export const describeUnusablePolicy = (details: string, mode: Policy["mode"] = "enforce"): Check => ({
  state: stateForMode(mode, "action_required"),
  title: `${POLICY_PATH} can't be used`,
  summary: codeBlock(details),
});

/* Helpers */

const codeBlock = (text: string) => `\`\`\`\n${text}\n\`\`\``;

const requirementsTable = (requirements: ReadonlyArray<Requirement>) =>
  ["| Rule | Approvals |", "| --- | --- |", ...Array.map(requirements, requirementRow)].join("\n");

const stateForMode = (mode: Policy["mode"], state: Check["state"]) =>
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

  return `| ${icon} ${rule.replaceAll("|", "\\|")} | ${progress}${names} |`;
};

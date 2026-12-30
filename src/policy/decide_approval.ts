import * as Array from "effect/Array";
import * as Boolean from "effect/Boolean";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Equivalence from "effect/Equivalence";
import { pipe } from "effect/Function";
import * as Glob from "effect/Glob";
import * as Number from "effect/Number";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import * as Struct from "effect/Struct";
import { type Condition, isTeam, type Policy, POLICY_PATH, type Rule } from "./schema.ts";
import type { GitHubError } from "../github/http.ts";
import { type TeamNotFound, Teams } from "./teams.ts";

const POLICY_FILE_RULE: Rule = {
  name: `Changes to ${POLICY_PATH} need a person`,
  paths: [POLICY_PATH],
  approvals: 1,
  dismiss_stale: { people: true, app: true },
};

const UNCOVERED_FILES_RULE: Rule = {
  name: "Files that no rule covers need a person",
  paths: ["**"],
  approvals: 1,
  dismiss_stale: { people: false, app: true },
};

/* Public */

export const decideApproval = Effect.fn("decideApproval")(function* (
  policy: Policy,
  facts: Facts,
): Effect.fn.Return<Decision, TeamNotFound | GitHubError, Teams> {
  const rules = yield* applicableRules(policy, facts);
  const requirements = Array.flatten(
    yield* forEachInParallel(rules, (rule) => requirementsOf(rule, facts)),
  );

  const approvedByPeople = Array.every(requirements, ({ status }) => status === "met");
  const eligibility = yield* determineApprovalEligibility(policy, facts, rules).pipe(
    Effect.catchTag("TeamNotFound", (error) =>
      approvedByPeople ? Effect.succeed("ineligible" as const) : Effect.fail(error),
    ),
  );

  const appApproval = decideAppApproval(facts, rules, eligibility);
  const skipsReview = eligibility === "review_skipped";

  return { approvedByPeople, appApproval, skipsReview, requirements };
});

export const isPullRequestApproved = (decision: Decision) =>
  decision.approvedByPeople || isApprovedByApp(decision);

export const isApprovedByApp = ({ appApproval }: Decision) =>
  appApproval === "approved" || appApproval === "retained";

export const shouldSubmitAppApproval = (facts: Facts, { appApproval, skipsReview }: Decision) => {
  if (facts.isDraft) return false;

  if (appApproval === "due") return true;

  return appApproval === "retained" && (skipsReview || hasReviewThat("passed", facts));
};

export const qualifiesForAutomaticReview = (
  policy: Policy,
  facts: Facts,
  { appApproval, skipsReview }: Decision,
) => !skipsReview && appApproval !== "ineligible" && wantsAutomaticReview(policy, facts);

export const findAppApproval = ({ approvals }: Facts) =>
  Array.findFirst(approvals, ({ isOurs }) => isOurs);

export const reviewsOfRevision = ({ reviews, revision }: Facts) =>
  Array.filter(reviews, (review) => Equal.equals(review.revision, revision));

/* Helpers */

const determineApprovalEligibility = Effect.fnUntraced(function* (
  policy: Policy,
  facts: Facts,
  rules: ReadonlyArray<Rule>,
): Effect.fn.Return<ApprovalEligibility, TeamNotFound | GitHubError, Teams> {
  const paths = changedPaths(facts);
  const trustedRules = Array.filter(rules, (rule) => rule.auto_approve?.skip_review === true);
  const skipsReview = rulesCoverAllPaths(trustedRules, paths);
  if (!skipsReview && hasReviewThat("rejected", facts)) return "ineligible";

  const rulesAllowApproval = yield* forEachInParallel(rules, ({ auto_approve }) => {
    if (!auto_approve) return Effect.succeed(false);

    const conditions =
      skipsReview && !auto_approve.skip_review
        ? Struct.omit(auto_approve, ["max_lines"])
        : auto_approve;
    return conditionHolds(conditions, facts);
  });
  const hasIgnoredFiles = Array.some(paths, matchesAnyPattern(policy.review_policy.ignore_paths));
  if (facts.isFork || hasIgnoredFiles || !Boolean.every(rulesAllowApproval)) return "ineligible";

  return skipsReview ? "review_skipped" : "review_required";
});

const decideAppApproval = (
  facts: Facts,
  rules: ReadonlyArray<Rule>,
  eligibility: ApprovalEligibility,
): Decision["appApproval"] => {
  if (eligibility === "ineligible") return "ineligible";

  const readyToApprove = eligibility === "review_skipped" || hasReviewThat("passed", facts);
  if (readyToApprove && isRevisionApprovedByApp(facts)) return "approved";
  if (canRetainAppApproval(facts, rules, eligibility)) return "retained";
  if (!readyToApprove) return "waiting";

  return facts.isAppApprovalDismissed ? "dismissed" : "due";
};

const wantsAutomaticReview = ({ review_policy }: Policy, facts: Facts) => {
  if (review_policy.run === "manual" || isRevisionReviewed(facts)) return false;
  if (review_policy.run === "once" && hasReviewVerdict(facts)) return false;
  if (facts.isDraft && !review_policy.drafts) return false;

  return !review_policy.branches || matchesAnyPattern(review_policy.branches)(facts.revision.base);
};

const applicableRules = Effect.fnUntraced(function* (policy: Policy, facts: Facts) {
  const candidates = Array.append(policy.rules, POLICY_FILE_RULE);
  const areActive = yield* forEachInParallel(candidates, (rule) => isRuleActive(rule, facts));
  const active = Array.filter(candidates, (_, index) => areActive[index] === true);
  if (facts.hasUnlistedFiles) return Array.append(active, UNCOVERED_FILES_RULE);

  const paths = changedPaths(facts);
  const rules = Array.filter(active, (rule) => Array.some(paths, matchesAnyPattern(rule.paths)));
  return rulesCoverAllPaths(rules, paths) ? rules : Array.append(rules, UNCOVERED_FILES_RULE);
});

const rulesCoverAllPaths = (rules: ReadonlyArray<Rule>, paths: ReadonlyArray<string>) => {
  if (Array.isReadonlyArrayEmpty(rules) || Array.isReadonlyArrayEmpty(paths)) return false;

  return Array.every(paths, matchesAnyPattern(Array.flatMap(rules, Struct.get("paths"))));
};

const isRuleActive = Effect.fnUntraced(function* (rule: Rule, facts: Facts) {
  if (rule.if && !(yield* conditionHolds(rule.if, facts))) return false;
  if (rule.unless && (yield* conditionHolds(rule.unless, facts))) return false;

  return true;
});

const conditionHolds = Effect.fnUntraced(function* (condition: Condition, facts: Facts) {
  const { opened_by, only_authors, base, max_lines } = condition;

  if (opened_by) {
    const accounts = yield* expandTeams(opened_by);
    if (!includesLogin(accounts, facts.openedBy)) return false;
  }
  if (only_authors) {
    const accounts = yield* expandTeams(only_authors);
    const otherAuthors = excludeLogins(authorsAndOpener(facts), accounts);
    if (Array.isReadonlyArrayNonEmpty(otherAuthors)) return false;
  }
  if (base && !matchesAnyPattern(base)(facts.revision.base)) return false;
  if (max_lines) {
    return Option.exists(countChangedLines(facts), Number.isLessThanOrEqualTo(max_lines));
  }

  return true;
});

const requirementsOf = Effect.fnUntraced(function* (
  rule: Rule,
  facts: Facts,
): Effect.fn.Return<ReadonlyArray<Requirement>, TeamNotFound | GitHubError, Teams> {
  const approvedBy = loginsThatApproved(rule, facts);
  const fromAnyone: Requirement = {
    rule: rule.name,
    from: "anyone",
    needed: rule.approvals,
    approvedBy,
    status: approvedBy.length >= rule.approvals ? "met" : "waiting",
  };
  if (!rule.approvers) return [fromAnyone];

  const authors = authorsAndOpener(facts);
  const eligible = excludeLogins(yield* expandTeams(rule.approvers), authors);
  const fallsBack = rule.fallback === "anyone" && eligible.length < rule.approvals;
  const needed = fallsBack ? eligible.length : rule.approvals;
  const approvedByEligible = Array.filter(approvedBy, (login) => includesLogin(eligible, login));
  const fromApprovers: Requirement = {
    rule: rule.name,
    from: excludeLogins(rule.approvers, authors),
    needed,
    approvedBy: approvedByEligible,
    status: requirementStatus(approvedByEligible.length, needed, eligible.length),
  };
  if (!fallsBack) return [fromApprovers];

  return Array.isReadonlyArrayNonEmpty(eligible) ? [fromApprovers, fromAnyone] : [fromAnyone];
});

const requirementStatus = (approved: number, needed: number, eligible: number) => {
  if (approved >= needed) return "met";

  return eligible >= needed ? "waiting" : "unreachable";
};

const loginsThatApproved = (rule: Rule, facts: Facts) => {
  const authors = authorsAndOpener(facts);
  const canApprove = ({ login, isBot, canWrite }: Approval) =>
    !isBot && canWrite && !includesLogin(authors, login);
  const stillCounts = ({ revision, rulesWhenGiven }: Approval) =>
    Equal.equals(revision, facts.revision) ||
    (!rule.dismiss_stale.people && Array.contains(rulesWhenGiven, rule.name));

  return pipe(
    facts.approvals,
    Array.filter(canApprove),
    Array.filter(stillCounts),
    Array.map(Struct.get("login")),
    uniqueLogins,
  );
};

const isRevisionApprovedByApp = (facts: Facts) =>
  Option.exists(findAppApproval(facts), ({ revision }) => Equal.equals(revision, facts.revision));

const canRetainAppApproval = (
  facts: Facts,
  rules: ReadonlyArray<Rule>,
  eligibility: ApprovalEligibility,
) =>
  Option.exists(findAppApproval(facts), ({ rulesWhenGiven, skippedReview }) => {
    if (skippedReview && eligibility === "review_required") return false;

    return Array.every(
      rules,
      ({ name, dismiss_stale }) => !dismiss_stale.app && Array.contains(rulesWhenGiven, name),
    );
  });

const hasReviewThat = (outcome: Review["outcome"], facts: Facts) =>
  Array.some(reviewsOfRevision(facts), (review) => review.outcome === outcome);

const isRevisionReviewed = (facts: Facts) =>
  Array.isReadonlyArrayNonEmpty(reviewsOfRevision(facts));

const hasReviewVerdict = ({ reviews }: Facts) =>
  Array.some(reviews, ({ outcome }) => outcome !== "errored");

const expandTeams = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
  const teams = yield* Teams;
  const accounts = yield* forEachInParallel(names, (name) =>
    isTeam(name) ? teams.membersOf(name) : Effect.succeed([name]),
  );

  return uniqueLogins(Array.flatten(accounts));
});

/** Fails with the first error in list order, so two missing teams always give the same message. */
const forEachInParallel = <A, B, E, R>(
  items: ReadonlyArray<A>,
  run: (item: A) => Effect.Effect<B, E, R>,
) =>
  Effect.validate(items, run, { concurrency: "unbounded" }).pipe(
    Effect.mapError(Array.headNonEmpty),
  );

const isSameLogin = Equivalence.mapInput(String.Equivalence, (login: string) =>
  String.toLowerCase(login),
);
const includesLogin = Array.containsWith(isSameLogin);
const excludeLogins = Array.differenceWith(isSameLogin);
const uniqueLogins = Array.dedupeWith(isSameLogin);

const authorsAndOpener = ({ openedBy, authors }: Facts) => Array.append(authors, openedBy);

const changedPaths = ({ files }: Facts) =>
  Array.flatMap(files, ({ path, previousPath }) => [path, ...Option.toArray(previousPath)]);

const countChangedLines = ({ files, hasUnlistedFiles }: Facts) =>
  hasUnlistedFiles
    ? Option.none()
    : Option.map(Option.all(Array.map(files, Struct.get("lines"))), Number.sumAll);

const matchesAnyPattern = (patterns: ReadonlyArray<string>) => {
  const globs = Array.map(patterns, (pattern) => Glob.make(pattern, { dot: true }));

  return (value: string) => Array.some(globs, Glob.match(value));
};

/* Schemas */

export const Revision = Schema.Struct({
  base: Schema.String,
  mergeBase: Schema.String,
  head: Schema.String,
});

const ChangedFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.Option(Schema.String),
  lines: Schema.Option(Schema.Int),
});

const Approval = Schema.Struct({
  id: Schema.Int,
  login: Schema.String,
  isBot: Schema.Boolean,
  isOurs: Schema.Boolean,
  canWrite: Schema.Boolean,
  revision: Revision,
  rulesWhenGiven: Schema.Array(Schema.String),
  skippedReview: Schema.optionalKey(Schema.Boolean),
});

export const Review = Schema.Struct({
  revision: Revision,
  outcome: Schema.Literals(["passed", "rejected", "errored"]),
});

export const Facts = Schema.Struct({
  revision: Revision,
  isDraft: Schema.Boolean,
  isFork: Schema.Boolean,
  openedBy: Schema.String,
  authors: Schema.Array(Schema.String),
  files: Schema.Array(ChangedFile),
  hasUnlistedFiles: Schema.Boolean,
  approvals: Schema.Array(Approval),
  isAppApprovalDismissed: Schema.Boolean,
  reviews: Schema.Array(Review),
});

const Requirement = Schema.Struct({
  rule: Schema.String,
  from: Schema.Union([Schema.Literal("anyone"), Schema.Array(Schema.String)]),
  needed: Schema.Int,
  approvedBy: Schema.Array(Schema.String),
  status: Schema.Literals(["met", "waiting", "unreachable"]),
});

export const Decision = Schema.Struct({
  approvedByPeople: Schema.Boolean,
  skipsReview: Schema.Boolean,
  appApproval: Schema.Literals([
    "approved",
    "retained",
    "due",
    "dismissed",
    "waiting",
    "ineligible",
  ]),
  requirements: Schema.Array(Requirement),
});

/* Types */

type ApprovalEligibility = "ineligible" | "review_required" | "review_skipped";

export type Revision = typeof Revision.Type;
export type ChangedFile = typeof ChangedFile.Type;
export type Approval = typeof Approval.Type;
export type Review = typeof Review.Type;
export type Facts = typeof Facts.Type;
export type Requirement = typeof Requirement.Type;
export type Decision = typeof Decision.Type;

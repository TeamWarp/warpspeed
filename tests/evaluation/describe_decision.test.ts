import { describe, expect, test } from "bun:test";
import * as Option from "effect/Option";
import {
  type DecisionContext,
  describeDecision,
  describeWithdrawal,
} from "../../src/evaluation/describe_decision.ts";
import type { ReportedReview } from "../../src/evaluation/history.ts";
import type {
  Approval,
  Decision,
  Facts,
  Requirement,
  Review,
} from "../../src/policy/decide_approval.ts";
import { findingWith, reportThat, reviewWith } from "../support/reports.ts";

const revision = { base: "main", mergeBase: "m1", head: "abc1234f00ba7" };

const facts: Facts = {
  revision,
  isDraft: false,
  isFork: false,
  openedBy: "dev",
  authors: ["dev"],
  files: [],
  hasUnlistedFiles: false,
  approvals: [],
  isAppApprovalDismissed: false,
  reviews: [],
};

const waiting: Requirement = {
  rule: "Every change",
  from: "anyone",
  needed: 1,
  approvedBy: [],
  status: "waiting",
};
const met: Requirement = { ...waiting, approvedBy: ["ana"], status: "met" };

const undecided: Decision = {
  approvedByPeople: false,
  skipsReview: false,
  appApproval: "waiting",
  requirements: [waiting],
};
const byApp: Decision = { ...undecided, appApproval: "approved" };
const byEarlierApproval: Decision = { ...undecided, appApproval: "retained" };
const byPeople: Decision = { ...undecided, approvedByPeople: true, requirements: [met] };
const byBoth: Decision = { ...byPeople, appApproval: "approved" };

const ROW_WAITING = "| ⏳ Every change | 0 of 1 from anyone who isn't an author |";
const ROW_MET = "| ✅ Every change | 1 of 1 from anyone who isn't an author (ana) |";
const ROW_COVERED = "| ✅ Every change | Covered by the review |";
const ROW_COVERED_EARLIER = "| ✅ Every change | Covered by the App's earlier approval |";

const rowFor = ({ approvedByPeople, appApproval }: Decision) => {
  if (approvedByPeople) return ROW_MET;

  return appApproval === "approved" ? ROW_COVERED : ROW_WAITING;
};

type Outcome = Review["outcome"];

const describeWith = (changes: Partial<DecisionContext>) =>
  describeDecision({
    mode: "enforce",
    facts,
    decision: undecided,
    proposal: Option.none(),
    ci: Option.none(),
    reportedReviews: [],
    refusals: [],
    ...changes,
  });

const summaryOf = (decision: Decision, outcomes: ReadonlyArray<Outcome>, isReviewing = false) => {
  const reviews = outcomes.map((outcome) => ({ revision, outcome }));
  const ci = isReviewing ? Option.some({ failed: [], waiting: [] }) : Option.none();

  return describeWith({ facts: { ...facts, reviews }, decision, ci }).summary;
};

describe("what a review decided", () => {
  const RUNNING = "A review of `abc1234` is running.";
  const PASSED = "The review of `abc1234` passed";
  const ENOUGH = "so nobody else has to approve.";
  const NOT_ENOUGH = "but this change still needs a person.";
  const REJECTED = "The review of `abc1234` asked for a person to look at it.";
  const STANDS = "That stands until there's a new commit.";
  const CRASHED = "The review of `abc1234` didn't finish";
  const AGAIN = "It's being reviewed again.";

  test.each<[string, Decision, ReadonlyArray<Outcome>, boolean, string]>([
    ["during the first one", undecided, [], true, RUNNING],
    ["during one people didn't need", byPeople, [], true, RUNNING],
    ["a pass", byApp, ["passed"], false, `${PASSED}, ${ENOUGH}`],
    ["a pass that isn't enough", undecided, ["passed"], false, `${PASSED}, ${NOT_ENOUGH}`],
    ["a pass people didn't need", byBoth, ["passed"], false, `${PASSED}.`],
    ["a pass, tagged again", byApp, ["passed"], true, `${PASSED}, ${ENOUGH} ${AGAIN}`],
    ["a rejection", undecided, ["rejected"], false, `${REJECTED} ${STANDS}`],
    ["a rejection people overruled", byPeople, ["rejected"], false, REJECTED],
    ["a rejection, tagged again", undecided, ["rejected"], true, `${REJECTED} ${STANDS} ${AGAIN}`],
    ["a rejection, then a pass", undecided, ["rejected", "passed"], false, `${REJECTED} ${STANDS}`],
    ["a pass, then a rejection", undecided, ["passed", "rejected"], false, `${REJECTED} ${STANDS}`],
    ["a crash", undecided, ["errored"], false, `${CRASHED}, so this needs a person.`],
    ["a crash people didn't mind", byPeople, ["errored"], false, `${CRASHED}.`],
    ["a crash, tagged again", undecided, ["errored"], true, `${CRASHED}. ${AGAIN}`],
    ["a second try", byApp, ["errored", "passed"], false, `${PASSED}, ${ENOUGH}`],
  ])("is explained after %s", (_, decision, outcomes, isReviewing, expected) => {
    expect(summaryOf(decision, outcomes, isReviewing)).toBe(
      `${expected}\n\n| Rule | Approvals |\n| --- | --- |\n${rowFor(decision)}`,
    );
  });

  test("isn't mentioned before there's a review", () => {
    expect(summaryOf(undecided, [])).toBe(`| Rule | Approvals |\n| --- | --- |\n${ROW_WAITING}`);
  });

  test("is left out when it was about another commit", () => {
    const earlier = { ...revision, head: "def5678" };
    const { summary } = describeWith({
      facts: { ...facts, reviews: [{ revision: earlier, outcome: "passed" }] },
    });

    expect(summary).not.toContain("review of");
  });
});

describe("approval without review", () => {
  const byPolicy = { ...byApp, skipsReview: true };

  test("credits the policy rather than a review", () => {
    const { title, state, summary } = describeWith({ decision: byPolicy });

    expect({ title, state }).toEqual({ title: "Approved", state: "success" });
    expect(summary).toContain("All changed files qualify for automatic approval without review.");
    expect(summary).toContain("| ✅ Every change | Covered by policy |");
    expect(summary).not.toContain("the review");
  });

  test("explains the preview in observe mode", () => {
    const description = describeWith({
      mode: "observe",
      decision: { ...byPolicy, appApproval: "due" },
    });

    expect(description.state).toBe("neutral");
    expect(description.summary).toContain(
      "This change would be automatically approved without review.",
    );
    expect(description.summary).toContain("Covered by policy");
  });

  test("doesn't attribute an approval to a passing manual review", () => {
    const summary = summaryOf(byPolicy, ["passed"]);

    expect(summary).toContain("The review of `abc1234` passed.");
    expect(summary).not.toContain("so nobody else has to approve");
  });
});

describe("an approval that's kept from an earlier commit", () => {
  const KEPT = "The App's approval of `def5678` still counts.";
  const appApproval: Approval = {
    id: 1,
    login: "warpspeed[bot]",
    isBot: true,
    isOurs: true,
    canWrite: false,
    revision: { ...revision, head: "def5678900ba7" },
    rulesWhenGiven: ["Every change"],
  };
  const describeKept = (
    decision: Decision,
    outcomes: ReadonlyArray<Outcome>,
    isReviewing: boolean,
  ) =>
    describeWith({
      facts: {
        ...facts,
        approvals: [appApproval],
        reviews: outcomes.map((outcome) => ({ revision, outcome })),
      },
      decision,
      ci: isReviewing ? Option.some({ failed: [], waiting: [] }) : Option.none(),
    });

  test.each<[string, ReadonlyArray<Outcome>, boolean, string]>([
    ["without another review", [], false, KEPT],
    [
      "while the new commit is reviewed",
      [],
      true,
      `${KEPT}\n\nA review of \`abc1234\` is running.`,
    ],
    [
      "after that review crashed",
      ["errored"],
      false,
      `${KEPT}\n\nThe review of \`abc1234\` didn't finish.`,
    ],
  ])("names the commit that was approved, %s", (_, outcomes, isReviewing, expected) => {
    expect(describeKept(byEarlierApproval, outcomes, isReviewing)).toEqual({
      title: "Approved",
      state: "success",
      summary: `${expected}\n\n| Rule | Approvals |\n| --- | --- |\n${ROW_COVERED_EARLIER}`,
    });
  });

  test("isn't mentioned once it stops counting", () => {
    expect(describeKept(undecided, [], false).summary).not.toContain("still counts");
  });
});

describe("an approval that isn't on GitHub yet", () => {
  const due: Decision = { ...undecided, appApproval: "due" };
  const dismissed: Decision = { ...undecided, appApproval: "dismissed" };
  const passed: Facts = { ...facts, reviews: [{ revision, outcome: "passed" }] };
  const refusals = [{ action: "approve", reason: "Resource not accessible" }] as const;
  const NOT_COUNTED = `| Rule | Approvals |\n| --- | --- |\n${ROW_WAITING}`;

  test.each<[string, Partial<DecisionContext>, string, string, string]>([
    ["until GitHub has it", {}, "pending", "Approving", ", so the App is about to approve."],
    [
      "while it's a draft",
      { facts: { ...passed, isDraft: true } },
      "pending",
      "Ready to approve once this isn't a draft",
      ", so the App approves once this is ready for review.",
    ],
    [
      "when GitHub refused it",
      { refusals },
      "action_required",
      "GitHub refused the App's approval",
      ", but this change still needs a person.",
    ],
    [
      "after someone dismissed it",
      { decision: dismissed },
      "pending",
      "Waiting for approval from anyone who isn't an author",
      ", but someone dismissed the App's approval, so this commit needs a person.",
    ],
  ])("never passes the check, %s", (_, changes, state, title, meaning) => {
    const description = describeWith({ facts: passed, decision: due, ...changes });

    expect(description).toMatchObject({ state, title });
    expect(description.summary).toEndWith(
      `The review of \`abc1234\` passed${meaning}\n\n${NOT_COUNTED}`,
    );
  });

  test("shows what the policy would decide in observe mode", () => {
    const { title, summary } = describeWith({ mode: "observe", facts: passed, decision: due });

    expect(title).toBe("Observe mode: Approved");
    expect(summary).toContain("so nobody else has to approve.");
    expect(summary).toContain(ROW_COVERED);
  });

  test.each<[string, Decision, string, string]>([
    ["people approved", { ...byPeople, appApproval: "due" }, "success", "approved without it."],
    ["an earlier one still counts", byEarlierApproval, "success", "approved without it."],
    ["nobody else did", due, "action_required", "Someone else has to approve this change"],
  ])("explains a refusal, and only blocks if it has to: %s", (_, decision, state, consequence) => {
    const description = describeWith({ facts: passed, decision, refusals });

    expect(description.state).toBe(state as typeof description.state);
    expect(description.summary).toContain(consequence);
    expect(description.summary).toContain("```\nResource not accessible\n```");
  });

  test("asks for help when GitHub refuses a dismissal, without changing the outcome", () => {
    const refusedDismissal = { action: "dismiss", reason: "Protected branch" } as const;
    const context = { facts: passed, decision: byPeople };
    const { state, summary } = describeWith({ ...context, refusals: [refusedDismissal] });

    expect(state).toBe(describeWith(context).state);
    expect(summary).toContain("someone has to dismiss it by hand");
    expect(summary).toContain("```\nProtected branch\n```");
  });
});

describe("why an approval is withdrawn", () => {
  test.each<[string, Partial<Facts>, Decision["appApproval"], string]>([
    [
      "a review rejected it",
      { reviews: [{ revision, outcome: "rejected" }] },
      "ineligible",
      "The review of `abc1234` asked for a person to look at it.",
    ],
    [
      "the App may not approve it",
      {},
      "ineligible",
      "This change now needs a person to approve it.",
    ],
    [
      "a commit was pushed",
      {},
      "waiting",
      "This approval was for an earlier version of the change.",
    ],
    ["a later one was dismissed", {}, "dismissed", "Someone dismissed the App's latest approval."],
  ])("is explained when %s", (_, changes, appApproval, expected) => {
    expect(describeWithdrawal({ ...facts, ...changes }, { ...undecided, appApproval })).toBe(
      expected,
    );
  });
});

describe("the findings that are shown", () => {
  const reviewAt = (
    finishedAt: number,
    outcome: Review["outcome"],
    effect: string,
    head = revision.head,
  ) =>
    reviewWith(
      reportThat(outcome === "passed" ? "passed" : "rejected", [findingWith({ effect })]),
      { revision: { ...revision, head }, outcome, finishedAt },
    );
  const effectsShownFor = (reportedReviews: ReadonlyArray<ReportedReview>) => {
    const { summary } = describeWith({
      facts: { ...facts, reviews: reportedReviews },
      reportedReviews,
    });

    return [...summary.matchAll(/\*\*Effect:\*\* (.*)/g)].map(([, effect]) => effect);
  };

  test.each<[string, ReadonlyArray<ReportedReview>, string]>([
    ["a pass", [reviewAt(1, "passed", "pass")], "pass"],
    ["a rejection", [reviewAt(1, "rejected", "rejection")], "rejection"],
    [
      "a rejection, then a pass",
      [reviewAt(1, "rejected", "rejection"), reviewAt(2, "passed", "pass")],
      "rejection",
    ],
    [
      "two rejections, whatever order they were saved in",
      [reviewAt(2, "rejected", "newest"), reviewAt(1, "rejected", "oldest")],
      "newest",
    ],
    [
      "a rejection of an earlier commit, then a pass",
      [reviewAt(1, "rejected", "earlier", "def5678"), reviewAt(2, "passed", "pass")],
      "pass",
    ],
  ])("belong to the review that decided, after %s", (_, reportedReviews, expected) => {
    expect(effectsShownFor(reportedReviews)).toEqual([expected]);
  });

  test("give way to what the review wasn't sure about when there are none", () => {
    const report = { ...reportThat("rejected"), uncertainty: ["Whether the ledger retries"] };
    const review = reviewWith(report, { revision });
    const { summary } = describeWith({
      facts: { ...facts, reviews: [review] },
      reportedReviews: [review],
    });

    expect(summary).toContain(
      "until there's a new commit.\n\nIt wasn't sure about:\n\n- Whether the ledger retries\n\n| Rule |",
    );
  });

  test("come between the outcome and the rules", () => {
    const review = reviewAt(1, "rejected", "rejection");
    const { summary } = describeWith({
      facts: { ...facts, reviews: [review] },
      reportedReviews: [review],
    });

    expect(summary).toMatch(
      /^The review of .* new commit\.\n\n<details>[^]*<\/details>\n\n\| Rule \| Approvals \|/,
    );
  });
});

test("a review covers the rules that people haven't met, whatever those still needed", () => {
  const requirements: ReadonlyArray<Requirement> = [
    met,
    { ...waiting, rule: "Two people", needed: 2, approvedBy: ["ana"] },
    { ...waiting, rule: "Owners | leads", from: ["dev"], status: "unreachable" },
  ];

  expect(summaryOf({ ...byApp, requirements }, ["passed"])).toContain(
    [
      "| ✅ Every change | 1 of 1 from anyone who isn't an author (ana) |",
      "| ✅ Two people | Covered by the review |",
      "| ✅ Owners \\| leads | Covered by the review |",
    ].join("\n"),
  );
});

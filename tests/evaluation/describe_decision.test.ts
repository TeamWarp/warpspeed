import { describe, expect, test } from "bun:test";
import * as Option from "effect/Option";
import { describeDecision } from "../../src/evaluation/describe_decision.ts";
import type { Decision, Facts, Requirement, Review } from "../../src/policy/decide_approval.ts";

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

const ROW_WHEN = {
  waiting: "| ⏳ Every change | 0 of 1 from anyone who isn't an author |",
  approved_by_bot: "| ✅ Every change | Covered by the review |",
  approved_by_people: "| ✅ Every change | 1 of 1 from anyone who isn't an author (ana) |",
};

type Outcome = Review["outcome"];

const summaryOf = (decision: Decision, outcomes: ReadonlyArray<Outcome>, isReviewing = false) => {
  const reviews = outcomes.map((outcome) => ({ revision, outcome }));
  const ci = isReviewing ? Option.some({ failed: [], waiting: [] }) : Option.none();

  return describeDecision({ ...facts, reviews }, decision, "enforce", Option.none(), ci).summary;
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

  test.each<[string, Decision["status"], ReadonlyArray<Outcome>, boolean, string]>([
    ["during the first one", "waiting", [], true, RUNNING],
    ["during one people didn't need", "approved_by_people", [], true, RUNNING],
    ["a pass", "approved_by_bot", ["passed"], false, `${PASSED}, ${ENOUGH}`],
    ["a pass that isn't enough", "waiting", ["passed"], false, `${PASSED}, ${NOT_ENOUGH}`],
    ["a pass people didn't need", "approved_by_people", ["passed"], false, `${PASSED}.`],
    ["a pass, tagged again", "approved_by_bot", ["passed"], true, `${PASSED}, ${ENOUGH} ${AGAIN}`],
    ["a rejection", "waiting", ["rejected"], false, `${REJECTED} ${STANDS}`],
    ["a rejection people overruled", "approved_by_people", ["rejected"], false, REJECTED],
    ["a rejection, tagged again", "waiting", ["rejected"], true, `${REJECTED} ${STANDS} ${AGAIN}`],
    ["a rejection, then a pass", "waiting", ["rejected", "passed"], false, `${REJECTED} ${STANDS}`],
    ["a pass, then a rejection", "waiting", ["passed", "rejected"], false, `${REJECTED} ${STANDS}`],
    ["a crash", "waiting", ["errored"], false, `${CRASHED}, so this needs a person.`],
    ["a crash people didn't mind", "approved_by_people", ["errored"], false, `${CRASHED}.`],
    ["a crash, tagged again", "waiting", ["errored"], true, `${CRASHED}. ${AGAIN}`],
    ["a second try", "approved_by_bot", ["errored", "passed"], false, `${PASSED}, ${ENOUGH}`],
  ])("is explained after %s", (_, status, outcomes, isReviewing, expected) => {
    const requirements = [status === "approved_by_people" ? met : waiting];

    expect(summaryOf({ status, requirements }, outcomes, isReviewing)).toBe(
      `${expected}\n\n| Rule | Approvals |\n| --- | --- |\n${ROW_WHEN[status]}`,
    );
  });

  test("isn't mentioned before there's a review", () => {
    expect(summaryOf({ status: "waiting", requirements: [waiting] }, [])).toBe(
      `| Rule | Approvals |\n| --- | --- |\n${ROW_WHEN.waiting}`,
    );
  });

  test("is left out when it was about another commit", () => {
    const earlier = { ...revision, head: "def5678" };
    const decision: Decision = { status: "waiting", requirements: [waiting] };
    const { summary } = describeDecision(
      { ...facts, reviews: [{ revision: earlier, outcome: "passed" }] },
      decision,
      "enforce",
      Option.none(),
      Option.none(),
    );

    expect(summary).not.toContain("review of");
  });
});

test("a review covers the rules that people haven't met, whatever those still needed", () => {
  const requirements: ReadonlyArray<Requirement> = [
    met,
    { ...waiting, rule: "Two people", needed: 2, approvedBy: ["ana"] },
    { ...waiting, rule: "Owners | leads", from: ["dev"], status: "unreachable" },
  ];

  expect(summaryOf({ status: "approved_by_bot", requirements }, ["passed"])).toContain(
    [
      "| ✅ Every change | 1 of 1 from anyone who isn't an author (ana) |",
      "| ✅ Two people | Covered by the review |",
      "| ✅ Owners \\| leads | Covered by the review |",
    ].join("\n"),
  );
});

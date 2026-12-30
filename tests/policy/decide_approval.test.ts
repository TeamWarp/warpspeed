import { describe, expect, test } from "bun:test";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import {
  type Approval,
  type ChangedFile,
  type Decision,
  decideApproval,
  type Facts,
  shouldSubmitAppApproval,
} from "../../src/policy/decide_approval.ts";
import { parsePolicy } from "../../src/policy/schema.ts";
import { TeamNotFound, Teams } from "../../src/policy/teams.ts";
import { effect } from "../support/effect.ts";

const members = HashMap.make(["acme/payments", ["pat", "pam"]], ["acme/contractors", ["cleo"]]);

const TestTeams = Layer.succeed(Teams, {
  membersOf: (team) =>
    Effect.fromOption(HashMap.get(members, team)).pipe(
      Effect.mapError(() => new TeamNotFound({ team })),
    ),
});

const revision = { base: "main", mergeBase: "m1", head: "h2" };
const earlierRevision = { ...revision, head: "h1" };
const passingReview = { revision, outcome: "passed" as const };
const rejectedReview = { revision, outcome: "rejected" as const };
const erroredReview = { revision, outcome: "errored" as const };

const everyChange = { name: "Every change", paths: ["**"], auto_approve: { max_lines: 250 } };
const payments = { name: "Payments", paths: ["payments/**"], approvers: ["acme/payments"] };

const changedFile = (path: string, changes: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  previousPath: Option.none(),
  lines: Option.some(10),
  ...changes,
});

const approval = (login: string, changes: Partial<Approval> = {}): Approval => ({
  id: 1,
  login,
  isBot: false,
  isOurs: false,
  canWrite: true,
  revision,
  rulesWhenGiven: [],
  ...changes,
});

const byApp = (changes: Partial<Approval> = {}) =>
  approval("warpspeed[bot]", { isBot: true, isOurs: true, canWrite: false, ...changes });

const smallChange: Facts = {
  revision,
  isDraft: false,
  isFork: false,
  openedBy: "dev",
  authors: ["dev"],
  files: [changedFile("src/app.ts")],
  hasUnlistedFiles: false,
  approvals: [],
  isAppApprovalDismissed: false,
  reviews: [],
};

const policyWith = (rules: ReadonlyArray<object>) => {
  const review_policy = { run: "every_push", ignore_paths: ["**/*.lock"] };

  return parsePolicy(JSON.stringify({ version: 1, mode: "enforce", review_policy, rules }));
};

const decisionFor = Effect.fnUntraced(function* (
  rules: ReadonlyArray<object>,
  changes: Partial<Facts> = {},
) {
  return yield* decideApproval(yield* policyWith(rules), { ...smallChange, ...changes });
}, Effect.provide(TestTeams));

describe("approvals", () => {
  test(
    "one person who isn't an author is enough by default",
    effect(function* () {
      expect(yield* decisionFor([everyChange])).toEqual({
        approvedByPeople: false,
        skipsReview: false,
        appApproval: "waiting",
        requirements: [
          { rule: "Every change", from: "anyone", needed: 1, approvedBy: [], status: "waiting" },
        ],
      });
      expect(yield* decisionFor([everyChange], { approvals: [approval("ana")] })).toEqual({
        approvedByPeople: true,
        skipsReview: false,
        appApproval: "waiting",
        requirements: [
          { rule: "Every change", from: "anyone", needed: 1, approvedBy: ["ana"], status: "met" },
        ],
      });
    }),
  );

  test.each([
    ["the person who opened it", approval("dev")],
    ["someone who wrote part of it", approval("cleo")],
    ["an author whose username is written differently", approval("Cleo")],
    ["a bot", approval("helper[bot]", { isBot: true })],
    ["someone without write access", approval("ana", { canWrite: false })],
  ])(
    "don't count from %s",
    effect(function* (_, given) {
      const { approvedByPeople } = yield* decisionFor([everyChange], {
        authors: ["cleo"],
        approvals: [given],
      });

      expect(approvedByPeople).toBe(false);
    }),
  );

  test(
    "count once per person",
    effect(function* () {
      const rule = { ...everyChange, approvals: 2 };
      const sameTwice = yield* decisionFor([rule], {
        approvals: [approval("ana"), approval("ana")],
      });
      const different = yield* decisionFor([rule], {
        approvals: [approval("ana"), approval("ben")],
      });

      expect(sameTwice.approvedByPeople).toBe(false);
      expect(different.approvedByPeople).toBe(true);
    }),
  );

  test(
    "have to satisfy every rule that matches, and one person can satisfy several",
    effect(function* () {
      const files = [changedFile("payments/refund.ts")];
      const outsider = yield* decisionFor([everyChange, payments], {
        files,
        approvals: [approval("ana")],
      });
      const teammate = yield* decisionFor([everyChange, payments], {
        files,
        approvals: [approval("Pat")],
      });

      expect(outsider.requirements).toMatchObject([
        { rule: "Every change", status: "met" },
        { rule: "Payments", from: ["acme/payments"], status: "waiting" },
      ]);
      expect(teammate.approvedByPeople).toBe(true);
    }),
  );

  test(
    "can't be evaluated when a team doesn't exist",
    effect(function* () {
      const error = yield* Effect.flip(
        decisionFor([{ ...everyChange, approvers: ["acme/unknown"] }]),
      );

      expect(error).toEqual(new TeamNotFound({ team: "acme/unknown" }));
      expect(error.message).toContain("acme/unknown");
    }),
  );

  const inTwoRules = (fieldsWith: (team: string) => object) => [
    { name: "First", paths: ["**"], ...fieldsWith("acme/first") },
    { name: "Second", paths: ["**"], ...fieldsWith("acme/second") },
  ];

  test.each<[string, ReadonlyArray<object>]>([
    ["one rule", [{ name: "Both", paths: ["**"], approvers: ["acme/first", "acme/second"] }]],
    ["two rules", inTwoRules((team) => ({ approvers: [team] }))],
    ["two conditions", inTwoRules((team) => ({ if: { opened_by: [team] } }))],
    ["two automatic approvals", inTwoRules((team) => ({ auto_approve: { opened_by: [team] } }))],
  ])(
    "name the first missing team in %s, even when a later lookup finishes first",
    effect(function* (_, rules) {
      const laterLookupStarted = yield* Deferred.make<void>();
      const missingTeams = Layer.succeed(Teams, {
        membersOf: (team) =>
          Effect.andThen(
            team === "acme/first"
              ? Effect.delay(Deferred.await(laterLookupStarted), "5 millis")
              : Deferred.succeed(laterLookupStarted, undefined),
            Effect.fail(new TeamNotFound({ team })),
          ),
      });
      const policy = yield* policyWith(rules);
      const error = yield* decideApproval(policy, {
        ...smallChange,
        reviews: [passingReview],
      }).pipe(Effect.provide(missingTeams), Effect.flip);

      expect(error).toEqual(new TeamNotFound({ team: "acme/first" }));
    }),
  );
});

describe("when too few approvers are left", () => {
  const owners = { name: "Owners", paths: ["**"], approvers: ["ana", "ben"] };
  const ownersOrAnyone = { ...owners, fallback: "anyone" };

  test(
    "the rule can't be met",
    effect(function* () {
      const { approvedByPeople, requirements } = yield* decisionFor([owners], {
        authors: ["ana", "ben"],
        approvals: [approval("cam")],
      });

      expect(approvedByPeople).toBe(false);
      expect(requirements).toMatchObject([{ from: [], status: "unreachable" }]);
    }),
  );

  test(
    "a fallback lets anyone approve",
    effect(function* () {
      const { approvedByPeople } = yield* decisionFor([ownersOrAnyone], {
        authors: ["ana", "ben"],
        approvals: [approval("cam")],
      });

      expect(approvedByPeople).toBe(true);
    }),
  );

  test(
    "a fallback still needs the approvers who are left",
    effect(function* () {
      const twoOwners = { ...ownersOrAnyone, approvals: 2 };
      const withoutBen = yield* decisionFor([twoOwners], {
        authors: ["ana"],
        approvals: [approval("cam"), approval("dan")],
      });
      const withBen = yield* decisionFor([twoOwners], {
        authors: ["ana"],
        approvals: [approval("ben"), approval("cam")],
      });

      expect(withoutBen.approvedByPeople).toBe(false);
      expect(withoutBen.requirements).toMatchObject([
        { from: ["ben"], needed: 1, status: "waiting" },
        { from: "anyone", needed: 2, status: "met" },
      ]);
      expect(withBen.approvedByPeople).toBe(true);
    }),
  );

  test(
    "a fallback changes nothing while there are enough",
    effect(function* () {
      const owner = yield* decisionFor([ownersOrAnyone], { approvals: [approval("ana")] });
      const outsider = yield* decisionFor([ownersOrAnyone], { approvals: [approval("cam")] });

      expect(owner.approvedByPeople).toBe(true);
      expect(outsider.approvedByPeople).toBe(false);
    }),
  );
});

describe("approvals of an earlier revision", () => {
  const files = [changedFile("payments/refund.ts")];
  const earlierApproval = (login: string, ...rulesWhenGiven: ReadonlyArray<string>) =>
    approval(login, { revision: earlierRevision, rulesWhenGiven });

  test(
    "count for rules that already applied",
    effect(function* () {
      const { approvedByPeople } = yield* decisionFor([everyChange, payments], {
        files,
        approvals: [earlierApproval("pat", "Every change", "Payments")],
      });

      expect(approvedByPeople).toBe(true);
    }),
  );

  test(
    "don't count for rules that started applying later",
    effect(function* () {
      const { requirements } = yield* decisionFor([everyChange, payments], {
        files,
        approvals: [earlierApproval("pat", "Every change")],
      });

      expect(requirements).toMatchObject([
        { rule: "Every change", status: "met" },
        { rule: "Payments", status: "waiting" },
      ]);
    }),
  );

  test.each<[string, object, boolean]>([
    ["count when the rule doesn't say", {}, true],
    ["count when the rule keeps every approval", { dismiss_stale: false }, true],
    ["count when the rule only dismisses the App's", { dismiss_stale: { app: true } }, true],
    ["don't count when the rule dismisses every approval", { dismiss_stale: true }, false],
    [
      "don't count when the rule only keeps the App's",
      { dismiss_stale: { people: true, app: false } },
      false,
    ],
  ])(
    "%s",
    effect(function* (_, setting, expected) {
      const { approvedByPeople } = yield* decisionFor([{ ...everyChange, ...setting }], {
        approvals: [earlierApproval("ana", "Every change")],
      });

      expect(approvedByPeople).toBe(expected);
    }),
  );

  test(
    "are judged by each rule's own setting",
    effect(function* () {
      const { requirements } = yield* decisionFor(
        [everyChange, { ...payments, dismiss_stale: true }],
        { files, approvals: [earlierApproval("pat", "Every change", "Payments")] },
      );

      expect(requirements).toMatchObject([
        { rule: "Every change", status: "met" },
        { rule: "Payments", status: "waiting" },
      ]);
    }),
  );

  test.each<[string, Partial<Approval>, Partial<Facts>]>([
    ["became an author", {}, { authors: ["dev", "ana"] }],
    ["lost write access", { canWrite: false }, {}],
  ])(
    "don't count once the person who gave them %s",
    effect(function* (_, given, changes) {
      const { approvedByPeople } = yield* decisionFor([everyChange], {
        approvals: [{ ...earlierApproval("ana", "Every change"), ...given }],
        ...changes,
      });

      expect(approvedByPeople).toBe(false);
    }),
  );

  test(
    "don't count for changes to the policy",
    effect(function* () {
      const { requirements } = yield* decisionFor([everyChange], {
        files: [changedFile("warpspeed.yml")],
        approvals: [
          earlierApproval("ana", "Every change", "Changes to warpspeed.yml need a person"),
        ],
      });

      expect(requirements).toMatchObject([
        { rule: "Every change", status: "met" },
        { rule: "Changes to warpspeed.yml need a person", status: "waiting" },
      ]);
    }),
  );
});

describe("conditions", () => {
  const appliesWhen = Effect.fnUntraced(function* (
    condition: object,
    changes: Partial<Facts> = {},
  ) {
    const extra = { name: "Extra", paths: ["**"], ...condition };
    const { requirements } = yield* decisionFor([everyChange, extra], changes);

    return Array.some(requirements, ({ rule }) => rule === "Extra");
  });

  test(
    "match who opened the pull request",
    effect(function* () {
      const condition = { if: { opened_by: ["acme/contractors", "renovate[bot]"] } };

      expect(yield* appliesWhen(condition, { openedBy: "Cleo" })).toBe(true);
      expect(yield* appliesWhen(condition, { openedBy: "renovate[bot]" })).toBe(true);
      expect(yield* appliesWhen(condition, { authors: ["cleo"] })).toBe(false);
    }),
  );

  test(
    "match pull requests with no other authors",
    effect(function* () {
      const condition = { unless: { only_authors: ["ana"] } };

      expect(yield* appliesWhen(condition, { openedBy: "ana", authors: ["ana"] })).toBe(false);
      expect(yield* appliesWhen(condition, { openedBy: "ana", authors: ["ana", "ben"] })).toBe(
        true,
      );
      expect(yield* appliesWhen(condition, { openedBy: "ben", authors: ["ana"] })).toBe(true);
    }),
  );

  test(
    "match the target branch",
    effect(function* () {
      const condition = { if: { base: ["release/**"] } };
      const release = { revision: { ...revision, base: "release/1.2" } };

      expect(yield* appliesWhen(condition, release)).toBe(true);
      expect(yield* appliesWhen(condition)).toBe(false);
    }),
  );

  test(
    "match the size, and treat an unknown size as too large",
    effect(function* () {
      const condition = { unless: { max_lines: 50 } };
      const changing = (...lines: ReadonlyArray<Option.Option<number>>) => ({
        files: Array.map(lines, (count, index) => changedFile(`${index}.ts`, { lines: count })),
      });

      expect(yield* appliesWhen(condition, changing(Option.some(30), Option.some(20)))).toBe(false);
      expect(yield* appliesWhen(condition, changing(Option.some(30), Option.some(21)))).toBe(true);
      expect(yield* appliesWhen(condition, changing(Option.some(1), Option.none()))).toBe(true);
      expect(yield* appliesWhen(condition, { hasUnlistedFiles: true })).toBe(true);
    }),
  );

  test(
    "have to hold together",
    effect(function* () {
      const condition = { if: { opened_by: ["ana"], base: ["release/**"] } };

      expect(yield* appliesWhen(condition, { openedBy: "ana" })).toBe(false);
    }),
  );
});

describe("the App", () => {
  test(
    "is due to approve a small change once its review passes",
    effect(function* () {
      const { approvedByPeople, appApproval } = yield* decisionFor([everyChange], {
        reviews: [passingReview],
      });

      expect(appApproval).toBe("due");
      expect(approvedByPeople).toBe(false);
    }),
  );

  test(
    "is due to approve when a review errored and another one passed",
    effect(function* () {
      const { appApproval } = yield* decisionFor([everyChange], {
        reviews: [erroredReview, passingReview],
      });

      expect(appApproval).toBe("due");
    }),
  );

  test.each<[string, Partial<Facts>, Decision["appApproval"], boolean]>([
    ["nothing is on GitHub yet", {}, "due", true],
    ["it's a draft", { isDraft: true }, "due", false],
    ["its approval is on GitHub", { approvals: [byApp()] }, "approved", false],
    [
      "its approval of an earlier revision is on GitHub",
      { approvals: [byApp({ revision: earlierRevision })] },
      "due",
      true,
    ],
    ["someone dismissed its approval", { isAppApprovalDismissed: true }, "dismissed", false],
  ])(
    "only submits an approval that GitHub doesn't have and nobody dismissed: %s",
    effect(function* (_, changes, expected, isSubmitted) {
      const facts = { ...smallChange, reviews: [passingReview], ...changes };
      const decision = yield* decisionFor([everyChange], facts);

      expect(decision.appApproval).toBe(expected);
      expect(shouldSubmitAppApproval(facts, decision)).toBe(isSubmitted);
    }),
  );

  test(
    "stops counting its approval when a review rejects the same revision",
    effect(function* () {
      const { appApproval } = yield* decisionFor([everyChange], {
        approvals: [byApp()],
        reviews: [passingReview, rejectedReview],
      });

      expect(appApproval).toBe("ineligible");
    }),
  );

  const retargeted = { ...revision, base: "dev" };

  test.each<[string, Decision["appApproval"], Partial<Facts>]>([
    ["before a review", "waiting", { reviews: [] }],
    ["after a review that errored", "waiting", { reviews: [erroredReview] }],
    [
      "when commits were pushed",
      "waiting",
      { reviews: [{ revision: earlierRevision, outcome: "passed" }] },
    ],
    [
      "when the target branch changed",
      "waiting",
      { reviews: [{ revision: retargeted, outcome: "passed" }] },
    ],
    ["after a rejected review", "ineligible", { reviews: [rejectedReview] }],
    [
      "when a review passes after one was rejected",
      "ineligible",
      { reviews: [rejectedReview, passingReview] },
    ],
    [
      "when a review is rejected after one passed",
      "ineligible",
      { reviews: [passingReview, rejectedReview] },
    ],
    ["when a rule doesn't allow it", "ineligible", { files: [changedFile("payments/refund.ts")] }],
    [
      "when the change is too large",
      "ineligible",
      { files: [changedFile("src/app.ts", { lines: Option.some(251) })] },
    ],
    [
      "when it can't count the lines",
      "ineligible",
      { files: [changedFile("src/logo.png", { lines: Option.none() })] },
    ],
    [
      "when the review skipped a file",
      "ineligible",
      { files: [changedFile("src/app.ts"), changedFile("bun.lock")] },
    ],
    ["when the policy changes", "ineligible", { files: [changedFile("warpspeed.yml")] }],
    ["when GitHub didn't list every file", "ineligible", { hasUnlistedFiles: true }],
    ["when it comes from a fork", "ineligible", { isFork: true }],
  ])(
    "doesn't approve %s",
    effect(function* (_, expected, changes) {
      const { approvedByPeople, appApproval } = yield* decisionFor([everyChange, payments], {
        reviews: [passingReview],
        ...changes,
      });

      expect(appApproval).toBe(expected);
      expect(approvedByPeople).toBe(false);
    }),
  );
});

describe("approval without review", () => {
  const tools = { name: "Tools", paths: ["tools/**"], auto_approve: { skip_review: true } };
  const docs = {
    name: "Docs",
    paths: ["docs/**"],
    auto_approve: { skip_review: true, max_lines: 1000 },
  };
  const trustedChange = changedFile("tools/app.ts");
  const largeChange = changedFile("tools/app.ts", { lines: Option.some(10_000) });
  const otherChange = changedFile("src/app.ts");
  const renamed = (from: string, to: string) =>
    changedFile(to, { previousPath: Option.some(from) });
  const rules = [everyChange, tools, docs];

  test.each<[string, ReadonlyArray<ChangedFile>, Decision["appApproval"]]>([
    ["ignores the ordinary size limit", [largeChange], "due"],
    ["doesn't need a line count", [changedFile("tools/a.png", { lines: Option.none() })], "due"],
    ["covers both names of a rename", [renamed("tools/a", "docs/a")], "due"],
    ["reviews a rename into tools", [renamed("src/a", "tools/a")], "waiting"],
    ["reviews a rename out of tools", [renamed("tools/a", "src/a")], "waiting"],
    ["reviews a mixed change", [trustedChange, otherChange], "waiting"],
    ["counts the entire mixed change", [largeChange, otherChange], "ineligible"],
    [
      "allows different rules to cover the change",
      [trustedChange, changedFile("docs/a", { lines: Option.some(990) })],
      "due",
    ],
    [
      "applies a trusted rule's size limit to the entire change",
      [trustedChange, changedFile("docs/a", { lines: Option.some(991) })],
      "ineligible",
    ],
    [
      "requires a person when a trusted rule limits lines and the count is unknown",
      [changedFile("docs/a", { lines: Option.none() })],
      "ineligible",
    ],
  ])(
    "%s",
    effect(function* (_, files, expected) {
      const decision = yield* decisionFor(rules, { files });

      expect(decision.appApproval).toBe(expected);
      expect(decision.skipsReview).toBe(expected === "due");
    }),
  );

  test.each<[string, Partial<Facts>]>([
    ["a fork", { isFork: true }],
    ["an incomplete file list", { hasUnlistedFiles: true }],
    ["an empty file list", { files: [] }],
    ["an ignored path", { files: [changedFile("tools/bun.lock")] }],
    ["the policy file", { files: [changedFile("warpspeed.yml")] }],
    ["the previous name of the policy file", { files: [renamed("warpspeed.yml", "tools/a")] }],
    ["an overlapping human-only rule", { files: [changedFile("payments/a")] }],
  ])(
    "can't bypass %s, even after a passing review",
    effect(function* (_, changes) {
      const trustEverything = { ...tools, paths: ["**"] };
      const decision = yield* decisionFor([trustEverything, payments], {
        files: [trustedChange],
        reviews: [passingReview],
        ...changes,
      });

      expect(decision).toMatchObject({ appApproval: "ineligible", skipsReview: false });
    }),
  );

  test.each([
    { opened_by: ["ana"] },
    { only_authors: ["acme/payments"] },
    { base: ["release/**"] },
  ])(
    "keeps %o on both ordinary and trusted rules",
    effect(function* (restriction) {
      const ordinary = { ...everyChange, auto_approve: { max_lines: 250, ...restriction } };
      const restrictedTools = {
        ...tools,
        name: "Restricted",
        auto_approve: { skip_review: true, ...restriction },
      };
      const change = { files: [largeChange] };
      const ordinaryDecision = yield* decisionFor([tools, ordinary], change);
      const trustedDecision = yield* decisionFor([tools, restrictedTools], change);

      expect(ordinaryDecision.appApproval).toBe("ineligible");
      expect(trustedDecision.appApproval).toBe("ineligible");
    }),
  );

  test.each([{ if: { base: ["release"] } }, { unless: { opened_by: ["dev"] } }])(
    "ignores an inactive trusted rule: %o",
    effect(function* (condition) {
      const decision = yield* decisionFor([everyChange, { ...tools, ...condition }], {
        files: [trustedChange],
      });

      expect(decision).toMatchObject({ appApproval: "waiting", skipsReview: false });
    }),
  );

  test(
    "still requires a person for an uncovered file",
    effect(function* () {
      const decision = yield* decisionFor([tools], { files: [trustedChange, otherChange] });
      expect(decision.appApproval).toBe("ineligible");
    }),
  );
});

describe("people and the App", () => {
  const large = { files: [changedFile("src/app.ts", { lines: Option.some(251) })] };
  const byAna = { approvals: [approval("ana")] };
  const reviewed = { reviews: [passingReview] };

  test.each<[string, Partial<Facts>, Pick<Decision, "approvedByPeople" | "appApproval">]>([
    [
      "both approve",
      { approvals: [approval("ana"), byApp()], ...reviewed },
      { approvedByPeople: true, appApproval: "approved" },
    ],
    [
      "only people approve what the App may not",
      { ...byAna, ...reviewed, ...large },
      { approvedByPeople: true, appApproval: "ineligible" },
    ],
    [
      "only people approve before a review",
      byAna,
      { approvedByPeople: true, appApproval: "waiting" },
    ],
    [
      "only people approve after a rejection",
      { ...byAna, reviews: [rejectedReview] },
      { approvedByPeople: true, appApproval: "ineligible" },
    ],
    [
      "the App still approves after people did",
      { ...byAna, ...reviewed },
      { approvedByPeople: true, appApproval: "due" },
    ],
    [
      "only the App approves",
      { approvals: [byApp()], ...reviewed },
      { approvedByPeople: false, appApproval: "approved" },
    ],
    [
      "neither approves what the App may not",
      { ...reviewed, ...large },
      { approvedByPeople: false, appApproval: "ineligible" },
    ],
    ["neither approves yet", {}, { approvedByPeople: false, appApproval: "waiting" }],
  ])(
    "are decided separately: %s",
    effect(function* (_, changes, expected) {
      expect(yield* decisionFor([everyChange], changes)).toMatchObject(expected);
    }),
  );

  test(
    "don't fill in for each other",
    effect(function* () {
      const { approvedByPeople, requirements } = yield* decisionFor([everyChange], {
        ...reviewed,
        approvals: [byApp()],
      });

      expect(approvedByPeople).toBe(false);
      expect(requirements).toMatchObject([{ approvedBy: [], status: "waiting" }]);
    }),
  );

  const limitedToUnknownTeam = {
    ...everyChange,
    auto_approve: { opened_by: ["acme/unknown"] },
  };

  test(
    "are held up by a missing team that only the App needs until people approve",
    effect(function* () {
      const error = yield* Effect.flip(decisionFor([limitedToUnknownTeam]));
      const decision = yield* decisionFor([limitedToUnknownTeam], byAna);

      expect(error).toEqual(new TeamNotFound({ team: "acme/unknown" }));
      expect(decision).toMatchObject({ approvedByPeople: true, appApproval: "ineligible" });
    }),
  );
});

describe("the App's approval of an earlier revision", () => {
  const keepsApp = { ...everyChange, dismiss_stale: false };
  const docs = { name: "Docs", paths: ["docs/**"], auto_approve: { max_lines: 250 } };
  const appApprovalOf = (...rulesWhenGiven: ReadonlyArray<string>) =>
    byApp({ revision: earlierRevision, rulesWhenGiven });
  const approvedEarlier = { approvals: [appApprovalOf("Every change")] };

  test.each<[string, object, Decision["appApproval"]]>([
    ["is dismissed when the rule doesn't say", {}, "waiting"],
    ["is dismissed when the rule dismisses every approval", { dismiss_stale: true }, "waiting"],
    [
      "is dismissed when the rule only keeps people's",
      { dismiss_stale: { people: false, app: true } },
      "waiting",
    ],
    ["is kept when the rule keeps every approval", { dismiss_stale: false }, "retained"],
    [
      "is kept when the rule only dismisses people's",
      { dismiss_stale: { people: true, app: false } },
      "retained",
    ],
  ])(
    "%s",
    effect(function* (_, setting, expected) {
      const { appApproval } = yield* decisionFor([{ ...everyChange, ...setting }], approvedEarlier);

      expect(appApproval).toBe(expected);
    }),
  );

  test.each<[string, Partial<Facts>]>([
    ["a small follow-up", { files: [changedFile("src/app.ts"), changedFile("src/b.ts")] }],
    ["a restack", { revision: { ...revision, mergeBase: "m2" } }],
    ["a new target branch", { revision: { ...revision, base: "release" } }],
    ["a review that errored", { reviews: [erroredReview] }],
    [
      "a rejection from before it was given",
      { reviews: [{ ...rejectedReview, revision: { ...revision, head: "h0" } }] },
    ],
  ])(
    "survives %s",
    effect(function* (_, changes) {
      const { appApproval } = yield* decisionFor([keepsApp], { ...approvedEarlier, ...changes });

      expect(appApproval).toBe("retained");
    }),
  );

  test.each<[string, Partial<Facts>]>([
    ["the change grows too large", { files: [changedFile("a.ts", { lines: Option.some(300) })] }],
    ["a rule that needs a person starts applying", { files: [changedFile("payments/a.ts")] }],
    ["the policy changes", { files: [changedFile("warpspeed.yml")] }],
    ["the review would skip a file", { files: [changedFile("bun.lock")] }],
    ["GitHub doesn't list every file", { hasUnlistedFiles: true }],
    ["a review rejects the new revision", { reviews: [rejectedReview] }],
  ])(
    "ends when %s",
    effect(function* (_, changes) {
      const { appApproval } = yield* decisionFor([keepsApp, payments], {
        ...approvedEarlier,
        ...changes,
      });

      expect(appApproval).toBe("ineligible");
    }),
  );

  test(
    "ends when someone it may not approve for joins in",
    effect(function* () {
      const onlyDev = { ...keepsApp, auto_approve: { only_authors: ["dev"] } };
      const alone = yield* decisionFor([onlyDev], approvedEarlier);
      const joined = yield* decisionFor([onlyDev], { ...approvedEarlier, authors: ["dev", "ana"] });

      expect(alone.appApproval).toBe("retained");
      expect(joined.appApproval).toBe("ineligible");
    }),
  );

  test.each<[string, object, ReadonlyArray<string>, Decision["appApproval"]]>([
    ["is kept when all of them keep it", { dismiss_stale: false }, ["Docs"], "retained"],
    ["is dismissed when one of them dismisses it", {}, ["Docs"], "waiting"],
    ["is dismissed when one of them is new", { dismiss_stale: false }, [], "waiting"],
  ])(
    "under several rules, %s",
    effect(function* (_, setting, alsoGivenFor, expected) {
      const { appApproval } = yield* decisionFor([keepsApp, { ...docs, ...setting }], {
        files: [changedFile("docs/a.md")],
        approvals: [appApprovalOf("Every change", ...alsoGivenFor)],
      });

      expect(appApproval).toBe(expected);
    }),
  );

  test(
    "keeps counting until a pass of the new revision is approved too",
    effect(function* () {
      const facts = { ...smallChange, ...approvedEarlier, reviews: [passingReview] };
      const decision = yield* decisionFor([keepsApp], facts);
      const beforePassing = yield* decisionFor([keepsApp], approvedEarlier);

      expect(decision.appApproval).toBe("retained");
      expect(shouldSubmitAppApproval(facts, decision)).toBe(true);
      expect(shouldSubmitAppApproval({ ...smallChange, ...approvedEarlier }, beforePassing)).toBe(
        false,
      );
    }),
  );

  test(
    "isn't mistaken for another bot's",
    effect(function* () {
      const { appApproval } = yield* decisionFor([keepsApp], {
        approvals: [{ ...appApprovalOf("Every change"), isOurs: false }],
      });

      expect(appApproval).toBe("waiting");
    }),
  );
});

describe("changed files", () => {
  const rulesFor = Effect.fnUntraced(function* (changes: Partial<Facts>) {
    const { requirements } = yield* decisionFor([payments], changes);
    return Array.map(requirements, Struct.get("rule"));
  });

  test(
    "include names that start with a dot",
    effect(function* () {
      const { requirements } = yield* decisionFor([everyChange], {
        files: [changedFile(".github/workflows/ci.yml")],
      });

      expect(requirements).toMatchObject([{ rule: "Every change" }]);
    }),
  );

  test(
    "count at the path they moved from",
    effect(function* () {
      const moved = changedFile("archive/refund.ts", {
        previousPath: Option.some("payments/refund.ts"),
      });

      expect(yield* rulesFor({ files: [moved] })).toContain("Payments");
    }),
  );

  test(
    "need a person when no rule covers them",
    effect(function* () {
      const refund = changedFile("payments/refund.ts");

      expect(yield* rulesFor({ files: [refund] })).toEqual(["Payments"]);
      expect(yield* rulesFor({ files: [refund, changedFile("docs/refunds.md")] })).toEqual([
        "Payments",
        "Files that no rule covers need a person",
      ]);
    }),
  );

  test(
    "need a person when there are none",
    effect(function* () {
      const decision = yield* decisionFor([everyChange], { files: [], reviews: [passingReview] });

      expect(decision).toMatchObject({ approvedByPeople: false, appApproval: "ineligible" });
    }),
  );

  test(
    "match every rule when GitHub didn't list them all",
    effect(function* () {
      expect(yield* rulesFor({ hasUnlistedFiles: true })).toContain("Payments");
    }),
  );
});

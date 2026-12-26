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
  decideApproval,
  type Facts,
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
  canWrite: true,
  revision,
  rulesWhenGiven: [],
  ...changes,
});

const smallChange: Facts = {
  revision,
  isDraft: false,
  isFork: false,
  openedBy: "dev",
  authors: ["dev"],
  files: [changedFile("src/app.ts")],
  hasUnlistedFiles: false,
  approvals: [],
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
        status: "waiting",
        requirements: [
          { rule: "Every change", from: "anyone", needed: 1, approvedBy: [], status: "waiting" },
        ],
      });
      expect(yield* decisionFor([everyChange], { approvals: [approval("ana")] })).toEqual({
        status: "approved_by_people",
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
      const { status } = yield* decisionFor([everyChange], {
        authors: ["cleo"],
        approvals: [given],
      });

      expect(status).toBe("waiting");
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

      expect(sameTwice.status).toBe("waiting");
      expect(different.status).toBe("approved_by_people");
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
      expect(teammate.status).toBe("approved_by_people");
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
      const { status, requirements } = yield* decisionFor([owners], {
        authors: ["ana", "ben"],
        approvals: [approval("cam")],
      });

      expect(status).toBe("waiting");
      expect(requirements).toMatchObject([{ from: [], status: "unreachable" }]);
    }),
  );

  test(
    "a fallback lets anyone approve",
    effect(function* () {
      const { status } = yield* decisionFor([ownersOrAnyone], {
        authors: ["ana", "ben"],
        approvals: [approval("cam")],
      });

      expect(status).toBe("approved_by_people");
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

      expect(withoutBen.status).toBe("waiting");
      expect(withoutBen.requirements).toMatchObject([
        { from: ["ben"], needed: 1, status: "waiting" },
        { from: "anyone", needed: 2, status: "met" },
      ]);
      expect(withBen.status).toBe("approved_by_people");
    }),
  );

  test(
    "a fallback changes nothing while there are enough",
    effect(function* () {
      const owner = yield* decisionFor([ownersOrAnyone], { approvals: [approval("ana")] });
      const outsider = yield* decisionFor([ownersOrAnyone], { approvals: [approval("cam")] });

      expect(owner.status).toBe("approved_by_people");
      expect(outsider.status).toBe("waiting");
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
      const { status } = yield* decisionFor([everyChange, payments], {
        files,
        approvals: [earlierApproval("pat", "Every change", "Payments")],
      });

      expect(status).toBe("approved_by_people");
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

  test(
    "don't count for rules that dismiss them",
    effect(function* () {
      const { status } = yield* decisionFor([{ ...everyChange, dismiss_stale: true }], {
        approvals: [earlierApproval("ana", "Every change")],
      });

      expect(status).toBe("waiting");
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

describe("the bot", () => {
  test(
    "approves a small change once its review passes",
    effect(function* () {
      const { status } = yield* decisionFor([everyChange], { reviews: [passingReview] });

      expect(status).toBe("approved_by_bot");
    }),
  );

  test(
    "approves when a review errored and another one passed",
    effect(function* () {
      const { status } = yield* decisionFor([everyChange], {
        reviews: [erroredReview, passingReview],
      });

      expect(status).toBe("approved_by_bot");
    }),
  );

  test(
    "leaves the approval to people who already gave it",
    effect(function* () {
      const { status } = yield* decisionFor([everyChange], {
        reviews: [passingReview],
        approvals: [approval("ana")],
      });

      expect(status).toBe("approved_by_people");
    }),
  );

  const retargeted = { ...revision, base: "dev" };

  test.each<[string, Partial<Facts>]>([
    ["before a review", { reviews: [] }],
    ["after a rejected review", { reviews: [rejectedReview] }],
    ["after a review that errored", { reviews: [erroredReview] }],
    ["when a review passes after one was rejected", { reviews: [rejectedReview, passingReview] }],
    ["when a review is rejected after one passed", { reviews: [passingReview, rejectedReview] }],
    ["when commits were pushed", { reviews: [{ revision: earlierRevision, outcome: "passed" }] }],
    ["when the target branch changed", { reviews: [{ revision: retargeted, outcome: "passed" }] }],
    ["when a rule doesn't allow it", { files: [changedFile("payments/refund.ts")] }],
    [
      "when the change is too large",
      { files: [changedFile("src/app.ts", { lines: Option.some(251) })] },
    ],
    [
      "when it can't count the lines",
      { files: [changedFile("src/logo.png", { lines: Option.none() })] },
    ],
    [
      "when the review skipped a file",
      { files: [changedFile("src/app.ts"), changedFile("bun.lock")] },
    ],
    ["when the policy changes", { files: [changedFile("warpspeed.yml")] }],
    ["when GitHub didn't list every file", { hasUnlistedFiles: true }],
    ["when it comes from a fork", { isFork: true }],
  ])(
    "doesn't approve %s",
    effect(function* (_, changes) {
      const { status } = yield* decisionFor([everyChange, payments], {
        reviews: [passingReview],
        ...changes,
      });

      expect(status).toBe("waiting");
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
      const { status } = yield* decisionFor([everyChange], { files: [], reviews: [passingReview] });

      expect(status).toBe("waiting");
    }),
  );

  test(
    "match every rule when GitHub didn't list them all",
    effect(function* () {
      expect(yield* rulesFor({ hasUnlistedFiles: true })).toContain("Payments");
    }),
  );
});

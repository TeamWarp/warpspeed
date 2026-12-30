import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { parsePolicy } from "../../src/policy/schema.ts";
import { effect } from "../support/effect.ts";

const withRule = (rule: string) => `
version: 1
mode: observe
review_policy: { run: every_push }
rules:
  - ${rule}
`;

const messageFrom = Effect.fnUntraced(function* (text: string) {
  const error = yield* Effect.flip(parsePolicy(text));
  return error.message;
});

test(
  "reads a policy",
  effect(function* () {
    const policy = yield* parsePolicy(`
version: 1
mode: enforce

review_policy:
  run: once
  drafts: true
  branches: [main, "release/**"]
  ignore_paths: ["**/*.lock", "dist/**"]
  ignore_checks: [Claude Approvals, "Test (18, ubuntu)"]

rules:
  - name: Every change needs one person
    paths: ["**"]
    auto_approve: { max_lines: 250 }

  - name: Payments needs two people from the team
    paths: ["services/{payments,ledger}/**"]
    unless: { only_authors: ["renovate[bot]"] }
    approvals: 2
    approvers: [acme/payments, ana]
    fallback: anyone
    dismiss_stale: true
`);

    expect(policy).toEqual({
      version: 1,
      mode: "enforce",
      review_policy: {
        run: "once",
        drafts: true,
        branches: ["main", "release/**"],
        ignore_paths: ["**/*.lock", "dist/**"],
        ignore_checks: ["Claude Approvals", "Test (18, ubuntu)"],
      },
      rules: [
        {
          name: "Every change needs one person",
          paths: ["**"],
          auto_approve: { max_lines: 250 },
          approvals: 1,
          dismiss_stale: { people: false, app: true },
        },
        {
          name: "Payments needs two people from the team",
          paths: ["services/{payments,ledger}/**"],
          unless: { only_authors: ["renovate[bot]"] },
          approvals: 2,
          approvers: ["acme/payments", "ana"],
          fallback: "anyone",
          dismiss_stale: { people: true, app: true },
        },
      ],
    });
  }),
);

test(
  "fills in what a short policy leaves out",
  effect(function* () {
    const policy = yield* parsePolicy(withRule('{ name: Default, paths: ["**"] }'));

    expect(policy.review_policy).toEqual({
      run: "every_push",
      drafts: false,
      ignore_paths: [],
      ignore_checks: [],
    });
    expect(policy.rules).toEqual([
      {
        name: "Default",
        paths: ["**"],
        approvals: 1,
        dismiss_stale: { people: false, app: true },
      },
    ]);
  }),
);

test.each([
  ["true", { people: true, app: true }],
  ["false", { people: false, app: false }],
  ["{ people: false, app: true }", { people: false, app: true }],
  ["{ people: true, app: false }", { people: true, app: false }],
  ["{ people: true }", { people: true, app: true }],
  ["{ app: false }", { people: false, app: false }],
])(
  "reads dismiss_stale: %s",
  effect(function* (setting, expected) {
    const policy = yield* parsePolicy(
      withRule(`{ name: A, paths: ["**"], dismiss_stale: ${setting} }`),
    );

    expect(policy.rules[0].dismiss_stale).toEqual(expected);
  }),
);

test.each([
  { skip_review: true },
  { skip_review: true, only_authors: ["acme/tools"], base: ["main"], max_lines: 500 },
  { skip_review: false, max_lines: 250 },
])(
  "reads auto_approve: %o",
  effect(function* (auto_approve) {
    const policy = yield* parsePolicy(
      withRule(JSON.stringify({ name: "Tools", paths: ["tools/**"], auto_approve })),
    );

    expect(policy.rules[0].auto_approve).toEqual(auto_approve);
  }),
);

describe("refuses", () => {
  test.each([
    ["a misspelled key", '{ name: A, paths: ["**"], aprovers: [ana] }', '["rules"][0]["aprovers"]'],
    ["a leading slash", '{ name: A, paths: ["/payments/**"] }', "without a leading"],
    ["an exclusion", '{ name: A, paths: ["**", "!docs/**"] }', '["rules"][0]["paths"][1]'],
    ["a bare folder", '{ name: A, paths: ["payments/"] }', 'End a folder with "/**"'],
    ["an unclosed group", '{ name: A, paths: ["{payments,ledger/**"] }', "Close every"],
    ["an empty condition", '{ name: A, paths: ["**"], unless: {} }', "at least one condition"],
    [
      "empty auto_approve",
      '{ name: A, paths: ["**"], auto_approve: {} }',
      "at least one condition",
    ],
    [
      "skip_review: false without conditions",
      '{ name: A, paths: ["**"], auto_approve: { skip_review: false } }',
      "at least one condition",
    ],
    [
      "a non-boolean skip_review",
      '{ name: A, paths: ["**"], auto_approve: { skip_review: "true" } }',
      '["auto_approve"]["skip_review"]',
    ],
    [
      "skip_review in if",
      '{ name: A, paths: ["**"], if: { skip_review: true } }',
      '["if"]["skip_review"]',
    ],
    [
      "skip_review in unless",
      '{ name: A, paths: ["**"], unless: { skip_review: true } }',
      '["unless"]["skip_review"]',
    ],
    ["zero approvals", '{ name: A, paths: ["**"], approvals: 0 }', '["rules"][0]["approvals"]'],
    ["no approvers", '{ name: A, paths: ["**"], approvers: [] }', '["rules"][0]["approvers"]'],
    ["an @ in a name", '{ name: A, paths: ["**"], approvers: ["@ana"] }', "Use a username"],
    ["a bot approver", '{ name: A, paths: ["**"], approvers: ["ci[bot]"] }', "Use a username"],
    ["a nested team", '{ name: A, paths: ["**"], approvers: [acme/a/b] }', "Use a username"],
    [
      "a word instead of true or false",
      '{ name: A, paths: ["**"], dismiss_stale: always }',
      '["rules"][0]["dismiss_stale"]',
    ],
    [
      "a misspelled kind of approval",
      '{ name: A, paths: ["**"], dismiss_stale: { peple: true } }',
      '["rules"][0]["dismiss_stale"]["peple"]',
    ],
    [
      "a kind of approval that isn't true or false",
      '{ name: A, paths: ["**"], dismiss_stale: { app: never } }',
      '["rules"][0]["dismiss_stale"]["app"]',
    ],
    ["an empty dismiss_stale", '{ name: A, paths: ["**"], dismiss_stale: }', '["dismiss_stale"]'],
    ["an @ in a condition", '{ name: A, paths: ["**"], if: { opened_by: ["@ana"] } }', "or a bot"],
  ])(
    "%s",
    effect(function* (_, rule, expected) {
      expect(yield* messageFrom(withRule(rule))).toContain(expected);
    }),
  );

  test(
    "two rules with the same name",
    effect(function* () {
      const rules = '{ name: A, paths: ["**"] }\n  - { name: A, paths: ["docs/**"] }';

      expect(yield* messageFrom(withRule(rules))).toContain("Give every rule a different name");
    }),
  );

  test(
    "an ignored check without a name",
    effect(function* () {
      const text = withRule('{ name: A, paths: ["**"] }').replace(
        "run: every_push",
        'run: every_push, ignore_checks: [""]',
      );

      expect(yield* messageFrom(text)).toContain('["review_policy"]["ignore_checks"][0]');
    }),
  );

  test(
    "a version it doesn't know",
    effect(function* () {
      const text = withRule('{ name: A, paths: ["**"] }').replace("version: 1", "version: 2");

      expect(yield* messageFrom(text)).toContain('["version"]');
    }),
  );

  test(
    "text that isn't YAML",
    effect(function* () {
      expect(yield* messageFrom("rules: [")).not.toBeEmpty();
    }),
  );
});

test(
  "reports every mistake at once",
  effect(function* () {
    const message = yield* messageFrom(
      withRule('{ name: A, paths: ["/a/**"], approvals: 0, typo: 1 }'),
    );

    expect(message).toContain('["paths"][0]');
    expect(message).toContain('["approvals"]');
    expect(message).toContain('["typo"]');
  }),
);

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { checkCi } from "../../src/evaluation/check_ci.ts";
import { GitHub } from "../../src/github/client.ts";
import { parsePolicy } from "../../src/policy/schema.ts";
import { effect } from "../support/effect.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY } from "../support/fake_github.ts";

const REQUIRED = [
  "Test",
  "generate-check",
  "Vercel – warp-landing",
  "Claude Approvals",
  "app approvals",
];

const checksWith = Effect.fnUntraced(
  function* (review: object) {
    const policy = yield* parsePolicy(
      JSON.stringify({
        version: 1,
        mode: "enforce",
        review: { run: "every_push", ...review },
        rules: [{ name: "Every change", paths: ["**"] }],
      }),
    );
    const { waiting } = yield* checkCi(policy, { base: "main", mergeBase: "m1", head: "h1" });

    return waiting;
  },
  Effect.provide(GitHub.layer({ installationId: INSTALLATION_ID, repository: REPOSITORY })),
  Effect.provide(makeFakeGitHub({ requiredChecks: REQUIRED }).layer),
);

test.each<[string, object, ReadonlyArray<string>]>([
  [
    "every required check except our own",
    {},
    ["Test", "generate-check", "Vercel – warp-landing", "Claude Approvals"],
  ],
  [
    "neither our own nor the ones the policy ignores",
    { ignore_checks: ["Claude Approvals"] },
    ["Test", "generate-check", "Vercel – warp-landing"],
  ],
  [
    "a check whose name only partly matches an ignored one",
    { ignore_checks: ["Claude", "claude approvals", "*"] },
    ["Test", "generate-check", "Vercel – warp-landing", "Claude Approvals"],
  ],
])(
  "a review waits for %s",
  effect(function* (_, review, expected) {
    expect(yield* checksWith(review)).toEqual([...expected]);
  }),
);

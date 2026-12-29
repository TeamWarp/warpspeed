import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitHub } from "../../src/github/client.ts";
import { parsePolicyFile } from "../../src/evaluation/policy_file.ts";
import { effect } from "../support/effect.ts";
import {
  INSTALLATION_ID,
  makeFakeGitHub,
  PERMISSIONS,
  REPOSITORY,
  type World,
} from "../support/fake_github.ts";

const POLICY = `
version: 1
mode: observe
review_policy: { run: once }
rules:
  - { name: Every change, paths: ["**"] }
`;

const loadPolicyWith = (changes: Partial<World>, installationId = INSTALLATION_ID) => {
  const github = makeFakeGitHub(changes);
  const program = Effect.gen(function* () {
    const { getPullRequest } = yield* GitHub;
    const { policyFile } = yield* getPullRequest(1);
    return yield* parsePolicyFile(policyFile);
  }).pipe(
    Effect.provide(GitHub.layer({ installationId, repository: REPOSITORY })),
    Effect.provide(github.layer),
  );

  return { program, requests: github.requests };
};

test(
  "reads the policy on the default branch",
  effect(function* () {
    const { program, requests } = loadPolicyWith({ policy: POLICY });

    expect(yield* program).toMatchObject(Option.some({ mode: "observe" }));
    expect(requests).toEqual(["POST /app/installations/7/access_tokens", "POST /graphql"]);
  }),
);

test(
  "finds nothing in a repository without one",
  effect(function* () {
    expect(yield* loadPolicyWith({}).program).toEqual(Option.none());
  }),
);

test(
  "says what's wrong with a broken policy",
  effect(function* () {
    const error = yield* Effect.flip(
      loadPolicyWith({ policy: POLICY.replace("paths", "path") }).program,
    );

    expect(error).toMatchObject({
      _tag: "InvalidPolicy",
      message: expect.stringContaining('["rules"][0]["path"]'),
    });
  }),
);

test(
  "tries again when GitHub has a hiccup",
  effect(function* () {
    expect(yield* loadPolicyWith({ policy: POLICY, outages: [502] }).program).toMatchObject(
      Option.some({ mode: "observe" }),
    );
  }),
);

test.each<[string, Partial<World>, number, string]>([
  ["the App's ID is wrong", { appId: "999" }, INSTALLATION_ID, "401 POST"],
  ["the App isn't installed", {}, 8, "404 POST"],
  [
    "the App can't read files",
    { permissions: { ...PERMISSIONS, contents: undefined } },
    INSTALLATION_ID,
    "Contents",
  ],
  [
    "the App can't read statuses",
    { permissions: { ...PERMISSIONS, statuses: undefined } },
    INSTALLATION_ID,
    "Commit statuses permission approved (read)",
  ],
  [
    "the App can't write checks",
    { permissions: { ...PERMISSIONS, checks: "read" } },
    INSTALLATION_ID,
    "Checks permission approved (write)",
  ],
  [
    "the App can only read pull requests",
    { permissions: { ...PERMISSIONS, pull_requests: "read" } },
    INSTALLATION_ID,
    "Pull requests permission approved (write)",
  ],
  [
    "the App can't see pull requests",
    { permissions: { ...PERMISSIONS, pull_requests: undefined } },
    INSTALLATION_ID,
    "Pull requests permission approved (write)",
  ],
  ["GitHub refuses", { policy: POLICY, outages: [0, 403] }, INSTALLATION_ID, "403 POST"],
  [
    "GitHub cuts the policy short",
    { policy: POLICY + "#".repeat(600_000) },
    INSTALLATION_ID,
    "warpspeed.yml is too large",
  ],
  ["the App's ID is missing", { appId: "" }, INSTALLATION_ID, "GITHUB_APP_ID"],
  ["the App's key is broken", { privateKey: "secret" }, INSTALLATION_ID, "GITHUB_APP_PRIVATE_KEY"],
])(
  "says so when %s",
  effect(function* (_, mistake, installationId, expected) {
    const error = yield* Effect.flip(loadPolicyWith(mistake, installationId).program);

    expect(error.message).toContain(expected);
    expect(error.message).not.toContain("secret");
  }),
);

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitHub } from "../../src/github/client.ts";
import { gatherFacts } from "../../src/evaluation/gather_facts.ts";
import { effect } from "../support/effect.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY, type World } from "../support/fake_github.ts";

const NO_HISTORY = { events: [], authors: [], approvals: [] };

const factsAbout = (changes: Partial<World>) => {
  const program = Effect.gen(function* () {
    const github = yield* GitHub;
    return yield* gatherFacts(1, yield* github.getPullRequest(1), NO_HISTORY);
  });

  return program.pipe(
    Effect.provide(GitHub.layer({ installationId: INSTALLATION_ID, repository: REPOSITORY })),
    Effect.provide(makeFakeGitHub(changes).layer),
  );
};

test.each<[string, Partial<World>, object]>([
  ["a draft", { draft: true }, { isDraft: true }],
  ["a branch of this repository", {}, { isFork: false }],
  ["a fork", { headRepositoryId: 99 }, { isFork: true }],
  ["a fork that was deleted", { headRepositoryId: null }, { isFork: true }],
  [
    "a file whose changes GitHub can't count",
    { files: [{ filename: "logo.png", changes: 0 }] },
    { files: [{ path: "logo.png", lines: Option.none() }] },
  ],
  [
    "a file whose changes it can",
    { files: [{ filename: "a.ts", changes: 3 }] },
    { files: [{ path: "a.ts", lines: Option.some(3) }] },
  ],
  ["commits made on github.com", { commits: ["ana"] }, { authors: ["ana"] }],
  ["a commit by someone unknown", { commits: [null] }, { authors: ["(unknown)"] }],
  [
    "more commits than fit on a page",
    { commits: [...Array.from({ length: 100 }, () => "ana"), "ben"] },
    { authors: ["ana", "ben"] },
  ],
  ["every file listed", { changedFiles: 1 }, { hasUnlistedFiles: false }],
  ["too many files to list", { changedFiles: 3001 }, { hasUnlistedFiles: true }],
])(
  "recognises %s",
  effect(function* (_, changes, expected) {
    expect(yield* factsAbout(changes)).toMatchObject(expected);
  }),
);

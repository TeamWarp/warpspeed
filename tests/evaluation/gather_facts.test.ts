import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitHub } from "../../src/github/client.ts";
import { gatherFacts } from "../../src/evaluation/gather_facts.ts";
import { effect } from "../support/effect.ts";
import {
  APP_SLUG,
  INSTALLATION_ID,
  makeFakeGitHub,
  REPOSITORY,
  type World,
} from "../support/fake_github.ts";

const NO_HISTORY = {
  events: [],
  authors: [],
  approvals: [],
  withdrawnApprovals: [],
  reviews: [],
  reportedReviews: [],
  hasOpenAppTag: false,
};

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
  ["a person who opened it", { openedBy: "ana" }, { openedBy: "ana" }],
  ["a bot that opened it", { openedBy: "renovate[bot]" }, { openedBy: "renovate[bot]" }],
  ["a deleted account that opened it", { openedBy: null }, { openedBy: "(unknown)" }],
  [
    "an approval after a page of comments",
    {
      reviews: [
        ...Array.from({ length: 100 }, (_, id) => ({ id, login: "ana", state: "COMMENTED" })),
        { id: 100, login: "ben" },
      ],
    },
    { approvals: [{ id: 100, login: "ben", isBot: false, canWrite: true }] },
  ],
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
  [
    "an approval by a bot",
    { reviews: [{ id: 1, login: "helper[bot]" }] },
    { approvals: [{ login: "helper[bot]", isBot: true, isOurs: false, canWrite: false }] },
  ],
  [
    "our own approval",
    { reviews: [{ id: 1, login: `${APP_SLUG}[bot]` }] },
    { approvals: [{ login: `${APP_SLUG}[bot]`, isBot: true, isOurs: true, canWrite: false }] },
  ],
  [
    "our own approval that was dismissed",
    { reviews: [{ id: 1, login: `${APP_SLUG}[bot]`, state: "DISMISSED" }] },
    { approvals: [] },
  ],
  ["every file listed", { changedFiles: 1 }, { hasUnlistedFiles: false }],
  [
    "more files than a comparison lists",
    {
      files: Array.from({ length: 301 }, (_, index) => ({
        filename: `new/${index}.ts`,
        previous_filename: `old/${index}.ts`,
        changes: 0,
      })),
    },
    { files: expect.toSatisfy(({ length }) => length === 301), hasUnlistedFiles: false },
  ],
  [
    "more lines than a comparison counts",
    {
      files: [
        { filename: "a.ts", changes: 20_000 },
        { filename: "b.ts", changes: 5 },
      ],
    },
    { files: [{ lines: Option.some(20_000) }, { lines: Option.some(5) }] },
  ],
  ["too many files to list", { changedFiles: 3001 }, { hasUnlistedFiles: true }],
])(
  "recognises %s",
  effect(function* (_, changes, expected) {
    expect(yield* factsAbout(changes)).toMatchObject(expected);
  }),
);

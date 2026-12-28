import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { FileSystem } from "effect/FileSystem";
import * as Glob from "effect/Glob";
import * as HashSet from "effect/HashSet";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import type { Revision } from "../policy/decide_approval.ts";
import { runGit } from "./git.ts";

export const DIFF_OPTIONS = ["--full-index", "--no-color", "--no-ext-diff", "--no-textconv"];

export const prepareRepository = Effect.fn("prepareRepository")(function* (
  url: string,
  { mergeBase, head }: Pick<Revision, "mergeBase" | "head">,
) {
  const directory = yield* (yield* FileSystem).makeTempDirectoryScoped({ prefix: "review-" });
  yield* fetchCommits(directory, url, { mergeBase, head });
  yield* downloadLargeChangedFiles(directory);
  yield* forgetOrigin(directory);

  const repository = yield* pinRevisions(directory);
  yield* requireCommit(repository.base, mergeBase);
  yield* requireCommit(repository.head, head);

  return repository;
});

/* Helpers */

const REFS = {
  base: "refs/review/base",
  head: "refs/review/head",
  defaultBranch: "refs/review/default",
};

const fetchCommits = Effect.fnUntraced(function* (
  directory: string,
  url: string,
  { mergeBase, head }: Pick<Revision, "mergeBase" | "head">,
) {
  yield* runGit(directory, [
    "init",
    "--quiet",
    "--bare",
    "--initial-branch=unused",
    `--object-format=${objectFormatOf(head)}`,
  ]);
  yield* runGit(directory, ["remote", "add", "origin", url]);
  yield* runGit(
    directory,
    [
      "fetch",
      "--quiet",
      "--depth=1",
      "--filter=blob:limit=2m",
      "--no-tags",
      "--no-auto-maintenance",
      "--no-write-fetch-head",
      "--end-of-options",
      "origin",
      `${mergeBase}:${REFS.base}`,
      `${head}:${REFS.head}`,
      `HEAD:${REFS.defaultBranch}`,
    ],
    { canDownload: true },
  );
});

/** Git won't fetch from a repository that uses the other one. */
const objectFormatOf = (commit: string) => (commit.length === 64 ? "sha256" : "sha1");

/** Git downloads any file it left out as soon as a diff needs it. */
const downloadLargeChangedFiles = (directory: string) =>
  runGit(directory, ["diff", ...DIFF_OPTIONS, REFS.base, REFS.head, "--"], {
    canDownload: true,
    discardOutput: true,
  });

const forgetOrigin = (directory: string) =>
  runGit(directory, ["config", "--remove-section", "remote.origin"]);

const pinRevisions = Effect.fnUntraced(function* (directory: string) {
  const missingObjects = yield* findMissingObjects(directory);
  const pin = (name: keyof typeof REFS) => pinRevision(directory, name, missingObjects);
  const revisions = yield* Effect.all(
    { base: pin("base"), head: pin("head"), defaultBranch: pin("defaultBranch") },
    { concurrency: "unbounded" },
  );

  return { directory, ...revisions };
});

const findMissingObjects = Effect.fnUntraced(function* (directory: string) {
  const objects = yield* runGit(directory, [
    "rev-list",
    "--objects",
    "--no-object-names",
    "--missing=print",
    ...Object.values(REFS),
  ]);
  const missing = Array.filter(String.split(objects, "\n"), String.startsWith("?"));

  return HashSet.fromIterable(Array.map(missing, String.slice(1)));
});

const pinRevision = Effect.fnUntraced(function* (
  directory: string,
  name: keyof typeof REFS,
  missingObjects: HashSet.HashSet<string>,
) {
  const commit = yield* runGit(directory, ["rev-parse", "--verify", `${REFS[name]}^{commit}`]);
  const tree = yield* runGit(directory, ["ls-tree", "-r", "-z", REFS[name]]);
  const files = Array.map(Array.filter(String.split(tree, "\0"), String.isNonEmpty), (entry) =>
    toTrackedFile(entry, missingObjects),
  );
  const attributesFile = `${directory}/${name}.attributes`;
  yield* writeAttributes(attributesFile, files);

  return { commit: String.trim(commit), files, attributesFile } satisfies PinnedRevision;
});

const TREE_ENTRY = /^(\d+) \w+ ([\da-f]+)\t(.+)$/s;
const SPECIAL_KINDS: Record<string, TrackedFile["kind"]> = {
  "120000": "symlink",
  "160000": "submodule",
};

const toTrackedFile = (entry: string, missingObjects: HashSet.HashSet<string>): TrackedFile => {
  const [, mode = "", objectId = "", path = ""] = TREE_ENTRY.exec(entry) ?? [];

  return {
    path,
    objectId,
    kind: SPECIAL_KINDS[mode] ?? "file",
    isTooLarge: HashSet.has(missingObjects, objectId),
  };
};

const writeAttributes = Effect.fnUntraced(function* (
  attributesFile: string,
  files: ReadonlyArray<TrackedFile>,
) {
  const tooLarge = Array.filter(files, ({ isTooLarge }) => isTooLarge);
  const lines = Array.map(tooLarge, ({ path }) => `${toAttributePattern(path)} binary\n`);

  yield* (yield* FileSystem).writeFileString(attributesFile, lines.join(""));
});

const toAttributePattern = (path: string) => {
  const pattern = Glob.escape(`/${path}`).replace(/[\p{Cc}\\"]/gu, toOctalEscape);

  return `"${pattern}"`;
};

const toOctalEscape = (character: string) =>
  `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`;

const requireCommit = ({ commit }: PinnedRevision, expected: string) =>
  commit === expected ? Effect.void : Effect.fail(new WrongCommit({ expected, fetched: commit }));

/* Types */

export type ReviewRepository = Effect.Success<ReturnType<typeof prepareRepository>>;

export interface PinnedRevision {
  readonly commit: string;
  readonly files: ReadonlyArray<TrackedFile>;
  /** Makes searches skip the files that are too large to have been downloaded. */
  readonly attributesFile: string;
}

export interface TrackedFile {
  readonly path: string;
  readonly objectId: string;
  readonly kind: "file" | "symlink" | "submodule";
  readonly isTooLarge: boolean;
}

/* Errors */

export class WrongCommit extends Schema.TaggedError<WrongCommit>()("WrongCommit", {
  expected: Schema.String,
  fetched: Schema.String,
}) {
  override get message() {
    return `Expected commit ${this.expected}, but fetched ${this.fetched}`;
  }
}

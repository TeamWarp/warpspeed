import * as Array from "effect/Array";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Number from "effect/Number";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { Minimatch } from "minimatch";
import { runGit } from "../git.ts";
import { selectPage } from "../page.ts";
import {
  DIFF_OPTIONS,
  type PinnedRevision,
  type ReviewRepository,
  type TrackedFile,
} from "../repository.ts";

/* Public */

export const makeGitTools = (repository: ReviewRepository) => ({
  readFile: makeGitTool({
    description: `Read a tracked text file with line numbers. offset is 1-based, limit in lines. ${ABOUT_PATHS} ${ABOUT_REVISIONS} ${ABOUT_PAGES}`,
    parameters: ReadFileInput,
    listLines: (input) => readNumberedLines(repository, input),
  }),
  searchCode: makeGitTool({
    description: `Search tracked text, including hidden files. patterns are ORed, PCRE2 by default or set literal:true. One line per match with path:line:text; context (0–30) adds neighboring lines. No silent multiline fallback. Files over 2 MiB are only searched if the change touches them. ${ABOUT_PATHS} ${ABOUT_REVISIONS} ${ABOUT_ROOTS} ${ABOUT_GLOBS} ${ABOUT_PAGES}`,
    parameters: SearchCodeInput,
    listLines: (input) => searchTrackedText(repository, input),
  }),
  listFiles: makeGitTool({
    description: `List tracked file paths recursively, including hidden files. ${ABOUT_PATHS} ${ABOUT_REVISIONS} ${ABOUT_ROOTS} ${ABOUT_GLOBS} ${ABOUT_PAGES}`,
    parameters: ListFilesInput,
    listLines: (input) => listTrackedPaths(repository, input),
  }),
  getDiff: makeGitTool({
    description: `The pull request's changes, as a unified diff from base to head. Optional roots narrow to paths, context sets hunk context lines. filesOnly:true lists the changed files instead, each after its lines added and deleted (- if binary), with a moved file under both paths. ${ABOUT_PATHS} ${ABOUT_ROOTS} ${ABOUT_PAGES}`,
    parameters: GetDiffInput,
    listLines: (input) => diffBaseToHead(repository, input),
  }),
});

export const matchesRoots = (requestedRoots: ReadonlyArray<string> = []) => {
  const roots = Array.map(requestedRoots, normalizeRoot);
  const isWholeRepository = Array.isReadonlyArrayEmpty(roots) || Array.contains(roots, ".");

  return (path: string) =>
    isWholeRepository || Array.some(roots, (root) => isAtOrInside(path, root));
};

/* Tools */

const readNumberedLines = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  { revision = "head", path }: typeof ReadFileInput.Type,
) {
  const file = yield* requireReadableFile(repository[revision], path);
  const text = yield* readGit(repository, ["cat-file", "blob", file.objectId]);
  if (String.includes("\0")(text)) {
    return yield* new GitToolError({ message: `Can't read a binary file: ${path}` });
  }

  return Array.map(String.split(text, "\n"), (line, index) => `${index + 1}:${line}`);
});

const searchTrackedText = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  { revision = "head", ...input }: typeof SearchCodeInput.Type,
) {
  if (input.multiline || Array.some(input.patterns, spansLines(input))) {
    return yield* new GitToolError({
      message: "Unsupported: multiline search. Use single-line patterns and context.",
    });
  }

  const { commit, files, attributesFile } = repository[revision];
  const roots = yield* requireRoots(files, input.roots);
  const output = yield* readGit(
    repository,
    [
      "grep",
      "-n",
      "-I",
      "-z",
      "--column",
      "--no-color",
      input.literal ? "-F" : "-P",
      ...(input.ignoreCase ? ["-i"] : []),
      ...(input.context ? [`-C${input.context}`] : []),
      ...Array.flatMap(input.patterns, (pattern) => ["-e", pattern]),
      commit,
      "--",
      ...roots,
    ],
    { attributesFile, canFindNothing: true },
  );
  const rows = yield* parseSearchRows(output, commit);

  return Array.map(Array.filter(rows, matchesGlobs(input)), formatSearchRow);
});

const listTrackedPaths = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  { revision = "head", ...input }: typeof ListFilesInput.Type,
) {
  const { files } = repository[revision];
  const isInRoots = matchesRoots(yield* requireRoots(files, input.roots));
  const inRoots = Array.filter(files, ({ path }) => isInRoots(path));
  const listed = Array.filter(inRoots, matchesGlobs(input));

  return Array.map(listed, ({ path }) => escapeLineBreaks(path));
});

const diffBaseToHead = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  { roots, context = 3, filesOnly = false }: typeof GetDiffInput.Type,
) {
  if (filesOnly) {
    const files = yield* readDiff(repository, roots, ["--numstat", "--no-renames", "-z"]);
    return Array.map(Array.dropRight(String.split(files, "\0"), 1), escapeLineBreaks);
  }

  const diff = yield* readDiff(repository, roots, [`-U${context}`]);
  return Array.dropRight(String.split(diff, "\n"), 1);
});

/* Helpers */

const makeGitTool = <Input extends PageInput, E, R>({
  description,
  parameters,
  listLines,
}: {
  readonly description: string;
  readonly parameters: Schema.Codec<Input, unknown>;
  readonly listLines: (input: Input) => Effect.Effect<ReadonlyArray<string>, E, R>;
}) => ({
  description,
  parameters,
  run: Effect.fnUntraced(function* (input: unknown) {
    const decoded = yield* Schema.decodeUnknownEffect(parameters, {
      onExcessProperty: "error",
      errors: "all",
    })(input).pipe(Effect.mapError(({ message }) => new GitToolError({ message })));

    return yield* selectPage(yield* listLines(decoded), decoded);
  }),
});

const readGit = (
  { directory }: ReviewRepository,
  command: Parameters<typeof runGit>[1],
  options: Parameters<typeof runGit>[2] = {},
) =>
  runGit(directory, command, { ...options, maxOutput: ByteSize.mebibytes(64) }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => new GitToolError({ message: `git ${command[0]} took over 30 seconds` }),
    }),
  );

const readDiff = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  roots: ReadonlyArray<string> | undefined,
  options: ReadonlyArray<string>,
) {
  const { base, head } = repository;
  const paths = yield* requireRoots(Array.appendAll(head.files, base.files), roots);

  return yield* readGit(repository, [
    "diff",
    ...DIFF_OPTIONS,
    ...options,
    base.commit,
    head.commit,
    "--",
    ...paths,
  ]);
});

const requireReadableFile = Effect.fnUntraced(function* (
  { files }: PinnedRevision,
  requestedPath: string,
) {
  const path = String.replace(/^\.\//, "")(requestedPath);
  const file = yield* Effect.fromOption(
    Array.findFirst(files, (file) => file.path === path && file.kind === "file"),
  ).pipe(
    Effect.mapError(() => new GitToolError({ message: `Not a regular tracked file: ${path}` })),
  );
  if (file.isTooLarge) {
    return yield* new GitToolError({ message: `Can't read a file over 2 MiB: ${path}` });
  }

  return file;
});

/** Returns nothing when the roots cover the whole repository, which is also what Git takes it for. */
const requireRoots = Effect.fnUntraced(function* (
  files: ReadonlyArray<TrackedFile>,
  requestedRoots: ReadonlyArray<string> = [],
) {
  const roots = Array.map(requestedRoots, normalizeRoot);
  const unknownRoots = Array.filter(
    roots,
    (root) => root !== "." && !Array.some(files, ({ path }) => isAtOrInside(path, root)),
  );
  if (Array.isReadonlyArrayNonEmpty(unknownRoots)) {
    return yield* new GitToolError({ message: `Unknown root: ${unknownRoots.join(", ")}` });
  }

  return Array.contains(roots, ".") ? [] : roots;
});

const normalizeRoot = String.replace(/^\.\/(?=.)|\/$/g, "");

const isAtOrInside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

const matchesGlobs = ({ include, exclude = [] }: GlobInput) => {
  const included = Array.map(include ?? ["**"], toMatcher);
  const excluded = Array.map(exclude, toMatcher);

  return ({ path }: { readonly path: string }) =>
    Array.some(included, (glob) => glob.match(path)) &&
    !Array.some(excluded, (glob) => glob.match(path));
};

const toMatcher = (pattern: string) =>
  new Minimatch(pattern, { dot: true, matchBase: true, nonegate: true, nocomment: true });

const LINE_BREAK = /[\r\n]/;
const LINE_BREAK_ESCAPE = /(?<!\\)(?:\\\\)*\\[nR]/;

const spansLines =
  ({ literal = false }: Pick<typeof SearchCodeInput.Type, "literal">) =>
  (pattern: string) =>
    LINE_BREAK.test(pattern) || (!literal && LINE_BREAK_ESCAPE.test(pattern));

const parseSearchRows = Effect.fnUntraced(function* (output: string, commit: string) {
  const row = new RegExp(
    `(?:--\\n)?${commit}:([^\\0]*)\\0(\\d+)\\0(?:(\\d+)\\0)?([^\\n]*)\\n`,
    "gy",
  );
  const matches = Array.fromIterable(String.matchAll(row)(output));
  const parsedLength = Number.sumAll(Array.map(matches, ([parsed]) => parsed.length));
  if (parsedLength !== output.length) {
    return yield* new GitToolError({ message: "Couldn't understand the search results" });
  }

  return Array.map(matches, ([, path = "", line = "", column, text = ""]): SearchRow => ({
    path,
    line,
    text,
    isMatch: column !== undefined,
  }));
});

const formatSearchRow = ({ path, line, text, isMatch }: SearchRow) => {
  const separator = isMatch ? ":" : "-";

  return [escapeLineBreaks(path), line, text].join(separator);
};

const escapeLineBreaks = String.replaceAll("\n", "\\n");

/* Schemas */

const ABOUT_PATHS = "Repo-relative paths.";
const ABOUT_REVISIONS =
  "revision is head (the change, default), base (what the change started from) or defaultBranch (the latest default branch, which can include unrelated changes).";
const ABOUT_ROOTS = "roots are literal directories or files, default whole repo.";
const ABOUT_GLOBS = "include/exclude are glob lists (basename or repo-relative, ** allowed).";
const ABOUT_PAGES =
  "1-based offset, max 2000 lines or 50 KiB. Repeat with indicated offset to continue.";

const intBetween = (minimum: number, maximum: number) =>
  Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

const Strings = Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(50));

const pageFields = { offset: intBetween(1, 10_000_000), limit: intBetween(1, 2_000) };
const revisionField = {
  revision: Schema.optionalKey(Schema.Literals(["head", "base", "defaultBranch"])),
};
const rootsField = { roots: Schema.optionalKey(Strings) };
const globFields = { include: Schema.optionalKey(Strings), exclude: Schema.optionalKey(Strings) };

const ReadFileInput = Schema.Struct({ ...revisionField, path: Schema.String, ...pageFields });

const SearchCodeInput = Schema.Struct({
  ...revisionField,
  patterns: Strings,
  literal: Schema.optionalKey(Schema.Boolean),
  ignoreCase: Schema.optionalKey(Schema.Boolean),
  multiline: Schema.optionalKey(Schema.Boolean),
  context: intBetween(0, 30),
  ...rootsField,
  ...globFields,
  ...pageFields,
});

const ListFilesInput = Schema.Struct({
  ...revisionField,
  ...rootsField,
  ...globFields,
  ...pageFields,
});

export const GetDiffInput = Schema.Struct({
  ...rootsField,
  context: intBetween(0, 100),
  filesOnly: Schema.optionalKey(Schema.Boolean),
  ...pageFields,
});

/* Types */

type PageInput = Parameters<typeof selectPage>[1];
type GlobInput = Pick<typeof ListFilesInput.Type, "include" | "exclude">;

interface SearchRow {
  readonly path: string;
  readonly line: string;
  readonly text: string;
  readonly isMatch: boolean;
}

/* Errors */

export class GitToolError extends Schema.TaggedError<GitToolError>()("GitToolError", {
  message: Schema.String,
}) {}

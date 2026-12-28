import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { FileSystem } from "effect/FileSystem";
import * as String from "effect/String";

export type Files = Readonly<Record<string, string | SpecialFile>>;

export const TOO_LARGE_BYTES = 2 * 1024 * 1024 + 1;

export const largeFile = (label: string) => String.padEnd(TOO_LARGE_BYTES - 1, "x")(label) + "\n";

/**
 * The pull request targets `release`, which has moved on since the merge base, and its head is two
 * commits later. The repository's default branch is `trunk`.
 */
export const makeOrigin = Effect.fnUntraced(function* ({
  mergeBase,
  head,
  defaultBranch = mergeBase,
  objectFormat = "sha1",
}: {
  readonly mergeBase: Files;
  readonly head: Files;
  readonly defaultBranch?: Files;
  readonly objectFormat?: "sha1" | "sha256";
}) {
  const fs = yield* FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "origin-" });
  const git = (args: ReadonlyArray<string>, input = "") => runOriginGit(directory, args, input);
  const commitOf = (name: string) => String.trim(git(["rev-parse", name]));

  git(["init", "--quiet", "--bare", "--initial-branch=trunk", `--object-format=${objectFormat}`]);
  git(["config", "uploadpack.allowFilter", "true"]);
  git(
    ["fast-import", "--quiet"],
    [
      toCommit({ branch: "release", mark: 1, files: mergeBase }),
      toCommit({ branch: "feature", mark: 2, parent: 1, files: { "wip.ts": "unfinished\n" } }),
      toCommit({ branch: "feature", mark: 3, parent: 2, files: head }),
      toCommit({ branch: "release", mark: 4, parent: 1, files: { "later.ts": "later\n" } }),
      toCommit({ branch: "trunk", mark: 5, parent: 1, files: defaultBranch }),
    ].join(""),
  );

  return {
    git,
    url: `file://${directory}`,
    revision: { base: "release", mergeBase: commitOf("release~1"), head: commitOf("feature") },
    defaultCommit: commitOf("trunk"),
    goOffline: fs.remove(directory, { recursive: true }),
  };
});

/* Helpers */

const runOriginGit = (directory: string, args: ReadonlyArray<string>, input: string) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], {
    env: {
      PATH: Bun.env.PATH,
      GIT_DIR: directory,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    stdin: Buffer.from(input),
  });
  if (exitCode !== 0) throw new Error(stderr.toString());

  return stdout.toString();
};

const toCommit = ({ branch, mark, parent, files }: Commit) => {
  const parentLine = parent ? `from :${parent}\n` : "";
  const entries = Array.map(Object.entries(files), ([path, file]) => toTreeEntry(path, file));

  return `commit refs/heads/${branch}\nmark :${mark}\ncommitter Test <test@example.com> 0 +0000\n${toData(branch)}${parentLine}deleteall\n${entries.join("")}`;
};

const toTreeEntry = (path: string, file: string | SpecialFile) => {
  if (typeof file === "string") return `M 100644 inline ${quotePath(path)}\n${toData(file)}`;
  if ("submoduleAt" in file) return `M 160000 ${file.submoduleAt} ${quotePath(path)}\n`;

  return `M 120000 inline ${quotePath(path)}\n${toData(file.symlinkTo)}`;
};

const toData = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;

const quotePath = (path: string) =>
  `"${path.replace(/[\p{Cc}\\"]/gu, (character) => `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;

/* Types */

type SpecialFile = { readonly symlinkTo: string } | { readonly submoduleAt: string };

interface Commit {
  readonly branch: string;
  readonly mark: number;
  readonly parent?: number;
  readonly files: Files;
}

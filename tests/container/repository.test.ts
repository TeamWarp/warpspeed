import { describe, expect, test } from "bun:test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { FileSystem } from "effect/FileSystem";
import { runGit } from "../../src/container/git.ts";
import {
  DIFF_OPTIONS,
  type PinnedRevision,
  prepareRepository,
  type ReviewRepository,
} from "../../src/container/repository.ts";
import { largeFile, makeOrigin } from "../support/origin_repository.ts";
import { prepareOffline, withGit } from "../support/review_repository.ts";

const diffOf = ({ directory, base, head }: ReviewRepository, paths: ReadonlyArray<string> = []) =>
  runGit(directory, ["diff", ...DIFF_OPTIONS, base.commit, head.commit, "--", ...paths]);

const search = (
  { directory }: ReviewRepository,
  { commit, attributesFile }: PinnedRevision,
  text: string,
) =>
  runGit(directory, ["grep", "-I", "-F", "--name-only", "-e", text, commit], {
    attributesFile,
  }).pipe(Effect.map((output) => output.replaceAll(`${commit}:`, "")));

const fileAt = ({ files }: PinnedRevision, path: string) =>
  Array.filter(files, (file) => file.path === path);

describe("preparing a repository", () => {
  test.each([
    ["sha1", 40],
    ["sha256", 64],
  ] as const)("pins the merge base, the head and the default branch (%s)", (objectFormat, length) =>
    withGit(function* () {
      const { repository, revision, defaultCommit } = yield* prepareOffline({
        mergeBase: { "app.ts": "before\n" },
        head: { "app.ts": "after\n" },
        defaultBranch: { "AGENTS.md": "rules\n" },
        objectFormat,
      });
      const pathsIn = ({ files }: PinnedRevision) => Array.map(files, ({ path }) => path);

      expect(revision.head).toHaveLength(length);
      expect(repository.base.commit).toBe(revision.mergeBase);
      expect(repository.head.commit).toBe(revision.head);
      expect(repository.defaultBranch.commit).toBe(defaultCommit);
      expect(pathsIn(repository.base)).toEqual(["app.ts"]);
      expect(pathsIn(repository.head)).toEqual(["app.ts"]);
      expect(pathsIn(repository.defaultBranch)).toEqual(["AGENTS.md"]);
    })(),
  );

  test(
    "works when nothing has changed",
    withGit(function* () {
      const { url, revision } = yield* makeOrigin({
        mergeBase: { "app.ts": "same\n" },
        head: { "app.ts": "same\n" },
      });
      const head = revision.mergeBase;
      const repository = yield* prepareRepository(url, { mergeBase: head, head });

      expect(repository.base.commit).toBe(repository.head.commit);
      expect(yield* diffOf(repository)).toBe("");
    }),
  );

  test(
    "keeps the diff exactly as the full repository has it",
    withGit(function* () {
      const { repository, originalDiff } = yield* prepareOffline({
        mergeBase: {
          "app.ts": "before\n",
          "deleted.ts": "gone\n",
          "old name.ts": "one\ntwo\nthree\nfour\n",
          "video.txt": largeFile("before"),
          "moved/before.txt": largeFile("moved"),
        },
        head: {
          "app.ts": "after\n",
          "new näme.ts": "one\ntwo\nthree\nfive\n",
          "video.txt": largeFile("after"),
          "moved/after.txt": largeFile("moved"),
        },
      });

      expect(yield* diffOf(repository)).toBe(originalDiff);
      expect(yield* diffOf(repository, ["moved/after.txt"])).toContain("+moved");
    }),
  );

  test(
    "lists the kinds of files",
    withGit(function* () {
      const submoduleAt = "1234567890123456789012345678901234567890";
      const { repository } = yield* prepareOffline({
        mergeBase: {},
        head: {
          "app.ts": "code\n",
          "link.ts": { symlinkTo: "/etc/passwd" },
          vendored: { submoduleAt },
        },
      });

      expect(repository.base.files).toEqual([]);
      expect(repository.head.files).toMatchObject([
        { path: "app.ts", kind: "file", isTooLarge: false },
        { path: "link.ts", kind: "symlink", isTooLarge: false },
        { path: "vendored", kind: "submodule", isTooLarge: false, objectId: submoduleAt },
      ]);
    }),
  );

  test(
    "fails when a commit doesn't exist",
    withGit(function* () {
      const { url, revision } = yield* makeOrigin({ mergeBase: {}, head: {} });
      const missingCommit = "1234567890123456789012345678901234567890";
      const error = yield* Effect.flip(
        prepareRepository(url, { ...revision, head: missingCommit }),
      );

      expect(error.message).toBe("git fetch failed: not our ref");
    }),
  );

  test.each([
    ["a branch", { head: "feature" }],
    ["nothing", { mergeBase: "" }],
  ])("refuses %s in place of a commit", (_, changes) =>
    withGit(function* () {
      const { url, revision } = yield* makeOrigin({ mergeBase: {}, head: {} });
      const error = yield* Effect.flip(prepareRepository(url, { ...revision, ...changes }));

      expect(error._tag).toBe("WrongCommit");
    })(),
  );

  test(
    "doesn't run a command hidden in a commit",
    withGit(function* () {
      const fs = yield* FileSystem;
      const { url, revision } = yield* makeOrigin({ mergeBase: {}, head: {} });
      const proof = `${yield* fs.makeTempDirectoryScoped()}/proof`;
      const head = `--upload-pack=touch ${proof};`;
      yield* Effect.flip(prepareRepository(url, { ...revision, head }));

      expect(yield* fs.exists(proof)).toBe(false);
    }),
  );
});

describe("large files", () => {
  test(
    "are only downloaded when the pull request changes them",
    withGit(function* () {
      const { repository } = yield* prepareOffline({
        mergeBase: { "logo.svg": largeFile("logo"), "data.csv": largeFile("before") },
        head: { "logo.svg": largeFile("logo"), "data.csv": largeFile("after") },
      });
      const { directory, head } = repository;
      const readFromHead = (path: string) =>
        runGit(directory, ["cat-file", "blob", `HEAD:${path}`]);
      const [logo] = fileAt(head, "logo.svg");
      const [data] = fileAt(head, "data.csv");

      expect(logo).toMatchObject({ isTooLarge: true });
      expect(data).toMatchObject({ isTooLarge: false });
      expect((yield* Effect.flip(readFromHead("logo.svg")))._tag).toBe("GitError");
      expect(yield* runGit(directory, ["cat-file", "blob", data?.objectId ?? ""])).toBe(
        largeFile("after"),
      );
    }),
  );

  test(
    "don't get in the way of a search, whatever their name",
    withGit(function* () {
      const logo = largeFile("needle");
      const oddFiles = {
        "[MS-MDE2]-251121.pdf": logo,
        "back\\slash*.png": logo,
        "tab\there.png": logo,
        "new\nline.png": logo,
        'quote".png': logo,
        "control\u0001\u007f.png": logo,
        "ünï 👀 {a,b}?.png": logo,
        "!important #1.png": logo,
        " spaces .png": logo,
      };
      const { repository } = yield* prepareOffline({
        mergeBase: oddFiles,
        head: { ...oddFiles, "M.pdf": "needle\n", "app.ts": "needle\n" },
      });

      expect(Array.filter(repository.head.files, ({ isTooLarge }) => isTooLarge)).toHaveLength(9);
      expect(yield* search(repository, repository.head, "needle")).toBe("M.pdf\napp.ts\n");
    }),
  );

  test(
    "make a search fail without the attributes, instead of being skipped",
    withGit(function* () {
      const files = { "logo.svg": largeFile("logo"), "app.ts": "needle\n" };
      const { repository } = yield* prepareOffline({ mergeBase: files, head: files });
      const error = yield* Effect.flip(
        search(repository, { ...repository.head, attributesFile: "/dev/null" }, "needle"),
      );

      expect(error.message).toBe("git grep failed: unable to read");
    }),
  );

  test(
    "on the default branch don't hide the same path in the pull request",
    withGit(function* () {
      const { repository, originalDiff } = yield* prepareOffline({
        mergeBase: { "schema.sql": "old needle\n" },
        head: { "schema.sql": "new needle\n" },
        defaultBranch: { "schema.sql": largeFile("generated") },
      });

      expect(fileAt(repository.defaultBranch, "schema.sql")).toMatchObject([{ isTooLarge: true }]);
      expect(yield* search(repository, repository.head, "needle")).toBe("schema.sql\n");
      expect(yield* search(repository, repository.base, "needle")).toBe("schema.sql\n");
      expect(yield* diffOf(repository)).toBe(originalDiff);
      expect(originalDiff).toContain("+new needle");
    }),
  );
});

test(
  "a pull request can't hide its changes with .gitattributes",
  withGit(function* () {
    const { repository } = yield* prepareOffline({
      mergeBase: { "app.ts": "safe\n" },
      head: { ".gitattributes": "*.ts binary -diff\n", "app.ts": "needle\n" },
    });

    expect(yield* diffOf(repository)).toContain("+needle");
    expect(yield* search(repository, repository.head, "needle")).toBe("app.ts\n");
  }),
);

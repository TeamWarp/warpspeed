import { describe, expect, test } from "bun:test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as String from "effect/String";
import { makeGitTools } from "../../src/container/tools/git.ts";
import { type Files, largeFile } from "../support/origin_repository.ts";
import { prepareOffline, withGit } from "../support/review_repository.ts";

type ToolName = keyof ReturnType<typeof makeGitTools>;

const openTools = Effect.fnUntraced(function* (files: {
  readonly mergeBase?: Files;
  readonly head: Files;
  readonly defaultBranch?: Files;
}) {
  const { repository, originalDiff } = yield* prepareOffline({ mergeBase: {}, ...files });
  const gitTools = makeGitTools(repository);
  const use = (name: ToolName, input: unknown) =>
    Effect.map(gitTools[name].run(input), ({ text }) => text);
  const failToUse = (name: ToolName, input: unknown) =>
    Effect.map(Effect.flip(gitTools[name].run(input)), ({ message }) => message);

  return { gitTools, use, failToUse, originalDiff };
});

describe("readFile", () => {
  test(
    "numbers the lines of the head, or the base",
    withGit(function* () {
      const { use } = yield* openTools({
        mergeBase: { "src/app.ts": "old\n" },
        head: { "src/app.ts": "new\nlines\n" },
      });

      expect(yield* use("readFile", { path: "src/app.ts" })).toBe("1:new\n2:lines\n3:");
      expect(yield* use("readFile", { path: "./src/app.ts", revision: "head" })).toBe(
        "1:new\n2:lines\n3:",
      );
      expect(yield* use("readFile", { path: "src/app.ts", revision: "base" })).toBe("1:old\n2:");
    }),
  );

  test(
    "keeps the original line numbers on later pages",
    withGit(function* () {
      const { use } = yield* openTools({ head: { "app.ts": "a\nb\nc\nd" } });

      expect(yield* use("readFile", { path: "app.ts", offset: 2, limit: 2 })).toBe(
        "2:b\n3:c\n\n[Continue with offset=4; 4 lines total.]",
      );
    }),
  );

  test(
    "reads empty files and odd names",
    withGit(function* () {
      const { use } = yield* openTools({
        head: { "empty.ts": "", "new\nline [1]*.ts": "odd", ".env.example": "hidden" },
      });

      expect(yield* use("readFile", { path: "empty.ts" })).toBe("1:");
      expect(yield* use("readFile", { path: "new\nline [1]*.ts" })).toBe("1:odd");
      expect(yield* use("readFile", { path: ".env.example" })).toBe("1:hidden");
    }),
  );

  test(
    "refuses anything but a regular tracked file",
    withGit(function* () {
      const { failToUse } = yield* openTools({
        mergeBase: { "deleted.ts": "gone\n" },
        head: {
          "src/app.ts": "code\n",
          "link.ts": { symlinkTo: "/etc/passwd" },
          vendored: { submoduleAt: "1234567890123456789012345678901234567890" },
        },
      });
      const cases = [
        ["a missing file", "missing.ts"],
        ["a folder", "src"],
        ["an absolute path", "/etc/passwd"],
        ["a path outside the repository", "../../etc/passwd"],
        ["a path that leaves and comes back", "src/../src/app.ts"],
        ["a symlink", "link.ts"],
        ["a submodule", "vendored"],
        ["a file that's only on the base", "deleted.ts"],
        ["an option", "--help"],
      ] as const;

      for (const [label, path] of cases) {
        const message = yield* failToUse("readFile", { path });
        expect({ [label]: message }).toEqual({
          [label]: `Not a regular tracked file: ${path}`,
        });
      }
    }),
  );

  test(
    "says why it can't read binary and very large files",
    withGit(function* () {
      const logo = { "logo.svg": largeFile("logo") };
      const { failToUse } = yield* openTools({
        mergeBase: logo,
        head: { ...logo, "icon.png": "PNG\0" },
      });

      expect(yield* failToUse("readFile", { path: "logo.svg" })).toBe(
        "Can't read a file over 2 MiB: logo.svg",
      );
      expect(yield* failToUse("readFile", { path: "icon.png" })).toBe(
        "Can't read a binary file: icon.png",
      );
    }),
  );
});

describe("listFiles", () => {
  const head = {
    ".github/ci.yml": "",
    "README.md": "",
    "docs/README.md": "",
    "src/a.test.ts": "",
    "src/a.ts": "",
    "src/deep/b.ts": "",
    "src2/c.ts": "",
  };

  test(
    "lists what the roots and patterns select",
    withGit(function* () {
      const { use } = yield* openTools({ head });
      const cases = [
        ["everything", {}, Object.keys(head)],
        ["the whole repository", { roots: ["."] }, Object.keys(head)],
        [
          "a folder, but not its neighbor",
          { roots: ["src"] },
          ["src/a.test.ts", "src/a.ts", "src/deep/b.ts"],
        ],
        [
          "folders written differently",
          { roots: ["./docs/", "src2"] },
          ["docs/README.md", "src2/c.ts"],
        ],
        ["a single file", { roots: ["src/a.ts"] }, ["src/a.ts"]],
        ["names in any folder", { include: ["README.md"] }, ["README.md", "docs/README.md"]],
        ["hidden files", { include: ["**/*.yml"] }, [".github/ci.yml"]],
        ["paths", { include: ["src/*.ts"] }, ["src/a.test.ts", "src/a.ts"]],
        [
          "one of several patterns",
          { include: ["*.md", "*.yml"], roots: [".github", "docs"] },
          [".github/ci.yml", "docs/README.md"],
        ],
        [
          "extended patterns",
          { include: ["src/*.@(ts|js)"], exclude: ["*.test.ts"] },
          ["src/a.ts"],
        ],
        ["all but a folder", { exclude: ["src/**", "*.md"] }, [".github/ci.yml", "src2/c.ts"]],
        ["nothing", { include: ["!README.md"] }, ["(no results)"]],
      ] as const;

      for (const [label, input, expected] of cases) {
        const paths = (yield* use("listFiles", input)).split("\n");
        expect({ [label]: paths }).toEqual({ [label]: [...expected] });
      }
    }),
  );

  test(
    "lists the base, and keeps odd names on one line",
    withGit(function* () {
      const { use } = yield* openTools({ mergeBase: { "old\nname.ts": "" }, head });

      expect(yield* use("listFiles", { revision: "base" })).toBe("old\\nname.ts");
    }),
  );
});

describe("searchCode", () => {
  const head = {
    ".hidden/config.ts": "const needle = 1;\n",
    "src/app.ts": "one\nneedle(a.b)\nthree\nfour\nneedle(axb)\n",
    "src/other.ts": "Needle\n",
    "test/app.ts": "needle\n",
  };

  test(
    "finds what the patterns and scope select",
    withGit(function* () {
      const { use } = yield* openTools({ head });
      const cases = [
        [
          "any of the patterns",
          { patterns: ["^three$", "^four$"] },
          ["src/app.ts:3:three", "src/app.ts:4:four"],
        ],
        [
          "a regular expression",
          { patterns: ["needle\\(a.b\\)"] },
          ["src/app.ts:2:needle(a.b)", "src/app.ts:5:needle(axb)"],
        ],
        ["literal text", { patterns: ["(a.b)"], literal: true }, ["src/app.ts:2:needle(a.b)"]],
        [
          "whatever the case",
          { patterns: ["NEEDLE$"], ignoreCase: true },
          ["src/other.ts:1:Needle", "test/app.ts:1:needle"],
        ],
        ["a pattern like an option", { patterns: ["--help"] }, ["(no results)"]],
        [
          "a lookahead",
          { patterns: ["needle(?!\\()"], exclude: ["test/**"] },
          [".hidden/config.ts:1:const needle = 1;"],
        ],
        ["within a root", { patterns: ["needle"], roots: ["test"] }, ["test/app.ts:1:needle"]],
        [
          "within matching files",
          { patterns: ["needle"], include: ["app.ts"], exclude: ["src/**"] },
          ["test/app.ts:1:needle"],
        ],
        [
          "with the lines around it",
          { patterns: ["needle"], roots: ["src"], context: 1 },
          [
            "src/app.ts-1-one",
            "src/app.ts:2:needle(a.b)",
            "src/app.ts-3-three",
            "src/app.ts-4-four",
            "src/app.ts:5:needle(axb)",
          ],
        ],
      ] as const;

      for (const [label, input, expected] of cases) {
        const rows = (yield* use("searchCode", input)).split("\n");
        expect({ [label]: rows }).toEqual({ [label]: [...expected] });
      }
    }),
  );

  test(
    "only searches a very large file when the pull request changes it",
    withGit(function* () {
      const { use } = yield* openTools({
        mergeBase: { "[same].csv": largeFile("needle\nsame") },
        head: {
          "[same].csv": largeFile("needle\nsame"),
          "added.csv": largeFile("needle\nadded"),
          "app.ts": "needle\n",
        },
      });

      expect(yield* use("searchCode", { patterns: ["needle"] })).toBe(
        "added.csv:1:needle\napp.ts:1:needle",
      );
    }),
  );

  test(
    "ignores case in every language",
    withGit(function* () {
      const { use } = yield* openTools({ head: { "menu.ts": "CAFÉ\n" } });

      expect(yield* use("searchCode", { patterns: ["café"], ignoreCase: true })).toBe(
        "menu.ts:1:CAFÉ",
      );
    }),
  );

  test(
    "understands odd names and lines",
    withGit(function* () {
      const { use } = yield* openTools({
        head: {
          "a:1:b-2-c.ts": "needle:9:x\nnext-3-line\n",
          "new\nline\t[1].ts": "needle\n",
          "windows.ts": "needle\r\nnext\u2028line\r\n",
          "zero.ts": `${String.repeat("x", 9_000)}\nneedle\0end\n`,
        },
      });

      expect(yield* use("searchCode", { patterns: ["needle|next"], context: 1 })).toBe(
        [
          "a:1:b-2-c.ts:1:needle:9:x",
          "a:1:b-2-c.ts:2:next-3-line",
          "new\\nline\t[1].ts:1:needle",
          "windows.ts:1:needle\r",
          "windows.ts:2:next\u2028line\r",
          `zero.ts-1-${String.repeat("x", 9_000)}`,
          "zero.ts:2:needle\\0end",
        ].join("\n"),
      );
    }),
  );

  test(
    "refuses to search across lines, instead of finding nothing",
    withGit(function* () {
      const { failToUse } = yield* openTools({ head });
      const cases = [
        ["the multiline option", { patterns: ["needle"], multiline: true }],
        ["a line break", { patterns: ["one\nneedle"], literal: true }],
        ["an escaped line break", { patterns: ["fine", "one\\nneedle"] }],
        ["an escaped line break after a backslash", { patterns: ["\\\\\\n"] }],
        ["any kind of line break", { patterns: ["one\\Rneedle"] }],
      ] as const;

      for (const [label, input] of cases) {
        const message = yield* failToUse("searchCode", input);
        expect({ [label]: message }).toEqual({
          [label]: "Unsupported: multiline search. Use single-line patterns and context.",
        });
      }
    }),
  );

  test(
    "can look for a backslash followed by an n",
    withGit(function* () {
      const { use } = yield* openTools({ head: { "app.ts": "C:\\new\n" } });

      expect(yield* use("searchCode", { patterns: ["C:\\\\new"] })).toBe("app.ts:1:C:\\new");
      expect(yield* use("searchCode", { patterns: ["C:\\new"], literal: true })).toBe(
        "app.ts:1:C:\\new",
      );
    }),
  );

  test(
    "says what's wrong with a pattern without repeating it",
    withGit(function* () {
      const { failToUse } = yield* openTools({ head });

      expect(yield* failToUse("searchCode", { patterns: ["it's': secret("] })).toBe(
        "git grep failed: missing closing parenthesis",
      );
    }),
  );
});

describe("getDiff", () => {
  const files = {
    mergeBase: { "app.ts": "1\n2\n3\n4\n5\n6\n", "deleted/old.ts": "gone\n" },
    head: { "app.ts": "1\n2\n3\n4\n5\nsix\n", "added.ts": "new\n" },
  };

  test(
    "shows the whole change as the original repository does",
    withGit(function* () {
      const { use, originalDiff } = yield* openTools(files);

      expect(`${yield* use("getDiff", {})}\n`).toBe(originalDiff);
    }),
  );

  test(
    "can be narrowed to paths on either side",
    withGit(function* () {
      const { use } = yield* openTools(files);
      const diff = yield* use("getDiff", { roots: ["deleted", "added.ts"] });

      expect(diff).toContain("-gone");
      expect(diff).toContain("+new");
      expect(diff).not.toContain("+six");
    }),
  );

  test(
    "shows as many lines around a change as asked",
    withGit(function* () {
      const { use } = yield* openTools(files);
      const hunkWith = (context?: number) =>
        Effect.map(
          use("getDiff", { roots: ["app.ts"], ...(context !== undefined && { context }) }),
          (diff) => diff.slice(diff.indexOf("\n@@") + 1).split("\n"),
        );

      expect(yield* hunkWith()).toEqual(["@@ -3,4 +3,4 @@", " 3", " 4", " 5", "-6", "+six"]);
      expect(yield* hunkWith(0)).toEqual(["@@ -6 +6 @@", "-6", "+six"]);
      expect(yield* hunkWith(100)).toHaveLength(8);
    }),
  );

  test(
    "can list only the changed files, with their lines added and deleted",
    withGit(function* () {
      const { use } = yield* openTools({
        mergeBase: {
          "app.ts": "1\n2\n3\n",
          "deleted/old.ts": "gone\n",
          "from/data.csv": largeFile("moved"),
          "same.ts": "same\n",
        },
        head: {
          "app.ts": "1\ntwo\n3\n4\n",
          "logo.png": "\0",
          "new\nline ünï.ts": "new\n",
          "same.ts": "same\n",
          "to/data.csv": largeFile("moved"),
        },
      });
      const listFiles = (input: object = {}) => use("getDiff", { filesOnly: true, ...input });

      expect((yield* listFiles()).split("\n")).toEqual([
        "2\t1\tapp.ts",
        "0\t1\tdeleted/old.ts",
        "0\t1\tfrom/data.csv",
        "-\t-\tlogo.png",
        "1\t0\tnew\\nline ünï.ts",
        "1\t0\tto/data.csv",
      ]);
      expect(yield* listFiles({ roots: ["deleted", "app.ts"], context: 5 })).toBe(
        "2\t1\tapp.ts\n0\t1\tdeleted/old.ts",
      );
      expect(yield* listFiles({ offset: 2, limit: 1 })).toBe(
        "0\t1\tdeleted/old.ts\n\n[Continue with offset=3; 6 lines total.]",
      );
    }),
  );

  test(
    "says when nothing changed",
    withGit(function* () {
      const { use } = yield* openTools({
        mergeBase: { "app.ts": "same\n" },
        head: { "app.ts": "same\n" },
      });

      expect(yield* use("getDiff", { roots: ["app.ts"] })).toBe("(no results)");
      expect(yield* use("getDiff", { filesOnly: true })).toBe("(no results)");
    }),
  );
});

test(
  "the default branch can be read as it is now, but isn't part of the diff",
  withGit(function* () {
    const { use, originalDiff } = yield* openTools({
      mergeBase: { "app.ts": "old\n" },
      head: { "app.ts": "new\n" },
      defaultBranch: { "app.ts": "moved on\n", "docs/rules.md": "moved rules\n" },
    });
    const revision = "defaultBranch";

    expect(yield* use("readFile", { path: "docs/rules.md", revision })).toBe("1:moved rules\n2:");
    expect(yield* use("listFiles", { revision })).toBe("app.ts\ndocs/rules.md");
    expect(yield* use("searchCode", { patterns: ["moved"], revision })).toBe(
      "app.ts:1:moved on\ndocs/rules.md:1:moved rules",
    );
    expect(`${yield* use("getDiff", {})}\n`).toBe(originalDiff);
  }),
);

describe("every tool", () => {
  test(
    "refuses roots that don't exist",
    withGit(function* () {
      const { failToUse } = yield* openTools({ head: { "src/app.ts": "code\n" } });
      const roots = ["src", "sr", "/etc", "../..", "src/*", ":(top)src", "", "/"];
      const cases = [
        ["listFiles", {}],
        ["searchCode", { patterns: ["code"] }],
        ["getDiff", {}],
      ] as const;

      for (const [name, input] of cases) {
        const message = yield* failToUse(name, { ...input, roots });
        expect({ [name]: message }).toEqual({
          [name]: "Unknown root: sr, /etc, ../.., src/*, :(top)src, , ",
        });
      }
    }),
  );

  test(
    "refuses input that doesn't fit its parameters",
    withGit(function* () {
      const { gitTools } = yield* openTools({ head: { "app.ts": "code\n" } });
      const cases = [
        ["an unknown revision", "readFile", { path: "app.ts", revision: "HEAD~1" }],
        ["an unknown option", "listFiles", { rootz: ["src"] }],
        ["no patterns", "searchCode", { patterns: [] }],
        ["too many patterns", "searchCode", { patterns: Array.makeBy(51, () => "a") }],
        ["too much context", "searchCode", { patterns: ["a"], context: 31 }],
        ["too much context", "getDiff", { context: 101 }],
        ["negative context", "getDiff", { context: -1 }],
        ["offset 0", "getDiff", { offset: 0 }],
        ["too many lines", "listFiles", { limit: 2_001 }],
        ["half a line", "listFiles", { limit: 1.5 }],
        ["nothing", "readFile", undefined],
      ] as const;

      for (const [label, name, input] of cases) {
        const error = yield* Effect.flip(gitTools[name].run(input));
        expect({ [label]: error._tag }).toEqual({ [label]: "GitToolError" });
      }
    }),
  );

  test(
    "can be used at the same time",
    withGit(function* () {
      const { use } = yield* openTools({
        mergeBase: { "app.ts": "old needle\n" },
        head: { "app.ts": "new needle\n" },
      });
      const searches = Array.makeBy(20, (index) =>
        use("searchCode", { patterns: ["needle"], revision: index % 2 ? "base" : "head" }),
      );

      expect(yield* Effect.all(searches, { concurrency: "unbounded" })).toEqual(
        Array.makeBy(20, (index) => `app.ts:1:${index % 2 ? "old" : "new"} needle`),
      );
    }),
  );
});

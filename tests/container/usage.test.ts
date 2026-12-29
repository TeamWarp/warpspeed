import { expect, test } from "bun:test";
import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxToolCall,
  type ToolCall,
} from "@earendil-works/pi-ai";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { openReviewSession } from "../../src/container/session.ts";
import { makeReviewTools } from "../../src/container/tools/index.ts";
import { measureUsage } from "../../src/container/usage.ts";
import { callTools, makeFakeModel, report, submit } from "../support/fake_model.ts";
import { prepareOffline, withGit } from "../support/review_repository.ts";

const usageAfter = Effect.fnUntraced(function* (turns: ReadonlyArray<AssistantMessage>) {
  const { repository } = yield* prepareOffline({
    mergeBase: { "from.ts": "moved\n", "same.ts": "same\n", "src/app.ts": "old\n" },
    head: { "to.ts": "moved\n", "same.ts": "same\n", "src/app.ts": "new\n", "src/new.ts": "new\n" },
    defaultBranch: { "elsewhere.ts": "unrelated\n" },
  });

  const { tools } = yield* makeReviewTools(repository);
  const session = yield* openReviewSession({ systemPrompt: "Review.", tools }).pipe(
    Effect.provide(makeFakeModel(turns).layer),
  );
  session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1 } });
  yield* Effect.promise(() => session.prompt("Review this."));

  return measureUsage(session, repository, 0);
});

const getDiff = (input: object = {}) => fauxToolCall("getDiff", { ...input });

test.each<[string, number, ReadonlyArray<ToolCall>]>([
  ["the whole diff at once", 4, [getDiff()]],
  [
    "every page, in any order",
    4,
    [getDiff({ offset: 15 }), getDiff({ limit: 8 }), getDiff({ offset: 9, limit: 6 })],
  ],
  [
    "overlapping pages, with numbers written as text",
    4,
    [getDiff({ limit: "12" }), getDiff({ offset: "5", limit: 100 })],
  ],
  ["only the first page", 0, [getDiff({ limit: 8 })]],
  ["only the last page", 0, [getDiff({ offset: 9 })]],
  ["all but one line", 0, [getDiff({ limit: 8 }), getDiff({ offset: 10 })]],
  ["pages of two different diffs", 0, [getDiff({ limit: 8 }), getDiff({ offset: 9, context: 10 })]],
  ["one file", 1, [getDiff({ roots: ["src/app.ts"] })]],
  ["one side of a move", 1, [getDiff({ roots: ["to.ts"] })]],
  ["a folder and a file, twice", 3, Array.replicate(getDiff({ roots: ["./src/", "to.ts"] }), 2)],
  ["the whole repository by name", 4, [getDiff({ roots: ["."] })]],
  ["only the list of changed files", 0, [getDiff({ filesOnly: true })]],
  ["a call that failed", 0, [getDiff({ roots: ["src", "missing.ts"] })]],
  ["the files themselves", 0, [fauxToolCall("readFile", { path: "src/app.ts" })]],
])("after reading %s, %d of the 4 changed files count as read", (_, changedFilesRead, calls) =>
  withGit(function* () {
    const uniqueCalls = Array.map(calls, (call, index) => ({ ...call, id: `call-${index}` }));
    const usage = yield* usageAfter([
      callTools(...uniqueCalls),
      callTools(submit({ ...report, findings: [] })),
    ]);

    expect(usage).toMatchObject({
      turns: 2,
      gitCalls: calls.length,
      submissions: 1,
      changedFiles: 4,
      changedFilesRead,
    });
  })(),
);

test(
  "an answer that broke off still counts, because we paid for it",
  withGit(function* () {
    const brokenOff = fauxAssistantMessage("half an ans", {
      stopReason: "error",
      errorMessage: "Connection closed.",
    });
    const once = yield* usageAfter([callTools(submit({ ...report, findings: [] }))]);
    const twice = yield* usageAfter([brokenOff, callTools(submit({ ...report, findings: [] }))]);

    expect(once.turns).toBe(1);
    expect(twice.turns).toBe(2);
    expect(twice.outputTokens).toBeGreaterThan(once.outputTokens);
  }),
);

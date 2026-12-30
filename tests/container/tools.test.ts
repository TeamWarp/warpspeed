import { describe, expect, test } from "bun:test";
import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxToolCall,
  type ToolCall,
} from "@earendil-works/pi-ai";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import { openReviewSession } from "../../src/container/session.ts";
import type { ReviewRepository } from "../../src/container/repository.ts";
import { makeReviewTools } from "../../src/container/tools/index.ts";
import type { Finding, SubmittedReviewReport } from "../../src/workflow/report.ts";
import { callTools, finding, makeFakeModel, report, submit } from "../support/fake_model.ts";
import { prepareOffline, withGit } from "../support/review_repository.ts";

const openSession = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  turns: ReadonlyArray<AssistantMessage>,
) {
  const model = makeFakeModel(turns);
  const { tools, submission } = yield* makeReviewTools(repository);
  const session = yield* openReviewSession({ systemPrompt: "Review.", tools }).pipe(
    Effect.provide(model.layer),
  );

  return { session, tools, submission, requests: model.requests };
});

const review = Effect.fnUntraced(function* (turns: ReadonlyArray<AssistantMessage>) {
  const { repository } = yield* prepareOffline({
    mergeBase: { "app.ts": "old\n" },
    head: { "app.ts": "new\n", "docs/guide.md": "read me\n" },
  });
  const { session, submission, requests } = yield* openSession(repository, [
    ...turns,
    fauxAssistantMessage("Asked again after the review ended."),
  ]);
  yield* Effect.promise(() => session.prompt("Review this."));

  const results = Array.flatMap(session.messages, (message) =>
    message.role === "toolResult"
      ? [
          {
            tool: message.toolName,
            text: Array.map(message.content, (content) =>
              content.type === "text" ? content.text : "",
            ).join(""),
            details: message.details,
            isError: message.isError,
          },
        ]
      : [],
  );

  return { results, submitted: yield* Ref.get(submission), modelCalls: requests.length };
});

const submittedReport = (submitted: Effect.Success<ReturnType<typeof review>>["submitted"]) =>
  Option.getOrUndefined(Option.map(submitted, ({ report }) => report));

test(
  "Pi can use all four Git tools at once, and submitting ends the review",
  withGit(function* () {
    const submission = submit();
    const { results, submitted, modelCalls } = yield* review([
      callTools(
        fauxToolCall("readFile", { path: "app.ts" }),
        fauxToolCall("searchCode", { patterns: ["read"] }),
        fauxToolCall("listFiles", { limit: 1 }),
        fauxToolCall("getDiff", { filesOnly: true }),
      ),
      callTools(submission),
    ]);

    expect(results).toMatchObject([
      { tool: "readFile", text: "1:new\n2:", details: { nextOffset: null }, isError: false },
      { tool: "searchCode", text: "docs/guide.md:1:read me", isError: false },
      {
        tool: "listFiles",
        text: "app.ts\n\n[Continue with offset=2; 2 lines total.]",
        details: { nextOffset: 2 },
        isError: false,
      },
      { tool: "getDiff", text: "1\t1\tapp.ts\n1\t0\tdocs/guide.md", isError: false },
      { tool: "submitReview", isError: false },
    ]);
    expect(submitted).toEqual(Option.some({ toolCallId: submission.id, report }));
    expect(modelCalls).toBe(2);
  }),
);

test(
  "Pi can recover from a failed tool call, and has no limit on how many it makes",
  withGit(function* () {
    const readFile = fauxToolCall("readFile", { path: "app.ts" });
    const { results, submitted } = yield* review([
      callTools(
        fauxToolCall("readFile", { path: "missing.ts" }),
        fauxToolCall("searchCode", { patterns: ["("] }),
        fauxToolCall("listFiles", { offset: 5 }),
      ),
      ...Array.makeBy(4, (turn) =>
        callTools(...Array.makeBy(15, (call) => ({ ...readFile, id: `${turn}-${call}` }))),
      ),
      callTools(submit()),
    ]);

    expect(Array.take(results, 3)).toMatchObject([
      { text: "Not a regular tracked file: missing.ts", isError: true },
      { text: "git grep failed: missing closing parenthesis", isError: true },
      { text: "offset beyond end (2 lines)", isError: true },
    ]);
    expect(Array.filter(results, ({ text }) => text === "1:new\n2:")).toHaveLength(60);
    expect(submittedReport(submitted)).toEqual(report);
  }),
);

test(
  "stopping the session stops a tool that's still running",
  withGit(function* () {
    const { repository } = yield* prepareOffline({ mergeBase: {}, head: { "app.ts": "new\n" } });
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const stalledGit = ChildProcessSpawner.make(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      ),
    );
    const { session, requests } = yield* openSession(repository, [
      callTools(fauxToolCall("readFile", { path: "app.ts" })),
      callTools(submit()),
    ]).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stalledGit));

    const finished = session.prompt("Review this.");
    yield* Deferred.await(started);
    yield* Effect.promise(() => session.abort());
    yield* Effect.promise(() => finished);

    expect(yield* Deferred.isDone(stopped)).toBe(true);
    expect(requests).toHaveLength(1);
  }),
);

describe("submitReview", () => {
  const withNotes = (note: string) => ({ ...report, checked: Array.replicate(note, 40) });

  test.each<[string, ReadonlyArray<ToolCall>, string]>([
    [
      "a report that only fits once Pi converts it",
      [submit({ ...report, findings: [{ ...finding, line: "2" }] })],
      `Expected number\n  at ["findings"][0]["line"]`,
    ],
    [
      "a finding with a blank title",
      [submit({ ...report, findings: [{ ...finding, title: " " }] })],
      `Give the finding a short title on one line\n  at ["findings"][0]["title"]`,
    ],
    [
      "a report that's too large overall",
      [submit(withNotes("x".repeat(1_900)))],
      "Keep the whole report within 65536 bytes of JSON",
    ],
    [
      "a second report in the same turn",
      [submit({ ...report, verdict: "no_concerns" }), submit()],
      "Not submitted: call submitReview once, on its own, in a turn without other tool calls.",
    ],
    [
      "a report next to another tool call",
      [submit(), fauxToolCall("readFile", { path: "app.ts" })],
      "Not submitted: call submitReview once, on its own, in a turn without other tool calls.",
    ],
  ])("refuses %s, and lets Pi try again", (_, calls, message) =>
    withGit(function* () {
      const refused = yield* review([callTools(...calls), fauxAssistantMessage("I'm done.")]);
      expect(refused.submitted).toEqual(Option.none());

      const correction = submit();
      const { results, submitted, modelCalls } = yield* review([
        callTools(...calls),
        callTools(correction),
      ]);
      const submissions = Array.filter(results, ({ tool }) => tool === "submitReview");
      const others = Array.filter(results, ({ tool }) => tool !== "submitReview");

      expect(submissions).toMatchObject([
        ...Array.map(
          Array.filter(calls, ({ name }) => name === "submitReview"),
          () => ({ text: message, isError: true }),
        ),
        { isError: false },
      ]);
      expect(Array.filter(others, ({ isError }) => isError)).toEqual([]);
      expect(submitted).toEqual(Option.some({ toolCallId: correction.id, report }));
      expect(modelCalls).toBe(2);
    })(),
  );

  const reviewFindings = Effect.fnUntraced(function* (findings: ReadonlyArray<Partial<Finding>>) {
    const { repository } = yield* prepareOffline({
      mergeBase: { "app.ts": "a\nremoved()\nb\n", "gone.ts": "gone()\n" },
      head: {
        "app.ts": "a\r\n  charge(amount);\r\n\r\nb\n",
        "logo.png": "\0\0",
        "link.ts": { symlinkTo: "app.ts" },
      },
    });
    const input = { ...report, findings: findings.map((changes) => ({ ...finding, ...changes })) };
    const { session, submission } = yield* openSession(repository, [
      callTools(submit(input)),
      fauxAssistantMessage("I'm done."),
    ]);
    yield* Effect.promise(() => session.prompt("Review this."));
    const [answer] = Array.flatMap(session.messages, (message) =>
      message.role === "toolResult" ? message.content : [],
    );

    return {
      isSubmitted: Option.isSome(yield* Ref.get(submission)),
      text: answer?.type === "text" ? answer.text : "",
    };
  });

  test.each<[string, Partial<Finding>]>([
    ["the whole line", { line: 2, code: "  charge(amount);" }],
    ["the line without its indentation", { line: 2, code: "charge(amount);\n" }],
    ["part of the line", { line: 2, code: "charge" }],
    ["a line that was deleted", { revision: "base", line: 2, code: "removed()" }],
    ["a file that was deleted", { revision: "base", path: "gone.ts", line: 1, code: "gone()" }],
    ["an empty line", { line: 3, code: "" }],
    ["a binary file, which has no lines to quote", { path: "logo.png", line: 1, code: "" }],
    ["a symlink, which has none either", { path: "link.ts", line: 1, code: "" }],
  ])("accepts a finding that quotes %s", (_, changes) =>
    withGit(function* () {
      expect(yield* reviewFindings([changes])).toEqual({ isSubmitted: true, text: "Submitted." });
    })(),
  );

  test.each<[string, Partial<Finding>, string]>([
    [
      "the wrong line",
      { line: 1, code: "charge(amount);" },
      "line 1 of app.ts in head doesn't contain that code. It's: a",
    ],
    [
      "nothing",
      { line: 2, code: " " },
      "line 2 of app.ts in head doesn't contain that code. It's:   charge(amount);",
    ],
    [
      "a deleted line as if it were still there",
      { line: 2, code: "removed()" },
      "line 2 of app.ts in head doesn't contain that code. It's:   charge(amount);",
    ],
    ["a line after the end", { line: 90 }, "app.ts only has 5 lines in head, so not 90"],
    ["a file that isn't there", { path: "gone.ts" }, "gone.ts isn't a tracked file in head"],
    ["a path written differently", { path: "./app.ts" }, "./app.ts isn't a tracked file in head"],
  ])("refuses a finding that quotes %s, and says what's wrong", (_, changes, message) =>
    withGit(function* () {
      const { isSubmitted, text } = yield* reviewFindings([changes]);

      expect(isSubmitted).toBe(false);
      expect(text.trimEnd()).toBe(`findings[0]: ${message}`);
    })(),
  );

  test(
    "names every finding with a wrong line at once",
    withGit(function* () {
      const right = { line: 2, code: "charge(amount);" };
      const { text } = yield* reviewFindings([{ line: 90 }, right, { path: "nope.ts" }]);

      expect(text).toBe(
        "findings[0]: app.ts only has 5 lines in head, so not 90\nfindings[2]: nope.ts isn't a tracked file in head",
      );
    }),
  );

  test.each<[string, SubmittedReviewReport]>([
    ["is inconclusive", { ...report, verdict: "inconclusive", findings: [] }],
    ["contradicts itself", { ...report, verdict: "no_concerns" }],
  ])("accepts a report that %s, because the Worker decides what it means", (_, odd) =>
    withGit(function* () {
      const { submitted, modelCalls } = yield* review([callTools(submit(odd))]);

      expect(submittedReport(submitted)).toEqual(odd);
      expect(modelCalls).toBe(1);
    })(),
  );
});

test(
  "every tool tells the model that it takes no other fields",
  withGit(function* () {
    const { repository } = yield* prepareOffline({ mergeBase: {}, head: {} });
    const { tools } = yield* makeReviewTools(repository);
    const closed = { additionalProperties: false };

    expect(tools).toMatchObject([
      { name: "readFile", parameters: closed },
      { name: "searchCode", parameters: closed },
      { name: "listFiles", parameters: closed },
      { name: "getDiff", parameters: closed },
      {
        name: "submitReview",
        parameters: { ...closed, properties: { findings: { items: closed } } },
      },
    ]);
  }),
);

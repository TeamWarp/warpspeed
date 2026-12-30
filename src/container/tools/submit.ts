import type { SessionManager } from "@earendil-works/pi-coding-agent";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { decodeReviewReport, type Finding, SubmittedReviewReport } from "../../workflow/report.ts";
import { runGit } from "../git.ts";
import type { ReviewRepository, TrackedFile } from "../repository.ts";

/* Public */

export const makeSubmitTool = Effect.fnUntraced(function* (repository: ReviewRepository) {
  const submission = yield* Ref.make(Option.none<Submission>());

  const submitReview = {
    description: ABOUT_SUBMITTING,
    parameters: SubmittedReviewReport,
    run: Effect.fnUntraced(function* (toolCallId: string, transcript: Transcript) {
      const report = yield* decodeOnlyCall(toolCallId, transcript);
      yield* requireQuotedLines(repository, report.findings);
      yield* Ref.set(submission, Option.some({ toolCallId, report }));

      return { text: "Submitted.", terminate: true };
    }),
  };

  return { submitReview, submission };
});

/* Helpers */

/**
 * Pi converts arguments to fit a tool's parameters before running it, so `"2"` arrives as `2`. Only
 * its transcript still has what the model wrote.
 */
const decodeOnlyCall = Effect.fnUntraced(function* (toolCallId: string, transcript: Transcript) {
  const calls = listCallsInSameTurn(toolCallId, transcript);
  if (calls.length !== 1) return yield* new SubmittedWithOtherCalls();

  return yield* decodeReviewReport(calls[0]?.arguments);
});

const listCallsInSameTurn = (toolCallId: string, transcript: Transcript) => {
  const turns = Array.map(transcript.getBranch(), (entry) =>
    entry.type === "message" && entry.message.role === "assistant"
      ? Array.filter(entry.message.content, (content) => content.type === "toolCall")
      : [],
  );
  const turn = Array.findLast(turns, (calls) => Array.some(calls, ({ id }) => id === toolCallId));

  return Option.getOrElse(turn, () => []);
};

/** A diff has no line numbers, so Pi has to count, and it can get that wrong. */
const requireQuotedLines = Effect.fn("requireQuotedLines")(function* (
  repository: ReviewRepository,
  findings: ReadonlyArray<Finding>,
) {
  const mistakes = yield* Effect.forEach(
    findings,
    (finding) => findLineMistake(repository, finding),
    { concurrency: 8 },
  );
  const descriptions = Array.getSomes(
    Array.map(mistakes, (mistake, index) =>
      Option.map(mistake, (description) => `findings[${index}]: ${description}`),
    ),
  );

  if (Array.isReadonlyArrayNonEmpty(descriptions)) {
    return yield* new WrongLines({ message: descriptions.join("\n") });
  }
});

const LONGEST_QUOTE = 300;

const findLineMistake = Effect.fnUntraced(function* (
  repository: ReviewRepository,
  { path, revision, line, code }: Finding,
) {
  const { files } = repository[revision];
  const file = Array.findFirst(files, (tracked) => tracked.path === path);
  if (Option.isNone(file)) return Option.some(`${path} isn't a tracked file in ${revision}`);

  const text = yield* readTextFile(repository, file.value);
  if (Option.isNone(text)) return Option.none();

  const lines = String.split(text.value, "\n");
  const actual = lines[line - 1];
  if (actual === undefined) {
    return Option.some(`${path} only has ${lines.length} lines in ${revision}, so not ${line}`);
  }

  return isQuoteOf(actual, code)
    ? Option.none()
    : Option.some(
        `line ${line} of ${path} in ${revision} doesn't contain that code. It's: ${String.takeLeft(actual, LONGEST_QUOTE)}`,
      );
});

const readTextFile = Effect.fnUntraced(function* (
  { directory }: ReviewRepository,
  { kind, isTooLarge, objectId }: TrackedFile,
) {
  if (kind !== "file" || isTooLarge) return Option.none();

  // The repository is bare, so there are no files on disk. This prints one from Git's own storage.
  const text = yield* runGit(directory, ["cat-file", "blob", objectId]);
  return String.includes("\0")(text) ? Option.none() : Option.some(text);
});

const isQuoteOf = (line: string, code: string) => {
  const quote = String.trim(code);

  return String.isEmpty(quote) ? String.isEmpty(String.trim(line)) : line.includes(quote);
};

const ABOUT_SUBMITTING = [
  "Submit your finished review. This is the only way to finish, and nothing you write outside it is read. Call it on its own, after your other tool calls have returned. If it's refused, fix what the error says and call it again.",
  "verdict: no_concerns if you read the whole change and nothing has to be fixed before it merges; human_review_required if something does, or a person has to decide; inconclusive if you couldn't read or check enough to tell.",
  "findings: one entry per problem. severity is blocker (serious harm once merged, such as lost or exposed data, or a core feature breaking), should-fix (a real defect to fix before merging), nit (optional) or pre-existing (a problem this change didn't cause). Any blocker or should-fix makes the verdict human_review_required.",
  "title: state the problem in one short, plain-text sentence for the review summary (at most 100 characters). Leave out the severity, location, evidence and suggested fix.",
  "path, revision, line and code: the one line that a comment about the problem goes on. Pick the changed line that causes it, even if the effect shows up somewhere else, and only pick other code if no changed line is to blame. revision is head, or base if that line was deleted. code is that line, copied from the file.",
  "trigger: the input or situation that sets it off. effect: what then goes wrong. support: a second fact from the code that confirms it.",
  "base and head: in words, how the code behaves before and after the change. introduced: whether the change caused the problem. Use null for any of these three that you couldn't establish.",
  "checked: what you verified by reading, with paths and lines. uncertainty: what you couldn't verify. Don't claim to have run anything.",
].join("\n");

/* Types */

export type Transcript = Pick<SessionManager, "getBranch">;

export interface Submission {
  readonly toolCallId: string;
  readonly report: SubmittedReviewReport;
}

/* Errors */

class SubmittedWithOtherCalls extends Schema.TaggedError<SubmittedWithOtherCalls>()(
  "SubmittedWithOtherCalls",
  {},
) {
  override get message() {
    return "Not submitted: call submitReview once, on its own, in a turn without other tool calls.";
  }
}

class WrongLines extends Schema.TaggedError<WrongLines>()("WrongLines", {
  message: Schema.String,
}) {}

import type { SessionManager } from "@earendil-works/pi-coding-agent";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { decodeReviewReport, ReviewReport } from "../../workflow/report.ts";

/* Public */

export const makeSubmitTool = Effect.gen(function* () {
  const submission = yield* Ref.make(Option.none<Submission>());

  const submitReview = {
    description: ABOUT_SUBMITTING,
    parameters: ReviewReport,
    run: Effect.fnUntraced(function* (toolCallId: string, transcript: Transcript) {
      const report = yield* decodeOnlyCall(toolCallId, transcript);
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

const ABOUT_SUBMITTING = [
  "Submit your finished review. This is the only way to finish, and nothing you write outside it is read. Call it on its own, after your other tool calls have returned. If it's refused, fix what the error says and call it again.",
  "verdict: no_concerns if you read the whole change and nothing has to be fixed before it merges; human_review_required if something does, or a person has to decide; inconclusive if you couldn't read or check enough to tell.",
  "findings: one entry per problem. severity is blocker (serious harm once merged, such as lost or exposed data, or a core feature breaking), should-fix (a real defect to fix before merging), nit (optional) or pre-existing (a problem this change didn't cause). Any blocker or should-fix makes the verdict human_review_required.",
  "path and line: where the problem is in head, or in base if the code was deleted. trigger: the input or situation that sets it off. effect: what then goes wrong. support: a second fact from the code that confirms it.",
  "base and head: in words, how the code behaves before and after the change. introduced: whether the change caused the problem. Use null for any of these three that you couldn't establish.",
  "checked: what you verified by reading, with paths and lines. uncertainty: what you couldn't verify. Don't claim to have run anything.",
].join("\n");

/* Types */

export type Transcript = Pick<SessionManager, "getBranch">;

export interface Submission {
  readonly toolCallId: string;
  readonly report: ReviewReport;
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

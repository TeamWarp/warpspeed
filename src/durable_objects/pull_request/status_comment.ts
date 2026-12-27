import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Description } from "../../evaluation/describe_decision.ts";
import type { Evaluation } from "../../evaluation/evaluate_pull_request.ts";
import { AppSlug } from "../../github/app.ts";
import { GitHub } from "../../github/client.ts";
import { reviewsOfRevision } from "../../policy/decide_approval.ts";
import type { JobScheduling } from "./jobs.ts";
import { Store } from "./store.ts";

const ICONS: Record<Description["state"], string> = {
  success: "✅",
  pending: "⏳",
  action_required: "❌",
  neutral: "ℹ️",
};

export const queueStatusCommentIfChanged = Effect.fnUntraced(function* (
  evaluation: Evaluation,
  scheduleStatusComment: JobScheduling,
) {
  const store = yield* Store;
  const body = yield* renderStatusComment(evaluation);
  const saved = yield* store.findStatusComment;
  if (saved?.body === body) return;

  yield* store.transaction(
    Effect.gen(function* () {
      yield* store.recordStatusComment({ body, commentId: saved?.commentId });
      yield* scheduleStatusComment;
    }),
  );
});

export const publishStatusComment = Effect.fn("publishStatusComment")(
  function* (pullRequestNumber: number) {
    const store = yield* Store;
    const github = yield* GitHub;
    const saved = yield* store.findStatusComment;
    if (!saved) return;

    const { body } = saved;
    const commentId = yield* github.publishComment(
      pullRequestNumber,
      "status",
      body,
      saved.commentId,
    );
    yield* store.recordStatusComment({ body, commentId });
  },
  Effect.catchTag("CommentRefused", ({ message }) =>
    Effect.logWarning("GitHub refused the status comment").pipe(
      Effect.annotateLogs("warpspeed.reason", message),
    ),
  ),
);

/* Helpers */

const renderStatusComment = Effect.fnUntraced(function* ({
  description: { state, title, summary },
  outcome,
}: Evaluation) {
  const appSlug = yield* AppSlug;
  const paragraphs = [`### ${ICONS[state]} ${title}`, summary];
  const suggestion = `Tag \`@${appSlug}\` in a comment to ask for a review.`;

  return (canTagHelp(outcome) ? [...paragraphs, suggestion] : paragraphs).join("\n\n");
});

const canTagHelp = (outcome: Evaluation["outcome"]) =>
  Option.exists(outcome, ({ facts, decision, needsReview }) => {
    const hasVerdict = Array.some(reviewsOfRevision(facts), ({ outcome }) => outcome !== "errored");

    return decision.status === "waiting" && !needsReview && !facts.isFork && !hasVerdict;
  });

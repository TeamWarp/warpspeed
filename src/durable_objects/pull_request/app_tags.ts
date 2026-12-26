import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Evaluation } from "../../evaluation/evaluate_pull_request.ts";
import { GitHub } from "../../github/client.ts";
import type { AppTag } from "../../github/events.ts";
import { type SavedAppTag, Store } from "./store.ts";

export const checkAppTags = Effect.fn("checkAppTags")(function* (outcome: Evaluation["outcome"]) {
  const store = yield* Store;
  const appTags = yield* store.findUnansweredAppTags;

  const haveOpened = yield* Effect.forEach(
    appTags,
    Effect.fnUntraced(function* (appTag) {
      const reason = yield* findReasonToDropAppTag(appTag, outcome);
      if (reason) yield* dropAppTag(appTag, reason);
      const isAccepted = !reason && appTag.status === "new";
      if (isAccepted) yield* openAppTag(appTag);

      return isAccepted;
    }),
  );

  return { hasOpenedAppTag: Array.contains(haveOpened, true) };
});

/* Helpers */

const findReasonToDropAppTag = Effect.fnUntraced(function* (
  { author, status }: SavedAppTag,
  outcome: Evaluation["outcome"],
) {
  if (Option.isNone(outcome)) {
    return "The pull request is closed, or the repository has no usable policy";
  }
  if (outcome.value.facts.isFork) return "The pull request comes from a fork";
  if (status === "open") return null;

  const github = yield* GitHub;
  return (yield* github.canWrite(author)) ? null : "Its author can't write to the repository";
});

const openAppTag = Effect.fnUntraced(function* (appTag: AppTag) {
  const store = yield* Store;
  const github = yield* GitHub;
  yield* github
    .addReaction(appTag.commentId, "EYES")
    .pipe(Effect.ignoreCause({ log: "Warn", message: "Couldn't react to a tag" }));
  yield* store.recordAppTag({ ...appTag, status: "open" });
  yield* Effect.log("Tag accepted").pipe(Effect.annotateLogs(toAppTagAttributes(appTag)));
});

const dropAppTag = Effect.fnUntraced(function* (appTag: AppTag, reason: string) {
  const store = yield* Store;
  yield* store.recordAppTag({ ...appTag, status: "closed" });
  yield* Effect.log("Tag dropped").pipe(
    Effect.annotateLogs({ ...toAppTagAttributes(appTag), "warpspeed.reason": reason }),
  );
});

const toAppTagAttributes = ({ commentId, author }: AppTag) => ({
  "github.comment": commentId,
  "github.comment_author": author,
});

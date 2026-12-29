import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type { Evaluation } from "../../evaluation/evaluate_pull_request.ts";
import { type Check, GitHub } from "../../github/client.ts";
import type { Target } from "./jobs.ts";
import { Store } from "./store.ts";

export const publishCheckIfChanged = Effect.fnUntraced(function* (
  target: Target,
  evaluation: Evaluation,
) {
  const store = yield* Store;
  const { commit, check } = toCommitCheck(target, evaluation);
  const previous = yield* store.findCheck(commit);
  if (previous && Equal.equals(previous.check, check)) return;

  const github = yield* GitHub;
  const published = yield* github.publishCheck(commit, check, previous);
  yield* store.recordCheck(commit, published);
});

export const publishCheckIfPassingChanged = Effect.fnUntraced(function* (
  target: Target,
  evaluation: Evaluation,
) {
  const store = yield* Store;
  const { commit, check } = toCommitCheck(target, evaluation);
  const previous = yield* store.findCheck(commit);
  if (previous && isPassing(previous.check) === isPassing(check)) return;

  yield* publishCheckIfChanged(target, evaluation);
});

export const toCommitCheck = ({ queuedCommit }: Target, { head, description }: Evaluation) => ({
  commit: queuedCommit ?? head,
  check: queuedCommit ? refuseIfPending(description) : description,
});

/* Helpers */

const isPassing = ({ state }: Check) => state === "success";

/** The merge queue holds everyone up until a pending check finishes. */
const refuseIfPending = (check: Check): Check =>
  check.state === "pending" ? { ...check, state: "action_required" } : check;

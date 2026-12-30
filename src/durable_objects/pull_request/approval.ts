import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Refusal } from "../../evaluation/describe_decision.ts";
import {
  type EvaluatedPullRequest,
  type Outcome,
  toEvaluation,
  type Withdrawal,
} from "../../evaluation/evaluate_pull_request.ts";
import {
  findOurApprovals,
  GitHub,
  hasPullRequestMoved,
  PullRequestMoved,
  type Review,
} from "../../github/client.ts";
import { shouldSubmitAppApproval } from "../../policy/decide_approval.ts";
import { publishCheckIfPassingChanged } from "./check.ts";
import type { Target } from "./jobs.ts";
import { Store } from "./store.ts";

export const reconcileApproval = Effect.fn("reconcileApproval")(function* (
  target: Target,
  { evaluation, withdrawal }: EvaluatedPullRequest,
) {
  const outcome = Option.flatMap(evaluation, ({ outcome }) => outcome);
  const isObserving = Option.exists(outcome, ({ mode }) => mode === "observe");
  const isApprovalDue = Option.exists(outcome, ({ facts, decision }) =>
    shouldSubmitAppApproval(facts, decision),
  );
  const isUpToDate = Option.isNone(withdrawal) && !isApprovalDue;
  if (target.queuedCommit || isObserving || isUpToDate) return evaluation;

  // GitHub can take a while or refuse, and the check mustn't say the wrong thing until then.
  if (Option.isSome(evaluation)) yield* publishCheckIfPassingChanged(target, evaluation.value);

  const refusedDismissals = Option.isSome(withdrawal)
    ? yield* dismissApprovals(target, withdrawal.value)
    : [];
  if (Option.isNone(outcome)) return evaluation;

  const submitted = isApprovalDue ? yield* submitApproval(target, outcome.value) : outcome.value;
  return Option.some(
    toEvaluation({ ...submitted, refusals: [...refusedDismissals, ...submitted.refusals] }),
  );
});

/* Helpers */

const dismissApprovals = Effect.fnUntraced(function* (
  { pullRequestNumber }: Target,
  { approvals, reason }: Withdrawal,
) {
  const refusals = yield* Effect.forEach(approvals, (approval) =>
    dismissApproval(approval, reason).pipe(
      Effect.as(Option.none<Refusal>()),
      Effect.catchTag("DismissalRefused", ({ message }) =>
        toRefusalIfStanding(pullRequestNumber, approval, message),
      ),
    ),
  );

  return Array.getSomes(refusals);
});

const dismissApproval = Effect.fnUntraced(function* (approval: Review, reason: string) {
  const github = yield* GitHub;
  yield* github.dismissApproval(approval.id, reason);
  yield* Effect.log("Approval dismissed").pipe(
    Effect.annotateLogs({ ...toApprovalAttributes(approval), "warpspeed.reason": reason }),
  );
});

/** GitHub also refuses when someone was faster, and then there's nothing left to do. */
const toRefusalIfStanding = Effect.fnUntraced(function* (
  pullRequestNumber: number,
  approval: Review,
  reason: string,
) {
  const github = yield* GitHub;
  const standing = findOurApprovals(yield* github.getPullRequest(pullRequestNumber));
  if (!Array.some(standing, ({ id }) => id === approval.id)) return Option.none<Refusal>();

  yield* Effect.logWarning("GitHub refused to dismiss an approval").pipe(
    Effect.annotateLogs({ ...toApprovalAttributes(approval), "warpspeed.reason": reason }),
  );
  return Option.some<Refusal>({ action: "dismiss", reason });
});

const submitApproval = Effect.fnUntraced(
  function* ({ pullRequestNumber }: Target, outcome: Outcome) {
    const store = yield* Store;
    const github = yield* GitHub;
    const { pullRequest, facts, decision } = outcome;
    const { head } = facts.revision;

    const current = yield* github.getPullRequest(pullRequestNumber);
    if (hasPullRequestMoved(pullRequest, current) || current.isDraft) {
      return yield* new PullRequestMoved();
    }

    const { fullDatabaseId } = yield* github.approvePullRequest(pullRequest.id, head);
    yield* store.recordApproval({ id: fullDatabaseId, isOurs: true }, facts, decision);
    yield* Effect.log("Approval submitted").pipe(
      Effect.annotateLogs({ ...toApprovalAttributes({ fullDatabaseId }), "github.commit": head }),
    );

    return { ...outcome, decision: { ...decision, appApproval: "approved" } } satisfies Outcome;
  },
  (effect, _, outcome) =>
    Effect.catchTag(effect, "ApprovalRefused", ({ message: reason }) =>
      Effect.logWarning("GitHub refused an approval").pipe(
        Effect.annotateLogs("warpspeed.reason", reason),
        Effect.as<Outcome>({ ...outcome, refusals: [{ action: "approve", reason }] }),
      ),
    ),
);

const toApprovalAttributes = ({ fullDatabaseId }: Pick<Review, "fullDatabaseId">) => ({
  "github.review": fullDatabaseId,
});

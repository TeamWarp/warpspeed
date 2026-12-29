import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { findOurApprovals, GitHub, type PullRequest, type Review } from "../github/client.ts";
import {
  decideApproval,
  type Facts,
  isApprovedByApp,
  qualifiesForAutomaticReview,
} from "../policy/decide_approval.ts";
import { type Policy, POLICY_PATH } from "../policy/schema.ts";
import { checkCi, type Ci, hasCiPassed } from "./check_ci.ts";
import {
  type DecisionContext,
  describeDecision,
  type Description,
  describeUnusablePolicy,
  describeWithdrawal,
} from "./describe_decision.ts";
import { gatherFacts } from "./gather_facts.ts";
import type { History } from "./history.ts";
import { parsePolicyFile, reviewProposedPolicy } from "./policy_file.ts";

/* Public */

export const evaluatePullRequest = Effect.fn("evaluatePullRequest")(function* (
  pullRequestNumber: number,
  history: History,
) {
  const github = yield* GitHub;
  const pullRequest = yield* github.getPullRequest(pullRequestNumber);
  if (pullRequest.state !== "OPEN") return NOTHING_TO_DO;

  return yield* loadAndApplyPolicy(pullRequestNumber, pullRequest, history);
});

export const toEvaluation = (outcome: Outcome): Evaluation => ({
  head: outcome.facts.revision.head,
  description: describeDecision(outcome),
  outcome: Option.some(outcome),
});

/* Helpers */

const NOTHING_TO_DO: EvaluatedPullRequest = {
  evaluation: Option.none(),
  withdrawal: Option.none(),
};

const loadAndApplyPolicy = Effect.fnUntraced(
  function* (pullRequestNumber: number, pullRequest: PullRequest, history: History) {
    const policy = yield* parsePolicyFile(pullRequest.policyFile);
    if (Option.isNone(policy)) {
      return {
        evaluation: Option.none(),
        withdrawal: toWithdrawal(
          pullRequest,
          `This repository doesn't have a ${POLICY_PATH} anymore.`,
        ),
      } satisfies EvaluatedPullRequest;
    }

    const facts = yield* gatherFacts(pullRequestNumber, pullRequest, history);
    return yield* applyPolicyToPullRequest(policy.value, pullRequest, facts, history);
  },
  (effect, _, pullRequest) =>
    Effect.catchTag(effect, "InvalidPolicy", ({ message }) =>
      Effect.succeed(toUnusablePolicy(pullRequest.headRefOid, describeUnusablePolicy(message))),
    ),
);

const applyPolicyToPullRequest = Effect.fnUntraced(
  function* (
    policy: Policy,
    pullRequest: PullRequest,
    facts: Facts,
    { hasOpenAppTag, reportedReviews }: History,
  ) {
    const decision = yield* decideApproval(policy, facts);
    const proposal = changesPolicy(facts)
      ? yield* reviewProposedPolicy(pullRequest)
      : Option.none();
    const isReviewAllowed = hasOpenAppTag || qualifiesForAutomaticReview(policy, facts, decision);
    const needsReview = isReviewAllowed && (hasOpenAppTag || !decision.approvedByPeople);
    const ci = needsReview
      ? Option.some(hasOpenAppTag ? NOTHING_TO_WAIT_FOR : yield* checkCi(policy, pullRequest))
      : Option.none();
    const evaluation = toEvaluation({
      mode: policy.mode,
      pullRequest,
      facts,
      decision,
      proposal,
      ci,
      reportedReviews,
      refusals: [],
      isReviewAllowed,
      needsReview,
      isReadyForReview: Option.exists(ci, hasCiPassed),
    });

    return {
      evaluation: Option.some(evaluation),
      withdrawal: isApprovedByApp(decision)
        ? Option.none()
        : toWithdrawal(pullRequest, describeWithdrawal(facts, decision)),
    } satisfies EvaluatedPullRequest;
  },
  (effect, policy, _, facts) =>
    Effect.catchTag(effect, "TeamNotFound", ({ message }) =>
      Effect.succeed(
        toUnusablePolicy(
          facts.revision.head,
          describeUnusablePolicy(
            `${message}. Check its name, and that the GitHub App can read members.`,
            policy.mode,
          ),
        ),
      ),
    ),
);

const toWithdrawal = (pullRequest: PullRequest, reason: string): Option.Option<Withdrawal> => {
  const approvals = findOurApprovals(pullRequest);

  return Array.isReadonlyArrayNonEmpty(approvals)
    ? Option.some({ approvals, reason })
    : Option.none();
};

const toUnusablePolicy = (head: string, description: Description): EvaluatedPullRequest => ({
  evaluation: Option.some({ head, description, outcome: Option.none() }),
  withdrawal: Option.none(),
});

const NOTHING_TO_WAIT_FOR: Ci = { failed: [], waiting: [] };

const changesPolicy = ({ files }: Facts) => Array.some(files, ({ path }) => path === POLICY_PATH);

/* Types */

export interface EvaluatedPullRequest {
  readonly evaluation: Option.Option<Evaluation>;
  readonly withdrawal: Option.Option<Withdrawal>;
}

export interface Evaluation {
  readonly head: string;
  readonly description: Description;
  readonly outcome: Option.Option<Outcome>;
}

export interface Outcome extends DecisionContext {
  readonly pullRequest: PullRequest;
  readonly isReviewAllowed: boolean;
  readonly needsReview: boolean;
  readonly isReadyForReview: boolean;
}

export interface Withdrawal {
  readonly approvals: Array.NonEmptyReadonlyArray<Review>;
  readonly reason: string;
}

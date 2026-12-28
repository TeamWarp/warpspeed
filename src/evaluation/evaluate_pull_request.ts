import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitHub, type PullRequest } from "../github/client.ts";
import {
  decideApproval,
  type Decision,
  type Facts,
  qualifiesForAutomaticReview,
} from "../policy/decide_approval.ts";
import { type Policy, POLICY_PATH } from "../policy/schema.ts";
import { checkCi, type Ci, hasCiPassed } from "./check_ci.ts";
import { describeDecision, type Description, describeUnusablePolicy } from "./describe_decision.ts";
import { gatherFacts } from "./gather_facts.ts";
import type { History } from "./history.ts";
import { parsePolicyFile, reviewProposedPolicy } from "./policy_file.ts";

export interface Evaluation {
  readonly head: string;
  readonly description: Description;
  readonly outcome: Option.Option<{
    readonly facts: Facts;
    readonly decision: Decision;
    readonly needsReview: boolean;
    readonly isReadyForReview: boolean;
  }>;
}

export const evaluatePullRequest = Effect.fn("evaluatePullRequest")(function* (
  pullRequestNumber: number,
  history: History,
) {
  const github = yield* GitHub;
  const pullRequest = yield* github.getPullRequest(pullRequestNumber);
  if (pullRequest.state !== "OPEN") return Option.none<Evaluation>();

  return yield* loadAndApplyPolicy(pullRequestNumber, pullRequest, history);
});

/* Helpers */

const loadAndApplyPolicy = Effect.fnUntraced(
  function* (pullRequestNumber: number, pullRequest: PullRequest, history: History) {
    const policy = yield* parsePolicyFile(pullRequest.policyFile);
    if (Option.isNone(policy)) return Option.none<Evaluation>();

    const facts = yield* gatherFacts(pullRequestNumber, pullRequest, history);
    return Option.some(yield* applyPolicyToPullRequest(policy.value, pullRequest, facts, history));
  },
  (effect, _, pullRequest) =>
    Effect.catchTag(effect, "InvalidPolicy", ({ message }) =>
      Effect.succeedSome<Evaluation>({
        head: pullRequest.headRefOid,
        description: describeUnusablePolicy(message),
        outcome: Option.none(),
      }),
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
    const needsReview =
      hasOpenAppTag ||
      (decision.status === "waiting" && (yield* qualifiesForAutomaticReview(policy, facts)));
    const ci = needsReview
      ? Option.some(hasOpenAppTag ? NOTHING_TO_WAIT_FOR : yield* checkCi(policy, pullRequest))
      : Option.none();

    return {
      head: facts.revision.head,
      description: describeDecision(facts, decision, policy.mode, proposal, ci, reportedReviews),
      outcome: Option.some({
        facts,
        decision,
        needsReview,
        isReadyForReview: Option.exists(ci, hasCiPassed),
      }),
    } satisfies Evaluation;
  },
  (effect, policy, _, facts) =>
    Effect.catchTag(effect, "TeamNotFound", ({ message }) =>
      Effect.succeed<Evaluation>({
        head: facts.revision.head,
        description: describeUnusablePolicy(
          `${message}. Check its name, and that the GitHub App can read members.`,
          policy.mode,
        ),
        outcome: Option.none(),
      }),
    ),
);

const NOTHING_TO_WAIT_FOR: Ci = { failed: [], waiting: [] };

const changesPolicy = ({ files }: Facts) => Array.some(files, ({ path }) => path === POLICY_PATH);

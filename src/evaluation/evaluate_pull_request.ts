import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Check, GitHub, type PullRequest } from "../github/client.ts";
import {
  decideApproval,
  type Decision,
  type Facts,
  qualifiesForAutomaticReview,
} from "../policy/decide_approval.ts";
import { type Policy, POLICY_PATH } from "../policy/schema.ts";
import { checkCi } from "./check_ci.ts";
import { describeDecision, describeUnusablePolicy } from "./describe_decision.ts";
import { gatherFacts, type History } from "./gather_facts.ts";
import { loadPolicy, reviewProposedPolicy } from "./policy_file.ts";

export interface Evaluation {
  readonly head: string;
  readonly check: Check;
  readonly outcome: Option.Option<{ readonly facts: Facts; readonly decision: Decision }>;
}

export const evaluatePullRequest = Effect.fn("evaluatePullRequest")(function* (
  pullRequestNumber: number,
  history: History,
) {
  const github = yield* GitHub;
  const pullRequest = yield* github.getPullRequest(pullRequestNumber);
  if (pullRequest.state === "closed") return Option.none<Evaluation>();

  const evaluation = yield* loadAndApplyPolicy(pullRequestNumber, pullRequest, history);
  yield* failIfPullRequestMoved(pullRequestNumber, pullRequest);

  return evaluation;
});

/* Helpers */

const loadAndApplyPolicy = Effect.fnUntraced(
  function* (pullRequestNumber: number, pullRequest: PullRequest, history: History) {
    const { policy, facts } = yield* Effect.all(
      {
        policy: loadPolicy(),
        // Without a policy we don't need the facts, so failing to read them shouldn't stop us.
        facts: Effect.result(gatherFacts(pullRequestNumber, pullRequest, history)),
      },
      { concurrency: "unbounded" },
    );
    if (Option.isNone(policy)) return Option.none<Evaluation>();

    return Option.some(
      yield* applyPolicyToPullRequest(policy.value, yield* Effect.fromResult(facts)),
    );
  },
  (effect, _, pullRequest) =>
    Effect.catchTag(effect, "InvalidPolicy", ({ message }) =>
      Effect.succeedSome<Evaluation>({
        head: pullRequest.head.sha,
        check: describeUnusablePolicy(message),
        outcome: Option.none(),
      }),
    ),
);

const applyPolicyToPullRequest = Effect.fnUntraced(
  function* (policy: Policy, facts: Facts) {
    const decision = yield* decideApproval(policy, facts);
    const proposal = changesPolicy(facts)
      ? yield* reviewProposedPolicy(facts.revision)
      : Option.none();
    const needsReview =
      decision.status === "waiting" && (yield* qualifiesForAutomaticReview(policy, facts));
    const ci = needsReview ? Option.some(yield* checkCi(policy, facts.revision)) : Option.none();

    return {
      head: facts.revision.head,
      check: describeDecision(decision, policy.mode, proposal, ci),
      outcome: Option.some({ facts, decision }),
    } satisfies Evaluation;
  },
  (effect, policy, facts) =>
    Effect.catchTag(effect, "TeamNotFound", ({ message }) =>
      Effect.succeed<Evaluation>({
        head: facts.revision.head,
        check: describeUnusablePolicy(
          `${message}. Check its name, and that the GitHub App can read members.`,
          policy.mode,
        ),
        outcome: Option.none(),
      }),
    ),
);

const changesPolicy = ({ files }: Facts) => Array.some(files, ({ path }) => path === POLICY_PATH);

const failIfPullRequestMoved = Effect.fnUntraced(function* (
  pullRequestNumber: number,
  before: PullRequest,
) {
  const github = yield* GitHub;
  const after = yield* github.getPullRequest(pullRequestNumber);
  const hasMoved =
    before.head.sha !== after.head.sha ||
    before.base.ref !== after.base.ref ||
    before.state !== after.state;

  if (hasMoved) return yield* new PullRequestMoved();
});

/* Errors */

class PullRequestMoved extends Data.TaggedError("PullRequestMoved") {}

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { absurd } from "effect/Function";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as String from "effect/String";
import {
  EGRESS_HOSTS,
  type EgressAccess,
  type EgressRule,
  ReviewContainer,
  ReviewEnding,
  ReviewProgress,
} from "../../container/index.ts";
import { GitHubApp } from "../../github/app.ts";
import { GitHub } from "../../github/client.ts";
import { type ReviewRequest, toReviewAttributes } from "../../workflow/index.ts";
import { UnfinishedReview } from "../../workflow/report.ts";
import { makeStore } from "./store.ts";

const POLL_INTERVAL = "2 seconds";
const ANSWER_TIME_LIMIT = "30 seconds";

/** Long enough for a review to survive a deploy, which restarts this object but not its container. */
const INACTIVITY_LIMIT = Duration.minutes(2);

/** Runs one review in a container of its own, so that destroying it can't affect another review. */
export const makeReviewRunner = Effect.fnUntraced(function* (
  container: Effect.Success<typeof ReviewContainer>,
) {
  const { id, exports } = yield* Cloudflare.DurableObjectState;
  const store = yield* makeStore;
  const services = yield* Effect.context<GitHubApp | HttpClient.HttpClient>();

  return Effect.gen(function* () {
    /** The Workflow can retry while its last call is still running, and both would use one container. */
    const oneCallAtATime = yield* Semaphore.make(1);

    /* Public */

    const runReview = Effect.fn("ReviewRunner.runReview")(
      function* (request: ReviewRequest) {
        const ending = (yield* store.findEnding) ?? (yield* reviewAndRecordEnding(request));
        if (ending._tag === "Reported") return ending.report;

        return yield* new UnfinishedReview({ reason: ending.reason, usage: ending.usage });
      },
      Semaphore.withPermits(oneCallAtATime, 1),
    );

    const destroyContainer = Effect.fn("ReviewRunner.destroyContainer")(
      function* () {
        yield* store.recordStop;
        yield* destroyIfRunning;
      },
      (destroying) => Effect.withErrorReporting(destroying),
      Effect.orDie,
    );

    /* Private */

    const reviewAndRecordEnding = Effect.fnUntraced(function* (request: ReviewRequest) {
      const ending = yield* reviewInContainer(request);
      yield* store.recordEnding(ending);

      const attributes = {
        ...toReviewAttributes(request),
        "warpspeed.review_container_id": id.toString(),
        "warpspeed.review_setup_ms": yield* measureSetupMs,
        ...toEndingAttributes(ending),
      };
      yield* Effect.annotateCurrentSpan(attributes);
      yield* Effect.log("Review ended").pipe(Effect.annotateLogs(attributes));

      yield* destroyIfRunning.pipe(
        Effect.ignoreCause({ log: "Warn", message: "Couldn't destroy a review's container" }),
      );
      return ending;
    });

    const reviewInContainer = Effect.fnUntraced(
      function* (request: ReviewRequest) {
        yield* refuseIfStopped;
        yield* startContainer;

        return yield* Effect.repeat(takeNextStep(request), { until: Schema.is(ReviewEnding) });
      },
      // Destroying the container also breaks the call that's waiting for it.
      Effect.tapError(() => refuseIfStopped),
      Effect.catchIf(
        (error) => error._tag !== "ReviewStopped",
        (error) => Effect.fail(error).pipe(Effect.withErrorReporting, Effect.orDie),
      ),
    );

    const startContainer = Effect.gen(function* () {
      if (!(yield* container.running)) {
        yield* store.recordSetup({ startedAt: yield* Clock.currentTimeMillis, readyAt: null });
      }

      yield* container.start({ instance: "standard-4", enableInternet: false });
      yield* container.setInactivityTimeout(Duration.toMillis(INACTIVITY_LIMIT));
      yield* allowEgress({ _tag: "Model" });
    });

    const takeNextStep = Effect.fnUntraced(function* (request: ReviewRequest) {
      yield* refuseIfStopped;
      const progress = yield* readReviewProgress;

      switch (progress._tag) {
        case "Idle":
          yield* startRepositorySetup(request);
          break;
        case "Working":
          break;
        case "ReadyToReview":
          yield* startReviewSession(request);
          break;
        case "Broken":
          yield* destroyIfRunning;
          return yield* new BrokenContainer({ reason: progress.reason });
        case "Reported":
        case "Unfinished":
          return progress;
        default:
          return absurd<never>(progress);
      }

      yield* Effect.sleep(POLL_INTERVAL);
      return progress;
    });

    const readReviewProgress = container
      .getReviewProgress()
      .pipe(
        Effect.timeout(ANSWER_TIME_LIMIT),
        Effect.flatMap(Schema.decodeUnknownEffect(ReviewProgress)),
      );

    const startRepositorySetup = Effect.fnUntraced(function* ({
      installationId,
      repositoryId,
      repository,
      revision: { mergeBase, head },
    }: ReviewRequest) {
      yield* allowEgress({ _tag: "GitHub", installationId, repositoryId, repository });

      const url = `http://${EGRESS_HOSTS.GitHub}/${repository}.git`;
      yield* container
        .startRepositorySetup({ url, mergeBase, head })
        .pipe(Effect.timeout(ANSWER_TIME_LIMIT));
    });

    const startReviewSession = Effect.fnUntraced(function* (request: ReviewRequest) {
      yield* recordReadyUnlessRecorded;
      yield* blockEgress("GitHub");

      const claims = yield* GitHub.use(({ getAuthorClaims }) =>
        getAuthorClaims(request.pullRequestNumber),
      ).pipe(Effect.provide(GitHub.layer(request)), Effect.provideContext(services));
      yield* container.startReviewSession(claims).pipe(Effect.timeout(ANSWER_TIME_LIMIT));
    });

    const recordReadyUnlessRecorded = Effect.gen(function* () {
      const setup = yield* store.findSetup;
      if (setup?.readyAt !== null) return;

      yield* store.recordSetup({ ...setup, readyAt: yield* Clock.currentTimeMillis });
    });

    const measureSetupMs = Effect.map(store.findSetup, (setup) =>
      setup?.readyAt ? setup.readyAt - setup.startedAt : undefined,
    );

    const allowEgress = (access: EgressAccess) => setEgressRule(access._tag, access);

    const blockEgress = (destination: EgressAccess["_tag"]) =>
      setEgressRule(destination, { _tag: "Blocked" });

    const setEgressRule = Effect.fnUntraced(function* (
      destination: EgressAccess["_tag"],
      rule: EgressRule,
    ) {
      const worker = yield* exports.default!({ props: rule });
      yield* container.interceptOutboundHttp(EGRESS_HOSTS[destination], worker);
    });

    const refuseIfStopped = Effect.gen(function* () {
      if (!(yield* store.isStopped)) return;

      yield* destroyIfRunning;
      return yield* new ReviewStopped();
    });

    const destroyIfRunning = Effect.gen(function* () {
      if (yield* container.running) yield* container.destroy();
    });

    return { runReview, destroyContainer };
  });
});

/* Helpers */

const toEndingAttributes = (ending: ReviewEnding) => ({
  ...Record.mapKeys(ending.usage, (name) => `warpspeed.review_${String.camelToSnake(name)}`),
  ...(ending._tag === "Reported"
    ? { "warpspeed.review_verdict": ending.report.verdict }
    : { "warpspeed.review_unfinished_reason": ending.reason }),
});

/* Errors */

class BrokenContainer extends Schema.TaggedError<BrokenContainer>()("BrokenContainer", {
  reason: Schema.String,
}) {
  override get message() {
    return `The review's container broke: ${this.reason}`;
  }
}

export class ReviewStopped extends Schema.TaggedError<ReviewStopped>()("ReviewStopped", {}) {
  override get message() {
    return "This review was stopped, so it can't run again";
  }
}

/* Logistics */

type Methods = Effect.Success<Effect.Success<ReturnType<typeof makeReviewRunner>>>;
export class ReviewRunner extends Cloudflare.DurableObject<ReviewRunner, Methods>()(
  "ReviewRunner",
  { errors: [UnfinishedReview, ReviewStopped] },
) {}
export const ReviewRunnerLive = ReviewRunner.make(
  Effect.flatMap(ReviewContainer, makeReviewRunner).pipe(
    Effect.provide(Layer.orDie(GitHubApp.layer)),
  ),
);

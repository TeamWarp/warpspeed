import * as Workflows from "alchemy/Workflows";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AppSlug } from "../../src/github/app.ts";
import { decodeEvent } from "../../src/github/events.ts";
import { makePullRequest } from "../../src/durable_objects/pull_request/index.ts";
import { makeRepository } from "../../src/durable_objects/repository/index.ts";
import { makeRouteEvent } from "../../src/api/route_event.ts";
import { type ReviewRequest, ReviewWorkflow } from "../../src/workflow/index.ts";
import type { ReviewStopped } from "../../src/durable_objects/review_runner/index.ts";
import type { ReviewReport, UnfinishedReview } from "../../src/workflow/report.ts";
import { Reviewer } from "../../src/workflow/reviewer.ts";
import { makeReviewWorkflow } from "../../src/workflow/steps.ts";
import { inMemoryNamespace, makeInMemoryWorkflowEngine, provideRuntime } from "./in_memory.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY, type World } from "./fake_github.ts";

export const REPOSITORY_ID = 42;

export const makeWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const github = makeFakeGitHub(changes);
  const engine = makeInMemoryWorkflowEngine();
  const answers = new Map<string, AnswerToRequest>();
  const destroyedContainers: Array<ReviewRequest> = [];
  let refusesToDestroy = false;
  const fakeReviewer = Layer.succeed(
    Reviewer,
    Reviewer.of({
      review: (request) => Deferred.await(answerTo(request)),
      destroyContainer: (request) =>
        refusesToDestroy
          ? Effect.die(new Error("The runner can't be reached"))
          : Effect.sync(() => void destroyedContainers.push(request)),
    }),
  );
  const services = yield* Layer.build(Layer.mergeAll(github.layer, engine.layer, fakeReviewer));
  const repositories = inMemoryNamespace(makeRepository);
  const pullRequests = inMemoryNamespace(makePullRequest.pipe(Effect.provideContext(services)));
  const durableObjects = Context.makeUnsafe<Effect.Services<typeof makeRouteEvent>>(
    new Map([
      ["Repository", repositories.namespace],
      ["PullRequest", pullRequests.namespace],
    ]),
  );
  const routeEvent = yield* makeRouteEvent.pipe(Effect.provideContext(durableObjects));
  let deliveries = 0;

  yield* Workflows.layer(ReviewWorkflow, makeReviewWorkflow).pipe(
    Layer.provide(Layer.succeedContext(Context.merge(services, durableObjects))),
    Layer.build,
  );

  /* Public */

  const startedReviews = () => engine.startedPayloads() as ReadonlyArray<ReviewRequest>;
  const stoppedReviews = () => engine.stoppedPayloads() as ReadonlyArray<ReviewRequest>;
  const waitForReview = (commit: string) =>
    ReviewWorkflow.execute(latestReviewOf(commit)).pipe(Effect.provideContext(services));
  const finishReview = (commit: string, answer: ReviewerAnswer) =>
    Effect.andThen(
      Deferred.complete(answerTo(latestReviewOf(commit)), answer),
      waitForReview(commit),
    );

  const sendWebhook = Effect.fnUntraced(function* (
    name: string,
    fields: object,
    { delivery = `delivery-${++deliveries}`, repositoryId = REPOSITORY_ID } = {},
  ) {
    const payload = JSON.stringify({
      installation: { id: INSTALLATION_ID },
      repository: { id: repositoryId, full_name: REPOSITORY },
      sender: { login: "dev" },
      action: "synchronize",
      ...fields,
    });
    const event = yield* decodeEvent({ name, delivery, payload }).pipe(
      Effect.provideService(AppSlug, github.world.appSlug),
    );

    return yield* routeEvent(event);
  }, provideRuntime);

  /* Private */

  const answerTo = ({ reviewId }: ReviewRequest) => {
    const answer: AnswerToRequest = answers.get(reviewId) ?? Deferred.makeUnsafe();
    answers.set(reviewId, answer);
    return answer;
  };

  const latestReviewOf = (commit: string) => {
    const request = startedReviews().findLast(({ revision }) => revision.head === commit);
    if (!request) throw new Error(`No review of ${commit} has started`);

    return request;
  };

  return {
    github,
    pullRequests,
    startedReviews,
    stoppedReviews,
    refuseToStopReviews: engine.refuseToStopRuns,
    commitsWithDestroyedContainers: () => destroyedContainers.map(({ revision }) => revision.head),
    refuseToDestroyContainers: () => {
      refusesToDestroy = true;
    },
    waitForReview,
    finishReview,
    sendWebhook,
  };
});

/* Types */

export type ReviewerAnswer = Effect.Effect<ReviewReport, UnfinishedReview | ReviewStopped>;

type AnswerToRequest = Deferred.Deferred<ReviewReport, UnfinishedReview | ReviewStopped>;

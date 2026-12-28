import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { FileSystem } from "effect/FileSystem";
import * as Option from "effect/Option";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import { dependencies } from "../../package.json";
import type { AuthorClaims } from "../github/client.ts";
import { type RepositorySource, ReviewContainer, type ReviewProgress } from "./index.ts";
import { prepareRepository } from "./repository.ts";
import { ReviewModel, runReviewSession } from "./session.ts";

/** Reviews get 15 minutes, and the Workflow gives up on an attempt after 17. */
const SETUP_TIME_LIMIT = "75 seconds";

export const makeReviewMethods = Effect.gen(function* () {
  const services = yield* Effect.context<FileSystem | ChildProcessSpawner | ReviewModel>();
  const progress = yield* Ref.make<ReviewProgress>({ _tag: "Idle" });
  const submittedClaims = yield* Deferred.make<AuthorClaims>();

  /* Public */

  const startRepositorySetup = Effect.fnUntraced(function* (source: RepositorySource) {
    const isFirstCall = yield* Ref.modify(progress, (current) =>
      current._tag === "Idle" ? [true, WORKING] : [false, current],
    );
    if (isFirstCall) yield* Effect.forkDetach(trackReview(source));
  });

  const startReviewSession = (claims: AuthorClaims) =>
    Effect.asVoid(Deferred.succeed(submittedClaims, claims));

  const getReviewProgress = () => Ref.get(progress);

  /* Private */

  const trackReview = (source: RepositorySource) =>
    runReview(source).pipe(
      Effect.map(({ report, usage }) => ({ _tag: "Reported" as const, report, usage })),
      Effect.catchTag("UnfinishedReview", ({ reason, usage }) =>
        Effect.succeed({ _tag: "Unfinished" as const, reason, usage }),
      ),
      Effect.catchCause((cause) =>
        Effect.succeed({ _tag: "Broken" as const, reason: describeFailure(cause) }),
      ),
      Effect.flatMap((ending) => Ref.set(progress, ending)),
      Effect.provideContext(services),
    );

  const runReview = Effect.fnUntraced(function* ({ url, ...commits }: RepositorySource) {
    const repository = yield* Effect.timeout(prepareRepository(url, commits), SETUP_TIME_LIMIT);
    yield* Ref.set(progress, { _tag: "ReadyToReview" });

    const claims = yield* Deferred.await(submittedClaims);
    yield* Ref.set(progress, WORKING);

    return yield* runReviewSession(repository, claims);
  }, Effect.scoped);

  return { startRepositorySetup, startReviewSession, getReviewProgress };
});

/* Helpers */

const WORKING: ReviewProgress = { _tag: "Working" };

/** Only our own errors are known not to quote the repository or the model. */
const describeFailure = (cause: Cause.Cause<{ readonly message: string }>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "the reviewer crashed",
    onSome: ({ message }) => message,
  });

const PI_PACKAGES = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"] as const;

/** Alchemy would install the packages it doesn't bundle at their newest version. */
const DOCKERFILE = `
FROM oven/bun:1.5.0 AS bun
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
RUN bun add --exact ${PI_PACKAGES.map((name) => `${name}@${dependencies[name]}`).join(" ")}
`;

/* Logistics */

export default ReviewContainer.make(
  {
    main: import.meta.url,
    runtime: "bun",
    dockerfile: { content: DOCKERFILE.trim() },
    external: [...PI_PACKAGES],
    autoInstallExternals: false,
  },
  makeReviewMethods.pipe(Effect.provide(ReviewModel.layer)),
);

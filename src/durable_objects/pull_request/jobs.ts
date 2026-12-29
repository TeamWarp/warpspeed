import * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { RepositoryAccess } from "../../github/client.ts";
import { GitHubRateLimitError } from "../../github/http.ts";

/* Public */

export const makeGitHubJob = Effect.fnUntraced(function* <E, R>({
  name,
  description,
  toJobId,
  run,
}: {
  readonly name: string;
  readonly description: string;
  readonly toJobId: (target: Target) => string;
  readonly run: (target: Target) => Effect.Effect<unknown, E, R>;
}) {
  const callback: Alchemy.Callback<Target> = yield* Alchemy.makeCallback(name, (target: Target) =>
    run(target).pipe(
      Effect.annotateLogs(toTargetAttributes(target)),
      Effect.catchIf(
        (error) => error instanceof GitHubRateLimitError,
        ({ wait }) =>
          Effect.andThen(scheduleJob(target, wait), logRateLimit(target, wait, description)),
      ),
      Effect.withErrorReporting,
      Effect.orDie,
    ),
  );

  const scheduleJob: ScheduleGitHubJob = Effect.fnUntraced(function* (target, delay) {
    const jobId = toJobId(target);
    const pending = yield* callback.getStatus(jobId);
    const at = yield* nextRunAt(delay, pending?.scheduledAt);

    yield* callback.schedule(jobId, { at, payload: target });
  });

  return scheduleJob;
});

/* Helpers */

/** Keeps a later time that's already set, because GitHub refuses everything until then. */
const nextRunAt = Effect.fnUntraced(function* (
  delay: Duration.Duration,
  pendingRunAt: number | undefined,
) {
  const now = yield* Clock.currentTimeMillis;

  return Math.max(now + Duration.toMillis(delay), pendingRunAt ?? 0);
});

const logRateLimit = (target: Target, wait: Duration.Duration, heldUp: string) =>
  Effect.logWarning(`GitHub's rate limit is holding up ${heldUp}`).pipe(
    Effect.annotateLogs({
      ...toTargetAttributes(target),
      "warpspeed.wait_seconds": Duration.toSeconds(wait),
    }),
  );

const toTargetAttributes = ({ repository, pullRequestNumber }: Target) => ({
  "github.repository": repository,
  "github.pull_request": pullRequestNumber,
});

/* Types */

export interface Target extends RepositoryAccess {
  readonly repositoryId: number;
  readonly pullRequestNumber: number;
  readonly queuedCommit: string | null;
}

export type JobScheduling = ReturnType<Alchemy.Callback<unknown>["schedule"]>;

export type ScheduleGitHubJob = (target: Target, delay: Duration.Duration) => JobScheduling;

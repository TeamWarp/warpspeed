import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { findRateLimitWait } from "./rate_limit.ts";

/* Public */

/** GitHub can do the work and still answer with an error, so repeating can do the work twice. */
export const IsSafeToRepeat = Context.Reference<boolean>("warpspeed/github/IsSafeToRepeat", {
  defaultValue: () => true,
});

export const failWithGitHubError = Effect.fnUntraced(function* (cause: Error) {
  const { message } = cause;
  const rateLimitWait = yield* findRateLimitWait(cause);
  if (Option.isNone(rateLimitWait)) return yield* new GitHubRequestError({ message, cause });

  return yield* new GitHubRateLimitError({ message, cause, wait: rateLimitWait.value });
});

/* Helpers */

const addGitHubUrlAndHeaders = flow(
  HttpClientRequest.prependUrl("https://api.github.com"),
  HttpClientRequest.setHeaders({
    "user-agent": "warpspeed",
    "x-github-api-version": "2026-03-10",
  }),
);

const isTooManyRequests = (result: unknown) =>
  Predicate.hasProperty(result, "status") && result.status === 429;

const retryUnlessRateLimited = Schedule.exponential("200 millis").pipe(
  Schedule.while(({ input }) =>
    Effect.map(IsSafeToRepeat, (isSafeToRepeat) => isSafeToRepeat && !isTooManyRequests(input)),
  ),
);

const traceRateLimitHeaders = Effect.provideService(
  HttpClient.TracerHeaderFilter,
  String.startsWith("x-ratelimit-"),
);

/* Types */

export type GitHubError = GitHubRequestError | GitHubRateLimitError;

/* Errors */

export class GitHubRequestError extends Schema.TaggedError<GitHubRequestError>()(
  "GitHubRequestError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export class GitHubRateLimitError extends Schema.TaggedError<GitHubRateLimitError>()(
  "GitHubRateLimitError",
  { message: Schema.String, cause: Schema.Defect(), wait: Schema.Duration },
) {}

/* Logistics */

export const gitHubHttpClient = Effect.map(
  HttpClient.HttpClient,
  flow(
    HttpClient.mapRequest(addGitHubUrlAndHeaders),
    HttpClient.retryTransient({ schedule: retryUnlessRateLimited, times: 3 }),
    HttpClient.transformResponse(traceRateLimitHeaders),
  ),
);

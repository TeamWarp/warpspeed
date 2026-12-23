import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const addGitHubUrlAndHeaders = flow(
  HttpClientRequest.prependUrl("https://api.github.com"),
  HttpClientRequest.setHeaders({
    "user-agent": "warpspeed",
    "x-github-api-version": "2026-03-10",
  }),
);

export const gitHubHttpClient = Effect.map(
  HttpClient.HttpClient,
  flow(
    HttpClient.mapRequest(addGitHubUrlAndHeaders),
    HttpClient.retryTransient({ schedule: Schedule.exponential("200 millis"), times: 3 }),
  ),
);

/* Errors */

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export const toGitHubError = (cause: Error) => new GitHubError({ message: cause.message, cause });

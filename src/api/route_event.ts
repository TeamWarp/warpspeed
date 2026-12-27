import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { PullRequest, pullRequestObjectName } from "../durable_objects/pull_request/service.ts";
import { Repository } from "../durable_objects/repository/service.ts";
import { findAppTag, queuedPullRequestNumber, type WebhookEvent } from "../github/events.ts";

export const makeRouteEvent = Effect.gen(function* () {
  const repositoryObjects = yield* Repository;
  const pullRequestObjects = yield* PullRequest;

  return Effect.fn("routeEvent")(function* (event: WebhookEvent) {
    const repositoryId = event.payload.repository.id;
    const repositoryObject = repositoryObjects.getByName(`${repositoryId}`);

    if (event.name === "pull_request") yield* repositoryObject.recordHead({ pullRequestNumber: event.payload.pull_request.number, sha: event.payload.pull_request.head.sha, updatedAt: event.payload.pull_request.updated_at });
    const pullRequestNumbers = yield* findPullRequestsOnPayloadOrObject(event, repositoryObject);
    
    yield* Effect.annotateCurrentSpan("github.pull_requests", pullRequestNumbers);
    
    yield* Effect.forEach(
      pullRequestNumbers,
      (pullRequestNumber) =>
        pullRequestObjects
          .getByName(pullRequestObjectName(repositoryId, pullRequestNumber))
          .receiveGitHubWebhookEvent(pullRequestNumber, event),
      { concurrency: "unbounded", discard: true },
    );

    return pullRequestNumbers;
  });
});

/* Helpers */

/**
 * Some payloads omit the pull request number, so resolve it from the commit. Usually it's one 
 * PR number but two branches can share the same commit.
 */
const findPullRequestsOnPayloadOrObject = (
  event: WebhookEvent,
  repositoryObject: Cloudflare.DurableObjectStub<Repository>,
): Effect.Effect<ReadonlyArray<number>, never, RuntimeContext> =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("name")({
      pull_request: ({ payload }) => Effect.succeed([payload.pull_request.number]),
      pull_request_review: ({ payload }) => Effect.succeed([payload.pull_request.number]),
      pull_request_review_comment: ({ payload }) =>
        Effect.succeed(findAppTag(event) ? [payload.pull_request.number] : []),
      issue_comment: ({ payload }) =>
        Effect.succeed(findAppTag(event) ? [payload.issue.number] : []),
      merge_group: ({ payload }) =>
        Effect.succeed([queuedPullRequestNumber(payload.merge_group.head_ref)]),
      check_suite: ({ payload }) => repositoryObject.findPullRequests(payload.check_suite.head_sha),
      status: ({ payload }) => repositoryObject.findPullRequests(payload.sha),
    }),
  );

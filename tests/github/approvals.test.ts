import { describe, expect, test } from "bun:test";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { findOurApprovals, GitHub } from "../../src/github/client.ts";
import { effect } from "../support/effect.ts";
import {
  APP_SLUG,
  graphQlError,
  INSTALLATION_ID,
  makeFakeGitHub,
  PULL_REQUEST_ID,
  REPOSITORY,
  type World,
} from "../support/fake_github.ts";

const OUR_LOGIN = `${APP_SLUG}[bot]`;

const makeApprovalWorld = (changes: Partial<World> = {}) => {
  const { world, operations, layer } = makeFakeGitHub(changes);
  const useGitHub = <A, E>(use: (github: GitHub["Service"]) => Effect.Effect<A, E>) =>
    GitHub.use(use).pipe(
      Effect.provide(GitHub.layer({ installationId: INSTALLATION_ID, repository: REPOSITORY })),
      Effect.provide(layer),
    );

  return {
    world,
    operations,
    readPullRequest: useGitHub(({ getPullRequest }) => getPullRequest(1)),
    approve: (commit: string, pullRequestId = PULL_REQUEST_ID) =>
      useGitHub(({ approvePullRequest }) => approvePullRequest(pullRequestId, commit)),
    dismiss: (approvalId: string, message = "The change grew too large") =>
      useGitHub(({ dismissApproval }) => dismissApproval(approvalId, message)),
  };
};

describe("an approval", () => {
  test(
    "is given to the commit we evaluated, even if another was pushed since",
    effect(function* () {
      const { world, approve, readPullRequest } = makeApprovalWorld({ head: "h1" });
      const { id: pullRequestId } = yield* readPullRequest;
      world.head = "h2";
      const approval = yield* approve("h1", pullRequestId);
      const pullRequest = yield* readPullRequest;

      expect(pullRequest.headRefOid).toBe("h2");
      expect(findOurApprovals(pullRequest)).toMatchObject([
        { ...approval, state: "APPROVED", commit: { oid: "h1" } },
      ]);
    }),
  );

  test(
    "isn't doubled when GitHub accepts it but its answer gets lost",
    effect(function* () {
      const { operations, approve, readPullRequest } = makeApprovalWorld({
        loseAnswerTo: "ApprovePullRequest",
      });
      const error = yield* Effect.flip(approve("h1"));
      expect(error).toMatchObject({ _tag: "GitHubRequestError" });
      expect(operations).toEqual(["ApprovePullRequest"]);

      expect(findOurApprovals(yield* readPullRequest)).toMatchObject([{ commit: { oid: "h1" } }]);
    }),
  );
});

describe("our approvals", () => {
  test(
    "are found on every page, and never mistaken for anyone else's or for a comment",
    effect(function* () {
      const byPeople = Array.from({ length: 150 }, (_, id) => ({ id, login: "ana" }));
      const { readPullRequest } = makeApprovalWorld({
        reviews: [
          { id: 200, login: OUR_LOGIN },
          ...byPeople,
          { id: 201, login: "helper[bot]" },
          { id: 202, login: APP_SLUG },
          { id: 203, login: null },
          { id: 204, login: OUR_LOGIN, state: "COMMENTED" },
          { id: 205, login: OUR_LOGIN, state: "DISMISSED" },
          { id: 206, login: OUR_LOGIN },
        ],
      });
      const approvals = findOurApprovals(yield* readPullRequest);

      expect(approvals.map(({ fullDatabaseId }) => fullDatabaseId)).toEqual([200, 206]);
    }),
  );
});

describe("a dismissal", () => {
  const byAna = { id: 1, login: "ana" };
  const ours = { id: 2, login: OUR_LOGIN };
  const byHelper = { id: 3, login: "helper[bot]" };
  const comment = { id: 4, login: OUR_LOGIN, state: "COMMENTED" };
  const reviews = [byAna, ours, byHelper, comment];

  test(
    "says why, and leaves every other review alone",
    effect(function* () {
      const { world, dismiss, readPullRequest } = makeApprovalWorld({ reviews });
      for (const { id } of findOurApprovals(yield* readPullRequest)) yield* dismiss(id);

      expect(world.reviews).toEqual([
        byAna,
        { ...ours, state: "DISMISSED", dismissalMessage: "The change grew too large" },
        byHelper,
        comment,
      ]);
      expect(findOurApprovals(yield* readPullRequest)).toEqual([]);
    }),
  );

  test(
    "isn't repeated when GitHub accepts it but its answer gets lost",
    effect(function* () {
      const { operations, dismiss, readPullRequest } = makeApprovalWorld({
        reviews,
        loseAnswerTo: "DismissReview",
      });
      const error = yield* Effect.flip(dismiss("PRR_2"));
      expect(error).toMatchObject({ _tag: "GitHubRequestError" });
      expect(operations).toEqual(["DismissReview"]);

      expect(findOurApprovals(yield* readPullRequest)).toEqual([]);
    }),
  );

  test(
    "is refused when someone else dismissed it first",
    effect(function* () {
      const { dismiss } = makeApprovalWorld({ reviews });
      yield* dismiss("PRR_2");

      expect(yield* Effect.flip(dismiss("PRR_2"))).toMatchObject({ _tag: "DismissalRefused" });
    }),
  );
});

describe("when GitHub won't do it", () => {
  const attempts = [
    ["ApprovePullRequest", "ApprovalRefused"],
    ["DismissReview", "DismissalRefused"],
  ] as const;
  const attemptWith = (operation: (typeof attempts)[number][0], answer: () => Response) => {
    const { operations, approve, dismiss } = makeApprovalWorld({
      reviews: [{ id: 1, login: OUR_LOGIN }],
      answersInstead: { [operation]: answer },
    });
    const attempt: Effect.Effect<unknown, unknown> =
      operation === "ApprovePullRequest" ? approve("h1") : dismiss("PRR_1");

    return { operations, error: Effect.flip(attempt) };
  };

  test.each(attempts)(
    "a refusal is passed on with GitHub's reason: %s",
    effect(function* (operation, expected) {
      const message = "Resource not accessible by integration";
      const attempt = attemptWith(operation, () => graphQlError("FORBIDDEN", message));

      expect(yield* attempt.error).toMatchObject({
        _tag: expected,
        message: expect.stringContaining(message),
      });
    }),
  );

  test.each(attempts)(
    "a rate limit says how long to wait, and isn't mistaken for a refusal: %s",
    effect(function* (operation) {
      const { operations, error } = attemptWith(operation, () =>
        Response.json(
          { errors: [{ type: "FORBIDDEN", message: "You have exceeded a secondary rate limit" }] },
          { headers: { "retry-after": "120" } },
        ),
      );

      expect(yield* error).toMatchObject({
        _tag: "GitHubRateLimitError",
        wait: Duration.minutes(2),
      });
      expect(operations).toEqual([operation]);
    }),
  );

  test.each(attempts)(
    "an outage isn't retried, because the first try may have worked: %s",
    effect(function* (operation) {
      const { operations, error } = attemptWith(
        operation,
        () => new Response(null, { status: 502 }),
      );

      expect(yield* error).toMatchObject({ _tag: "GitHubRequestError" });
      expect(operations).toEqual([operation]);
    }),
  );
});

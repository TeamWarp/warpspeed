import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as TestClock from "effect/testing/TestClock";
import { effect, effectAt } from "../support/effect.ts";
import type { World } from "../support/fake_github.ts";
import { makeWorld } from "../support/world.ts";

const POLICY = `
version: 1
mode: enforce
review: { run: every_push }
rules:
  - { name: Every change, paths: ["**"], auto_approve: { max_lines: 250 } }
`;

const makePullRequestWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const { github, pullRequests, sendWebhook } = yield* makeWorld({ policy: POLICY, ...changes });
  const receiveEvent = sendWebhook("pull_request", {
    pull_request: {
      number: 1,
      updated_at: "2026-01-01T00:00:00Z",
      head: { sha: "h1" },
      base: { ref: "main" },
    },
  });
  const requestsDuring = Effect.fnUntraced(function* (run: Effect.Effect<unknown>) {
    const before = github.requests.length;
    yield* run;
    return github.requests.slice(before);
  });

  return { github, pullRequests, receiveEvent, requestsDuring };
});

const errorsReportedDuring = Effect.fnUntraced(function* (run: Effect.Effect<unknown>) {
  const reported: Array<unknown> = [];
  const reporter = ErrorReporter.make(({ error }) => void reported.push(error));
  yield* Effect.exit(run).pipe(Effect.provide(ErrorReporter.layer([reporter])));

  return reported;
});

const NOON = new Date("2026-01-01T12:00:00Z");
const TOKEN_REQUEST = "POST /app/installations/7/access_tokens";
const PULL_REQUEST_QUERY = "POST /graphql";
const COMPARISON = "GET /repos/acme/app/compare/main...h1";
const NEW_CHECK = "POST /repos/acme/app/check-runs";

describe("an evaluation", () => {
  test(
    "reads everything with one query and one comparison, and reuses its token",
    effect(function* () {
      const { pullRequests, receiveEvent, requestsDuring } = yield* makePullRequestWorld({
        requiredChecks: ["Test"],
        reviews: [{ id: 1, login: "dev" }],
      });
      yield* receiveEvent;
      expect(yield* requestsDuring(pullRequests.runJobs)).toEqual([
        TOKEN_REQUEST,
        PULL_REQUEST_QUERY,
        COMPARISON,
        NEW_CHECK,
      ]);

      yield* receiveEvent;
      expect(yield* requestsDuring(pullRequests.runJobs)).toEqual([PULL_REQUEST_QUERY, COMPARISON]);
    }),
  );

  test(
    "starts over when something is pushed between two pages",
    effect(function* () {
      const { github, pullRequests, receiveEvent } = yield* makePullRequestWorld({
        reviews: Array.from({ length: 101 }, (_, id) => ({ id, login: "ana" })),
      });
      const isSecondPage = () =>
        github.requests.filter((request) => request === PULL_REQUEST_QUERY).length === 2;
      github.world.beforeEach = () => {
        if (isSecondPage()) github.world.head = "h2";
      };
      yield* receiveEvent;
      yield* pullRequests.runJobs;

      expect(github.checks().map(({ commit }) => commit)).toEqual(["h2"]);
    }),
  );

  test(
    "gets a new token before the old one expires",
    effectAt(NOON, function* () {
      const { pullRequests, receiveEvent, requestsDuring } = yield* makePullRequestWorld();
      yield* receiveEvent;
      yield* pullRequests.runJobs;

      yield* TestClock.adjust("54 minutes");
      yield* receiveEvent;
      expect(yield* requestsDuring(pullRequests.runJobs)).not.toContain(TOKEN_REQUEST);

      yield* TestClock.adjust("2 minutes");
      yield* receiveEvent;
      expect(yield* requestsDuring(pullRequests.runJobs)).toContain(TOKEN_REQUEST);
    }),
  );
});

describe("when GitHub limits our requests", () => {
  const minutesAfterNoon = (minutes: number) => NOON.getTime() + minutes * 60_000;
  const resetsAt = (minutes: number) => ({
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": `${minutesAfterNoon(minutes) / 1000}`,
  });
  const graphQlRefusal = (headers: Record<string, string>) => () =>
    Response.json(
      { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
      { headers },
    );
  const restRefusal = (status: number, headers: Record<string, string>) => () =>
    Response.json({ message: "You have exceeded a secondary rate limit" }, { status, headers });

  const duringQuery = (refusal: () => Response) => [0, refusal];
  const duringComparison = (refusal: () => Response) => [0, 0, refusal];

  test.each<[string, World["outages"], number]>([
    ["the query, until it resets", duringQuery(graphQlRefusal(resetsAt(40))), 40],
    ["the query, with a 403", duringQuery(restRefusal(403, { "retry-after": "120" })), 2],
    ["the comparison, until it resets", duringComparison(restRefusal(403, resetsAt(40))), 40],
    ["the comparison, with a 429", duringComparison(restRefusal(429, { "retry-after": "120" })), 2],
    ["the comparison, without saying how long", duringComparison(restRefusal(403, {})), 1],
    ["the token", [restRefusal(403, { "retry-after": "120" })], 2],
  ])(
    "it waits as long as GitHub asks, then carries on: %s",
    effectAt(NOON, function* (_, outages, minutes) {
      const requestsUntilRefused = outages.length;
      const { github, pullRequests, receiveEvent, requestsDuring } = yield* makePullRequestWorld({
        outages: [...outages],
      });
      yield* receiveEvent;
      expect(yield* requestsDuring(pullRequests.runJobs)).toHaveLength(requestsUntilRefused);
      expect(pullRequests.jobTimes()).toEqual([minutesAfterNoon(minutes)]);
      expect(github.checks()).toEqual([]);

      yield* pullRequests.runJobs;
      expect(github.checks()).toHaveLength(1);
      expect(pullRequests.pendingJobs()).toBe(0);
    }),
  );

  test(
    "it isn't reported as an error",
    effectAt(NOON, function* () {
      const { pullRequests, receiveEvent } = yield* makePullRequestWorld({
        outages: duringQuery(graphQlRefusal(resetsAt(40))),
      });
      yield* receiveEvent;

      expect(yield* errorsReportedDuring(pullRequests.runJobs)).toEqual([]);
    }),
  );

  test(
    "new events don't cut the wait short",
    effectAt(NOON, function* () {
      const { pullRequests, receiveEvent } = yield* makePullRequestWorld({
        outages: duringQuery(graphQlRefusal(resetsAt(40))),
      });
      yield* receiveEvent;
      yield* pullRequests.runJobs;
      yield* TestClock.adjust("5 minutes");
      yield* receiveEvent;

      expect(pullRequests.jobTimes()).toEqual([minutesAfterNoon(40)]);
    }),
  );

  test(
    "events are still answered within seconds once the wait is over",
    effectAt(NOON, function* () {
      const { pullRequests, receiveEvent } = yield* makePullRequestWorld({
        outages: duringQuery(graphQlRefusal(resetsAt(40))),
      });
      yield* receiveEvent;
      yield* pullRequests.runJobs;
      yield* TestClock.adjust("40 minutes");
      yield* pullRequests.runJobs;
      yield* receiveEvent;

      expect(pullRequests.jobTimes()).toEqual([minutesAfterNoon(40) + 2000]);
    }),
  );
});

test(
  "a refusal that has nothing to do with the rate limit is reported instead of waited out",
  effectAt(NOON, function* () {
    const { pullRequests, receiveEvent } = yield* makePullRequestWorld({
      outages: [
        0,
        0,
        () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 }),
      ],
    });
    yield* receiveEvent;

    expect(yield* errorsReportedDuring(pullRequests.runJobs)).toMatchObject([
      { _tag: "GitHubRequestError", message: expect.stringContaining("403 GET") },
    ]);
    expect(pullRequests.jobTimes()).toEqual([NOON.getTime() + 2000]);
  }),
);

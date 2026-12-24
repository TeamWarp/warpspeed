import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { GitHub } from "../../src/github/client.ts";
import { effect } from "../support/effect.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY } from "../support/fake_github.ts";

test(
  "lists of different lengths are each read once, and to the end",
  effect(function* () {
    const { layer, requests } = makeFakeGitHub({
      reviews: Array.from({ length: 101 }, (_, id) => ({ id, login: "ana" })),
      checkRuns: Array.from({ length: 301 }, (_, index) => ({ name: `Job ${index}` })),
      requiredChecks: ["Test"],
    });
    const { reviews, checks, requiredChecks } = yield* GitHub.use(({ getPullRequest }) =>
      getPullRequest(1),
    ).pipe(
      Effect.provide(GitHub.layer({ installationId: INSTALLATION_ID, repository: REPOSITORY })),
      Effect.provide(layer),
    );

    expect(reviews).toHaveLength(101);
    expect(checks).toHaveLength(301);
    expect(requiredChecks).toEqual(["Test"]);
    expect(requests.filter((request) => request === "POST /graphql")).toHaveLength(4);
  }),
);

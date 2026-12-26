import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { GitHub } from "../../src/github/client.ts";
import { effect } from "../support/effect.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY } from "../support/fake_github.ts";

test.each<[string, number | (() => Response), boolean]>([
  ["an admin", () => Response.json({ permission: "admin" }), true],
  ["someone with write access", () => Response.json({ permission: "write" }), true],
  ["someone with read access", () => Response.json({ permission: "read" }), false],
  ["someone without access", () => Response.json({ permission: "none" }), false],
  ["an account that's gone", 404, false],
])(
  "knows whether someone can write to the repository: %s",
  effect(function* (_, answer, expected) {
    const { layer, requests } = makeFakeGitHub({ outages: [0, answer] });
    const canWrite = yield* GitHub.use((github) => github.canWrite("ana")).pipe(
      Effect.provide(GitHub.layer({ installationId: INSTALLATION_ID, repository: REPOSITORY })),
      Effect.provide(layer),
    );

    expect(canWrite).toBe(expected);
    expect(requests).toContain("GET /repos/acme/app/collaborators/ana/permission");
  }),
);

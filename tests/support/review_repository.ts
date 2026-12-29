import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { DIFF_OPTIONS, prepareRepository } from "../../src/container/repository.ts";
import { effect } from "./effect.ts";
import { makeOrigin } from "./origin_repository.ts";

/* Public */

export const withGit = (
  body: () => Effect.fn.Return<void, unknown, Scope.Scope | BunServices.BunServices>,
) =>
  effect(function* () {
    yield* Effect.provide(Effect.gen(body), BunServices.layer);
  });

export const prepareOffline = Effect.fnUntraced(function* (
  files: Parameters<typeof makeOrigin>[0],
) {
  const { git, url, revision, defaultCommit, goOffline } = yield* makeOrigin(files);
  const originalDiff = git(["diff", ...DIFF_OPTIONS, revision.mergeBase, revision.head]);
  const repository = yield* prepareRepository(url, revision);
  yield* goOffline;

  return { repository, revision, defaultCommit, originalDiff };
});

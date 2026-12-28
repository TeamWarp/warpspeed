import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { makeStore } from "./store.ts";

/** Finds the pull requests at a commit because GitHub's `status` events only include a SHA. */
export const makeRepository = Effect.gen(function* () {
  const store = yield* makeStore;

  return Effect.gen(function* () {
    yield* store.createTable;

    /* Store Wrappers */
    const recordHead = Effect.fn("Repository.recordHead")(store.recordHead);
    const findPullRequests = Effect.fn("Repository.findPullRequests")(store.findPullRequests);

    return { recordHead, findPullRequests };
  });
});

/* Logistics */

type Methods = Effect.Success<Effect.Success<typeof makeRepository>>;
export class Repository extends Cloudflare.DurableObject<Repository, Methods>()("Repository") {}
export const RepositoryLive = Repository.make(makeRepository);

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import type { ReviewEnding } from "../../container/index.ts";

export const makeStore = Effect.gen(function* () {
  const { storage } = yield* Cloudflare.DurableObjectState;

  const findEnding = storage.get<ReviewEnding>("ending");

  const recordEnding = (ending: ReviewEnding) => storage.put("ending", ending);

  const isStopped = Effect.map(storage.get<boolean>("stopped"), (stopped) => stopped === true);

  const recordStop = storage.put("stopped", true);

  const findSetup = storage.get<ContainerSetup>("setup");

  const recordSetup = (setup: ContainerSetup) => storage.put("setup", setup);

  return {
    findEnding,
    recordEnding,
    isStopped,
    recordStop,
    findSetup,
    recordSetup,
  };
});

/* Types */

interface ContainerSetup {
  readonly startedAt: number;
  readonly readyAt: number | null;
}

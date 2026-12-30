import { expect, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { effect, effectAt, letTimePass } from "./effect.ts";

const NOON = new Date("2026-01-01T12:00:00Z");
const realWork = Effect.promise(() => Bun.sleep(20));

test(
  "real work takes no time on the test clock",
  effectAt(NOON, function* () {
    const finishedAt: Array<number> = [];
    const work = Effect.gen(function* () {
      yield* realWork;
      yield* Effect.sleep("3 seconds");
      yield* realWork;
      finishedAt.push(yield* Clock.currentTimeMillis);
    });
    yield* Effect.forkChild(work);
    yield* letTimePass("1 minute");

    expect(finishedAt).toEqual([NOON.getTime() + 3000]);
    expect(yield* Clock.currentTimeMillis).toBe(NOON.getTime() + 60_000);
  }),
);

test(
  "real work that never ends fails the test instead of hanging it",
  effectAt(NOON, function* () {
    yield* Effect.forkChild(Effect.promise(() => new Promise(() => {})));

    expect(Exit.hasDies(yield* Effect.exit(letTimePass("1 second")))).toBe(true);
  }),
);

test(
  "time can't pass without knowing which fibers are busy",
  effect(function* () {
    const passing = letTimePass("1 second").pipe(Effect.provide(TestClock.layer()));

    expect(Exit.hasDies(yield* Effect.exit(passing))).toBe(true);
  }),
);

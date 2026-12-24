import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

type EffectBody<Args extends Array<unknown>> = (
  ...args: Args
) => Effect.fn.Return<void, unknown, Scope.Scope>;

export const effect =
  <Args extends Array<unknown>>(body: EffectBody<Args>) =>
  (...args: Args) =>
    Effect.runPromise(Effect.scoped(Effect.fnUntraced(body)(...args)));

export const effectAt =
  <Args extends Array<unknown>>(time: Date, body: EffectBody<Args>) =>
  (...args: Args) =>
    Effect.runPromise(
      TestClock.setTime(time.getTime()).pipe(
        Effect.andThen(Effect.fnUntraced(body)(...args)),
        Effect.scoped,
        Effect.provide(TestClock.layer()),
      ),
    );

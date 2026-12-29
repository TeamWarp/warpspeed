import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Logger from "effect/Logger";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

/* Public */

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

export const errorsReportedDuring = Effect.fnUntraced(function* (run: Effect.Effect<unknown>) {
  const reported: Array<unknown> = [];
  const reporter = ErrorReporter.make(({ error }) => void reported.push(error));
  yield* Effect.exit(run).pipe(Effect.provide(ErrorReporter.layer([reporter])));

  return reported;
});

export const logsDuring = Effect.fnUntraced(function* (run: Effect.Effect<unknown, unknown>) {
  const logs: Array<object> = [];
  const logger = Logger.map(Logger.formatStructured, ({ message, annotations }) =>
    logs.push({ message, ...annotations }),
  );
  yield* Effect.provide(run, Logger.layer([logger]));

  return logs;
});

/* Types */

type EffectBody<Args extends Array<unknown>> = (
  ...args: Args
) => Effect.fn.Return<void, unknown, Scope.Scope>;

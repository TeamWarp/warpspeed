import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import type * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import type * as Scope from "effect/Scope";
import * as Supervisor from "effect/Supervisor";
import * as TestClock from "effect/testing/TestClock";

/* Public */

export const effect =
  <Args extends Array<unknown>>(body: EffectBody<Args>) =>
  (...args: Args) =>
    Effect.runPromise(Effect.scoped(Effect.fnUntraced(body)(...args)));

export const effectAt =
  <Args extends Array<unknown>>(time: Date, body: EffectBody<Args>) =>
  (...args: Args) => {
    const busyFibers = new Set<Fiber.Fiber<unknown, unknown>>();

    return Effect.runPromise(
      TestClock.setTime(time.getTime()).pipe(
        Effect.andThen(Effect.fnUntraced(body)(...args)),
        Effect.scoped,
        Effect.provideService(BusyFibers, busyFibers),
        Effect.provideService(Supervisor.Supervisor, trackBusyFibers(busyFibers)),
        Effect.provide(TestClock.layer()),
      ),
    );
  };

/** TestClock doesn't wait for promises, so time could run out before real work like signing. */
export const letTimePass = Effect.fnUntraced(function* (duration: Duration.Input) {
  const endsAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(duration);
  yield* waitUntilNoFiberIsBusy;

  while (true) {
    const wakesAt = yield* findNextWakeTime;
    if (wakesAt === undefined || wakesAt > endsAt) break;

    yield* TestClock.setTime(wakesAt);
    yield* waitUntilNoFiberIsBusy;
  }

  yield* TestClock.setTime(endsAt);
});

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

/* Helpers */

const REAL_TIME_LIMIT_MS = 2_000;

const BusyFibers = Context.Reference<ReadonlySet<Fiber.Fiber<unknown, unknown>>>(
  "warpspeed/tests/BusyFibers",
  {
    defaultValue: () => {
      throw new Error("letTimePass only works in a test that uses effectAt");
    },
  },
);

const trackBusyFibers = (
  busyFibers: Set<Fiber.Fiber<unknown, unknown>>,
): Supervisor.Supervisor => ({
  onStart: (fiber) => void busyFibers.add(fiber),
  onEnd: (fiber) => void busyFibers.delete(fiber),
  onBlock: (fiber, blockedOn) => {
    if (blockedOn !== undefined) busyFibers.delete(fiber);
  },
  onUnblock: (fiber) => void busyFibers.add(fiber),
});

const nextRealTick = Effect.promise(() => Bun.sleep(0));

const waitUntilNoFiberIsBusy = Effect.gen(function* () {
  const busyFibers = yield* BusyFibers;
  const startedAt = performance.now();

  while (busyFibers.size > 0) {
    if (performance.now() - startedAt > REAL_TIME_LIMIT_MS) {
      return yield* Effect.die(new Error("Time can't pass while a fiber is busy with real work"));
    }
    yield* nextRealTick;
  }
});

const findNextWakeTime = TestClock.testClockWith((testClock) =>
  Effect.sync(() => testClock.stateUnsafe().sleeps[0]?.[0]),
);

/* Types */

type EffectBody<Args extends Array<unknown>> = (
  ...args: Args
) => Effect.fn.Return<void, unknown, Scope.Scope>;

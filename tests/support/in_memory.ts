import { Database, type SQLQueryBindings } from "bun:sqlite";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Callbacks } from "alchemy/Callback";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { WorkflowEngine } from "effect/workflow";

/* Public */

export const provideRuntime = Effect.provideService(RuntimeContext, {} as never);

/** Runs start in the background, so this notes each one before it has got anywhere. */
export const makeInMemoryWorkflowEngine = () => {
  const startedRuns = new Map<string, unknown>();
  const stoppedRuns = new Set<string>();
  let refusesToStop = false;
  const layer = Layer.effect(
    WorkflowEngine.WorkflowEngine,
    Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
      ...engine,
      execute: ((workflow, options) => {
        startedRuns.set(options.executionId, options.payload);
        return engine.execute(workflow, options);
      }) as typeof engine.execute,
      interruptUnsafe: ((workflow, executionId) => {
        if (refusesToStop) return Effect.die(new Error("Cannot terminate instance"));
        stoppedRuns.add(executionId);
        return engine.interruptUnsafe(workflow, executionId);
      }) as typeof engine.interruptUnsafe,
    })),
  ).pipe(Layer.provide(WorkflowEngine.layerMemory));

  return {
    layer,
    startedPayloads: () => [...startedRuns.values()],
    stoppedPayloads: () => [...stoppedRuns].map((executionId) => startedRuns.get(executionId)),
    refuseToStopRuns: () => {
      refusesToStop = true;
    },
  };
};

export const inMemoryNamespace = <Shape, R1, R2>(
  make: Effect.Effect<Effect.Effect<Shape, never, R1>, never, R2>,
) => {
  const objects = new Map<string, { shape: Shape; storage: ReturnType<typeof makeStorage> }>();
  const { callbacksOf, jobsOf, runJobsOf } = makeScheduler();

  const openObject = (name: string) => {
    const existing = objects.get(name);
    if (existing) return existing;

    const storage = makeStorage();
    const shape = Effect.runSync(
      Effect.flatten(make).pipe(
        Effect.provideService(Cloudflare.DurableObjectState, {
          id: { toString: () => `id-of-${name}` },
          exports: { default: ({ props }: { props: unknown }) => Effect.succeed({ props }) },
          storage,
        } as never),
        Effect.provideService(Callbacks, callbacksOf(name)),
        provideRuntime,
      ) as Effect.Effect<Shape>,
    );
    const opened = { shape, storage };
    objects.set(name, opened);

    return opened;
  };

  return {
    namespace: { getByName: (name: string) => openObject(name).shape } as never,
    keysIn: (name: string) => [...openObject(name).storage.entries.keys()],
    valuesIn: (name: string, prefix = "") =>
      [...openObject(name).storage.entries]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, value]) => value),
    saveIn: (name: string, key: string, value: unknown) =>
      openObject(name).storage.entries.set(key, value),
    objectNamed: (name: string) => openObject(name).shape,
    names: () => [...objects.keys()],
    pendingJobs: () => jobsOf("evaluate").length,
    jobTimes: (callback = "evaluate") => jobsOf(callback).map(([, { scheduledAt }]) => scheduledAt),
    runJobs: runJobsOf("evaluate"),
    runReviewDeadline: runJobsOf("review-deadline"),
    runStatusComment: runJobsOf("status-comment"),
    runFindingComments: runJobsOf("finding-comments"),
  };
};

/* Helpers */

const makeStorage = () => {
  const database = new Database(":memory:");
  const entries = new Map<string, unknown>();
  let transactionFiber: number | undefined;

  /** Alchemy only lets the fiber that started a transaction use the storage during it. */
  const useStorage = <A>(use: () => A) =>
    Effect.withFiber<A>(({ id }) =>
      transactionFiber === undefined || transactionFiber === id
        ? Effect.sync(use)
        : Effect.die(new Error("A storage transaction cannot be used by another fiber")),
    );
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.withFiber<A, E, R>(({ id }) => {
      const outerFiber = transactionFiber;
      transactionFiber = id;
      return Effect.ensuring(
        effect,
        Effect.sync(() => {
          transactionFiber = outerFiber;
        }),
      );
    });

  return {
    entries,
    get: (key: string) => useStorage(() => entries.get(key)),
    put: (key: string, value: unknown) =>
      useStorage(() => void entries.set(key, structuredClone(value))),
    delete: (key: string) => useStorage(() => entries.delete(key)),
    list: ({ prefix }: { prefix: string }) =>
      useStorage(() => new Map([...entries].filter(([key]) => key.startsWith(prefix)).sort())),
    transaction,
    sql: {
      exec: (query: string, ...bindings: ReadonlyArray<SQLQueryBindings>) =>
        Effect.sync(() => {
          const rows = database.prepare(query).all(...bindings);
          return { toArray: () => Effect.succeed(rows) };
        }),
    },
  };
};

const isJson = Schema.is(Schema.Json);

const makeScheduler = () => {
  const jobs = new Map<string, Job>();
  const callbacksOf = (object: string) =>
    Callbacks.of({
      make: ((name: string, handler: (payload: unknown) => Effect.Effect<unknown>) =>
        Effect.succeed({
          schedule: (id: string, { at, after = 0, payload }: ScheduleOptions) =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              if (!isJson(payload)) throw new Error("Alarm payload must be a JSON value");
              jobs.set(`${object}:${name}:${id}`, {
                callback: name,
                run: handler(payload),
                scheduledAt: at ?? now + Duration.toMillis(after),
              });
            }),
          getStatus: (id: string) => Effect.sync(() => jobs.get(`${object}:${name}:${id}`)),
        })) as never,
    });

  const jobsOf = (callback: string) => [...jobs].filter(([, job]) => job.callback === callback);
  const runJobsOf = (callback: string) =>
    Effect.suspend(() =>
      Effect.forEach(jobsOf(callback), ([id, job]) =>
        Effect.andThen(
          job.run,
          Effect.sync(() => jobs.get(id) === job && jobs.delete(id)),
        ),
      ),
    );

  return { callbacksOf, jobsOf, runJobsOf };
};

/* Types */

interface Job {
  readonly callback: string;
  readonly run: Effect.Effect<unknown>;
  readonly scheduledAt: number;
}

interface ScheduleOptions {
  readonly at?: number;
  readonly after?: Duration.Input;
  readonly payload: unknown;
}

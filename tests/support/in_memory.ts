import { Database, type SQLQueryBindings } from "bun:sqlite";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Callbacks } from "alchemy/Callback";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { WorkflowEngine } from "effect/workflow";

const makeStorage = () => {
  const database = new Database(":memory:");
  const entries = new Map<string, unknown>();

  return {
    entries,
    get: (key: string) => Effect.sync(() => entries.get(key)),
    put: (key: string, value: unknown) =>
      Effect.sync(() => void entries.set(key, structuredClone(value))),
    list: ({ prefix }: { prefix: string }) =>
      Effect.sync(() => new Map([...entries].filter(([key]) => key.startsWith(prefix)).sort())),
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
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

interface Job {
  readonly run: Effect.Effect<unknown>;
  readonly scheduledAt: number;
}

const makeScheduler = () => {
  const jobs = new Map<string, Job>();
  const callbacksOf = (object: string) =>
    Callbacks.of({
      make: ((name: string, handler: (payload: unknown) => Effect.Effect<unknown>) =>
        Effect.succeed({
          schedule: (id: string, { at, payload }: { at: number; payload: unknown }) =>
            Effect.sync(() => {
              if (!isJson(payload)) throw new Error("Alarm payload must be a JSON value");
              jobs.set(`${object}:${name}:${id}`, { run: handler(payload), scheduledAt: at });
            }),
          getStatus: (id: string) => Effect.sync(() => jobs.get(`${object}:${name}:${id}`)),
        })) as never,
    });

  const runJobs = Effect.suspend(() =>
    Effect.forEach([...jobs], ([id, job]) =>
      Effect.andThen(
        job.run,
        Effect.sync(() => jobs.get(id) === job && jobs.delete(id)),
      ),
    ),
  );

  return { callbacksOf, jobs, runJobs };
};

export const provideRuntime = Effect.provideService(RuntimeContext, {} as never);

/** Waits for each run it starts, so a test sees everything the run did. */
export const inMemoryWorkflowEngine = Layer.effect(
  WorkflowEngine.WorkflowEngine,
  Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
    ...engine,
    execute: ((workflow, options) =>
      Effect.as(
        engine.execute(workflow, { ...options, discard: false }),
        options.executionId,
      )) as typeof engine.execute,
  })),
).pipe(Layer.provide(WorkflowEngine.layerMemory));

export const inMemoryNamespace = <Shape, R1, R2>(
  make: Effect.Effect<Effect.Effect<Shape, never, R1>, never, R2>,
) => {
  const objects = new Map<string, { shape: Shape; storage: ReturnType<typeof makeStorage> }>();
  const { callbacksOf, jobs, runJobs } = makeScheduler();

  const openObject = (name: string) => {
    const existing = objects.get(name);
    if (existing) return existing;

    const storage = makeStorage();
    const shape = Effect.runSync(
      Effect.flatten(make).pipe(
        Effect.provideService(Cloudflare.DurableObjectState, { storage } as never),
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
    saveIn: (name: string, key: string, value: unknown) =>
      openObject(name).storage.entries.set(key, value),
    names: () => [...objects.keys()],
    pendingJobs: () => jobs.size,
    jobTimes: () => [...jobs.values()].map(({ scheduledAt }) => scheduledAt),
    runJobs,
  };
};

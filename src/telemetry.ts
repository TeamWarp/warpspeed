import { createStackParser, createTransport, Scope, type StackLineParser } from "@sentry/core";
import { nodeStackLineParser, ServerRuntimeClient } from "@sentry/core/server";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

/* Helpers */

const [parserPriority, parseNodeStackLine] = nodeStackLineParser();

/**
 * Sentry finds a source map by file name, but Cloudflare and local dev name the bundle's files
 * differently. Effect also adds "(definition)" to some lines, which hides the name from the parser.
 */
export const bundledStackLineParser: StackLineParser = [
  parserPriority,
  (line) => {
    const frame = parseNodeStackLine(line.replace(" (definition)", ""));
    const bundledFile = frame?.filename?.match(/[^/]+\.js$/)?.[0];

    return bundledFile ? { ...frame, filename: `app:///${bundledFile}`, in_app: true } : frame;
  },
];

/** Built once per event, because a Worker can't finish one request's fetch from another request. */
const sentryReporter = (dsn: Redacted.Redacted<string>, release: string | undefined) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const environment = yield* Config.String("ALCHEMY_STAGE");
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => makeSentryClient(Redacted.value(dsn), environment, release)),
        (client) => Effect.promise(() => client.flush(2000)),
      );

      return ErrorReporter.layer([
        ErrorReporter.make(({ error, fiber }) => {
          const scope = new Scope();
          const span = fiber.cache.span;
          if (span) {
            scope.setPropagationContext({
              traceId: span.traceId,
              parentSpanId: span.spanId,
              sampleRand: 0,
            });
          }

          client.captureException(error, { mechanism: { type: "effect", handled: false } }, scope);
        }),
      ]);
    }),
  );

const makeSentryClient = (dsn: string, environment: string, release: string | undefined) => {
  const client = new ServerRuntimeClient({
    dsn,
    environment,
    release,
    platform: "javascript",
    integrations: [],
    stackParser: createStackParser(bundledStackLineParser),
    transport: (options) =>
      createTransport(options, async ({ body }) => {
        const response = await fetch(options.url, { method: "POST", body });
        return { statusCode: response.status };
      }),
  });
  client.init();

  return client;
};

/* Logistics */

const DatadogLive = Layer.unwrap(
  Effect.gen(function* () {
    const apiKey = yield* Config.option(Config.Redacted("DD_API_KEY"));
    if (Option.isNone(apiKey)) return Layer.empty;

    const DATADOG_OTLP_URL = "https://cloudflare.integrations.otlp.datadoghq.com";
    const headers = { "dd-api-key": apiKey.value };

    return Alchemy.Telemetry.layerOtlp({
      serviceName: "warpspeed",
      traces: {
        url: `${DATADOG_OTLP_URL}/v1/traces`,
        headers: { ...headers, compute_stats: "true" },
      },
      logs: { url: `${DATADOG_OTLP_URL}/v1/logs`, headers },
    });
  }),
);

const SentryLive = Layer.unwrap(
  Effect.gen(function* () {
    const dsn = yield* Config.option(Config.Redacted("SENTRY_DSN"));
    const release = yield* Config.option(Config.String("SENTRY_RELEASE"));
    if (Option.isNone(dsn)) return Layer.empty;

    return Alchemy.Telemetry.layer(sentryReporter(dsn.value, Option.getOrUndefined(release)));
  }),
);

export const TelemetryLive = Layer.mergeAll(DatadogLive, SentryLive);

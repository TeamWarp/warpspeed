import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Mac from "effect/crypto/Mac";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import { AppSlug, GitHubApp } from "../github/app.ts";
import { decodeEvent, isHandledEvent, type WebhookEvent } from "../github/events.ts";
import { PullRequestLive } from "../durable_objects/pull_request/index.ts";
import { RepositoryLive } from "../durable_objects/repository/index.ts";
import { ReviewRunnerLive } from "../durable_objects/review_runner/index.ts";
import { TelemetryLive } from "../telemetry.ts";
import { Reviewer } from "../workflow/reviewer.ts";
import { ReviewWorkflowLive } from "../workflow/steps.ts";
import { makeEgress } from "./egress.ts";
import { makeRouteEvent } from "./route_event.ts";

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.map(Alchemy.Stage, (stage) => ({
    main: import.meta.url,
    env: { OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${stage}` },
  })),
  Effect.gen(function* () {
    const secret = yield* Config.Redacted("GITHUB_WEBHOOK_SECRET");
    const appSlug = yield* Config.NonEmptyString("GITHUB_APP_SLUG");
    const routeEvent = yield* makeRouteEvent;
    const answerContainer = yield* makeEgress;
    const context = yield* Cloudflare.WorkerExecutionContext;

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const props = yield* context.props;
        if (!Record.isEmptyRecord(props)) return yield* answerContainer(props, request);

        yield* requireWebhookRoute(request);

        const body = yield* readSignedBody(request, secret);
        const event = yield* readEvent(request, body).pipe(Effect.provideService(AppSlug, appSlug));
        yield* logEvent(event);
        yield* routeEvent(event);

        return HttpServerResponse.empty({ status: 202 });
      }).pipe(
        Effect.catchTag("EarlyReply", ({ status }) =>
          Effect.succeed(HttpServerResponse.empty({ status })),
        ),
      ),
    };
  }).pipe(
    Effect.provide(
      ReviewWorkflowLive.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            PullRequestLive,
            RepositoryLive,
            Layer.orDie(GitHubApp.layer),
            TelemetryLive,
          ),
        ),
        Layer.provideMerge(Reviewer.layer),
        Layer.provideMerge(ReviewRunnerLive),
        Layer.provideMerge(Cloudflare.Workflows.NativeEngine),
      ),
    ),
  ),
) {}

/* Helpers */

const requireWebhookRoute = Effect.fnUntraced(function* ({ method, url }: HttpServerRequest) {
  if (method !== "POST" || url !== "/webhooks/github") {
    return yield* new EarlyReply({ status: 404 });
  }
});

const readSignedBody = Effect.fnUntraced(function* (
  request: HttpServerRequest,
  secret: Redacted.Redacted<string>,
) {
  const body = yield* request.arrayBuffer;
  const isSigned = yield* verifySignature(secret, body, request.headers["x-hub-signature-256"]);
  if (!isSigned) return yield* new EarlyReply({ status: 401 });

  return body;
});

export const verifySignature = Effect.fn("verifySignature")(
  function* (secret: Redacted.Redacted<string>, body: ArrayBuffer, header: string | undefined) {
    const signature = header?.match(/^sha256=([0-9a-f]{64})$/)?.[1];
    if (!signature) return false;

    const mac = yield* Mac.Mac;
    const key = yield* Mac.key(Mac.hmacSha256, new TextEncoder().encode(Redacted.value(secret)));
    const tag = yield* Effect.fromResult(Hex.decode(signature));

    return yield* mac.verify(key, tag, new Uint8Array(body));
  },
  Effect.orDie,
  Effect.provide(Mac.layerWebCrypto),
);

const readEvent = Effect.fnUntraced(function* ({ headers }: HttpServerRequest, body: ArrayBuffer) {
  const name = headers["x-github-event"];
  if (!isHandledEvent(name)) return yield* new EarlyReply({ status: 202 });

  return yield* decodeEvent({
    name,
    delivery: headers["x-github-delivery"],
    payload: new TextDecoder().decode(body),
  }).pipe(
    Effect.tapError(({ message }) => Effect.logWarning(`Unexpected ${name} webhook`, message)),
    Effect.mapError(() => new EarlyReply({ status: 400 })),
  );
});

const logEvent = Effect.fnUntraced(function* ({ name, delivery, payload }: WebhookEvent) {
  const attributes = Record.filter(
    {
      "github.delivery": delivery,
      "github.event": name,
      "github.action": "action" in payload ? payload.action : undefined,
      "github.repository": payload.repository.full_name,
    },
    Predicate.isNotUndefined,
  );

  yield* Effect.annotateCurrentSpan(attributes);
  yield* Effect.log("Webhook received").pipe(Effect.annotateLogs(attributes));
});

/* Errors */

class EarlyReply extends Data.TaggedError("EarlyReply")<{ readonly status: number }> {}

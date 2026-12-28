import * as Array from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import { absurd } from "effect/Function";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type EgressAccess, EgressRule, REVIEW_MODEL } from "../container/index.ts";
import { GitHubApp } from "../github/app.ts";

/** Decides what the container can reach. */
export const makeEgress = Effect.gen(function* () {
  const app = yield* GitHubApp;
  const modelKey = yield* Config.option(Config.Redacted("ANTHROPIC_API_KEY"));

  /* Public */

  const answerContainer = Effect.fn("answerContainer")(
    function* (props: unknown, request: HttpServerRequest) {
      const rule = yield* Schema.decodeUnknownEffect(EgressRule)(props);

      switch (rule._tag) {
        case "GitHub":
          return yield* fetchFromGitHub(rule, request);
        case "Model":
          return yield* askModel(request);
        case "Blocked":
          return REFUSED;
        default:
          return absurd<never>(rule);
      }
    },
    (answer) => Effect.withErrorReporting(answer),
    Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 502 }))),
  );

  /* Private */

  const fetchFromGitHub = Effect.fnUntraced(function* (
    { installationId, repositoryId, repository }: GitHubAccess,
    request: HttpServerRequest,
  ) {
    const canSend = Array.contains(
      [
        `GET /${repository}.git/info/refs?service=git-upload-pack`,
        `POST /${repository}.git/git-upload-pack`,
      ],
      toRoute(request),
    );
    if (!canSend) return REFUSED;

    const token = yield* app.readOnlyTokenFor(installationId, repositoryId);
    const credentials = Base64.encode(`x-access-token:${Redacted.value(token)}`);

    return yield* forwardRequest("https://github.com", request, {
      headers: ["accept", "content-encoding", "content-type", "git-protocol", "user-agent"],
      credentials: { authorization: `Basic ${credentials}` },
    });
  });

  const askModel = Effect.fnUntraced(function* (request: HttpServerRequest) {
    const canSend = toRoute(request) === REVIEW_MODEL.route;
    if (!canSend || Option.isNone(modelKey)) return REFUSED;

    return yield* forwardRequest(REVIEW_MODEL.origin, request, {
      headers: ["accept", "anthropic-beta", "anthropic-version", "content-type", "user-agent"],
      credentials: { "x-api-key": Redacted.value(modelKey.value) },
    });
  });

  return answerContainer;
});

/* Helpers */

const REFUSED = HttpServerResponse.empty({ status: 403 });

const toRoute = ({ method, url }: HttpServerRequest) => `${method} ${url}`;

const forwardRequest = Effect.fnUntraced(function* (
  origin: string,
  request: HttpServerRequest,
  {
    headers: allowedHeaders,
    credentials,
  }: {
    readonly headers: ReadonlyArray<string>;
    readonly credentials: Readonly<Record<string, string>>;
  },
) {
  const url = `${origin}${request.url}`;
  const headers = { ...pickHeaders(request.headers, allowedHeaders), ...credentials };
  const response = yield* (
    request.method === "GET"
      ? HttpClient.get(url, { headers })
      : HttpClient.post(url, { headers, body: yield* readBody(request) })
  ).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );

  return toStreamedResponse(response);
});

const readBody = ({ arrayBuffer, headers }: HttpServerRequest) =>
  Effect.map(arrayBuffer, (body) =>
    HttpBody.uint8Array(new Uint8Array(body), headers["content-type"]),
  );

const pickHeaders = (headers: Headers.Headers, names: ReadonlyArray<string>) =>
  Record.getSomes(Record.fromIterableWith(names, (name) => [name, Headers.get(headers, name)]));

const RESPONSE_HEADERS = [
  "content-type",
  "request-id",
  "retry-after",
  "retry-after-ms",
  "x-should-retry",
];

/** A pack can be hundreds of megabytes, so Cloudflare streams it without running our code on it. */
const toStreamedResponse = (response: HttpClientResponse.HttpClientResponse) =>
  HttpServerResponse.raw(
    Option.getOrUndefined(HttpClientResponse.toWeb(response))?.body ?? undefined,
    { status: response.status, headers: pickHeaders(response.headers, RESPONSE_HEADERS) },
  );

/* Types */

type GitHubAccess = Extract<EgressAccess, { readonly _tag: "GitHub" }>;

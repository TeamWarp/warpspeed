import { describe, expect, spyOn, test } from "bun:test";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Array from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import { HttpClientError, TransportError } from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as String from "effect/String";
import { makeEgress } from "../../src/api/egress.ts";
import { EGRESS_HOSTS, type EgressRule } from "../../src/container/index.ts";
import { openReviewSession, ReviewModel } from "../../src/container/session.ts";
import { effect, errorsReportedDuring } from "../support/effect.ts";
import {
  INSTALLATION_ID,
  makeFakeGitHub,
  READ_ONLY_TOKEN,
  REPOSITORY,
  REPOSITORY_ID,
} from "../support/fake_github.ts";

const GITHUB: EgressRule = {
  _tag: "GitHub",
  installationId: INSTALLATION_ID,
  repositoryId: REPOSITORY_ID,
  repository: REPOSITORY,
};
const MODEL: EgressRule = { _tag: "Model" };
const BLOCKED: EgressRule = { _tag: "Blocked" };

const REFS = "/acme/app.git/info/refs?service=git-upload-pack";
const MODEL_ROUTE = "/v1/messages?beta=true";

const makeInternet = Effect.fnUntraced(function* ({
  environment = { ANTHROPIC_API_KEY: "real-key" } as Record<string, string>,
  answer = (): Response => new Response("answer"),
  isDown = false,
} = {}) {
  const github = makeFakeGitHub();
  const forwarded: Array<ForwardedRequest> = [];
  const answerContainer = yield* makeEgress.pipe(
    Effect.provide(
      ConfigProvider.layerAdd(ConfigProvider.fromUnknown(environment)).pipe(
        Layer.provideMerge(github.layer),
      ),
    ),
  );
  const internet = HttpClient.make((request, url) => {
    const { body } = request;
    forwarded.push({
      route: `${request.method} ${url}`,
      headers: { ...request.headers },
      body: body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : null,
    });
    return isDown
      ? Effect.fail(new HttpClientError({ reason: new TransportError({ request }) }))
      : Effect.sync(() => HttpClientResponse.fromWeb(request, answer()));
  });

  const sendRequest = (props: unknown, request: Request) =>
    answerContainer(props, HttpServerRequest.fromWeb(request)).pipe(
      Effect.map((response) => HttpServerResponse.toWeb(response)),
      Effect.provideService(HttpClient.HttpClient, internet),
    );
  const send = (props: unknown, method: string, url: string, init: RequestInit = {}) =>
    sendRequest(props, new Request(`http://any.internal${url}`, { method, ...init }));

  return { github, forwarded, sendRequest, send };
});

describe("GitHub", () => {
  test(
    "gets a read-only token for this one repository, and only the headers Git needs",
    effect(function* () {
      const { github, forwarded, send } = yield* makeInternet();
      const headers = {
        "git-protocol": "version=2",
        "user-agent": "git/2.47.3",
        authorization: "Basic stolen",
        cookie: "stolen",
      };
      yield* send(GITHUB, "GET", REFS, { headers });
      yield* send(GITHUB, "POST", "/acme/app.git/git-upload-pack", {
        headers: { ...headers, "content-encoding": "gzip", "content-type": "application/x-git" },
        body: "wants",
      });

      const authorization = `Basic ${btoa(`x-access-token:${READ_ONLY_TOKEN}`)}`;
      expect(forwarded).toEqual([
        {
          route: `GET https://github.com${REFS}`,
          headers: { "git-protocol": "version=2", "user-agent": "git/2.47.3", authorization },
          body: null,
        },
        {
          route: "POST https://github.com/acme/app.git/git-upload-pack",
          headers: {
            "git-protocol": "version=2",
            "user-agent": "git/2.47.3",
            "content-encoding": "gzip",
            "content-type": "application/x-git",
            "content-length": "5",
            authorization,
          },
          body: "wants",
        },
      ]);
      expect(github.requests).toEqual([`POST /app/installations/${INSTALLATION_ID}/access_tokens`]);
    }),
  );

  test.each([
    ["pushing", "GET", "/acme/app.git/info/refs?service=git-receive-pack"],
    ["pushing without asking first", "POST", "/acme/app.git/git-receive-pack"],
    ["another repository", "GET", "/acme/secrets.git/info/refs?service=git-upload-pack"],
    ["a repository whose name starts the same", "POST", "/acme/app.git.evil/git-upload-pack"],
    ["a path that climbs out", "POST", "/acme/app.git/../secrets.git/git-upload-pack"],
    ["an encoded path", "POST", "/acme/app.git%2F..%2Fsecrets.git/git-upload-pack"],
    ["extra parameters", "GET", `${REFS}&service=git-receive-pack`],
    ["GitHub's API", "GET", "/repos/acme/app"],
    ["a model call", "POST", MODEL_ROUTE],
  ])(
    "refuses %s",
    effect(function* (_, method, url) {
      const { github, forwarded, send } = yield* makeInternet();
      const response = yield* send(GITHUB, method, url);

      expect(response.status).toBe(403);
      expect([...forwarded, ...github.requests]).toEqual([]);
    }),
  );
});

const ONLY_FOR_BROWSERS = "anthropic-dangerous-direct-browser-access";

const ANSWER_FROM_ANTHROPIC = Array.join(
  Array.map(
    [
      {
        type: "message_start",
        message: { id: "msg_1", role: "assistant", content: [], usage: { input_tokens: 1 } },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Read it." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ],
    (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  ),
  "",
);

const passPiRequestsTo = (answer: (request: Request) => Effect.Effect<Response>) =>
  Effect.gen(function* () {
    const requests: Array<Request> = [];
    const answerFetch = (url: string, init?: RequestInit) => {
      const request = new Request(url, init);
      requests.push(request.clone());
      return Effect.runPromise(answer(request));
    };
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(globalThis, "fetch").mockImplementation(answerFetch as unknown as typeof fetch),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );

    return requests;
  });

describe("the model", () => {
  test(
    "answers the request Pi really makes, with every Anthropic header it needs",
    effect(function* () {
      const { forwarded, sendRequest } = yield* makeInternet({
        answer: () =>
          new Response(ANSWER_FROM_ANTHROPIC, { headers: { "content-type": "text/event-stream" } }),
      });
      const requests = yield* passPiRequestsTo((request) => sendRequest(MODEL, request));
      const session = yield* openReviewSession({ systemPrompt: "Review.", tools: [] }).pipe(
        Effect.provide(Layer.merge(BunServices.layer, ReviewModel.layer)),
      );
      yield* Effect.promise(() => session.prompt("Review this."));

      expect(session.getLastAssistantText()).toBe("Read it.");
      expect(requests).toHaveLength(1);
      expect(new URL(requests[0]!.url).host).toBe(EGRESS_HOSTS.Model);

      const anthropicHeadersIn = (headers: Iterable<[string, string]>) =>
        Record.filter(
          Record.fromEntries(headers),
          (_, name) => String.startsWith("anthropic-")(name) && name !== ONLY_FOR_BROWSERS,
        );
      expect(anthropicHeadersIn(Object.entries(forwarded[0]!.headers))).toEqual(
        anthropicHeadersIn(requests[0]!.headers),
      );
      expect(forwarded[0]?.body).toBe(yield* Effect.promise(() => requests[0]!.text()));
    }),
  );

  test(
    "gets the real key instead of the placeholder",
    effect(function* () {
      const { forwarded, send } = yield* makeInternet();
      yield* send(MODEL, "POST", MODEL_ROUTE, {
        headers: {
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "effort",
          "content-type": "application/json",
          "x-api-key": "replaced-by-the-worker",
          authorization: "Bearer stolen",
        },
        body: "{}",
      });

      expect(forwarded).toEqual([
        {
          route: `POST https://api.anthropic.com${MODEL_ROUTE}`,
          headers: {
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "effort",
            "content-type": "application/json",
            "content-length": "2",
            "x-api-key": "real-key",
          },
          body: "{}",
        },
      ]);
    }),
  );

  test(
    "passes on what Pi needs to retry, and nothing about our account",
    effect(function* () {
      const { send } = yield* makeInternet({
        answer: () =>
          new Response("overloaded", {
            status: 529,
            headers: { "retry-after": "3", "anthropic-organization-id": "ours" },
          }),
      });
      const response = yield* send(MODEL, "POST", MODEL_ROUTE, { body: "{}" });

      expect(response.status).toBe(529);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(response.headers.has("anthropic-organization-id")).toBe(false);
      expect(yield* Effect.promise(() => response.text())).toBe("overloaded");
    }),
  );

  test(
    "answers piece by piece, as the model writes",
    effect(function* () {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const { send } = yield* makeInternet({ answer: () => new Response(readable) });
      const response = yield* send(MODEL, "POST", MODEL_ROUTE, { body: "{}" });
      const writer = writable.getWriter();
      void writer.write(new TextEncoder().encode("first"));

      const { value, done } = yield* Effect.promise(() => response.body!.getReader().read());
      expect(new TextDecoder().decode(value)).toBe("first");
      expect(done).toBe(false);
    }),
  );

  test.each([
    ["another endpoint", "POST", "/v1/files"],
    ["listing models", "GET", "/v1/models"],
    ["fetching code", "GET", REFS],
  ])(
    "refuses %s",
    effect(function* (_, method, url) {
      const { forwarded, send } = yield* makeInternet();

      expect((yield* send(MODEL, method, url)).status).toBe(403);
      expect(forwarded).toEqual([]);
    }),
  );
});

test.each<[string, Record<string, string>]>([
  ["is missing", {}],
  ["is blank, like a secret that CI doesn't have", { ANTHROPIC_API_KEY: "" }],
])(
  "nothing can be deployed when the model's key %s",
  effect(function* (_, environment) {
    expect(Exit.isFailure(yield* Effect.exit(makeInternet({ environment })))).toBe(true);
  }),
);

test.each([
  ["fetching", "GET", REFS],
  ["the model", "POST", MODEL_ROUTE],
])(
  "refuses %s once access is taken away",
  effect(function* (_, method, url) {
    const { github, forwarded, send } = yield* makeInternet();

    expect((yield* send(BLOCKED, method, url)).status).toBe(403);
    expect([...forwarded, ...github.requests]).toEqual([]);
  }),
);

test.each<[string, unknown, string, boolean]>([
  ["the other side can't be reached", GITHUB, REFS, true],
  ["GitHub won't give a token", { ...GITHUB, repositoryId: 99 }, REFS, false],
  ["the access makes no sense", { _tag: "Everything" }, REFS, false],
])(
  "answers with a server error and reports it when %s",
  effect(function* (_, props, url, isDown) {
    const { send } = yield* makeInternet({ isDown });
    let status = 0;
    const reported = yield* errorsReportedDuring(
      Effect.tap(send(props, "GET", url), (response) =>
        Effect.sync(() => void (status = response.status)),
      ),
    );

    expect(status).toBe(502);
    expect(reported).toHaveLength(1);
  }),
);

interface ForwardedRequest {
  readonly route: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

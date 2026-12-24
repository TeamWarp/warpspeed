import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Tracer from "effect/Tracer";
import { gitHubHttpClient } from "../../src/github/http.ts";
import { effect } from "../support/effect.ts";

const responseHeaders = { "x-ratelimit-remaining": "14999", "x-ratelimit-resource": "core" };
const network = HttpClient.make((request) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(request, new Response("{}", { headers: responseHeaders })),
  ),
);

test(
  "every request's trace says how much of the rate limit is left, and never the token",
  effect(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* gitHubHttpClient.pipe(
      Effect.flatMap((http) => http.get("/rate_limit", { headers: { authorization: "secret" } })),
      Effect.provideService(HttpClient.HttpClient, network),
      Effect.withTracer(tracer),
    );

    const attributes = Object.fromEntries(spans.flatMap((span) => [...span.attributes]));
    expect(attributes).toMatchObject({
      "http.response.header.x-ratelimit-remaining": "14999",
      "http.response.header.x-ratelimit-resource": "core",
    });
    expect(JSON.stringify(attributes)).not.toContain("secret");
  }),
);

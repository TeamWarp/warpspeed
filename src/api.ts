/*
1. Worker receives webhook event
2. Verify webhook signature
3. Parse request body and make sure each request conforms to the shape we expect
   This could be a file with different schemas for the payload type?
4. Extract PR number from request body (I am assuming this is on each payload)
4. Load the approval policy file from the repo root (or folder?)
   I wonder if there's an easy way to get this without cloning the repo? If we can't get it from some simple API call above
   we might have to check the repo inside the container snapshot? I also think it's okay if we review something and this file changes
5. Create a review policy service that will extract a set of deterministic rules from the YML file
6. Determine if we can launch D.O. from policy (new commits allowed or only manual tags? allowed when pr is switch from draft to ready for review? etc)
   We are kind of doing something similar inside the DO, maybe we just eat the cost of spinning up a DO and do these checks there?
*/

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { decodePayload } from "./github/events.ts";
import { verifySignature } from "./github/signature.ts";
import { TelemetryLive } from "./telemetry.ts";
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    const secret = yield* Config.Redacted("GITHUB_WEBHOOK_SECRET");

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        if (request.method !== "POST" || request.url !== "/webhooks/github") {
          return HttpServerResponse.empty({ status: 404 });
        }

        const body = yield* request.arrayBuffer;
        const isSigned = yield* verifySignature(
          secret,
          body,
          request.headers["x-hub-signature-256"],
        );
        if (!isSigned) return HttpServerResponse.empty({ status: 401 });

        const payload = yield* decodePayload(new TextDecoder().decode(body)).pipe(Effect.option);
        if (Option.isNone(payload)) return HttpServerResponse.empty({ status: 400 });

        const attributes = Record.filter(
          {
            "github.delivery": request.headers["x-github-delivery"],
            "github.event": request.headers["x-github-event"],
            "github.action": payload.value.action,
            "github.repository": payload.value.repository?.full_name,
          },
          Predicate.isNotUndefined,
        );
        yield* Effect.annotateCurrentSpan(attributes);
        yield* Effect.log("Webhook received").pipe(Effect.annotateLogs(attributes));

        // TODO: Save the event before acknowledging it. GitHub doesn't redeliver, so a 202 here loses it.
        return HttpServerResponse.empty({ status: 202 });
      }),
    };
  }).pipe(Effect.provide(TelemetryLive)),
) {}

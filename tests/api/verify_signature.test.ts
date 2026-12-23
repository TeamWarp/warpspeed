import { expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { verifySignature } from "../../src/api/index.ts";
import { effect } from "../support/effect.ts";

// The example from https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
const SECRET = "It's a Secret to Everybody";
const BODY = "Hello, World!";
const DIGEST = "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

const verifyDelivery = (secret: string, body: string, header: string | undefined) =>
  verifySignature(Redacted.make(secret), new TextEncoder().encode(body).buffer, header).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
  );

test(
  "accepts a delivery that GitHub signed",
  effect(function* () {
    expect(yield* verifyDelivery(SECRET, BODY, `sha256=${DIGEST}`)).toBe(true);
  }),
);

test.each([
  ["another secret", "guess", BODY, `sha256=${DIGEST}`],
  ["a changed body", SECRET, "Hello, World?", `sha256=${DIGEST}`],
  ["a changed signature", SECRET, BODY, `sha256=${DIGEST.replace("7", "8")}`],
  ["a shortened signature", SECRET, BODY, `sha256=${DIGEST.slice(2)}`],
  ["a signature without its prefix", SECRET, BODY, DIGEST],
  ["a SHA-1 signature", SECRET, BODY, `sha1=${DIGEST.slice(0, 40)}`],
  ["no signature", SECRET, BODY, undefined],
])(
  "refuses a delivery with %s",
  effect(function* (_, secret, body, header) {
    expect(yield* verifyDelivery(secret, body, header)).toBe(false);
  }),
);

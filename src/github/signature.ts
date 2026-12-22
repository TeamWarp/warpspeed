import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

const SIGNATURE_HEADER = /^sha256=([0-9a-f]{64})$/;

export const verifySignature = Effect.fn("verifySignature")(function* (
  secret: Redacted.Redacted<string>,
  body: ArrayBuffer,
  header: string | undefined,
) {
  const signature = header?.match(SIGNATURE_HEADER)?.[1];
  if (!signature) return false;

  return yield* Effect.promise(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(Redacted.value(secret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );

    return crypto.subtle.verify("HMAC", key, Uint8Array.fromHex(signature), body);
  });
});

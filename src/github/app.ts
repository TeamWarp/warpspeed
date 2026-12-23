import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as KeyFormat from "effect/crypto/KeyFormat";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type GitHubError, gitHubHttpClient, toGitHubError } from "./http.ts";

const RS256 = Signature.rsaPkcs1v15({ hash: Digest.sha256, modulusLength: 2048 });

const PrivateKey = Schema.SignaturePrivateKeyFromFormat(KeyFormat.pem(KeyFormat.pkcs1), RS256);

const Claims = Schema.Struct({
  iss: Schema.String,
  iat: Schema.Int,
  exp: Schema.Int,
});

const requiredPermission = <const Levels extends ReadonlyArray<string>>(
  name: string,
  levels: Levels,
) => {
  const message = `The GitHub App needs its ${name} permission approved (${levels[0]})`;

  return Schema.Literals(levels).annotate({ message }).annotateKey({ messageMissingKey: message });
};

const AccessToken = Schema.Struct({
  token: Schema.RedactedFromValue(Schema.String),
  permissions: Schema.Struct({
    contents: requiredPermission("Contents", ["read", "write"]),
    checks: requiredPermission("Checks", ["write"]),
    statuses: requiredPermission("Commit statuses", ["read", "write"]),
  }),
});

export class GitHubApp extends Context.Service<
  GitHubApp,
  {
    tokenFor(installationId: number): Effect.Effect<Redacted.Redacted<string>, GitHubError>;
  }
>()("warpspeed/github/GitHubApp") {
  static readonly layer = Layer.effect(
    GitHubApp,
    Effect.gen(function* () {
      const appId = yield* Config.NonEmptyString("GITHUB_APP_ID");
      const privateKey = yield* Config.schema(PrivateKey, "GITHUB_APP_PRIVATE_KEY");
      const signature = yield* Signature.Signature;
      const http = yield* gitHubHttpClient;

      const tokenFor = Effect.fn("GitHubApp.tokenFor")(
        function* (installationId: number) {
          const jwt = yield* signJwt(appId, privateKey);
          const { token } = yield* HttpClientRequest.post(
            `/app/installations/${installationId}/access_tokens`,
          ).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bearerToken(jwt),
            http.execute,
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(AccessToken, { errors: "all" })),
          );

          return token;
        },
        Effect.provideService(Signature.Signature, signature),
        Effect.mapError(toGitHubError),
      );

      return GitHubApp.of({ tokenFor });
    }),
  ).pipe(Layer.provide(Signature.layerWebCrypto));
}

/* Helpers */

const signJwt = Effect.fnUntraced(function* (appId: string, key: Signature.PrivateKey) {
  const now = yield* DateTime.now;
  const claims = {
    iss: appId,
    iat: DateTime.toEpochSeconds(DateTime.subtract(now, { minutes: 1 })),
    exp: DateTime.toEpochSeconds(DateTime.add(now, { minutes: 9 })),
  };

  return yield* Jwt.sign(Claims, claims, {
    _tag: "PrivateKey",
    algorithm: "RS256",
    kid: undefined,
    key,
  });
});

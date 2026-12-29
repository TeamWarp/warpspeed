import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as KeyFormat from "effect/crypto/KeyFormat";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { failWithGitHubError, type GitHubError, gitHubHttpClient } from "./http.ts";

export class GitHubApp extends Context.Service<
  GitHubApp,
  {
    getAppSlug(): Effect.Effect<string, GitHubError>;
    tokenFor(installationId: number): Effect.Effect<Redacted.Redacted<string>, GitHubError>;
    readOnlyTokenFor(
      installationId: number,
      repositoryId: number,
    ): Effect.Effect<Redacted.Redacted<string>, GitHubError>;
  }
>()("warpspeed/github/GitHubApp") {
  static readonly layer = Layer.effect(
    GitHubApp,
    Effect.gen(function* () {
      const appId = yield* Config.NonEmptyString("GITHUB_APP_ID");
      const privateKey = yield* Config.schema(PrivateKey, "GITHUB_APP_PRIVATE_KEY");
      const signature = yield* Signature.Signature;
      const http = yield* gitHubHttpClient;
      const savedTokens = yield* Ref.make(HashMap.empty<string, ExpiringToken>());

      /* Public */

      const getAppSlug = Effect.fn("GitHubApp.getAppSlug")(function* () {
        const { slug } = yield* requestAsApp(HttpClientRequest.get("/app"), AppDetails);

        return slug;
      });

      const tokenFor = Effect.fn("GitHubApp.tokenFor")((installationId: number) =>
        reuseToken(`${installationId}`, requestToken(installationId)),
      );

      const readOnlyTokenFor = Effect.fn("GitHubApp.readOnlyTokenFor")(
        (installationId: number, repositoryId: number) =>
          reuseToken(
            `${installationId}/${repositoryId}`,
            requestReadOnlyToken(installationId, repositoryId),
          ),
      );

      /* Private */

      const requestAsApp = <S extends Schema.ConstraintDecoder<unknown>>(
        request: HttpClientRequest.HttpClientRequest,
        schema: S,
      ) =>
        Effect.gen(function* () {
          const jwt = yield* signJwt(appId, privateKey);

          return yield* request.pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bearerToken(jwt),
            http.execute,
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema, { errors: "all" })),
          );
        }).pipe(
          Effect.provideService(Signature.Signature, signature),
          Effect.catch(failWithGitHubError),
        );

      const requestToken = Effect.fn("GitHubApp.requestToken")((installationId: number) =>
        requestAsApp(postAccessToken(installationId), AccessToken),
      );

      const requestReadOnlyToken = Effect.fn("GitHubApp.requestReadOnlyToken")(
        (installationId: number, repositoryId: number) =>
          requestAsApp(
            HttpClientRequest.bodyJsonUnsafe(postAccessToken(installationId), {
              repository_ids: [repositoryId],
              permissions: { contents: "read" },
            }),
            ReadOnlyToken,
          ),
      );

      const reuseToken = Effect.fnUntraced(function* <E>(
        key: string,
        requestNewToken: Effect.Effect<ExpiringToken, E>,
      ) {
        const saved = HashMap.get(yield* Ref.get(savedTokens), key);
        if (Option.isSome(saved) && (yield* tokenOutlastsEvaluation(saved.value))) {
          return saved.value.token;
        }

        const newToken = yield* requestNewToken;
        yield* Ref.update(savedTokens, HashMap.set(key, newToken));

        return newToken.token;
      });

      return GitHubApp.of({ getAppSlug, tokenFor, readOnlyTokenFor });
    }),
  ).pipe(Layer.provide(Signature.layerWebCrypto));
}

export class AppSlug extends Context.Service<AppSlug, string>()("warpspeed/github/AppSlug") {
  static readonly layer = Layer.effect(AppSlug, Config.NonEmptyString("GITHUB_APP_SLUG"));
}

/** Only for deploying. The Worker gets the result, so a webhook never has to wait for GitHub. */
export const AppSlugConfig = ConfigProvider.layerAdd(
  Effect.gen(function* () {
    const { getAppSlug } = yield* GitHubApp;
    const appSlug = yield* getAppSlug().pipe(Effect.mapError(toConfigError));

    return ConfigProvider.fromUnknown({ GITHUB_APP_SLUG: appSlug });
  }),
  { asPrimary: true },
).pipe(Layer.provide(GitHubApp.layer));

/* Helpers */

const postAccessToken = (installationId: number) =>
  HttpClientRequest.post(`/app/installations/${installationId}/access_tokens`);

const tokenOutlastsEvaluation = ({ expires_at }: ExpiringToken) =>
  DateTime.isFuture(DateTime.subtract(expires_at, { minutes: 5 }));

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

const toConfigError = (cause: GitHubError) => {
  const advice = "Check that GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY belong to the same App.";
  const message = `Couldn't look up the GitHub App. ${advice} ${cause.message}`;

  return new Config.ConfigError(new ConfigProvider.SourceError({ message, cause }));
};

/* Schemas */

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
  expires_at: Schema.DateTimeUtcFromString,
  permissions: Schema.Struct({
    contents: requiredPermission("Contents", ["read", "write"]),
    pull_requests: requiredPermission("Pull requests", ["write"]),
    checks: requiredPermission("Checks", ["write"]),
    statuses: requiredPermission("Commit statuses", ["read", "write"]),
  }),
});

const ReadOnlyToken = Schema.Struct({
  ...AccessToken.fields,
  permissions: Schema.Struct({ contents: Schema.Literal("read") }),
});

const AppDetails = Schema.Struct({ slug: Schema.NonEmptyString });

/* Types */

type ExpiringToken = Pick<typeof AccessToken.Type, "token" | "expires_at">;

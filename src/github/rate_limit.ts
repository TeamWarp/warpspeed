import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as Headers from "effect/http/Headers";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Number from "effect/Number";
import * as Option from "effect/Option";

const REFUSAL_STATUSES = [403, 429];

/* Public */

/** https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit */
export const findRateLimitWait = Effect.fnUntraced(function* (error: Error) {
  const refusal = yield* findRefusal(error);
  if (Option.isNone(refusal)) return Option.none();

  const { headers, explanation } = refusal.value;
  const now = yield* Clock.currentTimeMillis;

  return parseRetryAfterHeader(headers).pipe(
    Option.orElse(() => parseRateLimitReset(headers)),
    Option.map((retryAfter) => Headers.retryAfterDelay(retryAfter, now)),
    Option.orElse(() =>
      /rate limit|submitted too quickly/i.test(explanation)
        ? Option.some(Duration.minutes(1))
        : Option.none(),
    ),
  );
});

/* Helpers */

/** GraphQL can refuse with a 200 status, so its errors count whatever the status. */
const findRefusal = (error: unknown): Effect.Effect<Option.Option<Refusal>> => {
  if (HttpClientError.isHttpClientError(error)) return findRestRefusal(error);
  if (!GraphQLClientError.isGraphQLClientError(error)) return Effect.succeedNone;

  const { reason } = error;
  if (reason._tag === "TransportError") return findRefusal(reason.cause);
  if (reason._tag !== "ResponseError") return Effect.succeedNone;

  return Effect.succeedSome({
    headers: reason.headers ?? Headers.empty,
    explanation: reason.message,
  });
};

const findRestRefusal = Effect.fnUntraced(function* ({
  response,
}: HttpClientError.HttpClientError) {
  if (!response || !Array.contains(REFUSAL_STATUSES, response.status)) return Option.none();

  const explanation = yield* Effect.orElseSucceed(response.text, () => "");
  return Option.some({ headers: response.headers, explanation });
});

const parseRetryAfterHeader = (headers: Headers.Headers) =>
  Option.flatMap(Option.fromNullishOr(headers["retry-after"]), (value) =>
    Option.getSuccess(Headers.parseRetryAfter(value)),
  );

const parseRateLimitReset = (headers: Headers.Headers) =>
  headers["x-ratelimit-remaining"] === "0"
    ? Option.map(Number.parse(headers["x-ratelimit-reset"] ?? ""), (epochSeconds) =>
        Headers.retryAfterDateTime(DateTime.makeUnsafe(epochSeconds * 1000)),
      )
    : Option.none();

/* Types */

interface Refusal {
  readonly headers: Headers.Headers;
  readonly explanation: string;
}

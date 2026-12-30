import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Yaml from "effect/encoding/Yaml";
import { identity } from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as String from "effect/String";
import * as Struct from "effect/Struct";

/* Public */

export const POLICY_PATH = "warpspeed.yml";

export const parsePolicy = Effect.fn("parsePolicy")(
  function* (text: string) {
    const document = yield* Effect.fromResult(Yaml.parse(text));
    return yield* decodePolicy(document);
  },
  Effect.mapError(({ message }) => new InvalidPolicy({ message })),
);

/* Helpers */

const closesEveryGroup = (pattern: string) => {
  const syntax = String.replaceAll(pattern, /\\./g, "");
  const count = (bracket: string) => String.split(syntax, bracket).length;

  return count("{") === count("}") && count("[") === count("]");
};

const haveUniqueNames = (rules: ReadonlyArray<Rule>) =>
  Array.dedupe(Array.map(rules, Struct.get("name"))).length === rules.length;

/* Schemas */

const Pattern = Schema.NonEmptyString.check(
  Schema.makeFilter(closesEveryGroup, { message: 'Close every "{" and "["' }),
);

const PathPattern = Pattern.check(
  Schema.isPattern(/^[^/!]/, {
    message: 'Write paths from the repository root, without a leading "/" or "!"',
  }),
  Schema.isPattern(/[^/]$/, { message: 'End a folder with "/**" to match the files inside it' }),
);

const Username = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const Team = Schema.TemplateLiteral([Username, "/", Username]);
const Bot = Schema.TemplateLiteral([Username, "[bot]"]);

const Approver = Schema.String.check(
  Schema.makeFilter(Schema.is(Schema.Union([Username, Team])), {
    message: 'Use a username like "ana" or a team like "acme/payments"',
  }),
);

const Author = Schema.String.check(
  Schema.makeFilter(Schema.is(Schema.Union([Username, Team, Bot])), {
    message: 'Use a username like "ana", a team like "acme/payments" or a bot like "renovate[bot]"',
  }),
);

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const OffByDefault = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)));
const OnByDefault = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)));

const StaleDismissal = Schema.Struct({ people: OffByDefault, app: OnByDefault });

const StaleDismissalOrBoolean = Schema.Union([Schema.Boolean, StaleDismissal]).pipe(
  Schema.decodeTo(
    Schema.toType(StaleDismissal),
    SchemaTransformation.transform({
      decode: (setting) =>
        Predicate.isBoolean(setting) ? { people: setting, app: setting } : setting,
      encode: identity<boolean | typeof StaleDismissal.Type>,
    }),
  ),
);

const Condition = Schema.Struct({
  opened_by: Schema.optionalKey(Schema.NonEmptyArray(Author)),
  only_authors: Schema.optionalKey(Schema.NonEmptyArray(Author)),
  base: Schema.optionalKey(Schema.NonEmptyArray(Pattern)),
  max_lines: Schema.optionalKey(PositiveInt),
}).check(Schema.isMinProperties(1, { message: "Add at least one condition" }));

const AutoApprove = Schema.Struct({
  ...Condition.fields,
  skip_review: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(
    ({ skip_review, ...conditions }) => skip_review === true || Struct.keys(conditions).length > 0,
    { message: "Add at least one condition or set skip_review: true" },
  ),
);

const Rule = Schema.Struct({
  name: Schema.NonEmptyString,
  paths: Schema.NonEmptyArray(PathPattern),
  if: Schema.optionalKey(Condition),
  unless: Schema.optionalKey(Condition),
  approvals: PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  approvers: Schema.optionalKey(Schema.NonEmptyArray(Approver)),
  fallback: Schema.optionalKey(Schema.Literal("anyone")),
  auto_approve: Schema.optionalKey(AutoApprove),
  dismiss_stale: StaleDismissalOrBoolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

const Policy = Schema.Struct({
  version: Schema.Literal(1),
  mode: Schema.Literals(["observe", "enforce"]),
  review_policy: Schema.Struct({
    run: Schema.Literals(["once", "every_push", "manual"]),
    drafts: OffByDefault,
    branches: Schema.optionalKey(Schema.NonEmptyArray(Pattern)),
    ignore_paths: Schema.Array(PathPattern).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
    ignore_checks: Schema.Array(Schema.NonEmptyString).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
    ),
  }),
  rules: Schema.NonEmptyArray(Rule).check(
    Schema.makeFilter(haveUniqueNames, { message: "Give every rule a different name" }),
  ),
});

export const isTeam = Schema.is(Team);

const decodePolicy = Schema.decodeUnknownEffect(Policy, {
  onExcessProperty: "error",
  errors: "all",
});

/* Types */

export type Team = typeof Team.Type;
export type Condition = typeof Condition.Type;
export type Rule = typeof Rule.Type;
export type Policy = typeof Policy.Type;

/* Errors */

export class InvalidPolicy extends Schema.TaggedError<InvalidPolicy>()("InvalidPolicy", {
  message: Schema.String,
}) {}

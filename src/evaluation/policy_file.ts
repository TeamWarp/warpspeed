import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import * as Option from "effect/Option";
import { GitHub } from "../github/client.ts";
import type { Revision } from "../policy/decide_approval.ts";
import { parsePolicy, type Policy, POLICY_PATH } from "../policy/schema.ts";

export interface Proposal {
  readonly isBroken: boolean;
  readonly message: string;
}

export const loadPolicy = Effect.fn("loadPolicy")(function* (commit?: string) {
  const github = yield* GitHub;
  const file = yield* github.getFile(POLICY_PATH, commit);

  return yield* Effect.transposeOption(Option.map(file, parsePolicy));
});

export const reviewProposedPolicy = Effect.fn("reviewProposedPolicy")(
  function* ({ base, head }: Revision) {
    const policy = yield* loadPolicy(head);
    if (Option.isNone(policy)) {
      return Option.some<Proposal>({
        isBroken: false,
        message: `This change removes ${POLICY_PATH}, so pull requests won't be checked anymore.`,
      });
    }

    const github = yield* GitHub;
    const { files, requiredChecks } = yield* Effect.all(
      { files: github.listFiles(head), requiredChecks: github.listRequiredChecks(base) },
      { concurrency: "unbounded" },
    );
    const unusedPaths = Option.match(files, {
      onNone: () => [],
      onSome: (paths) => unusedPatterns(policy.value, paths),
    });
    const unusedChecks = Array.difference(policy.value.review.ignore_checks, requiredChecks);
    const warnings = Array.getSomes([
      warnAbout("These paths match no files, so they protect nothing", unusedPaths),
      warnAbout(
        `These checks aren't required on ${base}, so ignoring them does nothing`,
        unusedChecks,
      ),
    ]);

    return Array.isReadonlyArrayNonEmpty(warnings)
      ? Option.some<Proposal>({ isBroken: false, message: warnings.join("\n\n") })
      : Option.none<Proposal>();
  },
  Effect.catchTag("InvalidPolicy", ({ message }) =>
    Effect.succeedSome<Proposal>({
      isBroken: true,
      message: `This change breaks ${POLICY_PATH}:\n${message}`,
    }),
  ),
);

/* Helpers */

const warnAbout = (problem: string, names: ReadonlyArray<string>) =>
  Array.isReadonlyArrayNonEmpty(names)
    ? Option.some(`${problem}:\n${names.join("\n")}`)
    : Option.none();

const unusedPatterns = ({ rules, review }: Policy, files: ReadonlyArray<string>) => {
  const patterns = Array.dedupe([
    ...Array.flatMap(rules, ({ paths }) => paths),
    ...review.ignore_paths,
  ]);

  return Array.filter(patterns, (pattern) => {
    const glob = Glob.make(pattern, { dot: true });
    return !Array.some(files, (path) => Glob.match(glob, path));
  });
};

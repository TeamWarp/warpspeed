import * as ByteSize from "effect/ByteSize";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PlatformError } from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as String from "effect/String";

export const runGit = Effect.fn("runGit")(function* (
  directory: string,
  [subcommand, ...args]: GitCommand,
  options: GitOptions = {},
) {
  yield* Effect.annotateCurrentSpan({ subcommand });
  const { canDownload = false, canFindNothing = false, attributesFile } = options;
  const configuration = attributesFile ? ["-c", `core.attributesFile=${attributesFile}`] : [];
  const command = ChildProcess.make("git", [...configuration, subcommand, ...args], {
    env: yield* gitEnvironment(directory, canDownload),
    stdin: "ignore",
    stdout: options.discardOutput ? "ignore" : "pipe",
    forceKillAfter: "5 seconds",
  });
  const { output, complaints, status } = yield* runToCompletion(command, options.maxOutput).pipe(
    Effect.catchTags({
      PlatformError: ({ reason }) => new GitError({ subcommand, reason: reason._tag }),
      TooMuchOutput: ({ limit }) =>
        new GitError({ subcommand, reason: `output over ${ByteSize.format(limit)}` }),
    }),
  );

  // `git grep` skips a file it can't read and still exits with 0, so only stderr gives it away.
  const isIncomplete = !canDownload && String.isNonEmpty(complaints);
  const hasFoundNothing = canFindNothing && status === 1 && String.isEmpty(output);
  if (isIncomplete || (status !== 0 && !hasFoundNothing)) {
    return yield* new GitError({ subcommand, reason: describeFailure(complaints, status) });
  }

  return output;
});

/* Helpers */

const runToCompletion = Effect.fnUntraced(function* (
  command: ChildProcess.Command,
  maxOutput: ByteSize.ByteSize | undefined,
) {
  const { stdout, stderr, exitCode } = yield* (yield* ChildProcessSpawner).spawn(command);
  const limitedStdout = maxOutput
    ? Stream.limitBytes<PlatformError | TooMuchOutput, never>(stdout, maxOutput, () =>
        Stream.fail(new TooMuchOutput({ limit: maxOutput })),
      )
    : stdout;

  return yield* Effect.all(
    {
      output: Stream.mkString(Stream.decodeText(limitedStdout)),
      complaints: Stream.mkString(Stream.decodeText(stderr)),
      status: exitCode,
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);

const gitEnvironment = Effect.fnUntraced(function* (directory: string, canDownload: boolean) {
  return {
    PATH: yield* Config.NonEmptyString("PATH"),
    HOME: "/nonexistent",
    LC_ALL: "C.UTF-8",
    GIT_DIR: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_NO_LAZY_FETCH: canDownload ? undefined : "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}, Effect.orDie);

const KNOWN_FAILURE =
  /returned error: \d{3}|could not resolve host|failed to connect|not our ref|unable to read|(?<=^fatal: -e option, '.*': )[^'\n]+$/im;

/** Git's own words can quote code, file names and search patterns, so they stay out of the error. */
const describeFailure = (complaints: string, status: number) =>
  Option.match(String.match(KNOWN_FAILURE)(complaints), {
    onNone: () => (status === 0 ? "unexpected warning" : `exit code ${status}`),
    onSome: ([failure]) => failure,
  });

/* Types */

type GitCommand = readonly [subcommand: string, ...args: ReadonlyArray<string>];

interface GitOptions {
  readonly canDownload?: boolean;
  readonly canFindNothing?: boolean;
  readonly discardOutput?: boolean;
  readonly maxOutput?: ByteSize.ByteSize;
  readonly attributesFile?: string;
}

/* Errors */

class TooMuchOutput extends Data.TaggedError("TooMuchOutput")<{
  readonly limit: ByteSize.ByteSize;
}> {}

export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  subcommand: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `git ${this.subcommand} failed: ${this.reason}`;
  }
}

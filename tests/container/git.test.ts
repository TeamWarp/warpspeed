import { expect, test } from "bun:test";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import { FileSystem } from "effect/FileSystem";
import * as Option from "effect/Option";
import { runGit } from "../../src/container/git.ts";
import { effect } from "../support/effect.ts";

const makeEmptyRepository = Effect.gen(function* () {
  const directory = yield* (yield* FileSystem).makeTempDirectoryScoped();
  yield* runGit(directory, ["init", "--quiet", "--bare"]);

  return directory;
});

test(
  "an error doesn't repeat what was searched for",
  effect(function* () {
    const error = yield* makeEmptyRepository.pipe(
      Effect.flatMap((directory) => runGit(directory, ["grep", "-P", "-e", "secret(", "HEAD"])),
      Effect.flip,
      Effect.provide(BunServices.layer),
    );

    expect(error.message).toBe("git grep failed: exit code 128");
    expect(JSON.stringify(error)).not.toContain("secret");
  }),
);

test(
  "too much output is an error, not a shorter answer",
  effect(function* () {
    const error = yield* makeEmptyRepository.pipe(
      Effect.flatMap((directory) =>
        runGit(directory, ["help", "--all"], { maxOutput: ByteSize.kibibytes(1) }),
      ),
      Effect.flip,
      Effect.provide(BunServices.layer),
    );

    expect(error.message).toBe("git help failed: output over 1 KiB");
  }),
);

test(
  "a repository that doesn't exist is an error",
  effect(function* () {
    const error = yield* runGit("/nonexistent", ["rev-parse", "HEAD"]).pipe(
      Effect.flip,
      Effect.provide(BunServices.layer),
    );

    expect(error.message).toBe("git rev-parse failed: exit code 128");
  }),
);

test(
  "stopping early stops Git too",
  effect(function* () {
    const result = yield* makeEmptyRepository.pipe(
      Effect.tap((directory) => runGit(directory, ["config", "alias.wait", "!sleep 60"])),
      Effect.flatMap((directory) =>
        Effect.timeoutOption(runGit(directory, ["wait"]), "100 millis"),
      ),
      Effect.provide(BunServices.layer),
    );

    expect(result).toEqual(Option.none());
  }),
);

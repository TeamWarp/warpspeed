import { describe, expect, test } from "bun:test";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AppSlugConfig } from "../../src/github/app.ts";
import { effect } from "../support/effect.ts";
import { makeFakeGitHub, type World } from "../support/fake_github.ts";

const lookUpAppSlug = (changes: Partial<World> = {}, environment: Record<string, string> = {}) => {
  const environmentConfig = ConfigProvider.layerAdd(ConfigProvider.fromUnknown(environment));
  const github = makeFakeGitHub(changes);
  const appSlug = Effect.gen(function* () {
    return yield* Config.NonEmptyString("GITHUB_APP_SLUG");
  }).pipe(
    Effect.provide(AppSlugConfig),
    Effect.provide(environmentConfig.pipe(Layer.provideMerge(github.layer))),
  );

  return { appSlug, requests: github.requests };
};

describe("the App's name", () => {
  test(
    "comes from GitHub, so people can name their App anything",
    effect(function* () {
      const { appSlug, requests } = lookUpAppSlug({ appSlug: "my-own-reviewer" });

      expect(yield* appSlug).toBe("my-own-reviewer");
      expect(requests).toEqual(["GET /app"]);
    }),
  );

  test(
    "can't be set wrong in the environment",
    effect(function* () {
      const { appSlug } = lookUpAppSlug({}, { GITHUB_APP_SLUG: "Acme Reviewer" });

      expect(yield* appSlug).toBe("acme-reviewer");
    }),
  );

  test.each<[string, Partial<World>, string]>([
    ["the App's ID is wrong", { appId: "999" }, "401 GET"],
    ["the App's ID is missing", { appId: "" }, "GITHUB_APP_ID"],
    ["the App's key is broken", { privateKey: "secret" }, "GITHUB_APP_PRIVATE_KEY"],
    ["GitHub doesn't give one", { appSlug: "" }, '["slug"]'],
  ])(
    "stops the deploy with an explanation when %s",
    effect(function* (_, mistake, expected) {
      const error = yield* Effect.flip(lookUpAppSlug(mistake).appSlug);

      expect(error).toMatchObject({ _tag: "ConfigError" });
      expect(error.message).toContain(expected);
      expect(error.message).not.toContain("secret");
    }),
  );
});

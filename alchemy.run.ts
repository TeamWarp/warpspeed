import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import Api from "./src/api/index.ts";
import ReviewContainerLive from "./src/container/runtime.ts";
import { AppSlugConfig } from "./src/github/app.ts";

export default Alchemy.Stack(
  "warpspeed",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const api = yield* Api;
    const appSlug = yield* Config.NonEmptyString("GITHUB_APP_SLUG");

    return { url: api.url, tag: `@${appSlug}` };
  }).pipe(Effect.provide(Layer.merge(AppSlugConfig, ReviewContainerLive))),
);

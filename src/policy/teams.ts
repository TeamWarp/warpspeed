import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { GitHub } from "../github/client.ts";
import type { GitHubError } from "../github/http.ts";
import type { Team } from "./schema.ts";

export class Teams extends Context.Service<
  Teams,
  {
    membersOf(team: Team): Effect.Effect<ReadonlyArray<string>, TeamNotFound | GitHubError>;
  }
>()("warpspeed/policy/Teams") {
  static readonly layer = Layer.effect(
    Teams,
    Effect.gen(function* () {
      const github = yield* GitHub;
      const members = yield* Cache.make({
        capacity: 100,
        lookup: Effect.fnUntraced(function* (team: Team) {
          const found = yield* github.listTeamMembers(team);
          return yield* Effect.fromOption(found).pipe(
            Effect.mapError(() => new TeamNotFound({ team })),
          );
        }),
      });

      return Teams.of({ membersOf: (team) => Cache.get(members, team) });
    }),
  );
}

/* Errors */

export class TeamNotFound extends Schema.TaggedError<TeamNotFound>()("TeamNotFound", {
  team: Schema.String,
}) {
  override get message() {
    return `Couldn't find the team ${this.team}`;
  }
}

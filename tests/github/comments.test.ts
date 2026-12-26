import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { GitHub, type PublishedComment } from "../../src/github/client.ts";
import { effect } from "../support/effect.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY, type World } from "../support/fake_github.ts";

const makeCommentWorld = (changes: Partial<World> = {}) => {
  const { world, operations, layer } = makeFakeGitHub(changes);
  const publish = (body: string, previous?: PublishedComment, name = "status") =>
    GitHub.use(({ publishComment }) => publishComment(1, name, body, previous)).pipe(
      Effect.provide(GitHub.layer({ installationId: INSTALLATION_ID, repository: REPOSITORY })),
      Effect.provide(layer),
    );

  return {
    world,
    publish,
    operations,
    bodies: () => world.comments.map(({ body }) => body),
  };
};

const byPeople = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `person-${index}`,
    body: "Looks good",
    viewerDidAuthor: false,
  }));

describe("a comment", () => {
  test(
    "is created once, then edited without looking for it",
    effect(function* () {
      const { publish, operations, bodies } = makeCommentWorld();
      const created = yield* publish("Waiting");
      const edited = yield* publish("Approved", created);

      expect(bodies()).toEqual(["<!-- warpspeed:status -->\nApproved"]);
      expect(created).toEqual({ id: "IC_1", body: "Waiting" });
      expect(edited).toEqual({ ...created, body: "Approved" });
      expect(operations).toEqual(["Comments", "AddComment", "UpdateComment"]);
    }),
  );

  test(
    "isn't doubled when GitHub creates it but its answer gets lost",
    effect(function* () {
      const { publish, operations, bodies } = makeCommentWorld({ loseAnswerTo: "AddComment" });
      const error = yield* Effect.flip(publish("Waiting"));
      expect(error).toMatchObject({ _tag: "GitHubRequestError" });
      expect(operations).toEqual(["Comments", "AddComment"]);

      yield* publish("Approved");
      expect(bodies()).toEqual(["<!-- warpspeed:status -->\nApproved"]);
    }),
  );

  test(
    "is found among hundreds of others",
    effect(function* () {
      const { world, publish } = makeCommentWorld({ comments: byPeople(250) });
      yield* publish("Waiting");
      world.comments = [...world.comments, ...byPeople(120)];
      yield* publish("Approved");

      expect(world.comments).toHaveLength(371);
      expect(world.comments[250]?.body).toEndWith("Approved");
    }),
  );

  test(
    "is created again if someone deleted it, and that isn't doubled either",
    effect(function* () {
      const { world, publish, bodies } = makeCommentWorld();
      const deleted = yield* publish("Waiting");
      Object.assign(world, { comments: [], loseAnswerTo: "AddComment" });
      yield* Effect.flip(publish("Approved", deleted));
      yield* publish("Approved", deleted);

      expect(bodies()).toEqual(["<!-- warpspeed:status -->\nApproved"]);
    }),
  );

  test(
    "is kept apart from our App's other comments",
    effect(function* () {
      const { publish, bodies } = makeCommentWorld();
      yield* publish("Waiting", undefined, "status");
      yield* publish("Two problems", undefined, "findings");
      yield* publish("Approved", undefined, "status");

      expect(bodies()).toEqual([
        "<!-- warpspeed:status -->\nApproved",
        "<!-- warpspeed:findings -->\nTwo problems",
      ]);
    }),
  );

  test(
    "never overwrites one by someone else, such as our App for development",
    effect(function* () {
      const body = "<!-- warpspeed:status -->\nNot yours";
      const { publish, bodies } = makeCommentWorld({
        comments: [{ id: "IC_theirs", body, viewerDidAuthor: false }],
      });
      yield* publish("Waiting");

      expect(bodies()).toEqual([body, "<!-- warpspeed:status -->\nWaiting"]);
    }),
  );

  test(
    "never overwrites one of ours that only quotes another",
    effect(function* () {
      const quoting = {
        id: "IC_quoting",
        body: "> <!-- warpspeed:status -->\n> Waiting",
        viewerDidAuthor: true,
      };
      const { publish, bodies } = makeCommentWorld({ comments: [quoting] });
      yield* publish("Waiting");

      expect(bodies()).toEqual([quoting.body, "<!-- warpspeed:status -->\nWaiting"]);
    }),
  );
});

test(
  "an edit that GitHub refuses is an error, and isn't mistaken for a deleted comment",
  effect(function* () {
    const refusal = () =>
      Response.json({
        data: { updateIssueComment: null },
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
      });
    const { publish, operations } = makeCommentWorld({ outages: [0, refusal] });
    const error = yield* Effect.flip(publish("Approved", { id: "IC_1", body: "Waiting" }));

    expect(error.message).toContain("Resource not accessible by integration");
    expect(operations).toEqual([]);
  }),
);

test.each([
  ["looking for it", "Comments"],
  ["editing it", "UpdateComment"],
])(
  "a hiccup while %s is retried, because doing that twice is harmless",
  effect(function* (_, loseAnswerTo) {
    const ours = {
      id: "IC_ours",
      body: "<!-- warpspeed:status -->\nWaiting",
      viewerDidAuthor: true,
    };
    const { publish, bodies } = makeCommentWorld({ comments: [ours], loseAnswerTo });
    yield* publish("Approved");

    expect(bodies()).toEqual(["<!-- warpspeed:status -->\nApproved"]);
  }),
);

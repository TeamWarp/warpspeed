import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { decodeEvent } from "../../src/github/events.ts";
import { makePullRequest } from "../../src/durable_objects/pull_request/service.ts";
import { makeRepository } from "../../src/durable_objects/repository/service.ts";
import { makeRouteEvent } from "../../src/api/route_event.ts";
import { inMemoryNamespace, provideRuntime } from "./in_memory.ts";
import { INSTALLATION_ID, makeFakeGitHub, REPOSITORY, type World } from "./fake_github.ts";

export const REPOSITORY_ID = 42;

export const makeWorld = Effect.fnUntraced(function* (changes: Partial<World> = {}) {
  const github = makeFakeGitHub(changes);
  const services = yield* Layer.build(github.layer);
  const repositories = inMemoryNamespace(makeRepository);
  const pullRequests = inMemoryNamespace(makePullRequest.pipe(Effect.provideContext(services)));
  const durableObjects = Context.makeUnsafe<Effect.Services<typeof makeRouteEvent>>(
    new Map([
      ["Repository", repositories.namespace],
      ["PullRequest", pullRequests.namespace],
    ]),
  );
  const routeEvent = yield* makeRouteEvent.pipe(Effect.provideContext(durableObjects));
  let deliveries = 0;

  const sendWebhook = Effect.fnUntraced(function* (
    name: string,
    fields: object,
    { delivery = `delivery-${++deliveries}`, repositoryId = REPOSITORY_ID } = {},
  ) {
    const payload = JSON.stringify({
      installation: { id: INSTALLATION_ID },
      repository: { id: repositoryId, full_name: REPOSITORY },
      sender: { login: "dev" },
      action: "synchronize",
      ...fields,
    });
    const event = yield* decodeEvent({ name, delivery, payload });

    return yield* routeEvent(event);
  }, provideRuntime);

  return { github, pullRequests, sendWebhook };
});

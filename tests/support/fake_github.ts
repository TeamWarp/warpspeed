import { createVerify, generateKeyPairSync } from "node:crypto";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import { GitHubApp } from "../../src/github/app.ts";

export const INSTALLATION_ID = 7;
export const REPOSITORY = "acme/app";

const APP_ID = "1234";
const TOKEN = "installation-token";
const REPOSITORY_ID = 42;

const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

export interface World {
  appId: string;
  privateKey: string;
  permissions: object;
  policy: string | undefined;
  proposedPolicy: string | undefined;
  state: "open" | "closed";
  draft: boolean;
  openedBy: string;
  head: string;
  base: string;
  headRepositoryId: number | null;
  files: ReadonlyArray<{ filename: string; previous_filename?: string; changes?: number }>;
  changedFiles: number | undefined;
  commits: ReadonlyArray<string | null>;
  reviews: ReadonlyArray<{
    id: number;
    login: string;
    state?: string;
    commit?: string;
    type?: string;
  }>;
  readers: ReadonlyArray<string>;
  teams: Readonly<Record<string, ReadonlyArray<string>>>;
  tree: ReadonlyArray<string>;
  requiredChecks: ReadonlyArray<string>;
  checkRuns: ReadonlyArray<{ name: string; status?: string; conclusion?: string }>;
  statuses: ReadonlyArray<{ context: string; state: string }>;
  outages: Array<number>;
  beforeEach: (request: string) => void;
}

export interface PostedCheck {
  readonly commit: string;
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string;
  readonly title: string;
  readonly summary: string;
}

export const makeFakeGitHub = (changes: Partial<World> = {}) => {
  const world: World = {
    appId: APP_ID,
    privateKey: keys.privateKey,
    permissions: { contents: "read", checks: "write", statuses: "read" },
    policy: undefined,
    proposedPolicy: undefined,
    state: "open",
    draft: false,
    openedBy: "dev",
    head: "h1",
    base: "main",
    headRepositoryId: REPOSITORY_ID,
    files: [{ filename: "src/app.ts" }],
    changedFiles: undefined,
    commits: ["dev"],
    reviews: [],
    readers: [],
    teams: {},
    tree: [],
    requiredChecks: [],
    checkRuns: [],
    statuses: [],
    outages: [],
    beforeEach: () => {},
    ...changes,
  };
  const requests: Array<string> = [];
  const checks = new Map<number, PostedCheck>();

  const respondToRequest = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    { pathname, searchParams }: URL,
  ) {
    const route = `${request.method} ${pathname}`;
    requests.push(route);
    world.beforeEach(route);

    const outage = world.outages.shift();
    if (outage) return emptyResponse(outage);
    if (!request.headers["user-agent"]) return emptyResponse(403);

    const credential = request.headers.authorization?.replace("Bearer ", "") ?? "";
    if (pathname.startsWith("/app/installations/")) {
      const now = yield* Clock.currentTimeMillis;
      if (!isAcceptedJwt(credential, now)) return emptyResponse(401);

      return pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`
        ? Response.json({ token: TOKEN, permissions: world.permissions }, { status: 201 })
        : emptyResponse(404);
    }
    if (credential !== TOKEN) return emptyResponse(401);

    return answerRoute(route, searchParams, request);
  });

  const answerRoute = (
    route: string,
    search: URLSearchParams,
    request: HttpClientRequest.HttpClientRequest,
  ): Response => {
    const repository = `/repos/${REPOSITORY}`;
    const requestedPageOf = <A>(items: ReadonlyArray<A>) => {
      const size = Number(search.get("per_page"));
      const start = (Number(search.get("page")) - 1) * size;
      return items.slice(start, start + size);
    };

    if (route === `GET ${repository}/contents/warpspeed.yml`) {
      const policy = search.has("ref") ? world.proposedPolicy : world.policy;
      return policy === undefined ? emptyResponse(404) : new Response(policy);
    }
    if (route === `GET ${repository}/pulls/1`) {
      return Response.json({
        state: world.state,
        draft: world.draft,
        user: { login: world.openedBy },
        changed_files: world.changedFiles ?? world.files.length,
        head: {
          sha: world.head,
          repo: world.headRepositoryId === null ? null : { id: world.headRepositoryId },
        },
        base: { ref: world.base, repo: { id: REPOSITORY_ID } },
      });
    }
    if (route === `GET ${repository}/pulls/1/files`) {
      return Response.json(requestedPageOf(world.files.map((file) => ({ changes: 10, ...file }))));
    }
    if (route === `GET ${repository}/pulls/1/reviews`) {
      const reviews = world.reviews.map((review) => ({
        id: review.id,
        user: { login: review.login, type: review.type ?? "User" },
        state: review.state ?? "APPROVED",
        commit_id: review.commit ?? world.head,
      }));
      return Response.json(requestedPageOf(reviews));
    }
    const [, base] = /^GET \/repos\/acme\/app\/compare\/(.+)\.\.\./.exec(route) ?? [];
    if (base) {
      return Response.json({
        merge_base_commit: { sha: `merge-base-with-${base}` },
        commits: requestedPageOf(world.commits).map((login) => ({
          author: login === null ? null : { login },
          committer: { login: "web-flow" },
        })),
      });
    }
    if (route.startsWith(`GET ${repository}/git/trees/`)) {
      const tree = world.tree.map((path) => ({ path, type: "blob" }));
      return Response.json({ truncated: false, tree });
    }
    if (route === `GET ${repository}/rules/branches/${encodeURIComponent(world.base)}`) {
      const required = world.requiredChecks.map((context) => ({ context }));
      const rules = [
        { type: "deletion" },
        { type: "pull_request", parameters: { required_approving_review_count: 1 } },
        { type: "required_status_checks", parameters: { required_status_checks: required } },
      ];
      return Response.json(requestedPageOf(rules));
    }
    if (route === `GET ${repository}/commits/${world.head}/check-runs`) {
      const runs = world.checkRuns.map(({ name, status = "completed", conclusion = null }) => ({
        name,
        status,
        conclusion,
      }));
      return Response.json({ total_count: runs.length, check_runs: requestedPageOf(runs) });
    }
    if (route === `GET ${repository}/commits/${world.head}/status`) {
      return Response.json({ state: "pending", statuses: requestedPageOf(world.statuses) });
    }

    const [, reader] =
      /^GET \/repos\/acme\/app\/collaborators\/(.+)\/permission$/.exec(route) ?? [];
    if (reader) {
      if (reader === "deleted-user") return emptyResponse(404);

      return Response.json({ permission: world.readers.includes(reader) ? "read" : "write" });
    }
    const [, org, team] = /^GET \/orgs\/(.+)\/teams\/(.+)\/members$/.exec(route) ?? [];
    if (org) {
      const members = world.teams[`${org}/${team}`];
      return members
        ? Response.json(requestedPageOf(members.map((login) => ({ login }))))
        : emptyResponse(404);
    }

    const [, existing] = /^PATCH \/repos\/acme\/app\/check-runs\/(\d+)$/.exec(route) ?? [];
    if (existing || route === `POST ${repository}/check-runs`) {
      const body = checkRunIn(request);
      const id = existing ? Number(existing) : checks.size + 1;
      const previous = checks.get(id);
      checks.set(id, {
        commit: body.head_sha ?? previous?.commit ?? "",
        name: body.name ?? previous?.name ?? "",
        status: body.status,
        conclusion: body.conclusion,
        ...body.output,
      });
      return Response.json({ id }, { status: existing ? 200 : 201 });
    }

    throw new Error(`The fake GitHub doesn't know ${route}`);
  };

  const network = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.map(respondToRequest(request, url), (response) =>
        HttpClientResponse.fromWeb(request, response),
      ),
    ),
  );
  const config = Layer.unwrap(
    Effect.sync(() =>
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          GITHUB_APP_ID: world.appId,
          GITHUB_APP_PRIVATE_KEY: world.privateKey,
        }),
      ),
    ),
  );
  const services = Layer.mergeAll(network, config, SecureRandom.layerWebCrypto);

  return {
    world,
    requests,
    checks: () => [...checks.values()],
    layer: GitHubApp.layer.pipe(Layer.provideMerge(services)),
  };
};

interface CheckRunBody {
  readonly name?: string;
  readonly head_sha?: string;
  readonly status: string;
  readonly conclusion?: string;
  readonly output: { readonly title: string; readonly summary: string };
}

const checkRunIn = ({ body }: HttpClientRequest.HttpClientRequest): CheckRunBody => {
  if (body._tag !== "Uint8Array") throw new Error("Expected a JSON body");

  return JSON.parse(new TextDecoder().decode(body.body));
};

const emptyResponse = (code: number) => new Response(null, { status: code });

const isAcceptedJwt = (jwt: string, nowMillis: number) => {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const isSigned = createVerify("RSA-SHA256")
    .update(`${header}.${payload}`)
    .verify(keys.publicKey, signature, "base64url");
  if (!isSigned) return false;

  const { iss, iat, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
  const now = nowMillis / 1000;

  return iss === APP_ID && iat <= now && now < exp && exp <= now + 600;
};

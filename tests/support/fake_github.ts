import { createVerify, generateKeyPairSync } from "node:crypto";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import { AppSlug, GitHubApp } from "../../src/github/app.ts";
import type { LineComment, Reaction } from "../../src/github/client.ts";

export const INSTALLATION_ID = 7;
export const REPOSITORY = "acme/app";
export const APP_SLUG = "acme-reviewer";
export const READ_ONLY_TOKEN = "read-only-token";
export const REPOSITORY_ID = 42;
export const PULL_REQUEST_ID = "PR_1";
export const PERMISSIONS = {
  contents: "read",
  pull_requests: "write",
  checks: "write",
  statuses: "read",
};

export const makeFakeGitHub = (changes: Partial<World> = {}) => {
  const world: World = {
    appId: APP_ID,
    appSlug: APP_SLUG,
    privateKey: keys.privateKey,
    permissions: PERMISSIONS,
    policy: undefined,
    proposedPolicy: undefined,
    title: "Fix refunds",
    body: "Caps them at the charge",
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
    deletedComments: [],
    comments: [],
    reviewThreads: [],
    teams: {},
    tree: [],
    requiredChecks: [],
    checkRuns: [],
    statuses: [],
    outages: [],
    loseAnswerTo: undefined,
    answersInstead: {},
    beforeEach: () => {},
    ...changes,
  };
  const requests: Array<string> = [];
  const operations: Array<string> = [];
  const checks = new Map<number, PostedCheck>();
  const comparisons = new Map<string, Pick<World, "files" | "commits">>();
  const reactions: Array<ReactionVariables> = [];

  /* Private */

  const respondToRequest = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    { pathname, searchParams }: URL,
  ) {
    const route = `${request.method} ${pathname}`;
    requests.push(route);
    world.beforeEach(route);

    const outage = world.outages.shift();
    if (outage) return typeof outage === "number" ? emptyResponse(outage) : outage();
    if (!request.headers["user-agent"]) return emptyResponse(403);

    const credential = request.headers.authorization?.replace("Bearer ", "") ?? "";
    if (pathname === "/app" || pathname.startsWith("/app/installations/")) {
      const now = yield* Clock.currentTimeMillis;
      if (!isAcceptedJwt(credential, now)) return emptyResponse(401);
      if (pathname === "/app") return Response.json({ slug: world.appSlug });
      if (pathname !== `/app/installations/${INSTALLATION_ID}/access_tokens`) {
        return emptyResponse(404);
      }

      const expires_at = new Date(now + 3_600_000).toISOString();
      if (request.body._tag === "Empty") {
        return Response.json(
          { token: TOKEN, expires_at, permissions: world.permissions },
          { status: 201 },
        );
      }

      const limits: TokenLimits = jsonIn(request);
      if (limits.repository_ids.some((id) => id !== REPOSITORY_ID)) return emptyResponse(422);

      return Response.json(
        {
          token: READ_ONLY_TOKEN,
          expires_at,
          permissions: { ...limits.permissions, metadata: "read" },
        },
        { status: 201 },
      );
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

    if (route === "POST /graphql") return answerOperation(jsonIn(request));
    if (route === `GET ${repository}/contents/warpspeed.yml`) {
      const { proposedPolicy } = world;
      return proposedPolicy === undefined ? emptyResponse(404) : new Response(proposedPolicy);
    }
    if (route === `GET ${repository}/pulls/1/files`) {
      return Response.json(requestedPageOf(world.files.map(toFile)));
    }
    const [, compared, base] =
      /^GET \/repos\/acme\/app\/compare\/((.+)\.\.\..+)$/.exec(route) ?? [];
    if (compared) {
      const { commits, files } = comparisons.get(compared) ?? world;
      return Response.json({
        merge_base_commit: { sha: `merge-base-with-${base}` },
        commits: requestedPageOf(commits).map((login) => ({
          author: login === null ? null : { login },
          committer: { login: "web-flow" },
        })),
        ...(search.get("page") === "1" ? { files: toComparedFiles(files) } : {}),
      });
    }
    const [, collaborator] =
      /^GET \/repos\/acme\/app\/collaborators\/(.+)\/permission$/.exec(route) ?? [];
    if (collaborator) {
      return Response.json({ permission: world.readers.includes(collaborator) ? "read" : "write" });
    }
    if (route.startsWith(`GET ${repository}/git/trees/`)) {
      const tree = world.tree.map((path) => ({ path, type: "blob" }));
      return Response.json({ truncated: false, tree });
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
      const body: CheckRunBody = jsonIn(request);
      if (body.output.summary.length > LONGEST_SUMMARY) return emptyResponse(422);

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

  const answerOperation = (body: OperationBody): Response => {
    const { operationName } = body;
    operations.push(operationName);
    const answerInstead = world.answersInstead[operationName];
    if (answerInstead) return answerInstead();

    const answer = answerOf[operationName]?.(body.variables);
    if (!answer) throw new Error(`The fake GitHub doesn't know the operation ${operationName}`);
    if (operationName !== world.loseAnswerTo) return answer;

    world.loseAnswerTo = undefined;
    return emptyResponse(502);
  };

  const answerComments = ({ after }: { after: string | null }) =>
    Response.json({
      data: {
        repository: {
          pullRequest: { id: PULL_REQUEST_ID, comments: pageAfter(after, world.comments) },
        },
      },
    });

  const answerNewComment = ({ pullRequestId, body }: { pullRequestId: string; body: string }) => {
    if (pullRequestId !== PULL_REQUEST_ID) return notFound("addComment", pullRequestId);

    const id = `IC_${world.comments.length + 1}`;
    world.comments = [...world.comments, { id, body, viewerDidAuthor: true }];
    return Response.json({ data: { addComment: { commentEdge: { node: { id } } } } });
  };

  const answerEditedComment = ({ commentId, body }: { commentId: string; body: string }) => {
    const isEdited = ({ id }: Comment) => id === commentId;
    if (!world.comments.some(isEdited)) return notFound("updateIssueComment", commentId);

    world.comments = world.comments.map((comment) =>
      isEdited(comment) ? { ...comment, body } : comment,
    );
    return Response.json({ data: { updateIssueComment: { clientMutationId: null } } });
  };

  const answerReviewThreads = ({ after }: { after: string | null }) => {
    const threads = world.reviewThreads.map(
      ({ path, line, side, isOutdated, url, viewerDidAuthor }) => ({
        path,
        line: isOutdated ? null : line,
        diffSide: side,
        comments: { nodes: [{ url, viewerDidAuthor }] },
      }),
    );

    return Response.json({
      data: {
        repository: {
          pullRequest: {
            id: PULL_REQUEST_ID,
            state: world.state.toUpperCase(),
            headRefOid: world.head,
            reviewThreads: pageAfter(after, threads),
          },
        },
      },
    });
  };

  const answerNewReview = ({ pullRequestId, commit, threads }: ReviewVariables) => {
    if (pullRequestId !== PULL_REQUEST_ID) return notFound("addPullRequestReview", pullRequestId);
    if (!threads.every((thread) => isInDiff(world.files, thread))) {
      return graphQlError("UNPROCESSABLE", "Line could not be resolved");
    }

    const added = threads.map((thread, index) => ({
      ...thread,
      url: `https://github.com/${REPOSITORY}/pull/1#discussion_r${world.reviewThreads.length + index + 1}`,
      commit,
      viewerDidAuthor: true,
      isOutdated: false,
    }));
    world.reviewThreads = [...world.reviewThreads, ...added];
    const comments = { nodes: added.map(({ url }) => ({ url })) };
    return Response.json({ data: { addPullRequestReview: { pullRequestReview: { comments } } } });
  };

  const answerApproval = ({ pullRequestId, commit }: ApprovalVariables) => {
    if (pullRequestId !== PULL_REQUEST_ID) return notFound("addPullRequestReview", pullRequestId);

    const id = Math.max(0, ...world.reviews.map((review) => review.id)) + 1;
    world.reviews = [...world.reviews, { id, login: `${world.appSlug}[bot]`, commit }];
    const pullRequestReview = { id: toReviewNodeId(id), fullDatabaseId: `${id}` };
    return Response.json({ data: { addPullRequestReview: { pullRequestReview } } });
  };

  const answerDismissal = ({ approvalId, message }: DismissalVariables) => {
    const isDismissed = ({ id }: World["reviews"][number]) => toReviewNodeId(id) === approvalId;
    const review = world.reviews.find(isDismissed);
    if (!review) return notFound("dismissPullRequestReview", approvalId);

    const { state = "APPROVED" } = review;
    if (!["APPROVED", "CHANGES_REQUESTED"].includes(state)) {
      const problem = `Can not dismiss a ${state.toLowerCase()} pull request review`;
      return graphQlError("UNPROCESSABLE", problem);
    }

    world.reviews = world.reviews.map((other) =>
      isDismissed(other) ? { ...other, state: "DISMISSED", dismissalMessage: message } : other,
    );
    return Response.json({ data: { dismissPullRequestReview: { clientMutationId: null } } });
  };

  const answerReaction = (variables: ReactionVariables): Response => {
    if (world.deletedComments.includes(variables.commentId)) {
      return notFound("addReaction", variables.commentId);
    }

    reactions.push(variables);
    return Response.json({ data: { addReaction: { clientMutationId: null } } });
  };

  const answerPullRequestQuery = (variables: PullRequestVariables): Response => {
    const { policy, files, commits, head, base, headRepositoryId } = world;
    comparisons.set(`${base}...${head}`, { files, commits });

    const reviews = world.reviews.map(({ id, login, state = "APPROVED", commit = head }) => ({
      id: toReviewNodeId(id),
      fullDatabaseId: `${id}`,
      state,
      author: login === null ? null : toActor(login),
      commit: { oid: commit },
      authorCanPushToRepository: login !== null && !world.readers.includes(login),
      viewerDidAuthor: login === `${world.appSlug}[bot]`,
    }));
    const checkRuns = world.checkRuns.map(({ name, status = "completed", conclusion }) => ({
      __typename: "CheckRun",
      name,
      status: status.toUpperCase(),
      conclusion: conclusion?.toUpperCase() ?? null,
    }));
    const statuses = world.statuses.map(({ context, state }) => ({
      __typename: "StatusContext",
      context,
      state: state.toUpperCase(),
    }));
    const contexts = [...checkRuns, ...statuses];
    const rules = [
      { parameters: null },
      { parameters: {} },
      {
        parameters: { requiredStatusChecks: world.requiredChecks.map((context) => ({ context })) },
      },
    ];

    return Response.json({
      data: {
        repository: {
          id: `${REPOSITORY_ID}`,
          policyFile:
            policy === undefined
              ? null
              : { text: policy.slice(0, LONGEST_TEXT), isTruncated: policy.length > LONGEST_TEXT },
          pullRequest: {
            id: PULL_REQUEST_ID,
            state: world.state.toUpperCase(),
            isDraft: world.draft,
            changedFiles: world.changedFiles ?? files.length,
            additions: files.map(toFile).reduce((lines, { changes }) => lines + changes, 0),
            deletions: 0,
            headRefOid: head,
            baseRefName: base,
            author: world.openedBy === null ? null : toActor(world.openedBy),
            headRepository: headRepositoryId === null ? null : { id: `${headRepositoryId}` },
            reviews: pageAfter(variables.reviewsAfter, reviews),
            statusCheckRollup:
              contexts.length > 0 ? { contexts: pageAfter(variables.checksAfter, contexts) } : null,
            baseRef: { rules: pageAfter(variables.rulesAfter, rules) },
          },
        },
      },
    });
  };

  const answerAuthorClaims = () =>
    Response.json({
      data: { repository: { pullRequest: { title: world.title, body: world.body } } },
    });

  const answerOf: Record<string, (variables: never) => Response> = {
    PullRequest: answerPullRequestQuery,
    AuthorClaims: answerAuthorClaims,
    Comments: answerComments,
    AddComment: answerNewComment,
    UpdateComment: answerEditedComment,
    AddReaction: answerReaction,
    ReviewThreads: answerReviewThreads,
    AddReview: answerNewReview,
    ApprovePullRequest: answerApproval,
    DismissReview: answerDismissal,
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
  const appSlug = Layer.succeed(AppSlug, world.appSlug);
  const services = Layer.mergeAll(network, config, appSlug, SecureRandom.layerWebCrypto);

  return {
    world,
    requests,
    operations,
    checks: () => [...checks.values()],
    commentsWith: (reaction: Reaction) =>
      reactions.filter((added) => added.reaction === reaction).map(({ commentId }) => commentId),
    layer: GitHubApp.layer.pipe(Layer.provideMerge(services)),
  };
};

export const makeCommentPayload = (changes: object = {}) => ({
  id: 1,
  node_id: "IC_1",
  user: { login: "ana", type: "User" },
  body: `@${APP_SLUG}`,
  ...changes,
});

export const graphQlError = (type: string, message: string) =>
  Response.json({ data: null, errors: [{ type, message }] });

/* Helpers */

const APP_ID = "1234";
const TOKEN = "installation-token";
const FILES_IN_A_COMPARISON = 300;
const LINES_IN_A_COMPARISON = 20_000;
const LONGEST_TEXT = 512_000;
const LONGEST_SUMMARY = 65_535;

const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

const jsonIn = ({ body }: HttpClientRequest.HttpClientRequest) => {
  if (body._tag !== "Uint8Array") throw new Error("Expected a JSON body");

  return JSON.parse(new TextDecoder().decode(body.body));
};

const toReviewNodeId = (id: number) => `PRR_${id}`;

const toFile = (file: World["files"][number]) => ({ changes: 10, ...file });

const toComparedFiles = (files: World["files"]) => {
  let lines = 0;
  return files.slice(0, FILES_IN_A_COMPARISON).map((file) => {
    const { changes, ...rest } = toFile(file);
    lines += changes;
    return { ...rest, changes: lines > LINES_IN_A_COMPARISON ? 0 : changes };
  });
};

const isInDiff = (files: World["files"], { path, line, side }: LineComment) => {
  const { patch = "" } = files.find(({ filename }) => filename === path) ?? {};
  let [left, right] = [0, 0];

  return patch.split("\n").some((patchLine) => {
    const [, leftStart, rightStart] = /^@@ -(\d+)\S* \+(\d+)/.exec(patchLine) ?? [];
    if (leftStart && rightStart) {
      [left, right] = [Number(leftStart), Number(rightStart)];
      return false;
    }

    const [isRemoved, isAdded] = [patchLine.startsWith("-"), patchLine.startsWith("+")];
    const isHere = side === "LEFT" ? !isAdded && left === line : !isRemoved && right === line;
    if (!isAdded) left += 1;
    if (!isRemoved) right += 1;
    return isHere;
  });
};

const toActor = (login: string) =>
  login.endsWith("[bot]")
    ? { __typename: "Bot", login: login.replace("[bot]", "") }
    : { __typename: "User", login };

const pageAfter = <A>(cursor: string | null, items: ReadonlyArray<A>) => {
  const start = Number(cursor ?? 0);
  const nodes = items.slice(start, start + 100);
  const end = start + nodes.length;

  return {
    nodes,
    pageInfo: {
      hasNextPage: end < items.length,
      endCursor: nodes.length > 0 ? `${end}` : null,
    },
  };
};

const notFound = (operation: string, id: string) =>
  Response.json({
    data: { [operation]: null },
    errors: [
      {
        type: "NOT_FOUND",
        path: [operation],
        message: `Could not resolve to a node with the global id of '${id}'.`,
      },
    ],
  });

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

/* Types */

export interface World {
  appId: string;
  appSlug: string;
  privateKey: string;
  permissions: object;
  policy: string | undefined;
  proposedPolicy: string | undefined;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  openedBy: string | null;
  head: string;
  base: string;
  headRepositoryId: number | null;
  files: ReadonlyArray<{
    filename: string;
    previous_filename?: string;
    changes?: number;
    patch?: string;
  }>;
  changedFiles: number | undefined;
  commits: ReadonlyArray<string | null>;
  reviews: ReadonlyArray<{
    id: number;
    login: string | null;
    state?: string;
    commit?: string;
    dismissalMessage?: string;
  }>;
  readers: ReadonlyArray<string>;
  deletedComments: ReadonlyArray<string>;
  comments: ReadonlyArray<Comment>;
  reviewThreads: ReadonlyArray<ReviewThread>;
  teams: Readonly<Record<string, ReadonlyArray<string>>>;
  tree: ReadonlyArray<string>;
  requiredChecks: ReadonlyArray<string>;
  checkRuns: ReadonlyArray<{ name: string; status?: string; conclusion?: string }>;
  statuses: ReadonlyArray<{ context: string; state: string }>;
  outages: Array<number | (() => Response)>;
  loseAnswerTo: string | undefined;
  answersInstead: Readonly<Record<string, () => Response>>;
  beforeEach: (request: string) => void;
}

interface Comment {
  readonly id: string;
  readonly body: string;
  readonly viewerDidAuthor: boolean;
}

export interface ReviewThread extends LineComment {
  readonly url: string;
  readonly commit: string;
  readonly viewerDidAuthor: boolean;
  readonly isOutdated: boolean;
}

export interface PostedCheck {
  readonly commit: string;
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string;
  readonly title: string;
  readonly summary: string;
}

interface TokenLimits {
  readonly repository_ids: ReadonlyArray<number>;
  readonly permissions: object;
}

interface OperationBody {
  readonly operationName: string;
  readonly variables: never;
}

interface ReactionVariables {
  readonly commentId: string;
  readonly reaction: Reaction;
}

interface PullRequestVariables {
  readonly reviewsAfter: string | null;
  readonly checksAfter: string | null;
  readonly rulesAfter: string | null;
}

interface ReviewVariables {
  readonly pullRequestId: string;
  readonly commit: string;
  readonly threads: ReadonlyArray<LineComment>;
}

interface ApprovalVariables {
  readonly pullRequestId: string;
  readonly commit: string;
}

interface DismissalVariables {
  readonly approvalId: string;
  readonly message: string;
}

interface CheckRunBody {
  readonly name?: string;
  readonly head_sha?: string;
  readonly status: string;
  readonly conclusion?: string;
  readonly output: { readonly title: string; readonly summary: string };
}

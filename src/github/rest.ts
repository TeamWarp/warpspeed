import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { flow, identity } from "effect/Function";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import { failWithGitHubError } from "./http.ts";

const PAGE_SIZE = 100;
const WRITE_PERMISSIONS = ["admin", "write"];

export const makeRestApi = (http: HttpClient.HttpClient, repository: string, checkName: string) => {
  const repo = `/repos/${repository}`;

  /* Public */

  const getFile = Effect.fn("GitHub.getFile")(
    (path: string, commit: string) =>
      http
        .get(`${repo}/contents/${path}`, {
          accept: "application/vnd.github.raw+json",
          urlParams: { ref: commit },
        })
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((file) => file.text),
          noneIfMissing,
        ),
    Effect.catch(failWithGitHubError),
  );

  const listChangedFiles = Effect.fn("GitHub.listChangedFiles")(
    (pullRequestNumber: number) => getList(`${repo}/pulls/${pullRequestNumber}/files`, ChangedFile),
    Effect.catch(failWithGitHubError),
  );

  const compareCommits = Effect.fn("GitHub.compareCommits")(function* (base: string, head: string) {
    const path = `${repo}/compare/${encodeURIComponent(base)}...${head}`;
    const pages = yield* getPages(path, Comparison, ({ commits }) => commits);
    const { merge_base_commit, files = [] } = Array.getUnsafe(pages, 0);

    return {
      mergeBase: merge_base_commit.sha,
      commits: Array.flatMap(pages, ({ commits }) => commits),
      files,
    };
  }, Effect.catch(failWithGitHubError));

  const listTeamMembers = Effect.fn("GitHub.listTeamMembers")((team: Team) => {
    const [org, slug] = String.split(team, "/");

    return getList(`/orgs/${org}/teams/${slug}/members`, Member).pipe(
      Effect.map(Array.map(({ login }) => login)),
      noneIfMissing,
    );
  }, Effect.catch(failWithGitHubError));

  const canWrite = Effect.fn("GitHub.canWrite")(
    (login: string) =>
      getJson(`${repo}/collaborators/${login}/permission`, Collaborator).pipe(
        Effect.map(({ permission }) => Array.contains(WRITE_PERMISSIONS, permission)),
        noneIfMissing,
        Effect.map(Option.getOrElse(() => false)),
      ),
    Effect.catch(failWithGitHubError),
  );

  const listFiles = Effect.fn("GitHub.listFiles")(function* (commit: string) {
    const { truncated, tree } = yield* getJson(`${repo}/git/trees/${commit}`, Tree, {
      recursive: 1,
    });
    if (truncated) return Option.none();

    const files = Array.filter(tree, ({ type }) => type === "blob");
    return Option.some(Array.map(files, ({ path }) => path));
  }, Effect.catch(failWithGitHubError));

  const publishCheck = Effect.fn("GitHub.publishCheck")(function* (
    commit: string,
    check: Check,
    previous: PublishedCheck | undefined,
  ) {
    if (!previous || reopensCheck(previous.check, check)) {
      return { id: yield* createCheck(commit, check), check };
    }

    yield* updateCheck(previous.id, check);
    return { id: previous.id, check };
  });

  /* Private */

  const getJson = <S extends Schema.ConstraintDecoder<unknown>>(
    path: string,
    schema: S,
    urlParams?: Record<string, number>,
  ) =>
    http
      .get(path, { acceptJson: true, urlParams })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      );

  const getPages = <S extends Schema.ConstraintDecoder<unknown>>(
    path: string,
    schema: S,
    itemsIn: (page: S["Type"]) => ReadonlyArray<unknown>,
  ) =>
    Stream.paginate(1, (page) =>
      getJson(path, schema, { per_page: PAGE_SIZE, page }).pipe(
        Effect.map((content) => {
          const isLast = itemsIn(content).length < PAGE_SIZE;
          return [[content], isLast ? Option.none() : Option.some(page + 1)] as const;
        }),
      ),
    ).pipe(Stream.runCollect);

  const getList = <S extends Schema.ConstraintDecoder<unknown>>(path: string, item: S) =>
    getPages(path, Schema.Array(item), identity).pipe(Effect.map(Array.flatten));

  const sendCheckRun = flow(
    http.execute,
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(CheckRunId)),
    Effect.catch(failWithGitHubError),
  );

  const createCheck = Effect.fn("GitHub.createCheck")(function* (commit: string, check: Check) {
    const { id } = yield* HttpClientRequest.post(`${repo}/check-runs`).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        name: checkName,
        head_sha: commit,
        ...toCheckRun(check),
      }),
      sendCheckRun,
    );

    return id;
  });

  const updateCheck = Effect.fn("GitHub.updateCheck")(function* (id: number, check: Check) {
    yield* HttpClientRequest.patch(`${repo}/check-runs/${id}`).pipe(
      HttpClientRequest.bodyJsonUnsafe(toCheckRun(check)),
      sendCheckRun,
    );
  });

  return {
    getFile,
    listChangedFiles,
    compareCommits,
    listTeamMembers,
    canWrite,
    listFiles,
    publishCheck,
  };
};

/* Helpers */

const noneIfMissing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => HttpClientError.isHttpClientError(error) && error.response?.status === 404,
      () => Effect.succeedNone,
    ),
  );

/** GitHub doesn't say whether a completed check can become pending again, so it gets a new one. */
const reopensCheck = (before: Check, after: Check) =>
  before.state !== "pending" && after.state === "pending";

const toCheckRun = ({ state, title, summary }: Check) => ({
  ...(state === "pending" ? { status: "queued" } : { status: "completed", conclusion: state }),
  output: { title, summary },
});

/* Schemas */

const Account = Schema.NullOr(Schema.Struct({ login: Schema.optionalKey(Schema.String) }));

const ChangedFile = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
  changes: Schema.Int,
  patch: Schema.optionalKey(Schema.String),
});

const Comparison = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
  commits: Schema.Array(Schema.Struct({ author: Account, committer: Account })),
  files: Schema.optionalKey(Schema.Array(ChangedFile)),
});

const Member = Schema.Struct({ login: Schema.String });

const Collaborator = Schema.Struct({ permission: Schema.String });

const Tree = Schema.Struct({
  truncated: Schema.Boolean,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String })),
});

const CheckRunId = Schema.Struct({ id: Schema.Int });

export const Check = Schema.Struct({
  state: Schema.Literals(["pending", "success", "neutral", "action_required"]),
  title: Schema.String,
  summary: Schema.String,
});

/* Types */

export interface PublishedCheck {
  readonly id: number;
  readonly check: Check;
}

export type Team = `${string}/${string}`;

export type ChangedFile = typeof ChangedFile.Type;
export type Commit = (typeof Comparison.Type)["commits"][number];
export type Check = typeof Check.Type;

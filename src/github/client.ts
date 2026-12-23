import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { flow, identity } from "effect/Function";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import { GitHubApp } from "./app.ts";
import { type GitHubError, gitHubHttpClient, toGitHubError } from "./http.ts";

const PAGE_SIZE = 100;

export interface PublishedCheck {
  readonly id: number;
  readonly check: Check;
}

type Team = `${string}/${string}`;

export interface RepositoryAccess {
  readonly installationId: number;
  readonly repository: string;
}

export class GitHub extends Context.Service<
  GitHub,
  {
    readonly checkName: string;
    getFile(path: string, commit?: string): Effect.Effect<Option.Option<string>, GitHubError>;
    getPullRequest(pullRequestNumber: number): Effect.Effect<PullRequest, GitHubError>;
    listChangedFiles(
      pullRequestNumber: number,
    ): Effect.Effect<ReadonlyArray<ChangedFile>, GitHubError>;
    listReviews(pullRequestNumber: number): Effect.Effect<ReadonlyArray<Review>, GitHubError>;
    compareCommits(
      base: string,
      head: string,
    ): Effect.Effect<
      { readonly mergeBase: string; readonly commits: ReadonlyArray<Commit> },
      GitHubError
    >;
    canWrite(login: string): Effect.Effect<boolean, GitHubError>;
    listTeamMembers(team: Team): Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubError>;
    listFiles(commit: string): Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubError>;
    listRequiredChecks(branch: string): Effect.Effect<ReadonlyArray<string>, GitHubError>;
    listCheckRuns(commit: string): Effect.Effect<ReadonlyArray<CheckRun>, GitHubError>;
    listStatuses(commit: string): Effect.Effect<ReadonlyArray<Status>, GitHubError>;
    publishCheck(
      commit: string,
      check: Check,
      previous: PublishedCheck | undefined,
    ): Effect.Effect<PublishedCheck, GitHubError>;
  }
>()("warpspeed/github/GitHub") {
  /** Build one per event, because a Worker can't finish one request's fetch from another request. */
  static readonly layer = ({ installationId, repository }: RepositoryAccess) =>
    Layer.effect(
      GitHub,
      Effect.gen(function* () {
        const app = yield* GitHubApp;
        const token = yield* app.tokenFor(installationId);
        const http = HttpClient.mapRequest(
          yield* gitHubHttpClient,
          HttpClientRequest.bearerToken(token),
        );
        const repo = `/repos/${repository}`;
        const checkName = checkNameFor(repository);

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

        const getFile = Effect.fn("GitHub.getFile")(
          (path: string, commit?: string) =>
            http
              .get(`${repo}/contents/${path}`, {
                accept: "application/vnd.github.raw+json",
                urlParams: commit ? { ref: commit } : {},
              })
              .pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap((file) => file.text),
                noneIfMissing,
              ),
          Effect.mapError(toGitHubError),
        );

        const getPullRequest = Effect.fn("GitHub.getPullRequest")(
          (pullRequestNumber: number) => getJson(`${repo}/pulls/${pullRequestNumber}`, PullRequest),
          Effect.mapError(toGitHubError),
        );

        const listChangedFiles = Effect.fn("GitHub.listChangedFiles")(
          (pullRequestNumber: number) =>
            getList(`${repo}/pulls/${pullRequestNumber}/files`, ChangedFile),
          Effect.mapError(toGitHubError),
        );

        const listReviews = Effect.fn("GitHub.listReviews")(
          (pullRequestNumber: number) =>
            getList(`${repo}/pulls/${pullRequestNumber}/reviews`, Review),
          Effect.mapError(toGitHubError),
        );

        const compareCommits = Effect.fn("GitHub.compareCommits")(function* (
          base: string,
          head: string,
        ) {
          const path = `${repo}/compare/${encodeURIComponent(base)}...${head}`;
          const pages = yield* getPages(path, Comparison, ({ commits }) => commits);

          return {
            mergeBase: Array.getUnsafe(pages, 0).merge_base_commit.sha,
            commits: Array.flatMap(pages, ({ commits }) => commits),
          };
        }, Effect.mapError(toGitHubError));

        const canWrite = Effect.fn("GitHub.canWrite")(function* (login: string) {
          const path = `${repo}/collaborators/${login}/permission`;
          const found = yield* getJson(path, Permission).pipe(noneIfMissing);

          return Option.exists(
            found,
            ({ permission }) => permission === "admin" || permission === "write",
          );
        }, Effect.mapError(toGitHubError));

        const listTeamMembers = Effect.fn("GitHub.listTeamMembers")((team: Team) => {
          const [org, slug] = String.split(team, "/");

          return getList(`/orgs/${org}/teams/${slug}/members`, Member).pipe(
            Effect.map(Array.map(({ login }) => login)),
            noneIfMissing,
          );
        }, Effect.mapError(toGitHubError));

        const listFiles = Effect.fn("GitHub.listFiles")(function* (commit: string) {
          const { truncated, tree } = yield* getJson(`${repo}/git/trees/${commit}`, Tree, {
            recursive: 1,
          });
          if (truncated) return Option.none();

          const files = Array.filter(tree, ({ type }) => type === "blob");
          return Option.some(Array.map(files, ({ path }) => path));
        }, Effect.mapError(toGitHubError));

        const listRequiredChecks = Effect.fn("GitHub.listRequiredChecks")(function* (
          branch: string,
        ) {
          const path = `${repo}/rules/branches/${encodeURIComponent(branch)}`;
          const rules = yield* getList(path, BranchRule);
          const required = Array.flatMap(
            rules,
            ({ parameters }) => parameters?.required_status_checks ?? [],
          );

          return Array.dedupe(Array.map(required, ({ context }) => context));
        }, Effect.mapError(toGitHubError));

        const listCheckRuns = Effect.fn("GitHub.listCheckRuns")(function* (commit: string) {
          const path = `${repo}/commits/${commit}/check-runs`;
          const pages = yield* getPages(path, CheckRuns, ({ check_runs }) => check_runs);

          return Array.flatMap(pages, ({ check_runs }) => check_runs);
        }, Effect.mapError(toGitHubError));

        const listStatuses = Effect.fn("GitHub.listStatuses")(function* (commit: string) {
          const path = `${repo}/commits/${commit}/status`;
          const pages = yield* getPages(path, CombinedStatus, ({ statuses }) => statuses);

          return Array.flatMap(pages, ({ statuses }) => statuses);
        }, Effect.mapError(toGitHubError));

        const sendCheckRun = flow(
          http.execute,
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(CheckRunId)),
          Effect.mapError(toGitHubError),
        );

        const createCheck = Effect.fn("GitHub.createCheck")(function* (
          commit: string,
          check: Check,
        ) {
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

        return GitHub.of({
          checkName,
          getFile,
          getPullRequest,
          listChangedFiles,
          listReviews,
          compareCommits,
          canWrite,
          listTeamMembers,
          listFiles,
          listRequiredChecks,
          listCheckRuns,
          listStatuses,
          publishCheck,
        });
      }),
    );
}

/* Helpers */

const checkNameFor = (repository: string) =>
  `${Array.lastNonEmpty(String.split(repository, "/"))} approvals`;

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

const PullRequest = Schema.Struct({
  state: Schema.Literals(["open", "closed"]),
  draft: Schema.Boolean,
  user: Schema.Struct({ login: Schema.String }),
  changed_files: Schema.Int,
  head: Schema.Struct({
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
  }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({ id: Schema.Int }),
  }),
});

const ChangedFile = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
  changes: Schema.Int,
});

const Review = Schema.Struct({
  id: Schema.Int,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String, type: Schema.String })),
  state: Schema.String,
  commit_id: Schema.NullOr(Schema.String),
});

const Comparison = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
  commits: Schema.Array(Schema.Struct({ author: Account, committer: Account })),
});

const Permission = Schema.Struct({ permission: Schema.String });

const Member = Schema.Struct({ login: Schema.String });

const Tree = Schema.Struct({
  truncated: Schema.Boolean,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String })),
});

const BranchRule = Schema.Struct({
  parameters: Schema.optionalKey(
    Schema.Struct({
      required_status_checks: Schema.optionalKey(
        Schema.Array(Schema.Struct({ context: Schema.String })),
      ),
    }),
  ),
});

const CheckRun = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
});

const CheckRuns = Schema.Struct({ check_runs: Schema.Array(CheckRun) });

const Status = Schema.Struct({ context: Schema.String, state: Schema.String });

const CombinedStatus = Schema.Struct({ statuses: Schema.Array(Status) });

const CheckRunId = Schema.Struct({ id: Schema.Int });

export const Check = Schema.Struct({
  state: Schema.Literals(["pending", "success", "neutral", "action_required"]),
  title: Schema.String,
  summary: Schema.String,
});

export type PullRequest = typeof PullRequest.Type;
export type ChangedFile = typeof ChangedFile.Type;
export type Review = typeof Review.Type;
export type Commit = (typeof Comparison.Type)["commits"][number];
export type CheckRun = typeof CheckRun.Type;
export type Status = typeof Status.Type;
export type Check = typeof Check.Type;

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as String from "effect/String";
import { GitHubApp } from "./app.ts";
import {
  type ApprovalRefused,
  type AuthorClaims,
  type CommentRefused,
  type DismissalRefused,
  type LineComment,
  makeGraphQlApi,
  type PullRequest,
  type PullRequestMoved,
  type Reaction,
  type Review,
  type ReviewThread,
} from "./graphql.ts";
import { type GitHubError, gitHubHttpClient } from "./http.ts";
import {
  type ChangedFile,
  type Check,
  type Commit,
  makeRestApi,
  type PublishedCheck,
  type Team,
} from "./rest.ts";

/* Public */

export { findOurApprovals, hasPullRequestMoved, PullRequestMoved } from "./graphql.ts";

export class GitHub extends Context.Service<
  GitHub,
  {
    readonly checkName: string;
    getFile(path: string, commit: string): Effect.Effect<Option.Option<string>, GitHubError>;
    getPullRequest(
      pullRequestNumber: number,
    ): Effect.Effect<PullRequest, GitHubError | PullRequestMoved>;
    getAuthorClaims(pullRequestNumber: number): Effect.Effect<AuthorClaims, GitHubError>;
    listChangedFiles(
      pullRequestNumber: number,
    ): Effect.Effect<ReadonlyArray<ChangedFile>, GitHubError>;
    compareCommits(
      base: string,
      head: string,
    ): Effect.Effect<
      {
        readonly mergeBase: string;
        readonly commits: ReadonlyArray<Commit>;
        readonly files: ReadonlyArray<ChangedFile>;
      },
      GitHubError
    >;
    listTeamMembers(team: Team): Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubError>;
    canWrite(login: string): Effect.Effect<boolean, GitHubError>;
    addReaction(commentId: string, reaction: Reaction): Effect.Effect<void, GitHubError>;
    publishComment(
      pullRequestNumber: number,
      commentName: string,
      body: string,
      previousId: string | undefined,
    ): Effect.Effect<string, GitHubError | CommentRefused>;
    listReviewThreads(pullRequestNumber: number): Effect.Effect<
      {
        readonly pullRequestId: string;
        readonly state: PullRequest["state"];
        readonly headRefOid: string;
        readonly threads: ReadonlyArray<ReviewThread>;
      },
      GitHubError
    >;
    publishLineComments(
      pullRequestId: string,
      commit: string,
      comments: Array.NonEmptyReadonlyArray<LineComment>,
    ): Effect.Effect<ReadonlyArray<string>, GitHubError | CommentRefused>;
    approvePullRequest(
      pullRequestId: string,
      commit: string,
    ): Effect.Effect<Pick<Review, "id" | "fullDatabaseId">, GitHubError | ApprovalRefused>;
    dismissApproval(
      approvalId: string,
      message: string,
    ): Effect.Effect<void, GitHubError | DismissalRefused>;
    listFiles(commit: string): Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubError>;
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
        const checkName = checkNameFor(repository);
        const restApi = makeRestApi(http, repository, checkName);
        const graphQlApi = yield* makeGraphQlApi(http, repository);

        return GitHub.of({ checkName, ...restApi, ...graphQlApi });
      }),
    );
}

/* Helpers */

const checkNameFor = (repository: string) =>
  `${Array.lastNonEmpty(String.split(repository, "/"))} approvals`;

/* Types */

export type {
  Account,
  AuthorClaims,
  CheckRun,
  DiffPosition,
  LineComment,
  PullRequest,
  Reaction,
  Review,
  ReviewThread,
  StatusCheck,
  StatusContext,
} from "./graphql.ts";
export type { ChangedFile, Check, Commit, PublishedCheck } from "./rest.ts";

export interface RepositoryAccess {
  readonly installationId: number;
  readonly repository: string;
}

import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as GraphQL from "effect/graphql/GraphQL";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQLClientError from "effect/graphql/GraphQLClientError";
import * as GraphQLGroup from "effect/graphql/GraphQLGroup";
import * as GraphQLProtocol from "effect/graphql/GraphQLProtocol";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import * as Struct from "effect/Struct";
import { POLICY_PATH } from "../policy/schema.ts";
import { failWithGitHubError, type GitHubError, IsSafeToRepeat } from "./http.ts";

export const makeGraphQlApi = Effect.fnUntraced(function* (
  http: HttpClient.HttpClient,
  repository: string,
) {
  const [owner, name = ""] = String.split(repository, "/");
  const client = yield* GraphQLClient.make(
    GraphQLGroup.make(
      PullRequestQuery,
      AuthorClaimsQuery,
      AddReaction,
      CommentsQuery,
      AddComment,
      UpdateComment,
      ReviewThreadsQuery,
      AddReview,
      ApprovePullRequest,
      DismissReview,
    ),
  ).pipe(
    Effect.provideServiceEffect(
      GraphQLProtocol.GraphQLProtocol,
      GraphQLProtocol.makeHttp({ url: "/graphql" }),
    ),
    Effect.provideService(HttpClient.HttpClient, http),
  );

  /* Public */

  const getPullRequest = Effect.fn("GitHub.getPullRequest")(function* (pullRequestNumber: number) {
    const pages = yield* Stream.paginate(FIRST_PAGE, (cursors) =>
      client
        .PullRequest({ owner, name, number: pullRequestNumber, ...cursors })
        .pipe(Effect.map((page) => [[page], cursorsAfter(page, cursors)] as const)),
    ).pipe(Stream.runCollect, Effect.catch(failWithGitHubError));

    return yield* toPullRequest(pages);
  });

  const getAuthorClaims = Effect.fn("GitHub.getAuthorClaims")(function* (
    pullRequestNumber: number,
  ) {
    const page = yield* client.AuthorClaims({ owner, name, number: pullRequestNumber });

    return page.repository.pullRequest;
  }, Effect.catch(failWithGitHubError));

  const addReaction = Effect.fn("GitHub.addReaction")(
    (commentId: string, reaction: Reaction) =>
      Effect.asVoid(client.AddReaction({ commentId, reaction })),
    Effect.catch(failWithGitHubError),
  );

  const publishComment = Effect.fn("GitHub.publishComment")(
    function* (
      pullRequestNumber: number,
      commentName: string,
      body: string,
      previousId: string | undefined,
    ) {
      const marker = `<!-- warpspeed:${commentName} -->`;
      const markedBody = `${marker}\n${body}`;
      const updatedId = previousId ? yield* updateComment(previousId, markedBody) : Option.none();
      if (Option.isSome(updatedId)) return updatedId.value;

      const { pullRequestId, comments } = yield* listComments(pullRequestNumber);
      const existing = Array.findFirst(
        comments,
        (comment) => comment.viewerDidAuthor && comment.body.startsWith(marker),
      );
      if (Option.isNone(existing)) return yield* createComment(pullRequestId, markedBody);

      yield* updateComment(existing.value.id, markedBody);
      return existing.value.id;
    },
    Effect.catch(failWithGitHubError),
    Effect.catchIf(isRefusal, ({ message }) => new CommentRefused({ message })),
  );

  const listReviewThreads = Effect.fn("GitHub.listReviewThreads")(function* (
    pullRequestNumber: number,
  ) {
    const pages = yield* Stream.paginate(
      null as string | null,
      Effect.fnUntraced(function* (after) {
        const page = yield* client.ReviewThreads({ owner, name, number: pullRequestNumber, after });
        const { pullRequest } = page.repository;

        return [[pullRequest], nextCursor(pullRequest.reviewThreads.pageInfo)] as const;
      }),
    ).pipe(Stream.runCollect);
    const { id, state, headRefOid } = Array.getUnsafe(pages, 0);

    return {
      pullRequestId: id,
      state,
      headRefOid,
      threads: Array.flatMap(pages, ({ reviewThreads }) => reviewThreads.nodes),
    };
  }, Effect.catch(failWithGitHubError));

  /** All of them or none: GitHub refuses the whole review if it can't place one comment. */
  const publishLineComments = Effect.fn("GitHub.publishLineComments")(
    function* (
      pullRequestId: string,
      commit: string,
      comments: Array.NonEmptyReadonlyArray<LineComment>,
    ) {
      const { addPullRequestReview } = yield* client
        .AddReview({ pullRequestId, commit, threads: comments })
        .pipe(Effect.provideService(IsSafeToRepeat, false));

      return Array.map(addPullRequestReview.pullRequestReview.comments.nodes, ({ url }) => url);
    },
    Effect.catch(failWithGitHubError),
    Effect.catchIf(isRefusal, ({ message }) => new CommentRefused({ message })),
  );

  const approvePullRequest = Effect.fn("GitHub.approvePullRequest")(
    (pullRequestId: string, commit: string) =>
      client.ApprovePullRequest({ pullRequestId, commit }).pipe(
        Effect.provideService(IsSafeToRepeat, false),
        Effect.map(({ addPullRequestReview }) => addPullRequestReview.pullRequestReview),
      ),
    Effect.catch(failWithGitHubError),
    Effect.catchIf(isRefusal, ({ message }) => new ApprovalRefused({ message })),
  );

  const dismissApproval = Effect.fn("GitHub.dismissApproval")(
    (approvalId: string, message: string) =>
      client
        .DismissReview({ approvalId, message })
        .pipe(Effect.provideService(IsSafeToRepeat, false), Effect.asVoid),
    Effect.catch(failWithGitHubError),
    Effect.catchIf(isRefusal, ({ message }) => new DismissalRefused({ message })),
  );

  /* Private */

  const listComments = Effect.fnUntraced(function* (pullRequestNumber: number) {
    const pages = yield* Stream.paginate(
      null as string | null,
      Effect.fnUntraced(function* (after) {
        const page = yield* client.Comments({ owner, name, number: pullRequestNumber, after });
        const { pullRequest } = page.repository;

        return [[pullRequest], nextCursor(pullRequest.comments.pageInfo)] as const;
      }),
    ).pipe(Stream.runCollect);

    return {
      pullRequestId: Array.getUnsafe(pages, 0).id,
      comments: Array.flatMap(pages, ({ comments }) => comments.nodes),
    };
  });

  const createComment = (pullRequestId: string, body: string) =>
    client.AddComment({ pullRequestId, body }).pipe(
      Effect.provideService(IsSafeToRepeat, false),
      Effect.map(({ addComment }) => addComment.commentEdge.node.id),
    );

  const updateComment = (commentId: string, body: string) =>
    client.UpdateComment({ commentId, body }).pipe(
      Effect.as(Option.some(commentId)),
      Effect.catchIf(isNotFound, () => Effect.succeedNone),
    );

  return {
    getPullRequest,
    getAuthorClaims,
    addReaction,
    publishComment,
    listReviewThreads,
    publishLineComments,
    approvePullRequest,
    dismissApproval,
  };
});

export const hasPullRequestMoved = (before: Position, after: Position) =>
  before.headRefOid !== after.headRefOid ||
  before.baseRefName !== after.baseRefName ||
  before.state !== after.state;

export const findOurApprovals = ({ reviews }: Pick<PullRequest, "reviews">) =>
  Array.filter(reviews, ({ state, viewerDidAuthor }) => viewerDidAuthor && state === "APPROVED");

/* Helpers */

type PullRequestPage = GraphQL.Result<typeof PullRequestQuery>;

type Cursors = Pick<
  GraphQL.Variables<typeof PullRequestQuery>,
  "reviewsAfter" | "checksAfter" | "rulesAfter"
>;

const FIRST_PAGE: Cursors = { reviewsAfter: null, checksAfter: null, rulesAfter: null };

/** GitHub returns no cursor with an empty page, so a finished list keeps the one it ended on. */
const cursorsAfter = (page: PullRequestPage, current: Cursors): Option.Option<Cursors> => {
  const { reviews, checks, rules } = listsOn(page);
  const hasMore = Array.some([reviews, checks, rules], ({ pageInfo }) => pageInfo.hasNextPage);
  if (!hasMore) return Option.none();

  return Option.some({
    reviewsAfter: reviews.pageInfo.endCursor ?? current.reviewsAfter,
    checksAfter: checks.pageInfo.endCursor ?? current.checksAfter,
    rulesAfter: rules.pageInfo.endCursor ?? current.rulesAfter,
  });
};

const nextCursor = ({ hasNextPage, endCursor }: PageInfo) =>
  hasNextPage ? Option.fromNullishOr(endCursor) : Option.none();

const REFUSALS = ["FORBIDDEN", "NOT_FOUND", "UNPROCESSABLE", "VALIDATION"];

const isRefusal = ({ _tag, cause }: GitHubError) =>
  _tag === "GitHubRequestError" && hasErrorOfType(cause, REFUSALS);

const isNotFound = (error: unknown) => hasErrorOfType(error, ["NOT_FOUND"]);

const hasErrorOfType = (error: unknown, types: ReadonlyArray<string>) =>
  GraphQLClientError.isGraphQLClientError(error) &&
  error.reason._tag === "ResponseError" &&
  Array.some(error.reason.errors, ({ type }) => type != null && Array.contains(types, type));

const toPullRequest = Effect.fnUntraced(function* (pages: ReadonlyArray<PullRequestPage>) {
  const { id: repositoryId, policyFile, pullRequest } = Array.getUnsafe(pages, 0).repository;
  const movedBetweenPages = Array.some(pages, ({ repository }) =>
    hasPullRequestMoved(pullRequest, repository.pullRequest),
  );
  if (movedBetweenPages) return yield* new PullRequestMoved();

  const lists = Array.map(pages, listsOn);
  return {
    ...Struct.pick(pullRequest, [
      "id",
      "state",
      "isDraft",
      "author",
      "changedFiles",
      "additions",
      "deletions",
      "headRefOid",
      "baseRefName",
    ]),
    isFork: pullRequest.headRepository?.id !== repositoryId,
    policyFile: Option.fromNullishOr(policyFile?.text),
    reviews: Array.flatMap(lists, ({ reviews }) => reviews.nodes),
    checks: Array.flatMap(lists, ({ checks }) => checks.nodes),
    requiredChecks: Array.dedupe(
      Array.flatMap(lists, ({ rules }) => Array.flatMap(rules.nodes, requiredChecksIn)),
    ),
  };
});

type Position = Pick<
  PullRequestPage["repository"]["pullRequest"],
  "headRefOid" | "baseRefName" | "state"
>;

const EMPTY_LIST = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } as const;

const listsOn = ({ repository: { pullRequest } }: PullRequestPage) => ({
  reviews: pullRequest.reviews ?? EMPTY_LIST,
  checks: pullRequest.statusCheckRollup?.contexts ?? EMPTY_LIST,
  rules: pullRequest.baseRef?.rules ?? EMPTY_LIST,
});

const requiredChecksIn = ({ parameters }: BranchRule) =>
  Array.map(parameters?.requiredStatusChecks ?? [], ({ context }) => context);

/* Schemas */

const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
});

const listOf = <Node extends Schema.Top>(node: Node) =>
  Schema.Struct({ nodes: Schema.Array(node), pageInfo: PageInfo });

/** GitHub cuts large files short, and a policy that's missing its last rules would allow too much. */
const PolicyFile = Schema.Struct({
  text: Schema.String,
  isTruncated: Schema.Boolean.check(
    Schema.makeFilter((isTruncated) => !isTruncated, { message: `${POLICY_PATH} is too large` }),
  ),
});

const Account = Schema.Struct({ __typename: Schema.String, login: Schema.String });

const Review = Schema.Struct({
  id: Schema.String,
  fullDatabaseId: Schema.FiniteFromString,
  state: Schema.String,
  author: Schema.NullOr(Account),
  commit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  authorCanPushToRepository: Schema.Boolean,
  viewerDidAuthor: Schema.Boolean,
});

const CheckRun = Schema.Struct({
  __typename: Schema.Literal("CheckRun"),
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
});

const StatusContext = Schema.Struct({
  __typename: Schema.Literal("StatusContext"),
  context: Schema.String,
  state: Schema.String,
});

const StatusCheck = Schema.Union([CheckRun, StatusContext]);

const BranchRule = Schema.Struct({
  parameters: Schema.NullOr(
    Schema.Struct({
      requiredStatusChecks: Schema.optionalKey(
        Schema.Array(Schema.Struct({ context: Schema.String })),
      ),
    }),
  ),
});

const PullRequestState = Schema.Literals(["OPEN", "CLOSED", "MERGED"]);

const PullRequestQuery = GraphQL.query("PullRequest", {
  document: `
    query PullRequest(
      $owner: String!
      $name: String!
      $number: Int!
      $reviewsAfter: String
      $checksAfter: String
      $rulesAfter: String
    ) {
      repository(owner: $owner, name: $name) {
        id
        policyFile: object(expression: "HEAD:${POLICY_PATH}") {
          ... on Blob { text isTruncated }
        }
        pullRequest(number: $number) {
          id
          state
          isDraft
          changedFiles
          additions
          deletions
          headRefOid
          baseRefName
          author { __typename login }
          headRepository { id }
          reviews(first: 100, after: $reviewsAfter) {
            nodes {
              id
              fullDatabaseId
              state
              author { __typename login }
              commit { oid }
              authorCanPushToRepository
              viewerDidAuthor
            }
            pageInfo { hasNextPage endCursor }
          }
          statusCheckRollup {
            contexts(first: 100, after: $checksAfter) {
              nodes {
                __typename
                ... on CheckRun { name status conclusion }
                ... on StatusContext { context state }
              }
              pageInfo { hasNextPage endCursor }
            }
          }
          baseRef {
            rules(first: 100, after: $rulesAfter) {
              nodes {
                parameters {
                  ... on RequiredStatusChecksParameters { requiredStatusChecks { context } }
                }
              }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }
    }
  `,
  variables: {
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Int,
    reviewsAfter: Schema.NullOr(Schema.String),
    checksAfter: Schema.NullOr(Schema.String),
    rulesAfter: Schema.NullOr(Schema.String),
  },
  result: Schema.Struct({
    repository: Schema.Struct({
      id: Schema.String,
      policyFile: Schema.NullOr(PolicyFile),
      pullRequest: Schema.Struct({
        id: Schema.String,
        state: PullRequestState,
        isDraft: Schema.Boolean,
        changedFiles: Schema.Int,
        additions: Schema.Int,
        deletions: Schema.Int,
        headRefOid: Schema.String,
        baseRefName: Schema.String,
        author: Schema.NullOr(Account),
        headRepository: Schema.NullOr(Schema.Struct({ id: Schema.String })),
        reviews: Schema.NullOr(listOf(Review)),
        statusCheckRollup: Schema.NullOr(Schema.Struct({ contexts: listOf(StatusCheck) })),
        baseRef: Schema.NullOr(Schema.Struct({ rules: Schema.NullOr(listOf(BranchRule)) })),
      }),
    }),
  }),
});

const AuthorClaims = Schema.Struct({ title: Schema.String, body: Schema.String });

const AuthorClaimsQuery = GraphQL.query("AuthorClaims", {
  document: `
    query AuthorClaims($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { title body }
      }
    }
  `,
  variables: { owner: Schema.String, name: Schema.String, number: Schema.Int },
  result: Schema.Struct({
    repository: Schema.Struct({ pullRequest: AuthorClaims }),
  }),
});

const Reaction = Schema.Literals([
  "CONFUSED",
  "EYES",
  "HEART",
  "HOORAY",
  "LAUGH",
  "ROCKET",
  "THUMBS_DOWN",
  "THUMBS_UP",
]);

/** GitHub's REST API can't react to a review's summary, but this can. */
const AddReaction = GraphQL.mutation("AddReaction", {
  document: `
    mutation AddReaction($commentId: ID!, $reaction: ReactionContent!) {
      addReaction(input: { subjectId: $commentId, content: $reaction }) { clientMutationId }
    }
  `,
  variables: { commentId: Schema.String, reaction: Reaction },
  result: Schema.Struct({
    addReaction: Schema.NullOr(Schema.Struct({ clientMutationId: Schema.NullOr(Schema.String) })),
  }),
});

const Comment = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  viewerDidAuthor: Schema.Boolean,
});

const CommentsQuery = GraphQL.query("Comments", {
  document: `
    query Comments($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          id
          comments(first: 100, after: $after) {
            nodes { id body viewerDidAuthor }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  `,
  variables: {
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Int,
    after: Schema.NullOr(Schema.String),
  },
  result: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({ id: Schema.String, comments: listOf(Comment) }),
    }),
  }),
});

const AddComment = GraphQL.mutation("AddComment", {
  document: `
    mutation AddComment($pullRequestId: ID!, $body: String!) {
      addComment(input: { subjectId: $pullRequestId, body: $body }) {
        commentEdge { node { id } }
      }
    }
  `,
  variables: { pullRequestId: Schema.String, body: Schema.String },
  result: Schema.Struct({
    addComment: Schema.Struct({
      commentEdge: Schema.Struct({ node: Schema.Struct({ id: Schema.String }) }),
    }),
  }),
});

const UpdateComment = GraphQL.mutation("UpdateComment", {
  document: `
    mutation UpdateComment($commentId: ID!, $body: String!) {
      updateIssueComment(input: { id: $commentId, body: $body }) { clientMutationId }
    }
  `,
  variables: { commentId: Schema.String, body: Schema.String },
  result: Schema.Struct({
    updateIssueComment: Schema.NullOr(
      Schema.Struct({ clientMutationId: Schema.NullOr(Schema.String) }),
    ),
  }),
});

const DiffPosition = Schema.Struct({
  path: Schema.String,
  line: Schema.Int,
  side: Schema.Literals(["LEFT", "RIGHT"]),
});

const LineComment = Schema.Struct({ ...DiffPosition.fields, body: Schema.String });

/** GitHub keeps `line` up to date as commits are pushed, and it's null once that code changes. */
const ReviewThread = Schema.Struct({
  path: Schema.String,
  line: Schema.NullOr(Schema.Int),
  diffSide: DiffPosition.fields.side,
  comments: Schema.Struct({
    nodes: Schema.Array(Schema.Struct({ url: Schema.String, viewerDidAuthor: Schema.Boolean })),
  }),
});

const ReviewThreadsQuery = GraphQL.query("ReviewThreads", {
  document: `
    query ReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          id
          state
          headRefOid
          reviewThreads(first: 100, after: $after) {
            nodes {
              path
              line
              diffSide
              comments(first: 1) { nodes { url viewerDidAuthor } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  `,
  variables: {
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Int,
    after: Schema.NullOr(Schema.String),
  },
  result: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        id: Schema.String,
        state: PullRequestState,
        headRefOid: Schema.String,
        reviewThreads: listOf(ReviewThread),
      }),
    }),
  }),
});

/** GitHub returns the comments in the order they were sent. */
const AddReview = GraphQL.mutation("AddReview", {
  document: `
    mutation AddReview(
      $pullRequestId: ID!
      $commit: GitObjectID!
      $threads: [DraftPullRequestReviewThread!]!
    ) {
      addPullRequestReview(
        input: {
          pullRequestId: $pullRequestId
          commitOID: $commit
          event: COMMENT
          threads: $threads
        }
      ) {
        pullRequestReview { comments(first: 100) { nodes { url } } }
      }
    }
  `,
  variables: {
    pullRequestId: Schema.String,
    commit: Schema.String,
    threads: Schema.Array(LineComment),
  },
  result: Schema.Struct({
    addPullRequestReview: Schema.Struct({
      pullRequestReview: Schema.Struct({
        comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ url: Schema.String })) }),
      }),
    }),
  }),
});

const ApprovePullRequest = GraphQL.mutation("ApprovePullRequest", {
  document: `
    mutation ApprovePullRequest($pullRequestId: ID!, $commit: GitObjectID!) {
      addPullRequestReview(
        input: { pullRequestId: $pullRequestId, commitOID: $commit, event: APPROVE }
      ) {
        pullRequestReview { id fullDatabaseId }
      }
    }
  `,
  variables: { pullRequestId: Schema.String, commit: Schema.String },
  result: Schema.Struct({
    addPullRequestReview: Schema.Struct({
      pullRequestReview: Review.mapFields(Struct.pick(["id", "fullDatabaseId"])),
    }),
  }),
});

const DismissReview = GraphQL.mutation("DismissReview", {
  document: `
    mutation DismissReview($approvalId: ID!, $message: String!) {
      dismissPullRequestReview(input: { pullRequestReviewId: $approvalId, message: $message }) {
        clientMutationId
      }
    }
  `,
  variables: { approvalId: Schema.String, message: Schema.String },
  result: Schema.Struct({
    dismissPullRequestReview: Schema.NullOr(
      Schema.Struct({ clientMutationId: Schema.NullOr(Schema.String) }),
    ),
  }),
});

/* Errors */

export class PullRequestMoved extends Data.TaggedError("PullRequestMoved") {}

export class CommentRefused extends Data.TaggedError("CommentRefused")<{
  readonly message: string;
}> {}

export class ApprovalRefused extends Data.TaggedError("ApprovalRefused")<{
  readonly message: string;
}> {}

export class DismissalRefused extends Data.TaggedError("DismissalRefused")<{
  readonly message: string;
}> {}

/* Types */

type PageInfo = typeof PageInfo.Type;
type BranchRule = typeof BranchRule.Type;
export type Account = typeof Account.Type;
export type Review = typeof Review.Type;
export type CheckRun = typeof CheckRun.Type;
export type StatusContext = typeof StatusContext.Type;
export type StatusCheck = typeof StatusCheck.Type;
export type Reaction = typeof Reaction.Type;
export type AuthorClaims = typeof AuthorClaims.Type;
export type DiffPosition = typeof DiffPosition.Type;
export type LineComment = typeof LineComment.Type;
export type ReviewThread = typeof ReviewThread.Type;
export type PullRequest = Effect.Success<ReturnType<typeof toPullRequest>>;

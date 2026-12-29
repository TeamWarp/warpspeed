import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { pipe } from "effect/Function";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Number from "effect/Number";
import * as Option from "effect/Option";
import type * as GitHubApi from "../github/client.ts";
import { GitHub, hasPullRequestMoved, PullRequestMoved } from "../github/client.ts";
import type { Approval, ChangedFile, Facts, Revision } from "../policy/decide_approval.ts";
import type { History, HistoryEvent } from "./history.ts";

export const gatherFacts = Effect.fn("gatherFacts")(function* (
  pullRequestNumber: number,
  pullRequest: GitHubApi.PullRequest,
  history: History,
) {
  const github = yield* GitHub;
  const { baseRefName, headRefOid } = pullRequest;
  const comparison = yield* github.compareCommits(baseRefName, headRefOid);
  const files = yield* listEveryChangedFile(pullRequestNumber, pullRequest, comparison.files);
  const revision: Revision = {
    base: baseRefName,
    mergeBase: comparison.mergeBase,
    head: headRefOid,
  };

  return {
    revision,
    isDraft: pullRequest.isDraft,
    isFork: pullRequest.isFork,
    openedBy: pullRequest.author ? loginOf(pullRequest.author) : UNKNOWN_AUTHOR,
    authors: findAuthors(comparison.commits, history),
    files: Array.map(files, toChangedFile),
    hasUnlistedFiles: files.length < pullRequest.changedFiles,
    approvals: Array.map(standingApprovals(pullRequest.reviews, history), (review) =>
      toApproval(review, revision, history),
    ),
    isAppApprovalDismissed: Array.some(pullRequest.reviews, (review) =>
      isOurApprovalDismissedByOthers(review, revision, history),
    ),
    reviews: history.reviews,
  } satisfies Facts;
});

/* Helpers */

const UNKNOWN_AUTHOR = "(unknown)";
const GITHUB_WEB_COMMITTER = "web-flow";

/**
 * A comparison is tied to one commit but leaves things out of very large changes. The pull request's
 * own list goes further, but it follows new pushes, so we check that nothing was pushed meanwhile.
 */
const listEveryChangedFile = Effect.fnUntraced(function* (
  pullRequestNumber: number,
  pullRequest: GitHubApi.PullRequest,
  comparedFiles: ReadonlyArray<GitHubApi.ChangedFile>,
) {
  if (coversWholeChange(comparedFiles, pullRequest)) return comparedFiles;

  const github = yield* GitHub;
  const files = yield* github.listChangedFiles(pullRequestNumber);
  const current = yield* github.getPullRequest(pullRequestNumber);
  if (hasPullRequestMoved(pullRequest, current)) return yield* new PullRequestMoved();

  return files;
});

const coversWholeChange = (
  files: ReadonlyArray<GitHubApi.ChangedFile>,
  { changedFiles, additions, deletions }: GitHubApi.PullRequest,
) => {
  const countedLines = Number.sumAll(Array.map(files, ({ changes }) => changes));

  return files.length >= changedFiles && countedLines >= additions + deletions;
};

const isBot = ({ __typename }: GitHubApi.Account) => __typename === "Bot";

/** GraphQL leaves out the "[bot]" that webhooks, commits and policies have. */
const loginOf = (account: GitHubApi.Account) =>
  isBot(account) ? `${account.login}[bot]` : account.login;

const findAuthors = (commits: ReadonlyArray<GitHubApi.Commit>, { events, authors }: History) => {
  const committers = Array.flatMap(commits, ({ author, committer }) => [
    author?.login ?? UNKNOWN_AUTHOR,
    committer?.login ?? UNKNOWN_AUTHOR,
  ]);
  const pushers = Array.flatMap(events, findPushers);

  return pipe(
    [...authors, ...pushers, ...committers],
    Array.filter((login) => login !== GITHUB_WEB_COMMITTER),
    Array.dedupe,
  );
};

const findPushers = (event: HistoryEvent): ReadonlyArray<string> =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("name")({
      pull_request: ({ payload }) =>
        payload.action === "synchronize" ? [payload.sender.login] : [],
      pull_request_review: () => [],
    }),
  );

const toChangedFile = (file: GitHubApi.ChangedFile): ChangedFile => ({
  path: file.filename,
  previousPath: Option.fromNullishOr(file.previous_filename),
  lines: file.changes > 0 ? Option.some(file.changes) : Option.none(),
});

const standingApprovals = (
  reviews: ReadonlyArray<GitHubApi.Review>,
  { withdrawnApprovals }: History,
) =>
  pipe(
    reviews,
    Array.filter(({ state }) => state !== "COMMENTED" && state !== "PENDING"),
    Array.flatMap(({ author, ...review }) =>
      author ? [[loginOf(author), { ...review, author }] as const] : [],
    ),
    HashMap.fromIterable,
    HashMap.toValues,
    Array.filter(({ state }) => state === "APPROVED"),
    Array.filter(({ fullDatabaseId }) => !Array.contains(withdrawnApprovals, fullDatabaseId)),
  );

const isOurApprovalDismissedByOthers = (
  review: GitHubApi.Review,
  revision: Revision,
  history: History,
) =>
  review.viewerDidAuthor &&
  review.state === "DISMISSED" &&
  !Array.contains(history.withdrawnApprovals, review.fullDatabaseId) &&
  Equal.equals(revisionWhenApproved(review, revision, history), revision);

const toApproval = (
  review: ReturnType<typeof standingApprovals>[number],
  revision: Revision,
  history: History,
): Approval => {
  const { fullDatabaseId: id, author, authorCanPushToRepository, viewerDidAuthor } = review;

  return {
    id,
    login: loginOf(author),
    isBot: isBot(author),
    isOurs: viewerDidAuthor,
    canWrite: !isBot(author) && authorCanPushToRepository,
    revision: revisionWhenApproved(review, revision, history),
    rulesWhenGiven: Option.match(findGivenApproval(id, history), {
      onNone: () => [],
      onSome: ({ rules }) => rules,
    }),
  };
};

const findGivenApproval = (reviewId: number, { approvals }: History) =>
  Array.findFirst(approvals, ({ id }) => id === reviewId);

const revisionWhenApproved = (
  { fullDatabaseId, commit }: Pick<GitHubApi.Review, "fullDatabaseId" | "commit">,
  current: Revision,
  history: History,
): Revision =>
  Option.match(findGivenApproval(fullDatabaseId, history), {
    onNone: () => guessRevisionWhenApproved(fullDatabaseId, commit?.oid, current, history),
    onSome: ({ revision }) => revision,
  });

const guessRevisionWhenApproved = (
  reviewId: number,
  commit: string | undefined,
  current: Revision,
  { events }: History,
): Revision => {
  const submitted = Array.findFirst(
    events,
    (event) =>
      event.name === "pull_request_review" &&
      event.payload.action === "submitted" &&
      event.payload.review.id === reviewId,
  );
  const base = Option.match(submitted, {
    onNone: () => current.base,
    onSome: ({ payload }) => payload.pull_request.base.ref,
  });
  const isCurrent = commit === current.head && base === current.base;

  return isCurrent ? current : { base, mergeBase: "", head: commit ?? "" };
};

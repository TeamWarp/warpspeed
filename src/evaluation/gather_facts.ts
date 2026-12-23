import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type * as GitHubApi from "../github/client.ts";
import { GitHub } from "../github/client.ts";
import type { WebhookEvent } from "../github/events.ts";
import type { Approval, ChangedFile, Facts, Revision } from "../policy/decide_approval.ts";

const UNKNOWN_AUTHOR = "(unknown)";
const GITHUB_WEB_COMMITTER = "web-flow";

const IS_KEPT_IN_HISTORY = {
  pull_request: true,
  pull_request_review: true,
  merge_group: false,
  check_suite: false,
  status: false,
} as const satisfies Record<WebhookEvent["name"], boolean>;

type HistoryEventName = {
  [Name in keyof typeof IS_KEPT_IN_HISTORY]: (typeof IS_KEPT_IN_HISTORY)[Name] extends true
    ? Name
    : never;
}[keyof typeof IS_KEPT_IN_HISTORY];

export type HistoryEvent = Extract<WebhookEvent, { readonly name: HistoryEventName }>;

export interface GivenApproval {
  readonly id: number;
  readonly revision: Revision;
  readonly rules: ReadonlyArray<string>;
}

export interface History {
  readonly events: ReadonlyArray<HistoryEvent>;
  readonly authors: ReadonlyArray<string>;
  readonly approvals: ReadonlyArray<GivenApproval>;
}

export const isHistoryEvent = (event: WebhookEvent): event is HistoryEvent =>
  IS_KEPT_IN_HISTORY[event.name];

export const gatherFacts = Effect.fn("gatherFacts")(function* (
  pullRequestNumber: number,
  pullRequest: GitHubApi.PullRequest,
  history: History,
) {
  const github = yield* GitHub;
  const { files, comparison, reviews } = yield* Effect.all(
    {
      files: github.listChangedFiles(pullRequestNumber),
      comparison: github.compareCommits(pullRequest.base.ref, pullRequest.head.sha),
      reviews: github.listReviews(pullRequestNumber),
    },
    { concurrency: "unbounded" },
  );
  const revision: Revision = {
    base: pullRequest.base.ref,
    mergeBase: comparison.mergeBase,
    head: pullRequest.head.sha,
  };
  const approvals = yield* Effect.forEach(
    standingApprovals(reviews),
    (review) => toApproval(review, revision, history),
    { concurrency: "unbounded" },
  );

  return {
    revision,
    isDraft: pullRequest.draft,
    isFork: pullRequest.head.repo?.id !== pullRequest.base.repo.id,
    openedBy: pullRequest.user.login,
    authors: findAuthors(comparison.commits, history),
    files: Array.map(files, toChangedFile),
    hasUnlistedFiles: files.length < pullRequest.changed_files,
    approvals,
    review: Option.none(),
  } satisfies Facts;
});

/* Helpers */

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

const standingApprovals = (reviews: ReadonlyArray<GitHubApi.Review>) =>
  pipe(
    reviews,
    Array.filter(({ state }) => state !== "COMMENTED" && state !== "PENDING"),
    Array.flatMap(({ user, ...review }) =>
      user ? [[user.login, { ...review, user }] as const] : [],
    ),
    HashMap.fromIterable,
    HashMap.toValues,
    Array.filter(({ state }) => state === "APPROVED"),
  );

const toApproval = Effect.fnUntraced(function* (
  { id, user, commit_id }: ReturnType<typeof standingApprovals>[number],
  revision: Revision,
  { events, approvals }: History,
) {
  const github = yield* GitHub;
  const isBot = user.type === "Bot";
  const given = Array.findFirst(approvals, (approval) => approval.id === id);

  return {
    id,
    login: user.login,
    isBot,
    canWrite: !isBot && (yield* github.canWrite(user.login)),
    revision: Option.match(given, {
      onNone: () => revisionWhenApproved(id, commit_id, revision, events),
      onSome: (approval) => approval.revision,
    }),
    rulesWhenGiven: Option.match(given, { onNone: () => [], onSome: ({ rules }) => rules }),
  } satisfies Approval;
});

const revisionWhenApproved = (
  reviewId: number,
  commit: string | null,
  current: Revision,
  events: ReadonlyArray<HistoryEvent>,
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

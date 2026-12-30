import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as String from "effect/String";
import type { Description } from "../../evaluation/describe_decision.ts";
import { describeFindingComment } from "../../evaluation/describe_report.ts";
import type { Evaluation } from "../../evaluation/evaluate_pull_request.ts";
import type { FindingComment } from "../../evaluation/history.ts";
import { AppSlug } from "../../github/app.ts";
import {
  type ChangedFile,
  type DiffPosition,
  GitHub,
  type ReviewThread,
} from "../../github/client.ts";
import { isPullRequestApproved, reviewsOfRevision } from "../../policy/decide_approval.ts";
import type { ReviewRequest } from "../../workflow/index.ts";
import type { Finding } from "../../workflow/report.ts";
import type { JobScheduling } from "./jobs.ts";
import { Store } from "./store.ts";

const ICONS: Record<Description["state"], string> = {
  success: "✅",
  pending: "⏳",
  action_required: "❌",
  neutral: "ℹ️",
};

export const queueStatusCommentIfChanged = Effect.fnUntraced(function* (
  evaluation: Evaluation,
  scheduleStatusComment: JobScheduling,
) {
  const store = yield* Store;
  const body = yield* renderStatusComment(evaluation);
  const saved = yield* store.findStatusComment;
  if (saved?.body === body) return;

  yield* store.transaction(
    Effect.gen(function* () {
      yield* store.recordStatusComment({ body, commentId: saved?.commentId });
      yield* scheduleStatusComment;
    }),
  );
});

export const publishStatusComment = Effect.fn("publishStatusComment")(
  function* (pullRequestNumber: number) {
    const store = yield* Store;
    const github = yield* GitHub;
    const saved = yield* store.findStatusComment;
    if (!saved) return;

    const { body } = saved;
    const commentId = yield* github.publishComment(
      pullRequestNumber,
      "status",
      body,
      saved.commentId,
    );
    yield* store.recordStatusComment({ body, commentId });
  },
  Effect.catchTag("CommentRefused", ({ message }) =>
    Effect.logWarning("GitHub refused the status comment").pipe(
      Effect.annotateLogs("warpspeed.reason", message),
    ),
  ),
);

export const publishFindingComments = Effect.fn("publishFindingComments")(
  function* (scheduleUpdate: JobScheduling) {
    const store = yield* Store;
    const review = yield* store.findReview;
    if (!review || review.outcome === null || !review.report) return;

    const { request, report } = review;
    const comments = yield* commentOnLines(request, report.findings);
    if (Array.isReadonlyArrayEmpty(comments)) return;

    yield* store.transaction(
      Effect.andThen(store.recordFindingComments(request.reviewId, comments), scheduleUpdate),
    );
  },
  Effect.catchTag("CommentRefused", ({ message }) =>
    Effect.logWarning("GitHub refused the comments on the diff").pipe(
      Effect.annotateLogs("warpspeed.reason", message),
    ),
  ),
);

/* Helpers */

const renderStatusComment = Effect.fnUntraced(function* ({
  description: { state, title, summary },
  outcome,
}: Evaluation) {
  const appSlug = yield* AppSlug;
  const paragraphs = [`### ${ICONS[state]} ${title}`, summary];
  const suggestion = `Tag \`@${appSlug}\` in a comment to ask for a review.`;

  return (canTagHelp(outcome) ? [...paragraphs, suggestion] : paragraphs).join("\n\n");
});

const canTagHelp = (outcome: Evaluation["outcome"]) =>
  Option.exists(outcome, ({ facts, decision, needsReview }) => {
    if (decision.skipsReview || isPullRequestApproved(decision) || needsReview || facts.isFork) {
      return false;
    }

    return !Array.some(reviewsOfRevision(facts), ({ outcome }) => outcome !== "errored");
  });

const commentOnLines = Effect.fnUntraced(function* (
  { pullRequestNumber, revision }: ReviewRequest,
  findings: ReadonlyArray<Finding>,
) {
  if (Array.isReadonlyArrayEmpty(findings)) return [];

  const github = yield* GitHub;
  const { files } = yield* github.compareCommits(revision.mergeBase, revision.head);
  const placed = placeFindings(files, findings);
  if (Array.isReadonlyArrayEmpty(placed)) return [];

  const pullRequest = yield* github.listReviewThreads(pullRequestNumber);
  if (pullRequest.state !== "OPEN" || pullRequest.headRefOid !== revision.head) return [];

  // An earlier attempt can have worked even if GitHub's answer got lost, so this finds those too.
  const existing = findExistingComments(pullRequest.threads, placed);
  const missing = Array.filter(
    placed,
    ({ findingIndex }) => !Array.some(existing, (comment) => comment.findingIndex === findingIndex),
  );
  if (!Array.isReadonlyArrayNonEmpty(missing)) return existing;

  const urls = yield* github.publishLineComments(
    pullRequest.pullRequestId,
    revision.head,
    Array.map(missing, ({ position, finding }) => ({
      ...position,
      body: describeFindingComment(finding),
    })),
  );
  const published = Array.zipWith(missing, urls, ({ findingIndex }, url) => ({
    findingIndex,
    url,
  }));

  return Array.appendAll(existing, published);
});

const placeFindings = (files: ReadonlyArray<ChangedFile>, findings: ReadonlyArray<Finding>) =>
  Array.getSomes(
    Array.map(findings, (finding, findingIndex) =>
      Option.map(findDiffPosition(files, finding), (position) => ({
        findingIndex,
        finding,
        position,
      })),
    ),
  );

const findExistingComments = (
  threads: ReadonlyArray<ReviewThread>,
  placed: ReturnType<typeof placeFindings>,
): ReadonlyArray<FindingComment> =>
  Array.getSomes(
    Array.map(placed, ({ findingIndex, position }) =>
      Option.map(findOurCommentUrl(threads, position), (url) => ({ findingIndex, url })),
    ),
  );

const findOurCommentUrl = (
  threads: ReadonlyArray<ReviewThread>,
  { path, line, side }: DiffPosition,
) =>
  Option.map(
    Array.findFirst(
      Array.flatMap(threads, ({ comments, ...thread }) =>
        Array.map(comments.nodes, (comment) => ({ ...thread, ...comment })),
      ),
      (comment) =>
        comment.viewerDidAuthor &&
        comment.path === path &&
        comment.line === line &&
        comment.diffSide === side,
    ),
    ({ url }) => url,
  );

/**
 * GitHub only takes comments on lines that are in its own diff. Git's can differ, because GitHub
 * joins hunks that are a line apart.
 */
const findDiffPosition = (
  files: ReadonlyArray<ChangedFile>,
  { path, revision, line }: Finding,
): Option.Option<DiffPosition> => {
  const file = Array.findFirst(
    files,
    (changed) =>
      pathIn(changed, revision) === path &&
      Array.some(listHunks(changed), (hunk) => isInRange(line, hunk[revision])),
  );

  return Option.map(file, ({ filename }) => ({
    path: filename,
    line,
    side: revision === "base" ? "LEFT" : "RIGHT",
  }));
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const pathIn = ({ filename, previous_filename }: ChangedFile, revision: Finding["revision"]) =>
  revision === "base" ? (previous_filename ?? filename) : filename;

const listHunks = ({ patch = "" }: ChangedFile): ReadonlyArray<Hunk> =>
  Array.flatMap(String.split(patch, "\n"), (patchLine) => {
    const header = HUNK_HEADER.exec(patchLine);
    if (!header) return [];

    const [, baseStart, baseCount, headStart, headCount] = header;
    return [{ base: toLineRange(baseStart, baseCount), head: toLineRange(headStart, headCount) }];
  });

/** Git leaves out a count of 1. */
const toLineRange = (start = "0", count = "1"): LineRange => ({
  start: Number(start),
  count: Number(count),
});

const isInRange = (line: number, { start, count }: LineRange) =>
  line >= start && line < start + count;

/* Types */

type Hunk = Readonly<Record<Finding["revision"], LineRange>>;

interface LineRange {
  readonly start: number;
  readonly count: number;
}

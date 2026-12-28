import type { AgentSession } from "@earendil-works/pi-coding-agent";
import * as Array from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { PinnedRevision, ReviewRepository } from "./repository.ts";
import { GetDiffInput, matchesRoots } from "./tools/git.ts";

/* Public */

export const measureUsage = (
  session: AgentSession,
  repository: ReviewRepository,
  durationMs: number,
): ReviewUsage => {
  // `session.messages` leaves out answers that broke off and were retried. We paid for those too.
  const { assistantMessages, tokens, cost } = session.getSessionStats();
  const toolResults = Array.filter(session.messages, (message) => message.role === "toolResult");
  const submissions = Array.countBy(toolResults, ({ toolName }) => toolName === "submitReview");
  const changedPaths = listChangedPaths(repository);

  return {
    durationMs,
    turns: assistantMessages,
    gitCalls: toolResults.length - submissions,
    submissions,
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
    costUsd: cost,
    changedFiles: changedPaths.length,
    changedFilesRead: Array.countBy(changedPaths, isReadInFull(toolResults)),
  };
};

/* Helpers */

const listChangedPaths = ({ base, head }: ReviewRepository) => {
  const [before, after] = [listVersions(base), listVersions(head)];
  const changed = HashSet.union(
    HashSet.difference(before, after),
    HashSet.difference(after, before),
  );

  return Array.fromIterable(
    HashSet.map(changed, (version) => version.slice(version.indexOf(" ") + 1)),
  );
};

const listVersions = ({ files }: PinnedRevision) =>
  HashSet.fromIterable(Array.map(files, ({ objectId, path }) => `${objectId} ${path}`));

const isReadInFull = (toolResults: ReadonlyArray<ToolResult>) => {
  const pages = Array.flatMap(toolResults, ({ toolName, details }) =>
    toolName === "getDiff" && isDiffPage(details) ? [details] : [],
  );
  const diffs = Array.groupBy(
    Array.filter(pages, ({ input }) => !input.filesOnly),
    ({ input: { roots, context } }) => JSON.stringify([roots, context]),
  );
  const finishedDiffs = Array.filter(Record.values(diffs), hasEveryPage);
  const scopes = Array.map(finishedDiffs, ([{ input }]) => matchesRoots(input.roots));

  return (path: string) => Array.some(scopes, (isInScope) => isInScope(path));
};

const hasEveryPage = (pages: ReadonlyArray<DiffPage>) => {
  const inOrder = Array.sort(pages, byOffset);
  const nextUnread = Array.reduce(inOrder, 1, (unread, { input: { offset = 1 }, nextOffset }) =>
    offset > unread ? unread : Math.max(unread, nextOffset ?? Infinity),
  );

  return nextUnread === Infinity;
};

const byOffset = Order.mapInput(Order.Number, ({ input }: DiffPage) => input.offset ?? 1);

/* Types */

const DiffPage = Schema.Struct({ input: GetDiffInput, nextOffset: Schema.NullOr(Schema.Int) });
const isDiffPage = Schema.is(DiffPage);

export const ReviewUsage = Schema.Struct({
  durationMs: Schema.Number,
  turns: Schema.Int,
  gitCalls: Schema.Int,
  submissions: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cacheReadTokens: Schema.Int,
  cacheWriteTokens: Schema.Int,
  costUsd: Schema.Number,
  changedFiles: Schema.Int,
  changedFilesRead: Schema.Int,
});

export type ReviewUsage = typeof ReviewUsage.Type;
type DiffPage = typeof DiffPage.Type;
type ToolResult = Extract<AgentSession["messages"][number], { readonly role: "toolResult" }>;

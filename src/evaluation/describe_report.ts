import * as Array from "effect/Array";
import * as Number from "effect/Number";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as String from "effect/String";
import { type Finding, needsFixing } from "../workflow/report.ts";
import type { FindingComment, ReportedReview } from "./history.ts";
import { escapeMarkdown, inlineCode, linkedCode } from "./markdown.ts";

/** GitHub refuses a check whose summary is over 65,535, and a report isn't all that's in there. */
const MOST_BYTES = 30_000;
/** Even if every character has to be escaped, one finding this long still fits. */
const LONGEST_TEXT = 1_000;

const SEVERITIES: Record<Finding["severity"], { readonly rank: number; readonly label: string }> = {
  blocker: { rank: 0, label: "Blocker" },
  "should-fix": { rank: 1, label: "Should fix" },
  nit: { rank: 2, label: "Nit" },
  "pre-existing": { rank: 3, label: "Pre-existing" },
};

export const describeReport = (review: ReportedReview): Option.Option<string> => {
  const entries = toEntries(review);
  if (Array.isReadonlyArrayEmpty(entries)) return Option.none();

  const shown = takeEntriesThatFit(entries);
  const hiddenCount = entries.length - shown.length;

  return Option.some(
    Array.getSomes([
      listEntries(shown, "blocking"),
      Option.map(listEntries(shown, "uncertainty"), (list) => `It wasn't sure about:\n\n${list}`),
      Option.map(listEntries(shown, "not blocking"), foldAway),
      hiddenCount > 0 ? Option.some(`${hiddenCount} more didn't fit here.`) : Option.none(),
    ]).join("\n\n"),
  );
};

export const describeFindingComment = ({ severity, trigger, effect, support }: Finding) =>
  [
    `${severityLabel(severity)} ${toPlainText(effect)}`,
    "",
    `- **When:** ${toPlainText(trigger)}`,
    `- **Evidence:** ${toPlainText(support)}`,
  ].join("\n");

/* Helpers */

const toEntries = (review: ReportedReview): ReadonlyArray<Entry> => {
  const { report, findingComments } = review;
  const findings = Array.sort(
    Array.map(report.findings, (finding, index) => ({
      ...finding,
      comment: Array.findFirst(findingComments, ({ findingIndex }) => findingIndex === index),
    })),
    bySeverity,
  );
  const blocking = Array.filter(findings, needsFixing);
  const toFindingEntry =
    (section: Entry["section"]) =>
    (finding: CommentedFinding): Entry => ({ section, markdown: listFinding(finding, review) });
  const isUnexplainedRejection =
    report.verdict !== "no_concerns" && Array.isReadonlyArrayEmpty(blocking);

  return [
    ...Array.map(blocking, toFindingEntry("blocking")),
    ...(isUnexplainedRejection ? Array.map(report.uncertainty, toUncertaintyEntry) : []),
    ...Array.map(
      Array.filter(findings, Predicate.not(needsFixing)),
      toFindingEntry("not blocking"),
    ),
  ];
};

const bySeverity = Order.mapInput(Order.Number, ({ severity }: Finding) => SEVERITIES[severity].rank);

const listFinding = (finding: CommentedFinding, review: ReportedReview) => {
  const { severity, title, path, line, trigger, effect, support, comment } = finding;
  const label = severityLabel(severity);
  if (Option.isSome(comment)) {
    const filename = Array.lastNonEmpty(String.split(path, "/"));
    const link = linkedCode(`${shortenText(filename)}:${line}`, comment.value.url);
    return title ? `- ${label} ${toPlainText(title)} ${link}` : `- ${label} ${link}`;
  }

  const location = `${shortenText(path)}:${line}`;
  const linkedLocation = Option.match(findCodeUrl(finding, review), {
    onNone: () => inlineCode(location),
    onSome: (codeUrl) => linkedCode(location, codeUrl),
  });
  return [
    `- ${label} ${linkedLocation}`,
    `  - **When:** ${toPlainText(trigger)}`,
    `  - **Effect:** ${toPlainText(effect)}`,
    `  - **Evidence:** ${toPlainText(support)}`,
  ].join("\n");
};

/** A path that's too long to show would also make the link too long. */
const findCodeUrl = (
  { path, revision, line }: Finding,
  { repository, revision: { mergeBase, head } }: ReportedReview,
) => {
  if (path.length > LONGEST_TEXT) return Option.none();

  const commit = revision === "base" ? mergeBase : head;
  const encodedPath = Array.map(
    String.split(String.toWellFormed(path), "/"),
    encodeURIComponent,
  ).join("/");

  // Without `plain`, GitHub renders a Markdown file, and that has no lines to link to.
  return Option.some(
    `https://github.com/${repository}/blob/${commit}/${encodedPath}?plain=1#L${line}`,
  );
};

const severityLabel = (severity: Finding["severity"]) => `**${SEVERITIES[severity].label}:**`;

const toUncertaintyEntry = (note: string): Entry => ({
  section: "uncertainty",
  markdown: `- ${toPlainText(note)}`,
});

const toPlainText = (text: string) => escapeMarkdown(shortenText(text));

const shortenText = (text: string) =>
  text.length <= LONGEST_TEXT ? text : `${String.takeLeft(text, LONGEST_TEXT)}…`;

const takeEntriesThatFit = (entries: ReadonlyArray<Entry>) => {
  const [, ...totals] = Array.scan(
    entries,
    0,
    (total, { markdown }) => total + countBytes(`${markdown}\n`),
  );

  return Array.take(
    entries,
    Array.takeWhile(totals, Number.isLessThanOrEqualTo(MOST_BYTES)).length,
  );
};

const countBytes = (text: string) => new TextEncoder().encode(text).byteLength;

const listEntries = (entries: ReadonlyArray<Entry>, section: Entry["section"]) => {
  const listed = Array.filter(entries, (entry) => entry.section === section);

  return Array.isReadonlyArrayNonEmpty(listed)
    ? Option.some(Array.map(listed, ({ markdown }) => markdown).join("\n"))
    : Option.none();
};

const foldAway = (list: string) =>
  `<details>\n<summary>Not blocking</summary>\n\n${list}\n\n</details>`;

/* Types */

interface CommentedFinding extends Finding {
  readonly comment: Option.Option<FindingComment>;
}

interface Entry {
  readonly section: "blocking" | "uncertainty" | "not blocking";
  readonly markdown: string;
}

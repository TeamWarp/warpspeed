import * as Array from "effect/Array";
import * as Number from "effect/Number";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as String from "effect/String";
import { type Finding, needsFixing, type ReviewReport } from "../workflow/report.ts";
import { escapeMarkdown, inlineCode } from "./markdown.ts";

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

export const describeReport = (report: ReviewReport): Option.Option<string> => {
  const entries = toEntries(report);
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

/* Helpers */

const toEntries = (report: ReviewReport): ReadonlyArray<Entry> => {
  const findings = Array.sort(report.findings, bySeverity);
  const blocking = Array.filter(findings, needsFixing);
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

const toFindingEntry =
  (section: Entry["section"]) =>
  ({ severity, path, line, trigger, effect, support }: Finding): Entry => ({
    section,
    markdown: [
      `- **${SEVERITIES[severity].label}:** ${inlineCode(`${shortenText(path)}:${line}`)}`,
      `  - **When:** ${escapeMarkdown(shortenText(trigger))}`,
      `  - **Effect:** ${escapeMarkdown(shortenText(effect))}`,
      `  - **Evidence:** ${escapeMarkdown(shortenText(support))}`,
    ].join("\n"),
  });

const toUncertaintyEntry = (note: string): Entry => ({
  section: "uncertainty",
  markdown: `- ${escapeMarkdown(shortenText(note))}`,
});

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

interface Entry {
  readonly section: "blocking" | "uncertainty" | "not blocking";
  readonly markdown: string;
}

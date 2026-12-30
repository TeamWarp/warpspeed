import { describe, expect, test } from "bun:test";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import { describeFindingComment, describeReport } from "../../src/evaluation/describe_report.ts";
import type { ReportedReview } from "../../src/evaluation/history.ts";
import type { Finding } from "../../src/workflow/report.ts";
import { findingWith, reportThat, reviewWith } from "../support/reports.ts";

const describeAll = (findings: ReadonlyArray<Finding>, uncertainty: ReadonlyArray<string> = []) =>
  Option.getOrThrow(
    describeReport(reviewWith({ ...reportThat("rejected", findings), uncertainty })),
  );

const countBytes = (text: string) => Buffer.byteLength(text);

test("a report with nothing to say adds nothing", () => {
  expect(describeReport(reviewWith(reportThat("passed")))).toEqual(Option.none());
  expect(describeReport(reviewWith(reportThat("rejected")))).toEqual(Option.none());
});

describe("what Pi wasn't sure about", () => {
  const uncertainty = ["Whether the ledger retries", "Who calls refund()"];
  const REASONS = [
    "It wasn't sure about:",
    "",
    "- Whether the ledger retries",
    "- Who calls refund\\(\\)",
  ].join("\n");

  test.each(["inconclusive", "human_review_required"] as const)(
    "explains a rejection without findings: %s",
    (verdict) => {
      const report = { ...reportThat("rejected"), verdict, uncertainty };

      expect(describeReport(reviewWith(report))).toEqual(Option.some(REASONS));
    },
  );

  test("comes before findings that don't explain a rejection", () => {
    expect(describeAll([findingWith({ severity: "nit" })], uncertainty)).toStartWith(
      `${REASONS}\n\n<details>`,
    );
  });

  test("is left out when a finding already explains it", () => {
    const summary = describeAll([findingWith({ severity: "should-fix" })], uncertainty);

    expect(summary).not.toContain("wasn't sure");
  });

  test("is left out of a pass", () => {
    const report = { ...reportThat("passed"), uncertainty };

    expect(describeReport(reviewWith(report))).toEqual(Option.none());
  });

  test("can't tag anyone, and shares its room with the findings", () => {
    const notes = Array.from({ length: 50 }, () => "@octocat ".repeat(100));
    const summary = describeAll([findingWith({ severity: "nit" })], notes);

    expect(summary).toContain("- \\@\u200Boctocat");
    expect(summary).not.toMatch(/@(?!\u200B)/);
    expect(summary).toEndWith("more didn't fit here.");
    expect(countBytes(summary)).toBeLessThan(30_200);
  });
});

test("the most severe come first, and what doesn't block is folded away", () => {
  const findings = [
    findingWith({ severity: "pre-existing", line: 4 }),
    findingWith({ severity: "should-fix", line: 2 }),
    findingWith({ severity: "nit", line: 3 }),
    findingWith({ severity: "blocker", line: 1 }),
  ];
  const details = [
    "  - **When:** A refund for more than the original charge",
    "  - **Effect:** The customer is paid twice",
    "  - **Evidence:** The ledger doesn\\'t check the amount either",
  ];

  const linkTo = (line: number) =>
    `[\`payments/refund.ts:${line}\`](<https://github.com/acme/app/blob/h1/payments/refund.ts?plain=1#L${line}>)`;

  expect(describeAll(findings)).toBe(
    [
      `- **Blocker:** ${linkTo(1)}`,
      ...details,
      `- **Should fix:** ${linkTo(2)}`,
      ...details,
      "",
      "<details>",
      "<summary>Not blocking</summary>",
      "",
      `- **Nit:** ${linkTo(3)}`,
      ...details,
      `- **Pre-existing:** ${linkTo(4)}`,
      ...details,
      "",
      "</details>",
    ].join("\n"),
  );
});

describe("a finding with a comment on its line", () => {
  const url = "https://github.com/acme/app/pull/1#discussion_r7";
  const describeCommented = (
    findings: ReadonlyArray<Finding>,
    findingComments: ReportedReview["findingComments"],
  ) =>
    Option.getOrThrow(
      describeReport(reviewWith(reportThat("rejected", findings), { findingComments })),
    );

  test("shows only the severity, plain-text title and link to the comment", () => {
    const finding = findingWith({ severity: "blocker", title: "Pays @octocat twice" });

    expect(describeCommented([finding], [{ findingIndex: 0, url }])).toBe(
      `- **Blocker:** Pays \\@\u200Boctocat twice [\`refund.ts:12\`](<${url}>)`,
    );
  });

  test("still links to the comment for reviews saved before titles were added", () => {
    const finding = Struct.omit(findingWith({ severity: "blocker" }), ["title"]);

    expect(describeCommented([finding], [{ findingIndex: 0, url }])).toBe(
      `- **Blocker:** [\`refund.ts:12\`](<${url}>)`,
    );
  });

  test("is told apart from the others, whatever order they're listed in", () => {
    const findings = [
      findingWith({ severity: "should-fix", line: 1, effect: "Without a comment" }),
      findingWith({ severity: "blocker", line: 2, title: "With a comment" }),
    ];
    const summary = describeCommented(findings, [{ findingIndex: 1, url }]);

    expect(summary).toStartWith(
      `- **Blocker:** With a comment [\`refund.ts:2\`](<${url}>)\n- **Should fix:** `,
    );
    expect(summary).toContain("  - **Effect:** Without a comment");
  });

  test("has the rest of the details in that comment", () => {
    expect(describeFindingComment(findingWith({ severity: "blocker" }))).toBe(
      [
        "**Blocker:** The customer is paid twice",
        "",
        "- **When:** A refund for more than the original charge",
        "- **Evidence:** The ledger doesn\\'t check the amount either",
      ].join("\n"),
    );
  });

  test("can't tag anyone from there either, or get too long for GitHub", () => {
    const text = "@octocat ".repeat(200);
    const body = describeFindingComment(
      findingWith({ trigger: text, effect: text, support: text }),
    );

    expect(body).not.toMatch(/@(?!\u200B)/);
    expect(body.length).toBeLessThan(65_536);
  });
});

describe("the link to the code", () => {
  test.each<[string, Partial<Finding>, string]>([
    ["the commit that was reviewed", {}, "h1/payments/refund.ts?plain=1#L12"],
    [
      "what it started from, for a deleted line",
      { revision: "base" },
      "m1/payments/refund.ts?plain=1#L12",
    ],
    [
      "a path with symbols",
      { path: "app/[id]/a (1)#?.md" },
      "h1/app/%5Bid%5D/a%20(1)%23%3F.md?plain=1#L12",
    ],
    ["a path that tries to end the link", { path: "a>) @b" }, "h1/a%3E)%20%40b?plain=1#L12"],
    ["a path with half an emoji", { path: "a\uD83D" }, "h1/a%EF%BF%BD?plain=1#L12"],
  ])("goes to %s", (_, changes, expected) => {
    expect(describeAll([findingWith(changes)])).toContain(
      `](<https://github.com/acme/app/blob/${expected}>)`,
    );
  });
});

test("nothing is folded away when everything blocks", () => {
  expect(describeAll([findingWith({ severity: "blocker" })])).not.toContain("<details>");
});

describe("what Pi writes is only ever text", () => {
  /** These are what GitHub's own renderer needs to leave each one alone. */
  test.each([
    ["a person", "@octocat", "\\@\u200Boctocat"],
    ["a team", "@acme/core", "\\@\u200Bacme\\/core"],
    ["an issue", "#1", "\\#\u200B1"],
    ["an issue in another repository", "acme/app#1", "acme\\/app\\#\u200B1"],
    ["an issue with GitHub's prefix", "GH-1", "GH\\-\u200B1"],
    ["an issue's path", "app/issues/1", "app\\/issues\\/\u200B1"],
    ["a link", "[a](https://e.com)", "\\[a\\]\\(https\\:\\/\\/e\\.com\\)"],
    ["an image", "![a](b.png)", "\\!\\[a\\]\\(b\\.png\\)"],
    ["HTML", "</details><img src=x>", "\\<\\/details\\>\\<img src\\=x\\>"],
    ["an HTML entity", "&lt;", "\\&lt\\;"],
    ["code", "`a` and ``b``", "\\`a\\` and \\`\\`b\\`\\`"],
    ["math", "$5 or $6", "\u200B\\$5 or \u200B\\$6"],
    ["an escaped mention", "\\@octocat", "\\\\\\@\u200Boctocat"],
    ["several lines", "a\n\n# b\r\n- c", "a \\#\u200B b \\- c"],
    ["half an emoji", "a\uD83D", "a\uFFFD"],
  ])("%s", (_, trigger, expected) => {
    expect(describeAll([findingWith({ trigger, effect: trigger, support: trigger })])).toContain(
      [`**When:** ${expected}`, `**Effect:** ${expected}`, `**Evidence:** ${expected}`].join(
        "\n  - ",
      ),
    );
  });

  test.each([
    ["is left as it is, so it can be copied", "node_modules/@acme/a#1.ts", "`node_modules/@acme/a#1.ts:12`"],
    ["can't end its own code", "`a`` @octocat", "``` `a`` @octocat:12 ```"],
    ["stays on one line", "a\n\n@octocat", "`a @octocat:12`"],
  ])("a path %s", (_, path, expected) => {
    expect(describeAll([findingWith({ path })])).toContain(`- **Nit:** [${expected}](<`);
  });
});

describe("a long report", () => {
  test("keeps the most severe findings, and says how many are left out", () => {
    const text = "a".repeat(1_000);
    const long = { trigger: text, effect: text, support: text };
    const nits = Array.from({ length: 12 }, () => findingWith({ severity: "nit", ...long }));
    const summary = describeAll([...nits, findingWith({ severity: "blocker", ...long })]);
    const shownCount = summary.match(/\*\*When:/g)?.length ?? 0;

    expect(summary).toStartWith("- **Blocker:**");
    expect(shownCount).toBe(9);
    expect(summary).toEndWith("</details>\n\n4 more didn't fit here.");
  });

  test.each([
    ["plain text", "a"],
    ["mentions", "@"],
    ["math", "$"],
    ["Chinese", "界"],
    ["emoji", "🎉"],
  ])("always has room for the first finding, and stays within 30,000 bytes: %s", (_, character) => {
    const text = character.repeat(2_000);
    const finding = findingWith({ path: text, trigger: text, effect: text, support: text });
    const summary = describeAll(Array.from({ length: 20 }, () => finding));

    expect(summary).toContain("- **Nit:**");
    expect(summary).toContain("…");
    expect(countBytes(summary)).toBeLessThan(30_200);
  });
});

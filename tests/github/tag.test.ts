import { describe, expect, test } from "bun:test";
import { containsAppTag } from "../../src/github/tag.ts";
import { APP_SLUG } from "../support/fake_github.ts";

const TAG = `@${APP_SLUG}`;

const withWindowsLineEndings = (markdown: string) => markdown.replaceAll("\n", "\r\n");

describe("a tag counts", () => {
  test.each([
    ["on its own", TAG],
    ["in a sentence", `Could you check this, ${TAG}?`],
    ["in capitals", "@Acme-Reviewer"],
    ["next to someone else's name", `@ana @ben ${TAG} thoughts?`],
    ["in bold", `**${TAG}**`],
    ["in italics", `_${TAG}_`],
    ["with the [bot] that GitHub shows", `${TAG}[bot]`],
    ["after a quote", `> Is this safe?\n\n${TAG}`],
    ["right below a quote", `> Is this safe?\n${TAG}`],
    ["after a code block", `\`\`\`ts\nconst a = 1;\n\`\`\`\n${TAG}`],
    ["after inline code", `Is \`a\` safe, ${TAG}?`],
    ["between two stray backticks", `a \` here\n\n${TAG}\n\nand \` there`],
  ])("%s", (_, markdown) => {
    expect(containsAppTag(markdown, APP_SLUG)).toBe(true);
    expect(containsAppTag(withWindowsLineEndings(markdown), APP_SLUG)).toBe(true);
  });
});

describe("a tag doesn't count", () => {
  test.each([
    ["when it's missing", "Looks good"],
    ["when it's for another App", "@warpspeed-reviewer"],
    ["without its @", APP_SLUG],
    ["in a longer name", `${TAG}-2`],
    ["in a team's name", `${TAG}/core`],
    ["in an email address", `me${TAG}.dev`],
    ["in a link", `https://example.com/${TAG}`],
    ["in a quote", `> ${TAG}\n\nDone`],
    ["in a quote of a quote", `> > ${TAG}`],
    ["in inline code", `Write \`${TAG}\` to ask`],
    ["in inline code with two backticks", `Write \`\`${TAG}\`\` to ask`],
    ["in a code block", `\`\`\`\n${TAG}\n\`\`\``],
    ["in a code block made of tildes", `~~~md\n${TAG}\n~~~`],
    ["in a code block in a list", `1. Write\n\n    \`\`\`\n    ${TAG}\n    \`\`\``],
    ["in a code block that shows another one", `\`\`\`\`\n\`\`\`\n${TAG}\n\`\`\`\n\`\`\`\``],
    ["in a code block that never ends", `\`\`\`\n${TAG}`],
  ])("%s", (_, markdown) => {
    expect(containsAppTag(markdown, APP_SLUG)).toBe(false);
    expect(containsAppTag(withWindowsLineEndings(markdown), APP_SLUG)).toBe(false);
  });
});

test.each([
  ["backticks, then text", `x${"`".repeat(4_000)}${"a".repeat(4_000)}`],
  ["code blocks that never end", "```a\n".repeat(13_000)],
  ["blank space", `${" ".repeat(300)}\n`.repeat(200)],
  ["a name that never ends", `@${"a".repeat(64_000)}/`],
  ["names of other people", "@ana ".repeat(13_000)],
])("a hostile comment can't keep the Worker busy: %s", (_, markdown) => {
  const start = performance.now();
  expect(containsAppTag(markdown, APP_SLUG)).toBe(false);

  expect(performance.now() - start).toBeLessThan(250);
});

import * as Array from "effect/Array";
import { flow } from "effect/Function";
import * as String from "effect/String";

const LONGEST_QUOTE = 10_000;

const MARKDOWN_SYNTAX = /[!-/:-@[-`{-~]/g;
/**
 * GitHub links people and issues, and renders math, after it has removed the backslashes. Only
 * something invisible in between stops that.
 */
const GITHUB_SHORTHAND = /(?<=[@#])|(?=\$)|(?<=gh-|\/)(?=\d)/gi;
const ZERO_WIDTH_SPACE = "\u200B";

/* Public */

export const codeBlock = (text: string) => {
  const quote = shortenQuote(text);
  const fence = "`".repeat(Math.max(3, longestBacktickRun(quote) + 1));

  return `${fence}\n${quote}\n${fence}`;
};

export const inlineCode = (text: string) => {
  const line = toSingleLine(text);
  const longestRun = longestBacktickRun(line);
  const fence = "`".repeat(longestRun + 1);
  const padding = longestRun > 0 ? " " : "";

  return `${fence}${padding}${line}${padding}${fence}`;
};

export const linkedCode = (text: string, url: string) => `[${inlineCode(text)}](<${url}>)`;

export const escapeMarkdown = (text: string) =>
  toSingleLine(text)
    .replaceAll(GITHUB_SHORTHAND, ZERO_WIDTH_SPACE)
    .replaceAll(MARKDOWN_SYNTAX, "\\$&");

/* Helpers */

const shortenQuote = (text: string) => {
  if (text.length <= LONGEST_QUOTE) return text;

  const start = String.toWellFormed(String.takeLeft(text, LONGEST_QUOTE));
  return `${start}\n… the rest is too long to show`;
};

const longestBacktickRun = (text: string) =>
  Array.reduce(Array.fromIterable(String.matchAll(text, /`+/g)), 0, (longest, [run]) =>
    Math.max(longest, run.length),
  );

const toSingleLine: (text: string) => string = flow(
  String.toWellFormed,
  String.replaceAll(/\s+/g, " "),
  String.trim,
);

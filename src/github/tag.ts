import { flow } from "effect/Function";
import * as Iterable from "effect/Iterable";
import * as String from "effect/String";

const MENTION = /(?<![a-z\d@/.-])@([a-z\d-]+)(?![a-z\d/-])/gi;

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm;
const QUOTED_LINE = /^[ \t]*>.*$/gm;
/** Without the lookarounds, checking one long comment can take over a minute. */
const INLINE_CODE = /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;

export const containsAppTag = (markdown: string, appSlug: string) =>
  Iterable.some(
    String.matchAll(withoutCodeAndQuotes(markdown), MENTION),
    ([, name = ""]) => String.toLowerCase(name) === appSlug,
  );

/* Helpers */

const withoutCodeAndQuotes: (markdown: string) => string = flow(
  String.replaceAll(FENCED_CODE, ""),
  String.replaceAll(QUOTED_LINE, ""),
  String.replaceAll(INLINE_CODE, ""),
);

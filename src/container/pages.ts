import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as String from "effect/String";

const MAX_LINES = 2_000;
const MAX_BYTES = 50 * 1024;
 // probe D
export const selectPage = Effect.fnUntraced(function* (
  lines: ReadonlyArray<string>,
  { offset = 1, limit = MAX_LINES }: PageInput,
) {
  if (Array.isReadonlyArrayEmpty(lines)) return { text: "(no results)", nextOffset: null };
  if (offset > lines.length) {
    return yield* new PageError({ message: `offset beyond end (${lines.length} lines)` });
  }

  const requested = Array.map(lines.slice(offset - 1, offset - 1 + limit), showNullCharacters);
  const selected = Array.take(requested, countLinesThatFit(requested));
  if (Array.isReadonlyArrayEmpty(selected)) {
    return yield* new PageError({ message: `Line ${offset} exceeds the 50 KiB page limit` });
  }

  const nextOffset = offset + selected.length;
  const text = selected.join("\n");
  if (nextOffset > lines.length) return { text, nextOffset: null };

  return {
    text: `${text}\n\n[Continue with offset=${nextOffset}; ${lines.length} lines total.]`,
    nextOffset,
  };
});

/* Helpers */

const showNullCharacters = String.replaceAll("\0", "\\0");

const countLinesThatFit = (lines: ReadonlyArray<string>) => {
  const sizes = Array.map(lines, (line) => Buffer.byteLength(line) + 1);
  const totals = Array.drop(
    Array.scan(sizes, -1, (total, size) => total + size),
    1,
  );

  return Array.takeWhile(totals, (total) => total <= MAX_BYTES).length;
};

/* Types */

interface PageInput {
  readonly offset?: number;
  readonly limit?: number;
}

/* Errors */

export class PageError extends Schema.TaggedError<PageError>()("PageError", {
  message: Schema.String,
}) {}

import { describe, expect, test } from "bun:test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as String from "effect/String";
import { selectPage } from "../../src/container/page.ts";
import { effect } from "../support/effect.ts";

const PAGE_BYTES = 50 * 1024;

const readEveryPage = Effect.fnUntraced(function* (lines: ReadonlyArray<string>, limit?: number) {
  const pages: Array<string> = [];
  let offset: number | null = 1;
  while (offset !== null) {
    const page: Effect.Success<ReturnType<typeof selectPage>> = yield* selectPage(lines, {
      offset,
      ...(limit && { limit }),
    });
    pages.push(page.text.replace(/\n\n\[Continue with offset=\d+; \d+ lines total\.\]$/, ""));
    offset = page.nextOffset;
  }

  return pages;
});

describe("a page", () => {
  test(
    "says when there is nothing to show",
    effect(function* () {
      expect(yield* selectPage([], {})).toEqual({ text: "(no results)", nextOffset: null });
    }),
  );

  test(
    "says how to continue, until the last one",
    effect(function* () {
      const lines = ["one", "two", "three"];

      expect(yield* selectPage(lines, { limit: 2 })).toEqual({
        text: "one\ntwo\n\n[Continue with offset=3; 3 lines total.]",
        nextOffset: 3,
      });
      expect(yield* selectPage(lines, { offset: 3, limit: 2 })).toEqual({
        text: "three",
        nextOffset: null,
      });
    }),
  );

  test(
    "holds 2,000 lines",
    effect(function* () {
      const lines = Array.makeBy(4_001, (index) => `${index}`);
      const pages = yield* readEveryPage(lines);

      expect(Array.map(pages, (page) => page.split("\n").length)).toEqual([2_000, 2_000, 1]);
      expect(pages.join("\n")).toBe(lines.join("\n"));
    }),
  );

  test(
    "holds 50 KiB, counting bytes and line breaks",
    effect(function* () {
      const line = String.repeat("é", 511);
      const lines = Array.makeBy(120, () => line);
      const pages = yield* readEveryPage(lines);

      expect(Buffer.byteLength(line) + 1).toBe(1_023);
      expect(Array.map(pages, (page) => page.split("\n").length)).toEqual([50, 50, 20]);
      expect(pages.join("\n")).toBe(lines.join("\n"));
    }),
  );

  test(
    "fits a line of exactly 50 KiB, and refuses a longer one",
    effect(function* () {
      const longest = String.repeat("a", PAGE_BYTES);
      expect((yield* selectPage([longest], {})).text).toBe(longest);

      const error = yield* Effect.flip(selectPage(["short", `${longest}a`], { offset: 2 }));
      expect(error.message).toBe("Line 2 exceeds the 50 KiB page limit");
    }),
  );

  test(
    "can't start after the last line",
    effect(function* () {
      const error = yield* Effect.flip(selectPage(["one"], { offset: 2 }));

      expect(error.message).toBe("offset beyond end (1 lines)");
    }),
  );

  test(
    "shows null characters instead of sending them",
    effect(function* () {
      expect((yield* selectPage(["a\0b"], {})).text).toBe("a\\0b");
    }),
  );
});

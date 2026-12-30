import { describe, expect, test } from "bun:test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import * as Struct from "effect/Struct";
import {
  decodeReviewReport,
  ReviewReport,
  type SubmittedReviewReport,
  toReviewVerdict,
} from "../../src/workflow/report.ts";
import { effect } from "../support/effect.ts";

type SubmittedFinding = SubmittedReviewReport["findings"][number];

const findingWith = (changes: Partial<SubmittedFinding> = {}): SubmittedFinding => ({
  severity: "nit",
  title: "Refunds can exceed the original charge",
  path: "payments/refund.ts",
  revision: "head",
  line: 12,
  code: "await refund(charge, amount);",
  trigger: "A refund for more than the original charge",
  effect: "The customer is paid twice",
  support: "payments/ledger.ts:40 doesn't check the amount either",
  base: "Refunds were capped at the charge",
  head: "Refunds have no cap",
  introduced: true,
  ...changes,
});

const reportWith = (changes: Partial<SubmittedReviewReport> = {}): SubmittedReviewReport => ({
  verdict: "no_concerns",
  findings: [],
  checked: ["payments/refund.ts:12 is only called by the refund job"],
  uncertainty: [],
  ...changes,
});

const messageFrom = Effect.fnUntraced(function* (input: unknown) {
  const error = yield* Effect.flip(decodeReviewReport(input));
  return error.message;
});

const countJsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("a report", () => {
  test(
    "is read as Pi wrote it",
    effect(function* () {
      const report = reportWith({
        verdict: "human_review_required",
        findings: [findingWith({ severity: "blocker" }), findingWith()],
        uncertainty: ["Whether the ledger job retries"],
      });

      expect(yield* decodeReviewReport(report)).toEqual(report);
    }),
  );

  test(
    "the Worker can read a report from a container started before titles were required",
    effect(function* () {
      const report = { ...reportWith(), findings: [Struct.omit(findingWith(), ["title"])] };

      expect(yield* Schema.decodeUnknownEffect(ReviewReport)(report)).toEqual(report);
    }),
  );

  test(
    "can say it doesn't know where a problem came from",
    effect(function* () {
      const report = reportWith({
        findings: [findingWith({ base: null, head: null, introduced: null })],
      });

      expect(yield* decodeReviewReport(report)).toEqual(report);
    }),
  );

  test.each(["verdict", "findings", "checked", "uncertainty"] as const)(
    "needs %s",
    effect(function* (key) {
      const message = yield* messageFrom(Struct.omit(reportWith(), [key]));

      expect(message).toBe(`Missing key\n  at ["${key}"]`);
    }),
  );

  test.each([
    "severity",
    "title",
    "path",
    "revision",
    "line",
    "code",
    "trigger",
    "effect",
    "support",
    "base",
    "head",
    "introduced",
  ] as const)(
    "needs %s on every finding",
    effect(function* (key) {
      const findings = [findingWith(), Struct.omit(findingWith(), [key])];
      const message = yield* messageFrom({ ...reportWith(), findings });

      expect(message).toBe(`Missing key\n  at ["findings"][1]["${key}"]`);
    }),
  );

  test.each([
    ["the report", { ...reportWith(), approved: true }, '["approved"]'],
    [
      "a finding",
      { ...reportWith(), findings: [{ ...findingWith(), confidence: 1 }] },
      '["findings"][0]["confidence"]',
    ],
  ])(
    "can't have extra keys on %s",
    effect(function* (_, input, path) {
      expect(yield* messageFrom(input)).toBe(`Expected no excess property\n  at ${path}`);
    }),
  );

  test.each([
    ["an unknown verdict", { verdict: "passed" }],
    ["an unknown severity", { findings: [{ ...findingWith(), severity: "critical" }] }],
    ["a blank title", { findings: [findingWith({ title: "   " })] }],
    ["a multiline title", { findings: [findingWith({ title: "A problem\nAnd a fix" })] }],
    ["line 0", { findings: [findingWith({ line: 0 })] }],
    ["a negative line", { findings: [findingWith({ line: -1 })] }],
    ["half a line", { findings: [findingWith({ line: 1.5 })] }],
    ["a line in quotes", { findings: [{ ...findingWith(), line: "12" }] }],
    [
      "a revision that isn't part of the diff",
      {
        findings: [{ ...findingWith(), revision: "defaultBranch" }],
      },
    ],
    ["no path", { findings: [{ ...findingWith(), path: null }] }],
    ["a note that isn't text", { checked: [1] }],
  ])(
    "can't have %s",
    effect(function* (_, changes) {
      yield* Effect.flip(decodeReviewReport({ ...reportWith(), ...changes }));
    }),
  );

  test.each([
    ["nothing", undefined],
    ["null", null],
    ["a list", []],
    ["JSON that wasn't parsed", JSON.stringify(reportWith())],
  ])(
    "can't be %s",
    effect(function* (_, input) {
      yield* Effect.flip(decodeReviewReport(input));
    }),
  );

  test(
    "lists every problem without quoting what Pi wrote",
    effect(function* () {
      const secret = "const apiKey = 'hunter2'";
      const message = yield* messageFrom({
        ...reportWith(),
        verdict: secret,
        findings: [{ ...findingWith(), severity: secret, line: secret }],
      });

      expect(message).toContain('["verdict"]');
      expect(message).toContain('["findings"][0]["severity"]');
      expect(message).toContain('["findings"][0]["line"]');
      expect(message).not.toContain("hunter2");
    }),
  );
});

describe("a report's size", () => {
  const listsOf = (length: number) => ({
    findings: Array.makeBy(length, () => findingWith()),
    checked: Array.makeBy(length, () => "Read it"),
    uncertainty: Array.makeBy(length, () => "Unsure"),
  });

  test.each([
    ["findings", 20],
    ["checked", 50],
    ["uncertainty", 50],
  ] as const)(
    "limits %s to %d",
    effect(function* (key, limit) {
      const withEntries = (length: number) => reportWith({ [key]: listsOf(length)[key] });
      yield* decodeReviewReport(withEntries(limit));

      expect(yield* messageFrom(withEntries(limit + 1))).toContain(`["${key}"]`);
    }),
  );

  test(
    "limits a finding's title to 100 characters",
    effect(function* () {
      const withTitle = (length: number) =>
        reportWith({ findings: [findingWith({ title: String.repeat("👀", length) })] });
      yield* decodeReviewReport(withTitle(100));

      expect(yield* messageFrom(withTitle(101))).toContain('["findings"][0]["title"]');
    }),
  );

  test.each([
    ["path", "a"],
    ["code", "a"],
    ["trigger", "a"],
    ["effect", "a"],
    ["support", "a"],
    ["base", "a"],
    ["head", "a"],
    ["effect", "é"],
    ["effect", "👀"],
  ] as const)(
    "limits %s to 2,000 characters like %s",
    effect(function* (key, character) {
      const withText = (length: number) =>
        reportWith({ findings: [findingWith({ [key]: String.repeat(character, length) })] });
      yield* decodeReviewReport(withText(2_000));

      expect(yield* messageFrom(withText(2_001))).toContain(`["findings"][0]["${key}"]`);
    }),
  );

  test.each(["checked", "uncertainty"] as const)(
    "limits each note in %s to 2,000 characters",
    effect(function* (key) {
      const withNote = (length: number) => reportWith({ [key]: [String.repeat("a", length)] });
      yield* decodeReviewReport(withNote(2_000));

      expect(yield* messageFrom(withNote(2_001))).toContain(`["${key}"][0]`);
    }),
  );

  test.each([
    ["a", 40, 1_600],
    ["👀", 8, 2_000],
  ] as const)(
    "is at most 64 KiB in total, counting the bytes in %s",
    effect(function* (character, noteCount, noteLength) {
      const checked = Array.makeBy(noteCount, () => String.repeat(character, noteLength));
      const withPadding = (length: number) =>
        reportWith({ checked, uncertainty: [String.repeat("a", length)] });
      const spareBytes = 64 * 1024 - countJsonBytes(withPadding(0));
      yield* decodeReviewReport(withPadding(spareBytes));

      expect(yield* messageFrom(withPadding(spareBytes + 1))).toBe(
        "Keep the whole report within 65536 bytes of JSON",
      );
    }),
  );
});

describe("the outcome of a review", () => {
  test("is a pass without findings", () => {
    expect(toReviewVerdict(reportWith())).toBe("passed");
  });

  test.each([
    ["nit", "passed"],
    ["pre-existing", "passed"],
    ["should-fix", "rejected"],
    ["blocker", "rejected"],
  ] as const)("with no concerns but a %s is %s", (severity, outcome) => {
    const report = reportWith({ findings: [findingWith({ severity })] });

    expect(toReviewVerdict(report)).toBe(outcome);
  });

  test("is a rejection when only the last finding is serious", () => {
    const minorFindings = Array.makeBy(19, () => findingWith());
    const report = reportWith({
      findings: [...minorFindings, findingWith({ severity: "blocker" })],
    });

    expect(toReviewVerdict(report)).toBe("rejected");
  });

  test.each(["human_review_required", "inconclusive"] as const)(
    "is a rejection when Pi says %s, whatever it found",
    (verdict) => {
      expect(toReviewVerdict(reportWith({ verdict }))).toBe("rejected");
      expect(toReviewVerdict(reportWith({ verdict, findings: [findingWith()] }))).toBe("rejected");
    },
  );
});

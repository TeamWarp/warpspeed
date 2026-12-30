import { expect, test } from "bun:test";

const lint = (code: string, filename = "tests/example.test.ts") => {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, "lint", "--stdin", `--stdin-filename=${filename}`, "--format=unix"],
    { stdin: Buffer.from(code), env: { ...process.env, NO_COLOR: "1" } },
  );

  return { exitCode, output: stdout.toString() };
};

const IMPORT = `import * as TestClock from "effect/testing/TestClock";`;
const MOVE_CLOCK = `${IMPORT} export const wait = TestClock.adjust("1 minute");`;

test.each([
  ["adjust", MOVE_CLOCK],
  ["setTime", `${IMPORT} export const wait = TestClock.setTime(0);`],
  [
    "adjust under another name",
    `import * as Time from "effect/testing/TestClock"; export const wait = Time.adjust("1 minute");`,
  ],
])("a test can't move the clock with %s", (_, code) => {
  const { exitCode, output } = lint(code);

  expect(exitCode).toBe(1);
  expect(output).toContain("warpspeed/no-raw-test-clock");
});

test.each([
  ["provide the clock", `${IMPORT} export const layer = TestClock.layer();`],
  [
    "use an adjust that isn't the clock's",
    `const TestClock = { adjust: (time: string) => time }; export const wait = TestClock.adjust("1 minute");`,
  ],
])("a test can %s", (_, code) => {
  expect(lint(code)).toEqual({ exitCode: 0, output: "" });
});

test.each(["tests/support/effect.ts", "tests/container/session.test.ts"])(
  "%s can move the clock itself",
  (filename) => {
    expect(lint(MOVE_CLOCK, filename)).toEqual({ exitCode: 0, output: "" });
  },
);

import { expect, test } from "bun:test";

const lint = (code: string) => {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, "lint", "--stdin", "--stdin-filename=src/example.ts", "--format=unix"],
    { stdin: Buffer.from(code), env: { ...process.env, NO_COLOR: "1" } },
  );

  return { exitCode, output: stdout.toString() };
};

const switchEndingIn = (ending: string) => `
  export const describe = (state: "open" | "closed") => {
    switch (state) {
      case "open":
        return "Open";
      case "closed":
        return "Closed";
      ${ending}
    }
  };
`;

const IMPORT = `import { absurd } from "effect/Function";`;

test.each([
  ["absurd", `${IMPORT} ${switchEndingIn("default: return absurd(state);")}`],
  ["absurd with a type", `${IMPORT} ${switchEndingIn("default: return absurd<never>(state);")}`],
  [
    "absurd under another name",
    `import { absurd as never } from "effect/Function"; ${switchEndingIn("default: return never(state);")}`,
  ],
])("a switch can end in %s", (_, code) => {
  expect(lint(code)).toEqual({ exitCode: 0, output: "" });
});

test.each([
  ["nothing", switchEndingIn("")],
  ["a fallback", switchEndingIn(`default: return "Unknown";`)],
  ["absurd whose result is dropped", `${IMPORT} ${switchEndingIn("default: absurd(state);")}`],
  [
    "an absurd that isn't Effect's",
    `const absurd = (state: never) => state; ${switchEndingIn("default: return absurd(state);")}`,
  ],
])("a switch can't end in %s", (_, code) => {
  const { exitCode, output } = lint(code);

  expect(exitCode).toBe(1);
  expect(output).toContain("warpspeed/switch-ends-in-absurd");
});

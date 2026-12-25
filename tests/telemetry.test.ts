import { expect, test } from "bun:test";
import { createStackParser } from "@sentry/core";
import { bundledStackLineParser } from "../src/telemetry.ts";

const parseStack = createStackParser(bundledStackLineParser);

test.each([
  ["on Cloudflare", "at GitHub.getPullRequest (index.js:66:78974)"],
  ["in local dev", "at GitHub.getPullRequest (file:///bundle/index.js:66:78974)"],
  ["where Effect.fn defined it", "at GitHub.getPullRequest (definition) (index.js:66:78974)"],
])("a line %s points at the file its source map is uploaded for", (_, line) => {
  expect(parseStack(`Error: failed\n    ${line}`)).toEqual([
    expect.objectContaining({
      filename: "app:///index.js",
      function: "GitHub.getPullRequest",
      lineno: 66,
      colno: 78974,
      in_app: true,
    }),
  ]);
});

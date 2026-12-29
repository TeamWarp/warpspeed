import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";

/* Public */

export const makeStore = Effect.gen(function* () {
  const { storage } = yield* Cloudflare.DurableObjectState;

  const createTable = Effect.gen(function* () {
    yield* storage.sql.exec(CREATE_TABLE);
    yield* storage.sql.exec(CREATE_INDEX);
  });

  const recordHead = Effect.fnUntraced(function* (head: Head) {
    yield* storage.sql.exec(RECORD_UNLESS_OLDER, head.pullRequestNumber, head.sha, head.updatedAt);
  });

  const findPullRequests = Effect.fnUntraced(function* (sha: string) {
    const rows = yield* storage.sql.exec<{ pull_request: number }>(FIND_BY_SHA, sha);
    return Array.map(yield* rows.toArray(), Struct.get("pull_request"));
  });

  return { createTable, recordHead, findPullRequests };
});

/* Queries */

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS heads (
    pull_request INTEGER PRIMARY KEY,
    sha TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`;

const CREATE_INDEX = `
  CREATE INDEX IF NOT EXISTS heads_by_sha ON heads (sha)
`;

const RECORD_UNLESS_OLDER = `
  INSERT INTO heads (pull_request, sha, updated_at) VALUES (?, ?, ?)
  ON CONFLICT (pull_request) DO UPDATE
  SET sha = excluded.sha, updated_at = excluded.updated_at
  WHERE excluded.updated_at >= heads.updated_at
`;

const FIND_BY_SHA = "SELECT pull_request FROM heads WHERE sha = ?";

/* Types */

interface Head {
  readonly pullRequestNumber: number;
  readonly sha: string;
  readonly updatedAt: string;
}

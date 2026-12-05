import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../functions/api/gh/[[path]].js", import.meta.url), "utf8");
const { onRequest } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);

function createDatabase() {
  const batches = [];
  return {
    batches,
    prepare(sql) {
      const statement = { sql, bindings: [] };
      return {
        get sql() {
          return statement.sql;
        },
        get bindings() {
          return statement.bindings;
        },
        bind(...bindings) {
          statement.bindings = bindings;
          return this;
        },
        async first() {
          return { status: "scanning" };
        },
      };
    },
    async batch(statements) {
      batches.push(statements.map(({ sql, bindings }) => ({ sql, bindings })));
      return [];
    },
  };
}

test("indexes already-present GitHub assets received in batches", async () => {
  const DB = createDatabase();
  const assets = [53, 54].map((assetId) => ({
    asset_id: assetId,
    release_tag: "recordings-alice-2026-12-d1",
    release_url: "https://github.com/example/videos/releases/tag/recordings-alice-2026-12-d1",
    filename: `alice_123_20261201_010203_part00${assetId - 52}.mp4`,
    download_url: "https://github.com/example/videos/releases/download/asset.mp4",
    file_size: 1024,
    created_at: "2026-12-01T06:02:03Z",
  }));
  const response = await onRequest({
    request: new Request("https://dashboard.example/api/gh/internal/transfer/event", {
      method: "POST",
      headers: {
        Authorization: "Bearer dashboard-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ job_id: "job-12345678", assets }),
    }),
    env: { DB, DASHBOARD_API_TOKEN: "dashboard-token" },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json().then(({ ok }) => ok), true);
  const registrations = DB.batches.at(-1).filter(({ sql }) => sql.includes("INSERT INTO github_recordings"));
  assert.equal(registrations.length, 2);
  assert.deepEqual(registrations.map(({ bindings }) => bindings[0]), [53, 54]);
});

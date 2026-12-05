import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

globalThis.crypto ??= webcrypto;

const source = await readFile(new URL("../functions/api/gh/[[path]].js", import.meta.url), "utf8");
const { onRequest } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);

function createDatabase() {
  const batches = [];
  const queries = [];
  return {
    batches,
    queries,
    prepare(sql) {
      const statement = { sql, bindings: [] };
      queries.push(statement);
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
          if (statement.sql.includes("SELECT job_id FROM transfer_jobs")) return null;
          if (statement.sql.includes("SELECT COUNT(*) AS count FROM (")) return { count: 803 };
          return { status: "scanning" };
        },
        async all() {
          if (statement.sql.includes("GROUP BY origin")) {
            return { results: [
              { origin: "drive", count: 12, bytes: 1200 },
              { origin: "github", count: 3, bytes: 300 },
            ] };
          }
          return { results: [] };
        },
      };
    },
    async batch(statements) {
      batches.push(statements.map(({ sql, bindings }) => ({ sql, bindings })));
      return [];
    },
  };
}

async function sessionCookie(secret) {
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`lv1:${expires}`),
  );
  return `lv_session=${expires}.${Buffer.from(signature).toString("base64url")}`;
}

test("pages registered GitHub-only recordings for transfer cross-checks", async () => {
  const DB = createDatabase();
  const response = await onRequest({
    request: new Request(
      "https://dashboard.example/api/gh/internal/held?after=held_000000000000000000000001",
      { headers: { Authorization: "Bearer dashboard-token" } },
    ),
    env: { DB, DASHBOARD_API_TOKEN: "dashboard-token" },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { held: [] });
  const query = DB.queries.at(-1);
  assert.match(query.sql, /FROM held_recordings WHERE id > \? ORDER BY id ASC LIMIT 200/);
  assert.deepEqual(query.bindings, ["held_000000000000000000000001"]);
});

test("provides complete Drive identity fields to the transfer worker", async () => {
  const DB = createDatabase();
  const response = await onRequest({
    request: new Request("https://dashboard.example/api/gh/internal/recordings", {
      headers: { Authorization: "Bearer dashboard-token" },
    }),
    env: { DB, DASHBOARD_API_TOKEN: "dashboard-token" },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { recordings: [] });
  assert.match(DB.queries.at(-1).sql, /SELECT drive_id, username, room_id, started_at, part_number, filename, file_size FROM recordings/);
});

test("GitHub library query includes held recordings in its inventory", async () => {
  const DB = createDatabase();
  const secret = "test-session-secret";
  const response = await onRequest({
    request: new Request("https://dashboard.example/api/gh/library", {
      headers: { Cookie: await sessionCookie(secret) },
    }),
    env: { DB, DASHBOARD_SESSION_SECRET: secret },
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.total, 803);
  const countQuery = DB.queries.find(({ sql }) => sql.includes("COUNT(*) AS count"));
  const rowsQuery = DB.queries.find(({ sql }) => sql.includes("LIMIT ? OFFSET ?"));
  assert.match(countQuery.sql, /FROM held_recordings h/);
  assert.match(countQuery.sql, /UNION ALL/);
  assert.match(countQuery.sql, /NOT EXISTS/);
  assert.match(rowsQuery.sql, /'held' AS source,[\s\S]*h\.id AS held_id/);
  assert.match(rowsQuery.sql, /source, origin, held_id/);
  assert.match(rowsQuery.sql, /FROM held_recordings newer/);
  assert.match(rowsQuery.sql, /newer\.asset_id > g\.asset_id/);
  assert.deepEqual(body.origins, {
    drive: { count: 12, bytes: 1200 },
    github: { count: 3, bytes: 300 },
  });
});

test("filters the GitHub library by recording origin", async () => {
  const DB = createDatabase();
  const secret = "test-session-secret";
  const response = await onRequest({
    request: new Request("https://dashboard.example/api/gh/library?origin=github", {
      headers: { Cookie: await sessionCookie(secret) },
    }),
    env: { DB, DASHBOARD_SESSION_SECRET: secret },
  });

  assert.equal(response.status, 200);
  const countQuery = DB.queries.find(({ sql }) => sql.includes("COUNT(*) AS count"));
  const rowsQuery = DB.queries.find(({ sql }) => sql.includes("LIMIT ? OFFSET ?"));
  assert.match(countQuery.sql, /origin = \?/);
  assert.match(rowsQuery.sql, /origin = \?/);
  assert.equal(countQuery.bindings[0], "github");
  assert.equal(rowsQuery.bindings[0], "github");
  assert.deepEqual((await response.json()).origins, {
    drive: { count: 12, bytes: 1200 },
    github: { count: 3, bytes: 300 },
  });
});

test("queues all-Drive transfer without using stale dashboard row counts", async () => {
  const DB = createDatabase();
  const secret = "test-session-secret";
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input) => {
    requests.push(String(input));
    return new Response(null, { status: 204 });
  };

  try {
    const response = await onRequest({
      request: new Request("https://dashboard.example/api/gh/transfer", {
        method: "POST",
        headers: {
          Cookie: await sessionCookie(secret),
          Origin: "https://dashboard.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ accounts: ["all"] }),
      }),
      env: {
        DB,
        DASHBOARD_SESSION_SECRET: secret,
        GITHUB_PAT: "github-token",
        GITHUB_REPOSITORY: "example/videos",
      },
    });

    assert.equal(response.status, 202);
    assert.match(requests[0], /actions\/workflows\/drive-transfer\.yml\/dispatches$/);
    assert.equal(DB.queries.some(({ sql }) => sql.includes("FROM recordings")), false);
    const queued = DB.batches.flat().find(({ sql }) => sql.includes("INSERT INTO transfer_jobs"));
    assert.equal(queued.bindings[1], "all");
    assert.match(queued.sql, /VALUES \(\?, 'queued', \?, 0, 0, \?, \?\)/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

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

test("syncs every release asset through paginated GitHub REST endpoints", async () => {
  const DB = createDatabase();
  const sessionSecret = "test-session-secret";
  const token = await sessionCookie(sessionSecret);
  const releases = [{
    id: 41,
    tag_name: "recordings-alice-2026-12-d1",
    html_url: "https://github.com/example/videos/releases/tag/recordings-alice-2026-12-d1",
    assets: Array.from({ length: 30 }, (_, index) => ({ id: index + 1 })),
  }];
  const makeAsset = (part) => ({
    id: part + 100,
    name: `alice_123_20261201_010203_part${String(part).padStart(3, "0")}.mp4`,
    size: 1024,
    state: "uploaded",
    browser_download_url: `https://github.com/example/videos/releases/download/asset-${part}.mp4`,
    created_at: "2026-12-01T06:02:03Z",
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    requests.push(url.toString());
    if (url.pathname.endsWith("/releases")) return Response.json(releases);
    if (url.pathname.endsWith("/releases/41/assets")) {
      return Response.json(url.searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, (_, index) => makeAsset(index + 1))
        : [makeAsset(101)]);
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  try {
    const response = await onRequest({
      request: new Request("https://dashboard.example/api/gh/library/sync", {
        method: "POST",
        headers: {
          Origin: "https://dashboard.example",
          Cookie: token,
        },
        body: "{}",
      }),
      env: {
        DB,
        DASHBOARD_SESSION_SECRET: sessionSecret,
        GITHUB_PAT: "github-token",
        GITHUB_REPOSITORY: "example/videos",
      },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json().then(({ assets, releases: count, truncated }) => ({
      assets,
      releases: count,
      truncated,
    })), { assets: 101, releases: 1, truncated: false });
    assert.equal(requests.some((url) => url.includes("/graphql")), false);
    assert.equal(requests.filter((url) => url.includes("/releases/41/assets")).length, 2);
    const upsert = DB.batches.flat().find(({ sql }) => sql.includes("INSERT INTO github_recordings"));
    assert.equal(JSON.parse(upsert.bindings[1]).length, 101);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

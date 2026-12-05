import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

globalThis.crypto ??= webcrypto;

const source = await readFile(new URL("../functions/api/[[path]].js", import.meta.url), "utf8");
const { onRequest } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);

const sessionSecret = "test-session-secret";

async function sessionCookie() {
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(sessionSecret),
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

function createDatabase(initialAccounts = [], initialRecordings = [], initialHeldRecordings = []) {
  const accounts = new Map(initialAccounts.map((account) => [account.username, account]));
  const accountStatuses = new Map(initialAccounts.map((account) => [
    account.username,
    {
      online: account.online ?? null,
      recorder_status: account.recorder_status || "idle",
      recording_started_at: account.recording_started_at || null,
      checked_at: account.checked_at || null,
      last_online_at: account.last_online_at || null,
    },
  ]));
  const recordings = new Map(initialRecordings.map((recording) => [recording.drive_id, recording]));
  const heldRecordings = new Map(initialHeldRecordings.map((item) => [item.id, item]));
  const visibleHeldRows = (sql) => {
    let rows = [...heldRecordings.values()];
    if (sql.includes("NOT EXISTS (") && sql.includes("FROM recordings r")) {
      rows = rows.filter((item) => ![...recordings.values()].some((recording) =>
        recording.username === item.username &&
        recording.room_id === item.room_id &&
        recording.started_at === item.started_at &&
        recording.part_number === item.part_number &&
        recording.filename === item.filename &&
        recording.file_size === item.file_size,
      ));
    }
    return rows;
  };
  const dashboardSettings = new Map();
  const activity = [];
  const queries = [];
  let manualDispatchedAt = null;
  return {
    accounts,
    accountStatuses,
    activity,
    dashboardSettings,
    heldRecordings,
    queries,
    async batch() {
      return [];
    },
    prepare(sql) {
      let values = [];
      const query = { sql, bindings: [] };
      queries.push(query);
      return {
        bind(...parameters) {
          values = parameters;
          query.bindings = parameters;
          return this;
        },
        async first() {
          if (sql.includes("SELECT value FROM dashboard_settings WHERE key = 'accounts_initialized'")) {
            return { value: "1" };
          }
          if (sql.includes("SELECT value FROM dashboard_settings WHERE key = ?")) {
            return dashboardSettings.has(values[0])
              ? { value: dashboardSettings.get(values[0]) }
              : null;
          }
          if (sql.includes("SELECT value FROM dashboard_settings WHERE key = 'drive_storage'")) {
            return dashboardSettings.has("drive_storage")
              ? { value: dashboardSettings.get("drive_storage") }
              : null;
          }
          if (sql.includes("SELECT id FROM activity_logs ORDER BY id DESC")) {
            return null;
          }
          if (sql.includes("SELECT accounts.active, account_status.checked_at")) {
            return accounts.get(values[0]) || null;
          }
          if (sql.includes("SELECT active FROM accounts WHERE username")) {
            return accounts.get(values[0]) || null;
          }
          if (sql.includes("SELECT dispatched_at FROM monitor_manual_dispatches")) {
            return manualDispatchedAt === null ? null : { dispatched_at: manualDispatchedAt };
          }
          if (sql.includes("SELECT drive_id FROM recordings WHERE drive_id")) {
            return recordings.get(values[0]) || null;
          }
          if (sql.includes("SELECT drive_id FROM recordings") &&
              sql.includes("WHERE username = ? AND room_id = ?")) {
            return [...recordings.values()].find((recording) =>
              recording.username === values[0] &&
              recording.room_id === values[1] &&
              recording.started_at === values[2] &&
              recording.part_number === values[3]
            ) || null;
          }
          if (sql.includes("SELECT object_key, username") &&
              sql.includes("FROM held_recordings")) {
            const item = heldRecordings.get(values[0]);
            return item && {
              object_key: item.asset_id,
              username: item.username,
              room_id: item.room_id,
              started_at: item.started_at,
              part_number: item.part_number,
            };
          }
          if (sql.includes("SELECT id FROM held_recordings WHERE id = ?")) {
            return heldRecordings.has(values[0]) ? { id: values[0] } : null;
          }
          if (sql.includes("SELECT COUNT(*) AS count FROM held_recordings")) {
            return { count: visibleHeldRows(sql).length };
          }
          if (sql.includes(
            "SELECT COUNT(*) AS count FROM recordings WHERE duration_seconds IS NULL",
          )) {
            return {
              count: [...recordings.values()].filter(
                (recording) => recording.duration_seconds == null ||
                  recording.duration_seconds <= 0,
              ).length,
            };
          }
          if (sql.includes("SELECT COUNT(*) AS count FROM recordings")) {
            return { count: recordings.size };
          }
          throw new Error(`Unexpected first() query: ${sql}`);
        },
        async all() {
          if (sql.includes("FROM held_recordings") && !sql.includes("UNION")) {
            const rows = visibleHeldRows(sql);
            return {
              results: sql.includes("WHERE username = ?")
                ? rows.filter((item) => item.username === values[0])
                : rows,
            };
          }
          if (sql.includes("SELECT room_id, started_at, part_number, filename") &&
              sql.includes("FROM recordings")) {
            return {
              results: [...recordings.values()].filter(
                (recording) => recording.username === values[0],
              ),
            };
          }
          if (sql.includes("SELECT drive_id, username, room_id, started_at") &&
              sql.includes("FROM recordings WHERE drive_account = ?")) {
            const after = values[1] || "";
            return {
              results: [...recordings.values()]
                .filter((recording) =>
                  (recording.drive_account || "drive1") === values[0] &&
                  recording.drive_id > after,
                )
                .sort((left, right) => left.drive_id.localeCompare(right.drive_id))
                .slice(0, 200),
            };
          }
          if (sql.includes("SELECT username FROM accounts ORDER BY username")) {
            return {
              results: [...accounts.keys()]
                .sort((a, b) => a.localeCompare(b))
                .map((username) => ({ username })),
            };
          }
          if (sql.includes("SELECT username FROM (") &&
              sql.includes("UNION") && sql.includes("held_recordings")) {
            return {
              results: [...new Set([
                ...[...recordings.values()].map(({ username }) => username),
                ...[...heldRecordings.values()].map(({ username }) => username),
              ])]
                .sort((a, b) => a.localeCompare(b))
                .map((username) => ({ username })),
            };
          }
          if (sql.includes("SELECT DISTINCT drive_account FROM recordings")) {
            return {
              results: [...new Set([...recordings.values()].map(
                (recording) => recording.drive_account || "drive1",
              ))].sort().map((drive_account) => ({ drive_account })),
            };
          }
          if (sql.includes("SELECT key, value FROM dashboard_settings")) {
            return {
              results: [...dashboardSettings].map(([key, value]) => ({ key, value })),
            };
          }
          if (sql.includes("FROM accounts LEFT JOIN account_status")) {
            return {
              results: [...accounts].map(([username, account]) => ({
                username,
                active: account.active,
                created_at: account.created_at,
                ...accountStatuses.get(username),
              })),
            };
          }
          if (sql.includes("SELECT username FROM accounts WHERE active = 1")) {
            return {
              results: [...accounts]
                .filter(([, account]) => account.active === 1)
                .map(([username]) => ({ username })),
            };
          }
          if (sql.includes("SELECT username FROM accounts WHERE active != ?")) {
            return {
              results: [...accounts]
                .filter(([, account]) => account.active !== values[0])
                .map(([username]) => ({ username })),
            };
          }
          if (sql.includes("FROM recordings") && sql.includes("LIMIT ? OFFSET ?")) {
            let rows = [...recordings.values()];
            if (sql.includes("ORDER BY started_at ASC")) {
              rows.sort((a, b) => a.started_at.localeCompare(b.started_at));
            } else if (sql.includes("ORDER BY started_at DESC")) {
              rows.sort((a, b) => b.started_at.localeCompare(a.started_at));
            } else if (sql.includes("ORDER BY created_at ASC")) {
              rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
            } else {
              rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
            }
            const limit = values.at(-2);
            const offset = values.at(-1);
            return { results: rows.slice(offset, offset + limit) };
          }
          if (sql.includes("FROM recordings") && sql.includes("ORDER BY started_at")) {
            return {
              results: [...recordings.values()]
                .sort((a, b) => b.started_at.localeCompare(a.started_at))
                .slice(0, 200),
            };
          }
          if (sql.includes("SELECT drive_id, username, started_at, filename")) {
            let rows = [...recordings.values()]
              .sort((a, b) => a.drive_id.localeCompare(b.drive_id));
            rows = rows.filter((recording) =>
              (recording.drive_account || "drive1") === values[0]
            );
            if (sql.includes("drive_id > ?")) {
              rows = rows.filter((recording) => recording.drive_id > values[1]);
            }
            return {
              results: rows.slice(0, 200).map(({
                drive_id,
                username,
                started_at,
                filename,
              }) => ({ drive_id, username, started_at, filename })),
            };
          }
          if (sql.includes("duration_seconds IS NULL")) {
            let missing = [...recordings.values()]
              .filter((recording) => recording.duration_seconds == null ||
                recording.duration_seconds <= 0)
              .sort((a, b) => a.drive_id.localeCompare(b.drive_id));
            missing = missing.filter((recording) =>
              (recording.drive_account || "drive1") === values[0]
            );
            if (sql.includes("drive_id > ?")) {
              missing = missing.filter((recording) => recording.drive_id > values[1]);
            }
            return {
              results: missing.slice(0, 200)
                .map(({ drive_id, username, filename }) => ({
                  drive_id,
                  username,
                  filename,
                })),
            };
          }
          throw new Error(`Unexpected all() query: ${sql}`);
        },
        async run() {
          if (sql.includes("INSERT OR REPLACE INTO held_recordings")) {
            heldRecordings.set(values[0], {
              id: values[0],
              asset_id: values[1],
              username: values[2],
              room_id: values[3],
              started_at: values[4],
              part_number: values[5],
              filename: values[6],
              file_size: values[7],
              duration_seconds: values[8],
              reason: values[9],
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("DELETE FROM held_recordings WHERE id = ?")) {
            return { meta: { changes: Number(heldRecordings.delete(values[0])) } };
          }
          if (sql.includes("INSERT INTO accounts")) {
            accounts.set(values[0], {
              ...(accounts.get(values[0]) || {}),
              active: 1,
              checked_at: null,
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO monitor_manual_dispatches")) {
            if (manualDispatchedAt !== null && manualDispatchedAt > values[1]) {
              return { meta: { changes: 0 } };
            }
            manualDispatchedAt = values[0];
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE accounts SET active = ? WHERE active != ?")) {
            let changes = 0;
            for (const account of accounts.values()) {
              if (account.active !== values[0]) {
                account.active = values[0];
                changes += 1;
              }
            }
            return { meta: { changes } };
          }
          if (sql.includes("UPDATE account_status SET recorder_status = 'idle'")) {
            if (values.length) {
              const status = accountStatuses.get(values[0]);
              if (status) {
                accountStatuses.set(values[0], {
                  ...status,
                  recorder_status: "idle",
                  recording_started_at: null,
                });
              }
              return { meta: { changes: Number(Boolean(status)) } };
            }
            for (const [username, status] of accountStatuses) {
              accountStatuses.set(username, {
                ...status,
                recorder_status: "idle",
                recording_started_at: null,
              });
            }
            return { meta: { changes: accountStatuses.size } };
          }
          if (sql.includes("INSERT INTO dashboard_settings")) {
            dashboardSettings.set(values[0], values[1]);
            return { meta: { changes: 1 } };
          }
          if (sql.includes("DELETE FROM accounts WHERE username")) {
            return { meta: { changes: Number(accounts.delete(values[0])) } };
          }
          if (sql.includes("DELETE FROM account_status WHERE username")) {
            accountStatuses.delete(values[0]);
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO account_status")) {
            const previous = accountStatuses.get(values[0]);
            const recording = values[2] === "recording" && values[1] === 1;
            const checkedAt = new Date().toISOString();
            accountStatuses.set(values[0], {
              online: values[1],
              recorder_status: values[2],
              recording_started_at: recording
                ? previous?.recorder_status === "recording" && previous.online === 1
                  ? previous.recording_started_at
                  : new Date().toISOString()
                : null,
              checked_at: checkedAt,
              last_online_at: values[1] === 1
                ? checkedAt
                : previous?.last_online_at || null,
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE account_status SET recorder_status = 'idle'")) {
            const previous = accountStatuses.get(values[0]);
            if (previous) {
              accountStatuses.set(values[0], {
                ...previous,
                recorder_status: "idle",
                recording_started_at: null,
              });
            }
            return { meta: { changes: Number(Boolean(previous)) } };
          }
          if (sql.includes("INSERT INTO activity_logs")) {
            activity.unshift({ username: values[0], message: values[1] });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("DELETE FROM activity_logs WHERE id <= ?")) {
            return { meta: { changes: 0 } };
          }
          if (sql.includes("DELETE FROM activity_logs")) {
            return { meta: { changes: 0 } };
          }
          throw new Error(`Unexpected run() query: ${sql}`);
        },
      };
    },
  };
}

function createEnvironment(database) {
  return {
    DB: database,
    DASHBOARD_SESSION_SECRET: sessionSecret,
    GITHUB_PAT: "test-token",
    GITHUB_REPOSITORY: "owner/repo",
    DASHBOARD_API_TOKEN: "dashboard-token",
  };
}

async function addAccount(env, username = "alice") {
  return onRequest({
    request: new Request("https://livevault.example/api/accounts", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie(),
        Origin: "https://livevault.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ username }),
    }),
    env,
  });
}

async function checkAccounts(env, body = {}) {
  return onRequest({
    request: new Request("https://livevault.example/api/monitor", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie(),
        Origin: "https://livevault.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
  });
}

async function setAllAccounts(env, active) {
  return onRequest({
    request: new Request("https://livevault.example/api/accounts/bulk", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie(),
        Origin: "https://livevault.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ active }),
    }),
    env,
  });
}

async function reportDriveStorage(env, value) {
  return onRequest({
    request: new Request("https://livevault.example/api/internal/drive-storage", {
      method: "POST",
      headers: {
        Authorization: "Bearer dashboard-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(value),
    }),
    env,
  });
}

async function getDriveStorage(env) {
  return onRequest({
    request: new Request("https://livevault.example/api/drive-storage", {
      headers: { Cookie: await sessionCookie() },
    }),
    env,
  });
}

async function getAccounts(env) {
  return onRequest({
    request: new Request("https://livevault.example/api/accounts", {
      headers: { Cookie: await sessionCookie() },
    }),
    env,
  });
}

async function deleteRecording(env, driveId) {
  return onRequest({
    request: new Request(
      `https://livevault.example/api/recordings/${encodeURIComponent(driveId)}`,
      {
        method: "DELETE",
        headers: {
          Cookie: await sessionCookie(),
          Origin: "https://livevault.example",
        },
      },
    ),
    env,
  });
}

async function transferRecordingToGitHub(env, driveId, mode) {
  return onRequest({
    request: new Request(
      `https://livevault.example/api/recordings/${encodeURIComponent(driveId)}/transfer-to-github`,
      {
        method: "POST",
        headers: {
          Cookie: await sessionCookie(),
          Origin: "https://livevault.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode }),
      },
    ),
    env,
  });
}

async function transferHeldToDrive(env, heldId, mode) {
  return onRequest({
    request: new Request(
      `https://livevault.example/api/held/${encodeURIComponent(heldId)}/${mode}`,
      {
        method: "POST",
        headers: {
          Cookie: await sessionCookie(),
          Origin: "https://livevault.example",
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    ),
    env,
  });
}

async function listHeldRecordings(env, query = "") {
  return onRequest({
    request: new Request(`https://livevault.example/api/held${query}`, {
      headers: { Cookie: await sessionCookie() },
    }),
    env,
  });
}

async function getPlayerData(env, path, headers = {}) {
  return onRequest({
    request: new Request(`https://livevault.example${path}`, {
      headers: { Cookie: await sessionCookie(), ...headers },
    }),
    env,
  });
}

test("live relay falls back to HEVC FLV when TikTok omits H.264 FLV", async () => {
  const originalFetch = globalThis.fetch;
  const selectedStreamUrl = "https://stream.tiktokcdn.com/live-hevc.flv";
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://www.tiktok.com/api-live/user/room/")) {
      return new Response(JSON.stringify({
        data: {
          user: { status: 2, roomId: "123" },
          liveRoom: {
            status: 2,
            hevcStreamData: {
              pull_data: {
                stream_data: JSON.stringify({
                  data: { origin: { main: { flv: selectedStreamUrl } } },
                }),
              },
            },
          },
        },
      }), { status: 200 });
    }
    assert.equal(String(url), selectedStreamUrl);
    return new Response("hevc flv bytes", { status: 200 });
  };

  try {
    const response = await getPlayerData(
      createEnvironment(createDatabase([{ username: "alice", active: 1 }])),
      "/api/live/alice/stream?quality=auto",
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "video/x-flv");
    assert.equal(response.headers.get("X-Live-Codec"), "hevc");
    assert.equal(await response.text(), "hevc flv bytes");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("live relay prefers H.264 FLV when both H.264 and HEVC are available", async () => {
  const originalFetch = globalThis.fetch;
  const selectedStreamUrl = "https://stream.tiktokcdn.com/live-h264.flv";
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://www.tiktok.com/api-live/user/room/")) {
      return new Response(JSON.stringify({
        data: {
          user: { status: 2, roomId: "123" },
          liveRoom: {
            status: 2,
            streamData: {
              pull_data: {
                stream_data: JSON.stringify({
                  data: { origin: { main: { flv: selectedStreamUrl } } },
                }),
              },
            },
            hevcStreamData: {
              pull_data: {
                stream_data: JSON.stringify({
                  data: {
                    origin: {
                      main: { flv: "https://stream.tiktokcdn.com/live-hevc.flv" },
                    },
                  },
                }),
              },
            },
          },
        },
      }), { status: 200 });
    }
    assert.equal(String(url), selectedStreamUrl);
    return new Response("h264 flv bytes", { status: 200 });
  };

  try {
    const response = await getPlayerData(
      createEnvironment(createDatabase([{ username: "alice", active: 1 }])),
      "/api/live/alice/stream?quality=auto",
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Live-Codec"), "h264");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("live relay explains when TikTok provides HLS but no supported FLV", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.ok(String(url).startsWith("https://www.tiktok.com/api-live/user/room/"));
    return new Response(JSON.stringify({
      data: {
        user: { status: 2, roomId: "123" },
        liveRoom: {
          status: 2,
          streamData: {
            pull_data: {
              stream_data: JSON.stringify({
                data: { origin: { main: { hls: "https://stream.tiktokcdn.com/live.m3u8" } } },
              }),
            },
          },
        },
      },
    }), { status: 200 });
  };

  try {
    const response = await getPlayerData(
      createEnvironment(createDatabase([{ username: "alice", active: 1 }])),
      "/api/live/alice/stream?quality=auto",
    );
    assert.equal(response.status, 404);
    assert.match((await response.json()).error, /recorder can capture HLS/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("live relay accepts nested JSON-encoded stream metadata", async () => {
  const originalFetch = globalThis.fetch;
  const selectedStreamUrl = "https://stream.tiktokcdn.com/live-nested.flv";
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://www.tiktok.com/api-live/user/room/")) {
      return new Response(JSON.stringify({
        data: {
          user: { status: 2, roomId: "123" },
          liveRoom: {
            status: 2,
            streamData: JSON.stringify({
              pull_data: JSON.stringify({
                stream_data: JSON.stringify({
                  data: { origin: { main: { flv: selectedStreamUrl } } },
                }),
              }),
            }),
          },
        },
      }), { status: 200 });
    }
    assert.equal(String(url), selectedStreamUrl);
    return new Response("nested stream bytes", { status: 200 });
  };

  try {
    const response = await getPlayerData(
      createEnvironment(createDatabase([{ username: "alice", active: 1 }])),
      "/api/live/alice/stream?quality=auto",
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "nested stream bytes");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("live relay explains when TikTok returns no playback metadata", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.ok(String(url).startsWith("https://www.tiktok.com/api-live/user/room/"));
    return new Response(JSON.stringify({
      data: {
        user: { status: 2, roomId: "123" },
        liveRoom: { status: 2 },
      },
    }), { status: 200 });
  };

  try {
    const response = await getPlayerData(
      createEnvironment(createDatabase([{ username: "alice", active: 1 }])),
      "/api/live/alice/stream?quality=auto",
    );
    assert.equal(response.status, 404);
    assert.match((await response.json()).error, /did not include streamData or hevcStreamData/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("live relay does not report offline when TikTok omits user status", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: { liveRoom: { status: 2 } },
  }), { status: 200 });

  try {
    const response = await getPlayerData(
      createEnvironment(createDatabase([{ username: "alice", active: 1 }])),
      "/api/live/alice/stream?quality=auto",
    );
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /could not be verified/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function backfillDurations(env) {
  return onRequest({
    request: new Request("https://livevault.example/api/recordings/backfill-duration", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie(),
        Origin: "https://livevault.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env,
  });
}

async function organizeRecordings(env) {
  return onRequest({
    request: new Request("https://livevault.example/api/recordings/organize", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie(),
        Origin: "https://livevault.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env,
  });
}

async function listRecordings(env, query = "") {
  return onRequest({
    request: new Request(`https://livevault.example/api/recordings${query}`, {
      headers: { Cookie: await sessionCookie() },
    }),
    env,
  });
}

async function listRecordingsToOrganize(env, after) {
  const query = after ? `?after=${encodeURIComponent(after)}` : "";
  return onRequest({
    request: new Request(
      `https://livevault.example/api/internal/recordings/organize${query}`,
      { headers: { Authorization: "Bearer dashboard-token" } },
    ),
    env,
  });
}

async function listRecordingsToGitHub(env, driveAccount = "drive1", after = "") {
  const query = new URLSearchParams({ drive_account: driveAccount });
  if (after) query.set("after", after);
  return onRequest({
    request: new Request(
      `https://livevault.example/api/internal/recordings/transfer-to-github?${query}`,
      { headers: { Authorization: "Bearer dashboard-token" } },
    ),
    env,
  });
}

async function transferAllRecordingsToGitHub(env, mode) {
  return onRequest({
    request: new Request(
      "https://livevault.example/api/recordings/transfer-to-github-all",
      {
        method: "POST",
        headers: {
          Cookie: await sessionCookie(),
          Origin: "https://livevault.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode }),
      },
    ),
    env,
  });
}

async function listInternalAccounts(env) {
  return onRequest({
    request: new Request("https://livevault.example/api/internal/accounts", {
      headers: { Authorization: "Bearer dashboard-token" },
    }),
    env,
  });
}

async function listMissingDurations(env, after) {
  const query = after ? `?after=${encodeURIComponent(after)}` : "";
  return onRequest({
    request: new Request(
      `https://livevault.example/api/internal/recordings/missing-duration${query}`,
      { headers: { Authorization: "Bearer dashboard-token" } },
    ),
    env,
  });
}

async function removeAccount(env, username) {
  return onRequest({
    request: new Request(`https://livevault.example/api/accounts/${encodeURIComponent(username)}`, {
      method: "DELETE",
      headers: {
        Cookie: await sessionCookie(),
        Origin: "https://livevault.example",
      },
    }),
    env,
  });
}

async function checkInternalAccount(env, username) {
  return onRequest({
    request: new Request(
      `https://livevault.example/api/internal/accounts/${encodeURIComponent(username)}`,
      { headers: { Authorization: "Bearer dashboard-token" } },
    ),
    env,
  });
}

async function reportInternalStatus(env, status) {
  return onRequest({
    request: new Request("https://livevault.example/api/internal/status", {
      method: "POST",
      headers: {
        Authorization: "Bearer dashboard-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(status),
    }),
    env,
  });
}

test("adding an unchecked account queues an immediate monitor run", async () => {
  const database = createDatabase();
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method, body: options.body });
    if (String(url).endsWith("/actions/variables/TRACKED")) {
      return new Response(JSON.stringify({ value: "" }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };

  try {
    const response = await addAccount(createEnvironment(database));
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { ok: true, check_queued: true });
    assert.equal(database.accounts.get("alice").active, 1);
    const dispatch = calls.find(({ url }) => url.endsWith("/actions/workflows/monitor.yml/dispatches"));
    assert.ok(dispatch);
    assert.deepEqual(JSON.parse(dispatch.body), {
      ref: "main",
      inputs: { target_username: "alice" },
    });
    assert.deepEqual(database.activity.map((event) => event.message), [
      "Immediate account status check queued",
      "Account added; monitoring enabled",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("adding an already checked active account does not queue a redundant scan", async () => {
  const checkedAt = new Date(Date.now() - 60_000).toISOString();
  const database = createDatabase([{ username: "alice", active: 1, checked_at: checkedAt }]);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method });
    if (String(url).endsWith("/actions/variables/TRACKED")) {
      return new Response(JSON.stringify({ value: "alice" }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };

  try {
    const response = await addAccount(createEnvironment(database));
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { ok: true, check_queued: false });
    assert.equal(
      calls.some(({ url }) => url.endsWith("/actions/workflows/monitor.yml/dispatches")),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual check-all dispatches one scan for every tracked account", async () => {
  const database = createDatabase([
    { username: "alice", active: 1 },
    { username: "bob", active: 1 },
  ]);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: options.body });
    return new Response(null, { status: 204 });
  };

  try {
    const response = await checkAccounts(createEnvironment(database));
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, queued: true, username: null });
    const dispatch = calls.find(({ url }) => url.endsWith("/actions/workflows/monitor.yml/dispatches"));
    assert.deepEqual(JSON.parse(dispatch.body), { ref: "main" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("per-account refresh only dispatches the requested active account", async () => {
  const database = createDatabase([{ username: "alice", active: 1 }]);
  const originalFetch = globalThis.fetch;
  let dispatchBody;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/monitor.yml/dispatches")) {
      dispatchBody = JSON.parse(options.body);
    }
    return new Response(null, { status: 204 });
  };

  try {
    const response = await checkAccounts(createEnvironment(database), { username: "alice" });
    assert.equal(response.status, 202);
    assert.deepEqual(dispatchBody, {
      ref: "main",
      inputs: { target_username: "alice" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("bulk pause and resume updates every account and requests one immediate check", async () => {
  const database = createDatabase([
    {
      username: "alice",
      active: 1,
      recorder_status: "recording",
      recording_started_at: "2026-11-27T12:00:00.000Z",
    },
    { username: "bob", active: 1 },
  ]);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method, body: options.body });
    if (String(url).endsWith("/actions/variables/TRACKED") && options.method === "GET") {
      return new Response(JSON.stringify({ value: "alice,bob" }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };

  try {
    const paused = await setAllAccounts(createEnvironment(database), false);
    assert.equal(paused.status, 200);
    assert.deepEqual(await paused.json(), { ok: true, changed: 2, check_queued: false });
    assert.deepEqual([...database.accounts.values()].map(({ active }) => active), [0, 0]);
    assert.equal(database.accountStatuses.get("alice").recorder_status, "idle");
    const trackedUpdate = calls.find(({ url, method }) =>
      url.endsWith("/actions/variables/TRACKED") && method === "PATCH"
    );
    assert.deepEqual(JSON.parse(trackedUpdate.body), { name: "TRACKED", value: "" });

    calls.length = 0;
    const resumed = await setAllAccounts(createEnvironment(database), true);
    assert.equal(resumed.status, 200);
    assert.deepEqual(await resumed.json(), { ok: true, changed: 2, check_queued: true });
    assert.deepEqual([...database.accounts.values()].map(({ active }) => active), [1, 1]);
    assert.ok(calls.some(({ url }) =>
      url.endsWith("/actions/workflows/monitor.yml/dispatches")
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("per-Drive storage reports preserve last known usage when refresh fails", async () => {
  const database = createDatabase();
  const env = createEnvironment(database);
  const success = await reportDriveStorage(env, {
    account: "drive2",
    usage_bytes: 12_345,
    limit_bytes: 50_000,
  });
  assert.equal(success.status, 200);

  const failure = await reportDriveStorage(env, {
    account: "drive2",
    error: "Google Drive account could not be checked",
  });
  assert.equal(failure.status, 200);

  const response = await getDriveStorage(env);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.accounts.length, 1);
  assert.equal(result.accounts[0].account, "drive2");
  assert.equal(result.accounts[0].status, "error");
  assert.equal(result.accounts[0].usage_bytes, 12_345);
  assert.equal(result.accounts[0].limit_bytes, 50_000);
});

test("drive1 storage refresh errors retain legacy single-Drive measurements", async () => {
  const database = createDatabase();
  database.dashboardSettings.set("drive_storage", JSON.stringify({
    usage_bytes: 22_000,
    limit_bytes: 60_000,
    updated_at: "2026-11-26T12:00:00.000Z",
  }));
  const response = await reportDriveStorage(createEnvironment(database), {
    account: "drive1",
    error: "Google Drive account could not be checked",
  });
  assert.equal(response.status, 200);
  const storage = JSON.parse(database.dashboardSettings.get("drive_storage:drive1"));
  assert.equal(storage.usage_bytes, 22_000);
  assert.equal(storage.limit_bytes, 60_000);
  assert.equal(storage.status, "error");
});

test("removing an account immediately makes it inactive to recorder workers and logs the stop request", async () => {
  const database = createDatabase([{ username: "alice", active: 1 }]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/variables/TRACKED")) {
      return options.method === "GET"
        ? new Response(JSON.stringify({ value: "alice" }), { status: 200 })
        : new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  try {
    const response = await removeAccount(createEnvironment(database), "alice");
    assert.equal(response.status, 200);
    assert.deepEqual(database.activity[0], {
      username: "alice",
      message: "Account removed; recorder stop requested",
    });

    const status = await checkInternalAccount(createEnvironment(database), "alice");
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { active: false });

    const stopped = await reportInternalStatus(createEnvironment(database), {
      username: "alice",
      online: false,
      recorder_status: "idle",
      message: "Account was removed; recording stopped",
    });
    assert.equal(stopped.status, 202);
    assert.deepEqual(database.activity[0], {
      username: "alice",
      message: "Account was removed; recording stopped",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a failed recorder check clears an earlier online result", async () => {
  const database = createDatabase([{
    username: "alice",
    active: 1,
    online: 1,
    recorder_status: "recording",
    checked_at: "2026-11-08T22:00:00.000Z",
  }]);

  const response = await reportInternalStatus(createEnvironment(database), {
    username: "alice",
    online: null,
    recorder_status: "error",
    message: "Recorder could not obtain a stream URL",
  });

  assert.equal(response.status, 200);
  assert.equal(database.accountStatuses.get("alice").online, null);
  assert.equal(database.accountStatuses.get("alice").recorder_status, "error");
  assert.deepEqual(database.activity[0], {
    username: "alice",
    message: "Recorder could not obtain a stream URL",
  });
});

test("recording start time persists across heartbeats and clears when recording stops", async () => {
  const database = createDatabase([{ username: "alice", active: 1 }]);
  const env = createEnvironment(database);
  const report = (online, recorder_status, message) => reportInternalStatus(env, {
    username: "alice",
    online,
    recorder_status,
    message,
  });

  assert.equal((await report(true, "recording", "Recording stream")).status, 200);
  const startedAt = database.accountStatuses.get("alice").recording_started_at;
  assert.ok(startedAt);

  assert.equal((await report(true, "recording", "Recording stream")).status, 200);
  assert.equal(database.accountStatuses.get("alice").recording_started_at, startedAt);

  assert.equal((await report(false, "idle", "Account is offline")).status, 200);
  assert.equal(database.accountStatuses.get("alice").recording_started_at, null);
  const lastOnlineAt = database.accountStatuses.get("alice").last_online_at;
  assert.ok(lastOnlineAt);

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await report(true, "recording", "Recording stream")).status, 200);
  const restartedAt = database.accountStatuses.get("alice").recording_started_at;
  assert.ok(restartedAt);
  const response = await getAccounts(env);
  assert.equal(response.status, 200);
  const account = (await response.json()).accounts[0];
  assert.equal(account.recording_started_at, restartedAt);
  assert.equal(account.last_online_at, database.accountStatuses.get("alice").last_online_at);
  assert.notEqual(account.last_online_at, lastOnlineAt);
});

test("offline and inconclusive checks preserve the last confirmed online timestamp", async () => {
  const initialLastOnlineAt = "2026-11-08T22:00:00.000Z";
  const database = createDatabase([{
    username: "alice",
    active: 1,
    online: 1,
    last_online_at: initialLastOnlineAt,
  }]);
  const env = createEnvironment(database);
  const report = (online) => reportInternalStatus(env, {
    username: "alice",
    online,
    recorder_status: "idle",
    message: "Status checked",
  });

  assert.equal((await report(false)).status, 200);
  assert.equal(database.accountStatuses.get("alice").last_online_at, initialLastOnlineAt);
  assert.equal((await report(null)).status, 200);
  assert.equal(database.accountStatuses.get("alice").last_online_at, initialLastOnlineAt);
});

test("manual checks are rate limited to one dispatched scan per minute", async () => {
  const database = createDatabase([{ username: "alice", active: 1 }]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });

  try {
    const first = await checkAccounts(createEnvironment(database), { username: "alice" });
    assert.equal(first.status, 202);
    const second = await checkAccounts(createEnvironment(database), { username: "alice" });
    assert.equal(second.status, 429);
    assert.match((await second.json()).error, /wait .* seconds/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recording deletion queues a Drive workflow for only a known dashboard recording", async () => {
  const recording = { drive_id: "drive_file_12345" };
  const database = createDatabase([], [recording]);
  const originalFetch = globalThis.fetch;
  let dispatchBody;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/drive-admin.yml/dispatches")) {
      dispatchBody = JSON.parse(options.body);
    }
    return new Response(null, { status: 204 });
  };

  try {
    const response = await deleteRecording(createEnvironment(database), recording.drive_id);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, queued: true });
    assert.deepEqual(dispatchBody, {
      ref: "main",
      inputs: { action: "delete", drive_id: recording.drive_id },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Drive-to-GitHub transfer dispatches explicit copy or move semantics", async () => {
  const recording = { drive_id: "drive_file_12345" };
  const database = createDatabase([], [recording]);
  const originalFetch = globalThis.fetch;
  const dispatches = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/drive-admin.yml/dispatches")) {
      dispatches.push(JSON.parse(options.body));
    }
    return new Response(null, { status: 204 });
  };

  try {
    for (const mode of ["copy", "move"]) {
      const response = await transferRecordingToGitHub(
        createEnvironment(database),
        recording.drive_id,
        mode,
      );
      assert.equal(response.status, 202);
    }
    assert.deepEqual(dispatches, ["copy", "move"].map((transfer_mode) => ({
      ref: "main",
      inputs: {
        action: "drive-to-github",
        drive_id: recording.drive_id,
        transfer_mode,
      },
    })));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("internal bulk-transfer listing pages recordings by Drive account", async () => {
  const recordings = [
    { drive_id: "drive_file_10001", username: "alice", drive_account: "drive1" },
    { drive_id: "drive_file_10002", username: "alice", drive_account: "drive1" },
    { drive_id: "drive_file_20001", username: "bob", drive_account: "drive2" },
  ];
  const env = createEnvironment(createDatabase([], recordings));
  const firstPage = await listRecordingsToGitHub(env);
  assert.equal(firstPage.status, 200);
  assert.deepEqual(
    (await firstPage.json()).recordings.map(({ drive_id }) => drive_id),
    ["drive_file_10001", "drive_file_10002"],
  );
  const nextPage = await listRecordingsToGitHub(env, "drive1", "drive_file_10001");
  assert.deepEqual(
    (await nextPage.json()).recordings.map(({ drive_id }) => drive_id),
    ["drive_file_10002"],
  );
  const secondAccount = await listRecordingsToGitHub(env, "drive2");
  assert.deepEqual(
    (await secondAccount.json()).recordings.map(({ drive_id }) => drive_id),
    ["drive_file_20001"],
  );
});

test("bulk Drive-to-GitHub transfer dispatches explicit mode", async () => {
  const originalFetch = globalThis.fetch;
  const dispatches = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/drive-admin.yml/dispatches")) {
      dispatches.push(JSON.parse(options.body));
    }
    return new Response(null, { status: 204 });
  };

  try {
    for (const mode of ["copy", "move"]) {
      const response = await transferAllRecordingsToGitHub(
        createEnvironment(createDatabase()),
        mode,
      );
      assert.equal(response.status, 202);
    }
    assert.deepEqual(dispatches, ["copy", "move"].map((transfer_mode) => ({
      ref: "main",
      inputs: {
        action: "drive-to-github-all",
        transfer_mode,
      },
    })));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("bulk Drive-to-GitHub rejects invalid mode", async () => {
  const response = await transferAllRecordingsToGitHub(
    createEnvironment(createDatabase()),
    "delete",
  );
  assert.equal(response.status, 400);
});

test("GitHub-to-Drive transfer dispatches explicit copy or move semantics", async () => {
  const heldId = `held_${"a".repeat(24)}`;
  const database = createDatabase();
  database.heldRecordings.set(heldId, { id: heldId });
  const originalFetch = globalThis.fetch;
  const dispatches = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/drive-admin.yml/dispatches")) {
      dispatches.push(JSON.parse(options.body));
    }
    return new Response(null, { status: 204 });
  };

  try {
    for (const mode of ["copy", "move"]) {
      const response = await transferHeldToDrive(
        createEnvironment(database),
        heldId,
        mode,
      );
      assert.equal(response.status, 202);
    }
    assert.deepEqual(dispatches, ["copy", "move"].map((transfer_mode) => ({
      ref: "main",
      inputs: {
        action: "held-to-drive",
        drive_id: heldId,
        transfer_mode,
      },
    })));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub recordings share Drive filters, sort order, and paginated metadata", async () => {
  const heldId = `held_${"1".repeat(24)}`;
  const database = createDatabase([], [], [{
    id: heldId,
    asset_id: "12345",
    username: "alice",
    room_id: "room",
    started_at: "20261108_120000",
    part_number: 2,
    filename: "alice_room_20261108_120000_part002.mp4",
    file_size: 2 * 1024 * 1024,
    duration_seconds: 120,
    reason: "Copied from Google Drive",
    created_at: "2026-11-08T17:00:00.000Z",
  }]);
  const env = createEnvironment(database);
  env.GITHUB_PAT = "";
  const response = await listHeldRecordings(
    env,
    "?account=alice&started_from=2026-11-08&part=2&size_min=1&duration_min=1.5&drive=part002&search=copy&sort=started_asc",
  );
  const result = await response.json();
  const pageQuery = database.queries.find((query) =>
    query.sql.includes("FROM held_recordings") && query.sql.includes("LIMIT ? OFFSET ?")
  );

  assert.equal(response.status, 200);
  assert.equal(result.total, 1);
  assert.equal(result.page, 1);
  assert.equal(result.pages, 1);
  assert.equal(result.held[0].filename, "alice_room_20261108_120000_part002.mp4");
  assert.equal(result.held[0].reason, "Copied from Google Drive");
  assert.match(pageQuery.sql, /username = \?.*substr\(started_at, 1, 8\) >= \?.*part_number = \?.*file_size >= \?.*duration_seconds >= \?/);
  assert.match(pageQuery.sql, /ORDER BY started_at ASC, username ASC, part_number ASC, object_key ASC/);
  assert.match(pageQuery.sql, /COALESCE\(reason, ''\)/);
  assert.deepEqual(pageQuery.bindings.slice(0, 7), [
    "alice",
    "20261108",
    2,
    1024 * 1024,
    "part002",
    "part002",
    90,
  ]);
});

test("GitHub-only list excludes videos that match Drive records", async () => {
  const driveRecording = {
    drive_id: "drive_file_12345",
    username: "alice",
    room_id: "room",
    started_at: "20261108_120000",
    part_number: 1,
    filename: "alice_room_20261108_120000_part001.mp4",
    file_size: 2048,
  };
  const heldDriveCopy = {
    id: `held_${"2".repeat(24)}`,
    asset_id: "12345",
    ...driveRecording,
    reason: "Copied from Google Drive",
    created_at: "2026-11-08T17:00:00.000Z",
  };
  const newHeldRecording = {
    id: `held_${"3".repeat(24)}`,
    asset_id: "12346",
    username: "alice",
    room_id: "new-room",
    started_at: "20261201_120000",
    part_number: 1,
    filename: "alice_new-room_20261201_120000_part001.mp4",
    file_size: 4096,
    duration_seconds: 30,
    reason: "New GitHub recording",
    created_at: "2026-12-01T17:00:00.000Z",
  };
  const database = createDatabase([], [driveRecording], [heldDriveCopy, newHeldRecording]);
  const env = createEnvironment(database);
  env.GITHUB_PAT = "";

  const response = await listHeldRecordings(env);
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.total, 1);
  assert.deepEqual(result.held.map(({ id }) => id), [newHeldRecording.id]);
  assert.equal(result.storage.item_count, 2);
  const pageQuery = database.queries.find((query) =>
    query.sql.includes("FROM held_recordings") && query.sql.includes("LIMIT ? OFFSET ?")
  );
  assert.match(pageQuery.sql, /NOT EXISTS \(\s*SELECT 1 FROM recordings r/);
  assert.match(pageQuery.sql, /r\.file_size = held_recordings\.file_size/);
});

test("GitHub storage status reports tracked use without exposing asset IDs", async () => {
  const heldId = `held_${"b".repeat(24)}`;
  const database = createDatabase();
  database.heldRecordings.set(heldId, {
    id: heldId,
    asset_id: "12345",
    username: "alice",
    room_id: "room",
    started_at: "20261108_120000",
    part_number: 1,
    filename: "alice_room_20261108_120000_part001.mp4",
    file_size: 2048,
    duration_seconds: 30,
    reason: "Google Drive storage full",
    created_at: "2026-11-08T17:00:00.000Z",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target === "https://api.github.com/repos/owner/repo") {
      return new Response(JSON.stringify({ private: true }), { status: 200 });
    }
    if (target === "https://api.github.com/repos/owner/repo/releases/assets/12345") {
      return new Response(JSON.stringify({ id: 12345 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };

  try {
    const response = await listHeldRecordings(createEnvironment(database));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.storage, {
      status: "connected",
      used_bytes: 2048,
      item_count: 1,
      largest_file_bytes: 2048,
      max_asset_bytes: 2 * 1024 ** 3 - 1,
      total_limit_bytes: null,
      repository_private: true,
      message: "GitHub repository is reachable.",
    });
    assert.equal(result.held[0].asset_id, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub storage status reports held-asset permission errors", async () => {
  const heldId = `held_${"a".repeat(24)}`;
  const database = createDatabase([], [], [{
    id: heldId,
    asset_id: "12345",
    username: "alice",
    room_id: "room",
    started_at: "20261108_120000",
    part_number: 1,
    filename: "part001.mp4",
    file_size: 100,
    duration_seconds: 30,
  }]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === "https://api.github.com/repos/owner/repo") {
      return new Response(JSON.stringify({ private: false }), { status: 200 });
    }
    if (String(url).endsWith("/releases/assets/12345")) {
      return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
      });
    }
    throw new Error(`Unexpected fetch: ${String(url)}`);
  };

  try {
    const response = await listHeldRecordings(createEnvironment(database));
    const result = await response.json();
    assert.equal(result.storage.status, "error");
    assert.match(result.storage.message, /Contents: Read/);
    assert.match(result.storage.message, /Cloudflare Pages secret/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub storage status supports public repositories with an unpublished draft", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({ private: false }),
    { status: 200 },
  );

  try {
    const response = await listHeldRecordings(createEnvironment(createDatabase()));
    const result = await response.json();
    assert.equal(result.storage.status, "connected");
    assert.equal(result.storage.repository_private, false);
    assert.match(result.storage.message, /unpublished draft release/);
    assert.match(result.storage.message, /Do not publish/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("day player combines Drive and GitHub parts in order without duplicate copies", async () => {
  const startedAt = "20261108_120000";
  const githubPart2 = `held_${"c".repeat(24)}`;
  const githubPart3 = `held_${"d".repeat(24)}`;
  const recordings = [
    {
      drive_id: "drive_file_12345",
      username: "alice",
      room_id: "room",
      started_at: startedAt,
      part_number: 1,
      filename: "part001.mp4",
      file_size: 100,
      duration_seconds: 60,
      created_at: "2026-11-08T17:00:00.000Z",
    },
    {
      drive_id: "drive_file_67890",
      username: "alice",
      room_id: "room",
      started_at: startedAt,
      part_number: 2,
      filename: "part002.mp4",
      file_size: 200,
      duration_seconds: 90,
      created_at: "2026-11-08T17:30:00.000Z",
    },
  ];
  const heldRecordings = [
    {
      id: githubPart2,
      username: "alice",
      room_id: "room",
      started_at: startedAt,
      part_number: 2,
      filename: "part002.mp4",
      file_size: 200,
      duration_seconds: 90,
      created_at: "2026-11-08T17:29:00.000Z",
    },
    {
      id: githubPart3,
      username: "alice",
      room_id: "room",
      started_at: startedAt,
      part_number: 3,
      filename: "part003.mp4",
      file_size: 300,
      duration_seconds: 120,
      created_at: "2026-11-08T18:00:00.000Z",
    },
  ];
  const env = createEnvironment(createDatabase([], recordings, heldRecordings));

  const daysResponse = await getPlayerData(
    env,
    "/api/play/days?account=alice&basis=started",
  );
  assert.equal(daysResponse.status, 200);
  assert.deepEqual((await daysResponse.json()).days, [{
    date: "2026-11-08",
    parts: 3,
    sessions: 1,
    total_seconds: 270,
  }]);

  const dayResponse = await getPlayerData(
    env,
    "/api/play/day?account=alice&date=2026-11-08&basis=started",
  );
  assert.equal(dayResponse.status, 200);
  const { parts } = await dayResponse.json();
  assert.deepEqual(parts.map(({ part_number, storage, src }) => ({
    part_number,
    storage,
    src,
  })), [
    { part_number: 1, storage: "drive", src: "/api/stream/drive_file_12345" },
    { part_number: 2, storage: "github", src: `/api/held/${githubPart2}/stream` },
    { part_number: 3, storage: "github", src: `/api/held/${githubPart3}/stream` },
  ]);
});

test("GitHub-only accounts remain available in the day-player account selector", async () => {
  const heldRecordings = [{
    id: `held_${"f".repeat(24)}`,
    username: "bob",
    room_id: "room",
    started_at: "20261108_120000",
    part_number: 1,
    filename: "part001.mp4",
    file_size: 100,
    duration_seconds: 30,
    created_at: "2026-11-08T17:00:00.000Z",
  }];
  const response = await listRecordings(
    createEnvironment(createDatabase([], [], heldRecordings)),
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).usernames, ["bob"]);
});

test("GitHub playback falls back to the matching Drive copy when GitHub is unavailable", async () => {
  const heldId = `held_${"e".repeat(24)}`;
  const startedAt = "20261108_120000";
  const database = createDatabase(
    [],
    [{
      drive_id: "drive_file_12345",
      username: "alice",
      room_id: "room",
      started_at: startedAt,
      part_number: 1,
      created_at: "2026-11-08T17:00:00.000Z",
    }],
    [{
      id: heldId,
      asset_id: "12345",
      username: "alice",
      room_id: "room",
      started_at: startedAt,
      part_number: 1,
    }],
  );
  const env = {
    ...createEnvironment(database),
    DRIVE_CLIENT_ID: "client-id",
    DRIVE_CLIENT_SECRET: "client-secret",
    DRIVE_REFRESH_TOKEN: "refresh-token",
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("/releases/assets/12345")) {
      return new Response("GitHub asset unavailable", { status: 404 });
    }
    if (target === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "drive-token" }), { status: 200 });
    }
    if (target.includes("/drive/v3/files/drive_file_12345")) {
      return new Response("Drive video bytes", { status: 206 });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };

  try {
    const response = await getPlayerData(env, `/api/held/${heldId}/stream`);
    assert.equal(response.status, 206);
    assert.equal(await response.text(), "Drive video bytes");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub playback streams a direct ranged asset response", async () => {
  const heldId = `held_${"b".repeat(24)}`;
  const database = createDatabase([], [], [{
    id: heldId,
    asset_id: "12345",
    username: "alice",
    room_id: "room",
    started_at: "20261108_120000",
    part_number: 1,
  }]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(
      String(url),
      "https://api.github.com/repos/owner/repo/releases/assets/12345",
    );
    assert.equal(options.headers.Range, "bytes=0-4");
    assert.equal(options.headers.Accept, "application/octet-stream");
    return new Response("video", {
      status: 206,
      headers: {
        "Content-Length": "5",
        "Content-Range": "bytes 0-4/10",
        "Content-Type": "application/octet-stream",
      },
    });
  };

  try {
    const response = await getPlayerData(
      createEnvironment(database),
      `/api/held/${heldId}/stream`,
      { Range: "bytes=0-4" },
    );
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("Content-Range"), "bytes 0-4/10");
    assert.equal(await response.text(), "video");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("duration backfill queues a Drive maintenance workflow", async () => {
  const originalFetch = globalThis.fetch;
  let dispatchBody;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/drive-admin.yml/dispatches")) {
      dispatchBody = JSON.parse(options.body);
    }
    return new Response(null, { status: 204 });
  };

  try {
    const response = await backfillDurations(createEnvironment(createDatabase()));
    assert.equal(response.status, 202);
    assert.deepEqual(dispatchBody, {
      ref: "main",
      inputs: { action: "backfill-durations" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Drive organization queues a Drive maintenance workflow", async () => {
  const originalFetch = globalThis.fetch;
  let dispatchBody;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/workflows/drive-admin.yml/dispatches")) {
      dispatchBody = JSON.parse(options.body);
    }
    return new Response(null, { status: 204 });
  };

  try {
    const response = await organizeRecordings(createEnvironment(createDatabase()));
    assert.equal(response.status, 202);
    assert.deepEqual(dispatchBody, {
      ref: "main",
      inputs: { action: "organize" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recordings return 15 rows while retaining counts for the full Drive history", async () => {
  const recordings = Array.from({ length: 201 }, (_, index) => ({
    drive_id: `drive_file_${String(index).padStart(5, "0")}`,
    username: "alice",
    started_at: `20261108_${String(index).padStart(6, "0")}`,
    part_number: 1,
    filename: `alice_part${index}.mp4`,
    drive_url: "https://drive.google.com/",
    file_size: 100,
    duration_seconds: index === 0 ? 0 : 120,
    created_at: "2026-11-08T00:00:00.000Z",
  }));
  const response = await listRecordings(
    createEnvironment(createDatabase([], recordings)),
  );

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.recordings.length, 15);
  assert.equal(result.total, 201);
  assert.equal(result.page, 1);
  assert.equal(result.page_size, 15);
  assert.equal(result.pages, 14);
  assert.deepEqual(result.usernames, ["alice"]);
  assert.equal(result.missing_durations, 1);
});

test("recordings paginate and combine column filters with New York date bounds", async () => {
  const recordings = Array.from({ length: 40 }, (_, index) => ({
    drive_id: `drive_file_${String(index).padStart(5, "0")}`,
    username: index % 2 ? "alice" : "bob",
    room_id: "room",
    started_at: `20260308_${String(index).padStart(6, "0")}`,
    part_number: index + 1,
    filename: `recording_part${index}.mp4`,
    drive_url: "https://drive.google.com/",
    file_size: 20 * 1024 * 1024,
    duration_seconds: 1800,
    created_at: "2026-03-08T12:00:00.000Z",
  }));
  const database = createDatabase([], recordings);
  const env = createEnvironment(database);
  const response = await listRecordings(
    env,
    "?account=alice&started_from=2026-03-08&started_to=2026-03-08" +
      "&uploaded_from=2026-03-08&uploaded_to=2026-03-08&part=2" +
      "&size_min=10&size_max=20&drive=part002&duration_min=15" +
      "&duration_max=30&search=alice&drive_account=drive2&page=2&sort=started_asc",
  );
  const result = await response.json();
  const listQuery = database.queries.find(({ sql }) => sql.includes("LIMIT ? OFFSET ?"));
  const countQuery = database.queries.find(({ sql }) =>
    sql.includes("SELECT COUNT(*) AS count FROM recordings WHERE username = ?")
  );

  assert.equal(response.status, 200);
  assert.equal(result.page, 2);
  assert.equal(result.recordings.length, 15);
  assert.equal(listQuery.bindings.at(-2), 15);
  assert.equal(listQuery.bindings.at(-1), 15);
  assert.match(listQuery.sql, /username = \?/);
  assert.match(listQuery.sql, /substr\(started_at, 1, 8\) >= \?/);
  assert.match(listQuery.sql, /created_at >= \?/);
  assert.match(listQuery.sql, /part_number = \?/);
  assert.match(listQuery.sql, /file_size >= \?/);
  assert.match(listQuery.sql, /instr\(lower\(filename\), lower\(\?\)\)/);
  assert.match(listQuery.sql, /duration_seconds >= \?/);
  assert.match(listQuery.sql, /drive_account = \?/);
  assert.match(listQuery.sql, /ORDER BY started_at ASC/);
  assert.equal(listQuery.bindings[1], "drive2");
  assert.equal(listQuery.bindings[2], "20260308");
  assert.equal(listQuery.bindings[4], "2026-03-08T05:00:00.000Z");
  assert.equal(listQuery.bindings[5], "2026-03-09T04:00:00.000Z");
  assert.ok(countQuery);
  assert.ok(countQuery.sql.includes("duration_seconds <= ?"));
});

test("recording filters reject reversed date ranges", async () => {
  const response = await listRecordings(
    createEnvironment(createDatabase()),
    "?started_from=2026-11-09&started_to=2026-11-08",
  );
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /range is reversed/);
});

test("missing-duration endpoint supports paging beyond 200 Drive files", async () => {
  const recordings = Array.from({ length: 205 }, (_, index) => ({
    drive_id: `drive_file_${String(index).padStart(5, "0")}`,
    username: "alice",
    filename: `alice_part${index}.mp4`,
    duration_seconds: 0,
  }));
  const env = createEnvironment(createDatabase([], recordings));
  const firstResponse = await listMissingDurations(env);
  const firstPage = await firstResponse.json();
  const secondResponse = await listMissingDurations(
    env,
    firstPage.recordings.at(-1).drive_id,
  );
  const secondPage = await secondResponse.json();

  assert.equal(firstResponse.status, 200);
  assert.equal(firstPage.recordings.length, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(secondPage.recordings.length, 5);
});

test("recording organization endpoint pages through all known Drive files", async () => {
  const recordings = Array.from({ length: 205 }, (_, index) => ({
    drive_id: `drive_file_${String(index).padStart(5, "0")}`,
    username: "alice",
    started_at: `20261108_${String(index).padStart(6, "0")}`,
    filename: `alice_part${index}.mp4`,
  }));
  const env = createEnvironment(createDatabase([], recordings));
  const firstResponse = await listRecordingsToOrganize(env);
  const firstPage = await firstResponse.json();
  const secondResponse = await listRecordingsToOrganize(
    env,
    firstPage.recordings.at(-1).drive_id,
  );
  const secondPage = await secondResponse.json();

  assert.equal(firstResponse.status, 200);
  assert.equal(firstPage.recordings.length, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(secondPage.recordings.length, 5);
  assert.deepEqual(Object.keys(firstPage.recordings[0]).sort(), [
    "drive_id",
    "filename",
    "started_at",
    "username",
  ]);
});

test("internal account list is authenticated and includes paused accounts", async () => {
  const env = createEnvironment(createDatabase([
    { username: "alice", active: 1 },
    { username: "bob", active: 0 },
  ]));
  const response = await listInternalAccounts(env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { usernames: ["alice", "bob"] });

  const unauthorized = await onRequest({
    request: new Request("https://livevault.example/api/internal/accounts"),
    env,
  });
  assert.equal(unauthorized.status, 401);
});

test("recording deletion rejects file IDs not present in the dashboard", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("GitHub should not be called for an unknown file");
  };

  try {
    const response = await deleteRecording(createEnvironment(createDatabase()), "unknown-file-id");
    assert.equal(response.status, 404);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a missing Actions permission is reported instead of claiming an immediate check", async () => {
  const database = createDatabase();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/actions/variables/TRACKED")) {
      return new Response(JSON.stringify({ value: "" }), { status: 200 });
    }
    if (options.method === "PATCH") return new Response(null, { status: 204 });
    return new Response("Forbidden", { status: 403 });
  };

  try {
    const response = await addAccount(createEnvironment(database));
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.match(result.error, /Account was saved, but its immediate status check could not be queued/);
    assert.equal(database.accounts.get("alice").active, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

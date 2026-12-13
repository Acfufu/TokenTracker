"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  DOUBAO_AUTH_EXPIRED_CODE,
  DOUBAO_LIMITS_CACHE_FILE,
  DOUBAO_ORIGIN,
  DOUBAO_QUOTA_SUMMARY_URL,
  DOUBAO_USAGE_DETAIL_URL,
  doubaoRequestHeaders,
  doubaoAmountOrNull,
  doubaoCreditsWindow,
  doubaoIncentiveRows,
  normalizeDoubaoWindowGroup,
  normalizeDoubaoWindowGroups,
  normalizeDoubaoLimits,
  postDoubaoEndpoint,
  readDoubaoLimitsCache,
  readDoubaoLimitsFallback,
  writeDoubaoLimitsCache,
  fetchDoubaoLimits,
} = require("../src/lib/doubao-limits");

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

const KW_SECRET = "kw-secret";

function doubaoCookieHex(value = "session-value") {
  const crypto = require("node:crypto");
  const key = crypto.pbkdf2Sync(KW_SECRET, "saltysalt", 1003, 16, "sha1");
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("v10", "latin1"), crypto.randomBytes(16), iv, body]).toString("hex");
}

function makeDoubaoHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-limits-"));
  fs.mkdirSync(path.join(home, "Library", "Application Support", "Doubao", "Default"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library", "Application Support", "Doubao", "Default", "Cookies"), "db");
  return home;
}

function sessionSqliteReader() {
  return {
    readJsonRowsAsync: async () => [
      { name: "sessionid", encrypted_value_hex: doubaoCookieHex(), last_access_utc: 10 },
    ],
  };
}

test("postDoubaoEndpoint sends Doubao's browser-shaped request", async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return jsonResponse({ code: 0, msg: "ok", data: { ok: true } });
  };
  const data = await postDoubaoEndpoint(DOUBAO_QUOTA_SUMMARY_URL, "sessionid=abc", fetchImpl);
  assert.deepEqual(data, { ok: true });
  assert.equal(captured.url, DOUBAO_QUOTA_SUMMARY_URL);
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers.Cookie, "sessionid=abc");
  assert.equal(captured.options.headers.Origin, DOUBAO_ORIGIN);
  assert.ok(captured.options.headers.Referer.startsWith(DOUBAO_ORIGIN));
  assert.equal(captured.options.headers["Content-Type"], "application/json");
  assert.ok(captured.options.headers["User-Agent"].includes("Chrome"));
  assert.deepEqual(JSON.parse(captured.options.body), { product_line: "" });

  const detailBody = await postDoubaoEndpoint(DOUBAO_USAGE_DETAIL_URL, "sessionid=abc", async (url, options) => {
    captured = options;
    return jsonResponse({ code: 0, data: {} });
  });
  assert.deepEqual(detailBody, {});
  assert.deepEqual(JSON.parse(captured.body), {});
});

// Every request is built from these constants, so a case that only compares the
// outgoing URL against them stays green when `aid` disappears from the constant.
// Pin the literal query instead.
test("commerce endpoints carry the aid param Doubao needs for amount-bearing shapes", () => {
  assert.match(DOUBAO_QUOTA_SUMMARY_URL, /[?&]aid=1044603(?:$|&)/);
  assert.match(DOUBAO_USAGE_DETAIL_URL, /[?&]aid=1044603(?:$|&)/);
});

test("postDoubaoEndpoint treats code 710012001 and 401/403 as auth expiry", async () => {
  await assert.rejects(
    postDoubaoEndpoint(DOUBAO_USAGE_DETAIL_URL, "c", async () => jsonResponse({ code: DOUBAO_AUTH_EXPIRED_CODE, msg: "登录已过期" })),
    (error) => error.code === "AUTH_EXPIRED" && /login expired/i.test(error.message),
  );
  await assert.rejects(
    postDoubaoEndpoint(DOUBAO_USAGE_DETAIL_URL, "c", async () => jsonResponse({}, 401)),
    (error) => error.code === "AUTH_EXPIRED",
  );
  await assert.rejects(
    postDoubaoEndpoint(DOUBAO_USAGE_DETAIL_URL, "c", async () => jsonResponse({}, 500)),
    (error) => error.code === undefined && /HTTP 500/.test(error.message),
  );
  await assert.rejects(
    postDoubaoEndpoint(DOUBAO_USAGE_DETAIL_URL, "c", async () => jsonResponse({ code: 710010702, msg: "system error" })),
    (error) => /code 710010702/.test(error.message),
  );
});

test("normalizeDoubaoWindowGroup parses numbers, percent and reset timestamps leniently", () => {
  const window = normalizeDoubaoWindowGroup({
    window_type: "5h",
    used_quota: 25,
    total_quota: 100,
    remaining_quota: 75,
    reset_time: 1760000000,
  });
  assert.equal(window.used_percent, 25);
  assert.equal(window.used_credits, 25);
  assert.equal(window.limit_credits, 100);
  assert.equal(window.remaining_credits, 75);
  assert.equal(window.reset_at, new Date(1760000000 * 1000).toISOString());

  const fraction = normalizeDoubaoWindowGroup({ type: "7d", usage_percentage: 0.4 });
  assert.equal(fraction.used_percent, 40);

  const camel = normalizeDoubaoWindowGroup({
    windowType: "monthly",
    usedQuota: 10,
    totalQuota: 200,
    resetTime: "2030-01-01T00:00:00.000Z",
  });
  assert.equal(camel.used_percent, 5);
  assert.equal(camel.reset_at, "2030-01-01T00:00:00.000Z");

  // Numbers without a resolvable percentage render 0% (Qoder's zero-total
  // precedent) rather than an invented bar.
  assert.equal(normalizeDoubaoWindowGroup({ used_quota: 5 }).used_percent, 0);
  assert.equal(normalizeDoubaoWindowGroup({ used_quota: 5 }).used_credits, 5);

  assert.equal(normalizeDoubaoWindowGroup({ window_type: "unknown" }), null);
  assert.equal(normalizeDoubaoWindowGroup(null), null);
});

test("normalizeDoubaoWindowGroups maps 5h/7d/1m onto primary/secondary/tertiary", () => {
  const windows = normalizeDoubaoWindowGroups([
    { window_type: "1m", used_quota: 1, total_quota: 10 },
    { window_type: "5h", used_quota: 2, total_quota: 10 },
    { window_type: "7d", used_quota: 3, total_quota: 10 },
    { window_type: "unknown-shape" },
  ]);
  assert.equal(windows.primary_window.used_credits, 2);
  assert.equal(windows.secondary_window.used_credits, 3);
  assert.equal(windows.tertiary_window.used_credits, 1);
  assert.deepEqual(
    normalizeDoubaoWindowGroups([{ window_type: "mystery" }, "garbage", null]),
    { primary_window: null, secondary_window: null, tertiary_window: null },
  );
});

test("normalizeDoubaoLimits prefers usage_detail groups and keeps free accounts label-less", () => {
  const paid = normalizeDoubaoLimits({
    summaryData: {
      current_subscription: { display: { product_name: "个人订阅" } },
      window_limit_section: [{ window_type: "5h", used_quota: 1, total_quota: 10 }],
    },
    usageData: {
      total_used_percent: 25,
      window_limit_groups: [
        { window_type: "5h", used_quota: 25, total_quota: 100 },
        { window_type: "7d", used_quota: 250, total_quota: 1000 },
        { window_type: "1m", used_quota: 1000, total_quota: 5000 },
      ],
    },
  });
  assert.equal(paid.plan_label, "个人订阅");
  assert.equal(paid.primary_window.used_percent, 25);
  assert.equal(paid.secondary_window.used_percent, 25);
  assert.equal(paid.tertiary_window.used_percent, 20);

  const fallback = normalizeDoubaoLimits({
    summaryData: { window_limit_section: [{ window_type: "7d", used_quota: 7, total_quota: 10 }] },
    usageData: { window_limit_groups: [] },
  });
  assert.equal(fallback.primary_window, null);
  assert.equal(fallback.secondary_window.used_credits, 7);
  assert.equal(fallback.plan_label, null);

  const free = normalizeDoubaoLimits({
    summaryData: { current_subscription: { display: { product_name: "个人订阅" } }, window_limit_section: [] },
    usageData: { window_limit_groups: [] },
  });
  assert.equal(free.plan_label, null);
  assert.equal(free.primary_window, null);
  assert.equal(free.secondary_window, null);
  assert.equal(free.tertiary_window, null);
});

test("doubaoRequestHeaders carries the session cookie only", () => {
  const headers = doubaoRequestHeaders("sessionid=abc");
  assert.equal(headers.Cookie, "sessionid=abc");
  assert.ok(!JSON.stringify(headers).includes("csrf"));
});

test("fetchDoubaoLimits stays unconfigured without Doubao's data directory", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-absent-"));
  try {
    assert.deepEqual(await fetchDoubaoLimits({ home, env: {}, platform: "darwin" }), { configured: false });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits reports sign-in, keychain and decrypt failures distinctly", async () => {
  const home = makeDoubaoHome();
  try {
    const noSession = await fetchDoubaoLimits({
      home,
      env: {},
      // makeDoubaoHome() builds the macOS data-dir layout; pin the platform so
      // these tests are deterministic on Linux/Windows runners too.
      platform: "darwin",
      sqliteReader: { readJsonRowsAsync: async () => [{ name: "ttwid", encrypted_value_hex: "aa", last_access_utc: 1 }] },
      keychainReader: async () => KW_SECRET,
    });
    assert.equal(noSession.configured, true);
    assert.match(noSession.error, /Open Doubao and sign in/);

    const noKeychain = await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => null,
    });
    assert.match(noKeychain.error, /Doubao Safe Storage/);

    const decryptFailed = await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => "unrelated-secret",
    });
    assert.match(decryptFailed.error, /Could not decrypt/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits returns quota windows from the live endpoints and caches them", async () => {
  const home = makeDoubaoHome();
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    const fetchImpl = async (url) => {
      if (url === DOUBAO_QUOTA_SUMMARY_URL) {
        return jsonResponse({
          code: 0,
          data: {
            current_subscription: { display: { product_name: "个人订阅" } },
            window_limit_section: [],
          },
        });
      }
      return jsonResponse({
        code: 0,
        data: {
          total_used_percent: 25,
          window_limit_groups: [
            { window_type: "5h", used_quota: 25, total_quota: 100, reset_time: Date.parse("2030-07-29T05:00:00.000Z") },
            { window_type: "7d", used_quota: 250, total_quota: 1000 },
          ],
        },
      });
    };
    const result = await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      fetchImpl,
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => KW_SECRET,
      nowMs,
    });
    assert.equal(result.configured, true);
    assert.equal(result.error, null);
    assert.equal(result.plan_label, "个人订阅");
    assert.equal(result.primary_window.used_percent, 25);
    assert.equal(result.primary_window.reset_at, "2030-07-29T05:00:00.000Z");
    assert.equal(result.secondary_window.used_credits, 250);
    assert.equal(result.tertiary_window ?? null, null);
    assert.equal(result.source, "provider-api");

    const cachePath = path.join(home, ".tokentracker", "tracker", DOUBAO_LIMITS_CACHE_FILE);
    assert.ok(fs.existsSync(cachePath), "limits cache must be written");
    const cached = readDoubaoLimitsCache({ home, nowMs });
    assert.equal(cached.primary_window.used_percent, 25);
    assert.equal(cached.source, "disk-cache");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits falls back to the disk cache when the API fails", async () => {
  const home = makeDoubaoHome();
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    const summaryFetch = async (url) => {
      if (url === DOUBAO_QUOTA_SUMMARY_URL) {
        return jsonResponse({ code: 0, data: { current_subscription: { display: { product_name: "个人订阅" } }, window_limit_section: [] } });
      }
      return jsonResponse({
        code: 0,
        data: {
          total_used_percent: 30,
          window_limit_groups: [
            { window_type: "5h", used_quota: 30, total_quota: 100, reset_time: Date.parse("2030-07-29T05:00:00.000Z") },
          ],
        },
      });
    };
    // A successful refresh writes the cache under the active session before
    // the failing call gets to use it as its fallback.
    const first = await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      fetchImpl: summaryFetch,
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => KW_SECRET,
      nowMs,
    });
    assert.equal(first.error, null);
    const result = await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      fetchImpl: async () => jsonResponse({ code: 0, data: {} }, 500),
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => KW_SECRET,
      nowMs,
    });
    assert.equal(result.stale, true);
    assert.equal(result.primary_window.used_percent, 30);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits binds the disk cache to the active account", async () => {
  const home = makeDoubaoHome();
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    const summaryFetch = async (url) => {
      if (url === DOUBAO_QUOTA_SUMMARY_URL) {
        return jsonResponse({ code: 0, data: { current_subscription: { display: { product_name: "个人订阅" } }, window_limit_section: [] } });
      }
      return jsonResponse({
        code: 0,
        data: {
          total_used_percent: 30,
          window_limit_groups: [
            { window_type: "5h", used_quota: 30, total_quota: 100, reset_time: Date.parse("2030-07-29T05:00:00.000Z") },
          ],
        },
      });
    };
    await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      fetchImpl: summaryFetch,
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => KW_SECRET,
      nowMs,
    });
    const rawCache = JSON.parse(fs.readFileSync(path.join(home, ".tokentracker", "tracker", DOUBAO_LIMITS_CACHE_FILE), "utf8")).doubao;
    assert.match(rawCache.cookie_fingerprint, /^[0-9a-f]{16}$/);
    // The stored fingerprint is not the credential itself.
    assert.ok(!JSON.stringify(rawCache).includes("session-value"));

    // A different account's session must never see the previous windows.
    const other = await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=other-account" },
      platform: "darwin",
      fetchImpl: async () => jsonResponse({ code: 0, data: {} }, 500),
      nowMs,
    });
    assert.equal(other.stale, undefined);
    assert.equal(other.primary_window, undefined);
    assert.match(other.error, /quota fetch failed|HTTP 500/);

    // The same account still gets its fallback, and an unbound read (legacy
    // shape) keeps working for callers without a session.
    const same = await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=other-account" },
      platform: "darwin",
      fetchImpl: summaryFetch,
      nowMs,
    });
    assert.equal(same.error, null);
    const legacyRead = readDoubaoLimitsCache({ home, nowMs });
    assert.equal(legacyRead.source, "disk-cache");
    const wrongFingerprint = readDoubaoLimitsCache({ home, nowMs, fingerprint: "0".repeat(16) });
    assert.equal(wrongFingerprint, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the cache fingerprint survives non-session cookie rotation", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-fingerprint-"));
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    const summaryFetch = async (url) => {
      if (url === DOUBAO_QUOTA_SUMMARY_URL) {
        return jsonResponse({ code: 0, data: { current_subscription: { display: { product_name: "个人订阅" } }, window_limit_section: [] } });
      }
      return jsonResponse({
        code: 0,
        data: {
          total_used_percent: 30,
          window_limit_groups: [
            { window_type: "5h", used_quota: 30, total_quota: 100, reset_time: Date.parse("2030-07-29T05:00:00.000Z") },
          ],
        },
      });
    };
    await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=account-a; odin_tt=rotation-1" },
      platform: "darwin",
      fetchImpl: summaryFetch,
      nowMs,
    });

    // The Doubao app rotates non-session cookies on its own; a rotated
    // odin_tt must not orphan the cache — the session identity is unchanged,
    // so the stale fallback still serves the previous windows.
    const rotated = await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=account-a; odin_tt=rotation-2" },
      platform: "darwin",
      fetchImpl: async () => jsonResponse({ code: 0, data: {} }, 500),
      nowMs,
    });
    assert.equal(rotated.error, null);
    assert.equal(rotated.source, "disk-cache");
    assert.equal(rotated.primary_window.used_percent, 30);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits honors DOUBAO_COOKIE without any local Doubao data directory", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-cookie-only-"));
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    let sawCookie = null;
    const result = await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=manual-cookieless" },
      platform: "darwin",
      fetchImpl: async (url, options) => {
        sawCookie = options.headers.Cookie;
        if (url === DOUBAO_QUOTA_SUMMARY_URL) {
          return jsonResponse({ code: 0, data: { current_subscription: { display: { product_name: "个人订阅" } }, window_limit_section: [] } });
        }
        return jsonResponse({
          code: 0,
          data: {
            total_used_percent: 40,
            window_limit_groups: [
              { window_type: "5h", used_quota: 40, total_quota: 100, reset_time: Date.parse("2030-07-29T05:00:00.000Z") },
            ],
          },
        });
      },
      sqliteReader: { readJsonRowsAsync: async () => { throw new Error("cookie store must not be read when DOUBAO_COOKIE is set"); } },
      keychainReader: async () => { throw new Error("keychain must not be read when DOUBAO_COOKIE is set"); },
      nowMs,
    });
    assert.equal(sawCookie, "sessionid=manual-cookieless");
    assert.equal(result.configured, true);
    assert.equal(result.error, null);
    assert.equal(result.cookie_source, "DOUBAO_COOKIE");
    assert.equal(result.primary_window.used_percent, 40);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoLimitsFallback serves only the active session's cache", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-fallback-"));
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    const manualFetch = (percent) => async (url) => {
      if (url === DOUBAO_QUOTA_SUMMARY_URL) {
        return jsonResponse({ code: 0, data: { current_subscription: { display: { product_name: "个人订阅" } }, window_limit_section: [] } });
      }
      return jsonResponse({
        code: 0,
        data: {
          total_used_percent: percent,
          window_limit_groups: [
            { window_type: "5h", used_quota: percent, total_quota: 100, reset_time: Date.parse("2030-07-29T05:00:00.000Z") },
          ],
        },
      });
    };
    await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=fallback-a" },
      platform: "darwin",
      fetchImpl: manualFetch(50),
      nowMs,
    });

    // Timeout-race callers re-derive the session; a matching one gets the
    // still-valid windows, another account gets nothing.
    const matched = await readDoubaoLimitsFallback({ home, env: { DOUBAO_COOKIE: "sessionid=fallback-a" }, platform: "darwin", nowMs });
    assert.equal(matched.stale, true);
    assert.equal(matched.primary_window.used_percent, 50);
    const other = await readDoubaoLimitsFallback({ home, env: { DOUBAO_COOKIE: "sessionid=fallback-b" }, platform: "darwin", nowMs });
    assert.equal(other, null);
    const cookieless = await readDoubaoLimitsFallback({ home, env: {}, platform: "darwin", nowMs });
    assert.equal(cookieless, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits surfaces auth expiry from the API without serving cache", async () => {
  const home = makeDoubaoHome();
  try {
    const result = await fetchDoubaoLimits({
      home,
      env: {},
      platform: "darwin",
      fetchImpl: async () => jsonResponse({ code: DOUBAO_AUTH_EXPIRED_CODE, msg: "登录已过期" }),
      sqliteReader: sessionSqliteReader(),
      keychainReader: async () => KW_SECRET,
    });
    assert.equal(result.auth_action_required, "reauth");
    assert.match(result.error, /login expired/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("fetchDoubaoLimits prefers DOUBAO_COOKIE over local decryption", async () => {
  const home = makeDoubaoHome();
  try {
    let sawCookie = null;
    const result = await fetchDoubaoLimits({
      home,
      env: { DOUBAO_COOKIE: "sessionid=manual" },
      platform: "darwin",
      fetchImpl: async (url, options) => {
        sawCookie = options.headers.Cookie;
        return jsonResponse({ code: 0, data: { window_limit_groups: [] } });
      },
      keychainReader: async () => {
        throw new Error("keychain must not be read when DOUBAO_COOKIE is set");
      },
      sqliteReader: {
        readJsonRowsAsync: async () => {
          throw new Error("cookie store must not be read when DOUBAO_COOKIE is set");
        },
      },
    });
    assert.equal(sawCookie, "sessionid=manual");
    assert.equal(result.cookie_source, "DOUBAO_COOKIE");
    assert.equal(result.plan_label, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoLimitsCache honors reset-based and unknown-reset TTLs", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-cache-"));
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    writeDoubaoLimitsCache(
      {
        configured: true,
        error: null,
        plan_label: null,
        primary_window: { used_percent: 10, reset_at: "2030-07-29T05:00:00.000Z", used_credits: 10, limit_credits: 100 },
        secondary_window: null,
        tertiary_window: null,
      },
      { home, nowMs },
    );
    assert.ok(readDoubaoLimitsCache({ home, nowMs }));

    // Dated window past its reset → dead even though the write is fresh.
    assert.equal(readDoubaoLimitsCache({ home, nowMs: Date.parse("2030-07-29T06:00:00.000Z") }), null);

    writeDoubaoLimitsCache(
      {
        configured: true,
        error: null,
        plan_label: null,
        primary_window: { used_percent: 10, reset_at: null, used_credits: 10, limit_credits: 100 },
        secondary_window: null,
        tertiary_window: null,
      },
      { home, nowMs },
    );
    assert.ok(readDoubaoLimitsCache({ home, nowMs: nowMs + 11 * 60 * 60 * 1000 }));
    assert.equal(readDoubaoLimitsCache({ home, nowMs: nowMs + 13 * 60 * 60 * 1000 }), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── Free-account pooled credits (#1155 §2/§4) ──────────────────────────────
// Fixtures are the verbatim field shapes captured live from Doubao 2.36.14 on
// 2026-12-12 (free account, 5 incentive grants) plus the 2026-11-22 shape from
// issue #1155 that carries the "<1" floor. Amounts arrive as thousands-separated
// strings, not numbers.
const LIVE_FREE_INCENTIVE_ROW = {
  used_amount: "0",
  total_amount: "1,300",
  used_percent: 0,
  less_than_one_percent: false,
  start_time: 0,
  end_time: 1797926456801,
  window_type: 3,
  item_type: 0,
};

const LIVE_FREE_GRANTS = [
  { display: { title: "活动赠送额度" }, total_amount: "200", used_amount: "0", total_used_percent: 0, total_less_than_one_percent: false, entitlement_id: 0, is_resettable: false },
  { display: { title: "活动赠送额度" }, total_amount: "200", used_amount: "0", total_used_percent: 0, total_less_than_one_percent: false, entitlement_id: 0, is_resettable: false },
  { display: { title: "每日签到赠送" }, total_amount: "200", used_amount: "0", total_used_percent: 0, total_less_than_one_percent: false, entitlement_id: 0, is_resettable: false },
  { display: { title: "每日签到赠送" }, total_amount: "200", used_amount: "0", total_used_percent: 0, total_less_than_one_percent: false, entitlement_id: 0, is_resettable: false },
  { display: { title: "活动赠送额度" }, total_amount: "500", used_amount: "0", total_used_percent: 0, total_less_than_one_percent: false, entitlement_id: 0, is_resettable: false },
];

function liveFreeSummary(overrides = {}) {
  return {
    current_subscription: { display: { product_name: "个人订阅", short_name: "免费体验" } },
    window_limit_section: {},
    incentive_quota_section: {
      entitlement_count: 5,
      usage_exhausted: false,
      window_limit_groups: [
        {
          feature_group: "doubao_activity_reward_quota",
          feature_group_name: "活动赠送额度",
          window_limits: [LIVE_FREE_INCENTIVE_ROW],
        },
      ],
    },
    quota_blance_usage: [{ category: 3, title: "赠送", total_amount: "1,300", used_amount: "0", used_percent: 0 }],
    quota_remaining_amount: "1,300",
    member_info: { hasActiveSubscription: false, usr_type: 1 },
    ...overrides,
  };
}

test("doubaoAmountOrNull reads thousands-separated strings and the <1 floor", () => {
  assert.equal(doubaoAmountOrNull("1,300"), 1300);
  assert.equal(doubaoAmountOrNull("2,200"), 2200);
  assert.equal(doubaoAmountOrNull("1300"), 1300);
  assert.equal(doubaoAmountOrNull("0"), 0);
  assert.equal(doubaoAmountOrNull("<1"), 1);
  assert.equal(doubaoAmountOrNull(" 1,300 "), 1300);
  assert.equal(doubaoAmountOrNull(1300), 1300);
  assert.equal(doubaoAmountOrNull(null), null);
  assert.equal(doubaoAmountOrNull(""), null);
  assert.equal(doubaoAmountOrNull("—"), null);
  // The falsification control: a bare Number() is what silently dropped these.
  assert.ok(Number.isNaN(Number("1,300")));
});

test("doubaoIncentiveRows walks group → window_limits[]", () => {
  assert.equal(doubaoIncentiveRows(liveFreeSummary()).length, 1);
  assert.deepEqual(doubaoIncentiveRows(liveFreeSummary())[0], LIVE_FREE_INCENTIVE_ROW);
  assert.deepEqual(doubaoIncentiveRows({}), []);
  assert.deepEqual(doubaoIncentiveRows({ incentive_quota_section: { window_limit_groups: [] } }), []);
  assert.deepEqual(doubaoIncentiveRows({ incentive_quota_section: { window_limit_groups: [null] } }), []);
  // A group carrying its amounts directly (no window_limits[]) is still pooled.
  assert.equal(doubaoIncentiveRows({ incentive_quota_section: { window_limit_groups: [{ used_amount: "5", total_amount: "10" }] } }).length, 1);
});

test("doubaoCreditsWindow pools the live free-account balance", () => {
  const window = doubaoCreditsWindow(liveFreeSummary());
  assert.ok(window);
  assert.equal(window.used_credits, 0);
  assert.equal(window.limit_credits, 1300);
  assert.equal(window.remaining_credits, 1300);
  assert.equal(window.used_percent, 0);
});

test("the pooled window satisfies Doubao's own Σ equalities (acceptance baseline)", () => {
  const summary = liveFreeSummary();
  const window = doubaoCreditsWindow(summary);
  const grantTotal = LIVE_FREE_GRANTS.reduce((sum, grant) => sum + doubaoAmountOrNull(grant.total_amount), 0);
  const grantUsed = LIVE_FREE_GRANTS.reduce((sum, grant) => sum + doubaoAmountOrNull(grant.used_amount), 0);
  const balanceTotal = summary.quota_blance_usage.reduce((sum, row) => sum + doubaoAmountOrNull(row.total_amount), 0);
  const remainingScalar = doubaoAmountOrNull(summary.quota_remaining_amount);
  assert.equal(grantTotal, 1300);
  assert.equal(grantUsed, 0);
  // Σ per-grant == Σ per-group aggregate == the scalar Doubao's page prints.
  assert.equal(window.limit_credits, grantTotal);
  assert.equal(window.limit_credits, balanceTotal);
  assert.equal(window.remaining_credits, remainingScalar);
  assert.equal(window.limit_credits - window.used_credits, window.remaining_credits);
});

test("credits_window never reads the truncated quota_balance_overview.top_items", () => {
  // top_items is a preview list (has_more: true, 3 of 5 rows = 600 of 1,300).
  // Pooling from it would understate the balance by 54% while looking plausible.
  const summary = liveFreeSummary({
    quota_balance_overview: {
      has_more: true,
      total_remaining_amount: "1,300",
      summaries: [{ category: 3, title: "赠送", remaining_amount: "1,300" }],
      top_items: [
        { display_name: "活动赠送额度", total_amount: "200", used_amount: "0" },
        { display_name: "活动赠送额度", total_amount: "200", used_amount: "0" },
        { display_name: "每日签到赠送", total_amount: "200", used_amount: "0" },
      ],
    },
  });
  const window = doubaoCreditsWindow(summary);
  assert.equal(window.limit_credits, 1300);
  assert.notEqual(window.limit_credits, 600);
});

test("pooled credits_window suppresses the reset that end_time would imply", () => {
  const window = doubaoCreditsWindow(liveFreeSummary());
  // Grant expiry is when the pool shrinks, not when it refills.
  assert.equal(window.reset_at, null);
  // Why the suppression is needed rather than plain reuse: the shared
  // paid-window parser reads end_time as a reset field, so pointing credits at
  // it would publish "resets 2026-12-22" for a pool that never refills.
  const naive = normalizeDoubaoWindowGroup(LIVE_FREE_INCENTIVE_ROW);
  assert.equal(naive.reset_at, "2026-12-22T08:00:56.801Z");
  assert.equal(naive.limit_credits, 1300);
});

test("pooled window sums every group and keeps the <1 floor non-zero", () => {
  const multi = liveFreeSummary({
    incentive_quota_section: {
      entitlement_count: 3,
      window_limit_groups: [
        { feature_group: "a", window_limits: [{ used_amount: "129", total_amount: "2,000" }] },
        { feature_group: "b", window_limits: [{ used_amount: "10", total_amount: "200" }] },
        { feature_group: "c", window_limits: [{ used_amount: "<1", total_amount: "2,200", less_than_one_percent: true }] },
      ],
    },
  });
  const window = doubaoCreditsWindow(multi);
  assert.equal(window.limit_credits, 4400);
  assert.equal(window.used_credits, 140);
  assert.equal(window.remaining_credits, 4260);

  const floored = doubaoCreditsWindow({
    incentive_quota_section: {
      window_limit_groups: [{ window_limits: [{ used_amount: "<1", total_amount: "2,200", less_than_one_percent: true }] }],
    },
  });
  assert.equal(floored.used_credits, 1);
  assert.equal(floored.remaining_credits, 2199);
  // 1/2,200 is 0.05%: without the floor rule the bar reads as untouched.
  assert.equal(floored.used_percent, 1);
});

test("an account with no grants pools to nothing at all", () => {
  assert.equal(doubaoCreditsWindow({ incentive_quota_section: { window_limit_groups: [] } }), null);
  assert.equal(doubaoCreditsWindow({ incentive_quota_section: null }), null);
  assert.equal(doubaoCreditsWindow({}), null);
  // A zero-sized or unbounded pool is not a quota row.
  assert.equal(doubaoCreditsWindow({ incentive_quota_section: { window_limit_groups: [{ window_limits: [{ used_amount: "0", total_amount: "0" }] }] } }), null);
  assert.equal(doubaoCreditsWindow({ incentive_quota_section: { window_limit_groups: [{ window_limits: [{ used_amount: "5" }] }] } }), null);
  const limits = normalizeDoubaoLimits({ summaryData: liveFreeSummary({ incentive_quota_section: { window_limit_groups: [] } }), usageData: {} });
  assert.equal(limits.credits_window, null);
  assert.equal(limits.plan_label, null);
});

test("normalizeDoubaoLimits exposes credits_window without implying a plan label", () => {
  const limits = normalizeDoubaoLimits({ summaryData: liveFreeSummary(), usageData: { window_limit_groups: [] } });
  assert.equal(limits.primary_window, null);
  assert.equal(limits.secondary_window, null);
  assert.equal(limits.tertiary_window, null);
  assert.equal(limits.credits_window.limit_credits, 1300);
  // Free accounts report product_name "个人订阅" while holding only grants;
  // surfacing that as a subscription label would claim a plan we cannot back up.
  assert.equal(limits.plan_label, null);

  const paid = normalizeDoubaoLimits({
    summaryData: liveFreeSummary(),
    usageData: { window_limit_groups: [{ window_type: "5h", used_percent: 20, used_amount: "20", total_amount: "100" }] },
  });
  assert.equal(paid.plan_label, "个人订阅");
  assert.equal(paid.primary_window.limit_credits, 100);
  assert.equal(paid.credits_window.limit_credits, 1300);
});

test("total_amount now yields a denominator on the shared paid path too", () => {
  // Before total_amount was recognised, a group shaped like Doubao's own kept
  // only its numerator and the panel had nothing to divide by.
  const window = normalizeDoubaoWindowGroup({ used_amount: "12", total_amount: "2,000", end_time: 0 });
  assert.equal(window.used_credits, 12);
  assert.equal(window.limit_credits, 2000);
  assert.ok(window.used_percent > 0.5 && window.used_percent < 0.7);
  // Percent-only groups stay percent-only — no invented denominator.
  const percentOnly = normalizeDoubaoWindowGroup({ used_percent: 5 });
  assert.equal(percentOnly.used_percent, 5);
  assert.equal(percentOnly.limit_credits, undefined);
});

test("a pool-only cache entry survives the write/read gate", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-pool-"));
  const nowMs = Date.parse("2030-07-29T00:00:00.000Z");
  try {
    const limits = normalizeDoubaoLimits({ summaryData: liveFreeSummary(), usageData: { window_limit_groups: [] } });
    writeDoubaoLimitsCache({ configured: true, error: null, ...limits }, { home, nowMs });
    const cached = readDoubaoLimitsCache({ home, nowMs });
    assert.ok(cached, "a free account's pooled balance must not be dropped by the window gate");
    assert.equal(cached.credits_window.limit_credits, 1300);
    assert.equal(cached.credits_window.reset_at, null);
    assert.equal(cached.plan_label, null);
    // No reset means the unknown-reset TTL governs it: 11h live, 13h dead.
    assert.ok(readDoubaoLimitsCache({ home, nowMs: nowMs + 11 * 60 * 60 * 1000 }));
    assert.equal(readDoubaoLimitsCache({ home, nowMs: nowMs + 13 * 60 * 60 * 1000 }), null);

    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-nopool-"));
    try {
      writeDoubaoLimitsCache({ configured: true, error: null, plan_label: null, primary_window: null, secondary_window: null, tertiary_window: null, credits_window: null }, { home: emptyHome, nowMs });
      assert.equal(readDoubaoLimitsCache({ home: emptyHome, nowMs }), null);
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

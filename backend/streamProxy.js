const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");

const fs = require("fs");
const path = require("path");
const https = require("https");
const express = require("express");
const cors = require("cors");
const securityEngine = require("./securityEngine");
const {
  getAuthToken,
  invalidateAuthToken,
  getJwtExpiryMs,
  getWatchUrl,
  invalidateWatchUrl,
  getSessionForTable,
  rotateTableSession,
  rotateTableAccount,
  getSportsWatchUrl,
  getLiveSportsEvents,
  GAME_MAP,
  PROVIDERS,
  UA,
  MOBILE_HEADERS,
  proxyFetch,
  directFetch,
  providerManager,
  redisClient,
  CONFIG,
  resolveWatchLinkTtl,
} = require("./streamCore");

const router = express.Router();

// High-speed persistent HTTP agent & chunk cache for zero-drop HLS proxying
const hlsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 35,
  timeout: 15000,
});
const tsCache = new Map();
const inFlightTs = new Map();

async function fetchFullTsSegment(targetUrl) {
  if (tsCache.has(targetUrl)) {
    return tsCache.get(targetUrl);
  }
  if (inFlightTs.has(targetUrl)) {
    return inFlightTs.get(targetUrl);
  }

  const task = (async () => {
    try {
      const headRes = await fetch(targetUrl, {
        method: "HEAD",
        headers: { "User-Agent": UA },
      });
      const totalLength = parseInt(
        headRes.headers.get("content-length") || "0",
        10,
      );

      if (!totalLength) {
        const r = await fetch(targetUrl, { headers: { "User-Agent": UA } });
        const buf = Buffer.from(await r.arrayBuffer());
        if (tsCache.size > 50) {
          const firstKey = tsCache.keys().next().value;
          tsCache.delete(firstKey);
        }
        tsCache.set(targetUrl, buf);
        return buf;
      }

      const CHUNK_SIZE = 64 * 1024;
      const numChunks = Math.ceil(totalLength / CHUNK_SIZE);
      const promises = [];

      for (let i = 0; i < numChunks; i++) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE - 1, totalLength - 1);
        promises.push(
          new Promise((resolve, reject) => {
            const u = new URL(targetUrl);
            const req = https.request(
              {
                hostname: u.hostname,
                port: 443,
                path: u.pathname + u.search,
                method: "GET",
                agent: hlsAgent,
                headers: {
                  "User-Agent": UA,
                  Range: `bytes=${start}-${end}`,
                  Connection: "keep-alive",
                },
              },
              (res) => {
                const bufs = [];
                res.on("data", (c) => bufs.push(c));
                res.on("end", () => resolve(Buffer.concat(bufs)));
              },
            );
            req.on("error", reject);
            req.end();
          }),
        );
      }

      const chunks = await Promise.all(promises);
      const full = Buffer.concat(chunks);

      if (tsCache.size > 50) {
        const firstKey = tsCache.keys().next().value;
        tsCache.delete(firstKey);
      }
      tsCache.set(targetUrl, full);
      return full;
    } finally {
      inFlightTs.delete(targetUrl);
    }
  })();

  inFlightTs.set(targetUrl, task);
  return task;
}

// Deterministic asset version so browsers across ALL domains cache player.js cleanly (0ms reload!)
let PLAYER_JS_VERSION = "v2";
try {
  const st = fs.statSync(path.join(__dirname, "player.js"));
  PLAYER_JS_VERSION = String(Math.floor(st.mtimeMs || Date.now()));
} catch (_) {}

// Memory cache for modified player HTML (TTL 1 Hour in RAM, 2 Hours in Redis) to ensure 100% instant responses
const CASINO_CACHE_TTL = 3600 * 1000;
const playerCache = new Map();
const inFlightPlayers = new Map();
const inFlightPings = new Map();
const pingCache = new Map();
const tableTokenCache = new Map(); // eventId -> { token, wsUrl, streamId, expiresAt, ttlMs }
const _assetCache = new Map(); // asset -> { buffer, contentType, expiresAt }
const _evictCooldown = new Map(); // eventId -> untilTimestamp
const _pingRefreshCooldown = new Map(); // eventId -> untilTimestamp

// Redis Pub/Sub Tree Sync ("Ped ki Daal -> Patte"):
// Hydrates every worker/edge node's local RAM in <1ms whenever any table HTML or token updates.
let _casinoPubSubBound = false;
function bindCasinoTreePubSub() {
  if (_casinoPubSubBound) return;
  _casinoPubSubBound = true;
  try {
    redisClient.subscribe("casino:table_update", (msg) => {
      if (!msg || !msg.eventId) return;
      const eid = String(msg.eventId);
      if (msg.html && typeof msg.html === "string" && msg.html.includes("cfg")) {
        playerCache.set(`casino_${eid}`, {
          html: msg.html,
          expiresAt: Date.now() + CASINO_CACHE_TTL,
          timestamp: Date.now(),
        });
      }
      if (msg.tokenPayload && msg.tokenPayload.token) {
        tableTokenCache.set(eid, msg.tokenPayload);
      }
    });
    redisClient.subscribe("casino:evict", (msg) => {
      const eid = String(typeof msg === "string" ? msg : msg?.eventId || "").trim();
      if (!eid) return;
      playerCache.delete(`casino_${eid}`);
      tableTokenCache.delete(eid);
      inFlightPlayers.delete(eid);
    });
  } catch (err) {
    console.warn("[Casino Tree Pub/Sub] Notice:", err.message);
  }
}
bindCasinoTreePubSub();

// Active Table Tracker: Tracks real viewer touch events per table to avoid blind batch warming
const _activeTableTouches = new Map(); // eventId -> lastTouchTimestamp

function recordTableTouch(eventId) {
  if (!eventId) return;
  const now = Date.now();
  _activeTableTouches.set(eventId, now);
  // Persist touch in Redis (30-min TTL) to coordinate across all PM2 workers
  redisClient.set(`active_table:${eventId}`, now, 1800).catch(() => {});
}

async function isTableActive(eventId, maxAgeMs = 10 * 60 * 1000) {
  if (!eventId) return false;
  const localTouch = _activeTableTouches.get(eventId);
  if (localTouch && Date.now() - localTouch < maxAgeMs) {
    return true;
  }
  const redisTouch = await redisClient.get(`active_table:${eventId}`).catch(() => null);
  if (redisTouch && Date.now() - Number(redisTouch) < maxAgeMs) {
    _activeTableTouches.set(eventId, Number(redisTouch));
    return true;
  }
  return false;
}

// Calculate accurate token expiry from JWT payload to prevent premature expiry
function resolveTokenExpiry(token, fallbackMs = 60000) {
  try {
    if (token && typeof token === "string" && token.includes(".")) {
      const parts = token.split(".");
      if (parts.length === 3) {
        const payload = JSON.parse(
          Buffer.from(parts[1], "base64").toString("utf8"),
        );
        if (payload && payload.exp && typeof payload.exp === "number") {
          return payload.exp * 1000;
        }
      }
    }
  } catch (_) {}
  return Date.now() + fallbackMs;
}

// Strict validity check: Token must be non-empty and unexpired
function isTokenValid(tokenObj) {
  if (!tokenObj || !tokenObj.token) return false;
  let expiresAt = Number(tokenObj.expiresAt) || 0;
  if (!expiresAt && typeof tokenObj.token === "string") {
    expiresAt = resolveTokenExpiry(tokenObj.token);
  }
  return Date.now() < (expiresAt - 4000);
}

// Helper: Return proxied WebSocket URL so browsers never get blocked by upstream Origin 403 checks
const fallbackWsUrl = `/api/stream/ws?target=${encodeURIComponent("wss://livecdnplatin.com/UNIVERSE-GE/websocket")}`;
function getProxiedWsUrl(originalWsUrl, defaultHost = "livecdnplatin.com") {
  if (!originalWsUrl) return fallbackWsUrl;
  let clean = String(originalWsUrl).trim();
  if (clean.startsWith("/api/stream/ws")) return clean;
  if (
    clean === "edge" ||
    clean.startsWith("edge/") ||
    clean.startsWith("/edge/")
  ) {
    clean = `wss://${defaultHost}/UNIVERSE-GE/websocket`;
  } else if (clean.startsWith("//")) {
    clean = `wss:${clean}`;
  } else if (clean.startsWith("/")) {
    clean = `wss://${defaultHost}${clean}`;
  } else if (!clean.startsWith("ws://") && !clean.startsWith("wss://")) {
    clean = `wss://${defaultHost}/${clean}`;
  }
  return `/api/stream/ws?target=${encodeURIComponent(clean)}`;
}

// Dynamically inject live valid token and proxied wsUrl into player HTML
function injectLiveTokenIntoHtml(html, eventId) {
  let tokenObj = tableTokenCache.get(eventId);
  const valid = isTokenValid(tokenObj);

  return html.replace(
    /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
    (match, p1) => {
      try {
        const cfg = JSON.parse(p1);
        cfg.token = valid ? tokenObj.token : "";
        cfg.wsUrl = valid ? getProxiedWsUrl(tokenObj.wsUrl) : fallbackWsUrl;
        return `<script type="application/json" id="cfg">${JSON.stringify(cfg)}</script>`;
      } catch (_) {
        return match;
      }
    },
  );
}

// Safe 2-Step Platin Handshake (Matches real browser behavior: never mixes init:true + token:true to avoid 403/viewer_ip_blocked)
async function performTwoStepPing({ targetUrl, watchUrl, providerOrigin, session, sid, eventId = "" }) {
  if (!targetUrl) return null;
  const origin = new URL(targetUrl).origin;
  const effectiveSession = session || (eventId ? getSessionForTable(eventId) : null);
  const proxyUrl =
    process.env.UPSTREAM_PROXY_URL ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY;
  const doPost = async (bodyObj, stepLabel) => {
    const body = JSON.stringify(bodyObj);
    const headers = {
      "Content-Type": "application/json",
      Origin: origin,
      Referer: watchUrl || providerOrigin,
      "User-Agent": UA,
      ...MOBILE_HEADERS,
      Accept: "*/*",
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
    };
    const res = (effectiveSession || proxyUrl)
      ? await proxyFetch(targetUrl, { method: "POST", session: effectiveSession, headers, body, timeout: 6000 }).catch((e) => {
          console.warn(`[Platin Ping] [${eventId || "?"}] ${stepLabel} proxy error (slot #${effectiveSession || "default"}): ${e.message}`);
          return null;
        })
      : await directFetch(targetUrl, { method: "POST", headers, body, timeout: 4000 }).catch(() => null);
    if (!res) return null;
    const rawText = await res.text().catch(() => "");
    if (!res.ok) {
      console.warn(`[Platin Ping] [${eventId || "?"}] ${stepLabel} HTTP ${res.status} (slot #${effectiveSession || "default"}): ${rawText.slice(0, 160)}`);
      return null;
    }
    try {
      return JSON.parse(rawText);
    } catch (_) {
      console.warn(`[Platin Ping] [${eventId || "?"}] ${stepLabel} non-JSON response: ${rawText.slice(0, 120)}`);
      return null;
    }
  };

  // Step 1: init handshake
  let pingData = await doPost({
    sid,
    mode: "connecting",
    init: true,
    page: providerOrigin,
    tz: "Asia/Kolkata",
    tzo: 330,
  }, "STEP1");
  if (!pingData || pingData.stop || pingData.maintenance) {
    if (pingData && (pingData.stop || pingData.maintenance)) {
      console.warn(`[Platin Ping] [${eventId || "?"}] STEP1 stopped/maintenance (slot #${effectiveSession || "default"}):`, JSON.stringify({ stop: pingData.stop, state: pingData.state, maintenance: pingData.maintenance, error: pingData.token_error || pingData.error || null }));
    }
    return pingData;
  }

  // Step 2: request token cleanly if Step 1 did not already include it
  if (!pingData.token) {
    const step2 = await doPost({
      sid,
      mode: "connecting",
      init: false,
      token: true,
      page: providerOrigin,
      tz: "Asia/Kolkata",
      tzo: 330,
    }, "STEP2");
    if (step2 && step2.token) {
      pingData = { ...pingData, ...step2 };
    } else if (step2) {
      console.warn(`[Platin Ping] [${eventId || "?"}] STEP2 missing token (slot #${effectiveSession || "default"}):`, JSON.stringify({ stop: step2.stop, state: step2.state, maintenance: step2.maintenance, token_error: step2.token_error || step2.error || null }));
      pingData = { ...pingData, ...step2 };
    }
  }
  return pingData;
}

// Lightweight Token-Only Renewal: Renews play token via /ping WITHOUT re-fetching WatchLink or HTML
async function renewTableTokenOnly(eventId) {
  const lockKey = `token_renew:${eventId}`;
  const acquired = await redisClient.acquireLock(lockKey, 15).catch(() => true);
  if (!acquired) return false;

  try {
    const watchData = await redisClient.get(`watchlink:${eventId}`).catch(() => null);
    let html = playerCache.get(`casino_${eventId}`)?.html || (await redisClient.get(`html:${eventId}`).catch(() => null));
    if (!watchData || !watchData.url || !html || typeof html !== "string" || !html.includes("cfg")) {
      return warmCasinoTable(eventId, false);
    }

    const cfgMatch = html.match(/<script type="application\/json" id="cfg">([^<]+)<\/script>/);
    if (!cfgMatch) return warmCasinoTable(eventId, false);

    const cfg = JSON.parse(cfgMatch[1]);
    const targetUrl = cfg.pingUrl && cfg.pingUrl.includes("target=")
      ? decodeURIComponent(new URL(cfg.pingUrl, "http://localhost").searchParams.get("target") || "")
      : cfg.pingUrl;
    if (!targetUrl) return false;

    const providerOrigin = watchData.origin
      ? watchData.origin.endsWith("/") ? watchData.origin : `${watchData.origin}/`
      : "https://nice444.com/";

    const pingData = await performTwoStepPing({
      targetUrl,
      watchUrl: watchData.url,
      providerOrigin,
      session: watchData.session || getSessionForTable(eventId),
      sid: cfg.sid,
      eventId,
    });

    if (!pingData || pingData.stop || !pingData.token || !pingData.wsUrl) {
      console.warn(`[Token Sentinel] Ping invalid/stopped for ${eventId}, refreshing full table cleanly...`);
      return warmCasinoTable(eventId, true);
    }

    const proxiedWs = getProxiedWsUrl(pingData.wsUrl);
    const expMs = resolveTokenExpiry(pingData.token);
    const tokenTtlSec = Math.max(30, Math.floor((expMs - Date.now()) / 1000));
    const tokenPayload = {
      token: pingData.token,
      wsUrl: proxiedWs,
      streamId: pingData.streamId || (GAME_MAP[eventId] && GAME_MAP[eventId].streamId) || "GAME10",
      expiresAt: expMs,
      ttlMs: tokenTtlSec * 1000,
    };

    tableTokenCache.set(eventId, tokenPayload);
    await redisClient.set(`table_token:${eventId}`, tokenPayload, tokenTtlSec).catch(() => {});
    pingCache.set(targetUrl, { data: { ...pingData, wsUrl: proxiedWs }, timestamp: Date.now() });

    cfg.token = pingData.token;
    cfg.wsUrl = proxiedWs;
    html = html.replace(
      /<script type="application\/json" id="cfg">[^<]+<\/script>/,
      `<script type="application/json" id="cfg">${JSON.stringify(cfg)}</script>`,
    );
    playerCache.set(`casino_${eventId}`, {
      html,
      expiresAt: Date.now() + CASINO_CACHE_TTL,
      timestamp: Date.now(),
    });
    await redisClient.set(`html:${eventId}`, html, 1800).catch(() => {});
    redisClient.publish("casino:table_update", { eventId, html, tokenPayload }).catch(() => {});
    return true;
  } catch (err) {
    console.warn(`[Token Sentinel] Renewal warning for ${eventId}:`, err.message);
    return false;
  } finally {
    await redisClient.releaseLock(lockKey).catch(() => {});
  }
}

// Helper: Pre-warm or force-fetch a single casino table in memory/Redis with distributed lock
async function warmCasinoTable(eventId, forceFresh = false) {
  // Coordinate across PM2 cluster: only 1 worker warms this table at a time
  const lockKey = `warmer:${eventId}`;
  const acquired = await redisClient.acquireLock(lockKey, 30);
  if (!acquired) {
    return false;
  }

  try {
    // 1. FAST PATH: Check if we already have valid WatchLink, valid HTML, and an ACTIVE token (0 proxy calls!)
    if (!forceFresh) {
      const watchCached = await redisClient.get(`watchlink:${eventId}`).catch(() => null);
      const isWatchHealthy = watchCached && watchCached.url && Date.now() < (Number(watchCached.expiresAt || 0) - 45000);
      let existingHtml = playerCache.get(`casino_${eventId}`)?.html || (await redisClient.get(`html:${eventId}`).catch(() => null));
      if (
        isWatchHealthy &&
        existingHtml &&
        typeof existingHtml === "string" &&
        existingHtml.includes("cfg") &&
        !existingHtml.includes("Access blocked")
      ) {
        let existingToken =
          tableTokenCache.get(eventId) ||
          (await redisClient.get(`table_token:${eventId}`).catch(() => null));
        if (isTokenValid(existingToken)) {
          tableTokenCache.set(eventId, existingToken);
          playerCache.set(`casino_${eventId}`, {
            html: existingHtml,
            expiresAt: Date.now() + CASINO_CACHE_TTL,
            timestamp: Date.now(),
          });
          return true;
        }
        // WatchLink & HTML are healthy, only token expired -> run fast token-only renewal!
        return await renewTableTokenOnly(eventId);
      }
    }

    // 2. FRESH TICKET FETCH: On user demand or when WatchLink actually expired
    const watchData = await getWatchUrl(eventId, { forceFresh });
    const watchUrl = typeof watchData === "string" ? watchData : watchData.url;
    const providerOrigin = watchData.origin
      ? watchData.origin.endsWith("/")
        ? watchData.origin
        : `${watchData.origin}/`
      : "https://nice444.com/";
    const session = watchData.session || getSessionForTable(eventId);

    const proxyUrl =
      process.env.UPSTREAM_PROXY_URL ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY;

    // Fetch player HTML matching the exact session/IP that acquired the ticket
    let pageRes = null;
    if (proxyUrl || session) {
      pageRes = await proxyFetch(watchUrl, {
        session: session,
        headers: {
          "User-Agent": UA,
          Referer: providerOrigin,
          ...MOBILE_HEADERS,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
          "Upgrade-Insecure-Requests": "1",
        },
        timeout: 8000,
      }).catch(() => null);
    } else {
      pageRes = await directFetch(watchUrl, {
        headers: {
          "User-Agent": UA,
          Referer: providerOrigin,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        timeout: 4000,
      }).catch(() => null);
    }

    if (pageRes && pageRes.ok) {
      let html = await pageRes.text();

      // Strict validation: Don't cache blocked or unauthorized player HTML
      if (
        html.includes("Access blocked") ||
        html.includes("copied player") ||
        html.includes("Stream unavailable")
      ) {
        console.warn(
          `[Stream Warmer] Upstream rejected WatchLink ticket for ${eventId}. Rotating session & account...`,
        );
        await invalidateWatchUrl(eventId);
        rotateTableSession(eventId, "Warmer ticket rejected");
        rotateTableAccount(eventId);
        return false;
      }

      if (html.includes("cfg")) {
        html = transformPlayerHtml(
          html,
          watchUrl,
          false,
          eventId,
          providerOrigin,
          session,
        );
      } else {
        html = buildNativePlayerHtml(eventId, watchUrl, providerOrigin, session);
      }
      playerCache.set(`casino_${eventId}`, {
        html,
        expiresAt: Date.now() + CASINO_CACHE_TTL,
        timestamp: Date.now(),
      });
      await redisClient.set(`html:${eventId}`, html, 1800).catch(() => {});
      console.log(
        `[Stream Warmer] Pre-warmed & cached table ${eventId} in memory/Redis (TTL: 30m)`,
      );

      // Safe 2-step pre-warm ping handshake to acquire and cache valid JWT token
      let syncedTokenPayload = null;
      const cfgMatch = html.match(
        /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
      );
      if (cfgMatch) {
        try {
          const cfg = JSON.parse(cfgMatch[1]);
          const targetUrl = cfg.pingUrl.includes("target=")
            ? decodeURIComponent(
                new URL(cfg.pingUrl, "http://localhost").searchParams.get(
                  "target",
                ),
              )
            : cfg.pingUrl;
          if (targetUrl) {
            const pingData = await performTwoStepPing({
              targetUrl,
              watchUrl,
              providerOrigin,
              session,
              sid: cfg.sid,
              eventId,
            });
            if (pingData && pingData.token && pingData.wsUrl) {
              const proxiedWs = getProxiedWsUrl(pingData.wsUrl);
              const expMs = resolveTokenExpiry(pingData.token);
              const tokenTtlSec = Math.max(30, Math.floor((expMs - Date.now()) / 1000));
              syncedTokenPayload = {
                token: pingData.token,
                wsUrl: proxiedWs,
                streamId:
                  pingData.streamId ||
                  (GAME_MAP[eventId] && GAME_MAP[eventId].streamId) ||
                  "GAME10",
                expiresAt: expMs,
                ttlMs: tokenTtlSec * 1000,
              };
              tableTokenCache.set(eventId, syncedTokenPayload);
              await redisClient
                .set(`table_token:${eventId}`, syncedTokenPayload, tokenTtlSec)
                .catch(() => {});
              pingCache.set(targetUrl, {
                data: { ...pingData, wsUrl: proxiedWs },
                timestamp: Date.now(),
              });

              cfg.token = pingData.token;
              cfg.wsUrl = proxiedWs;
              html = html.replace(
                /<script type="application\/json" id="cfg">[^<]+<\/script>/,
                `<script type="application/json" id="cfg">${JSON.stringify(cfg)}</script>`,
              );
              playerCache.set(`casino_${eventId}`, {
                html,
                expiresAt: Date.now() + CASINO_CACHE_TTL,
                timestamp: Date.now(),
              });
              await redisClient
                .set(`html:${eventId}`, html, 1800)
                .catch(() => {});

              console.log(
                `[Stream Warmer] Pre-warmed valid token & handshake for table ${eventId} (${syncedTokenPayload.streamId}) in RAM & Redis (Valid for ${tokenTtlSec}s)`,
              );
            }
          }
        } catch (pingErr) {
          console.warn(`[Stream Warmer] Ping pre-warm error for ${eventId}:`, pingErr.message);
        }
      }

      // Broadcast warmed state across entire Pub/Sub cluster tree in <1ms
      redisClient
        .publish("casino:table_update", {
          eventId,
          html,
          tokenPayload: syncedTokenPayload,
        })
        .catch(() => {});

      return Boolean(syncedTokenPayload);
    }
  } catch (err) {
    console.warn(`[Stream Warmer] Notice for table ${eventId}:`, err.message);
    return false;
  } finally {
    await redisClient.releaseLock(lockKey).catch(() => {});
  }
  return false;
}

let _isWarming = false;
async function warmAllCasinoTables() {
  if (_isWarming) return;
  _isWarming = true;
  try {
    const tableIds = Object.keys(GAME_MAP);
    console.log(
      `[Stream Warmer] Fast parallel pre-warming for all ${tableIds.length} tables...`,
    );
    // Warm in parallel batches of 4 (1 table per provider)
    const batchSize = 4;
    for (let i = 0; i < tableIds.length; i += batchSize) {
      const batch = tableIds.slice(i, i + batchSize);
      await Promise.allSettled(batch.map((id) => warmCasinoTable(id)));
      if (i + batchSize < tableIds.length) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    console.log(
      `[Stream Warmer] All ${tableIds.length} tables pre-warmed & ready in memory/Redis.`,
    );
  } finally {
    _isWarming = false;
  }
}

// 80-Year Systems Architecture: Proactive Token Sentinel & Demand-Driven Warmer Daemon
// 1. Proactive Token Sentinel (Every 20s): Checks active tables and auto-renews tokens BEFORE they expire
// 2. Continuous Warmer Cycle (Every 4 min): Keeps active table HTML & stream links primed in Redis
// 3. Sequential leaky-bucket spacing (3.5s ± 400ms jitter) prevents provider rate-limits
let _warmerCronRunning = false;
async function runContinuousWarmerCycle() {
  if (_warmerCronRunning) return;
  _warmerCronRunning = true;
  const lockKey = "cron:table_warmer_daemon";
  // Distributed cluster lock for 240s
  const acquired = await redisClient.acquireLock(lockKey, 240);
  if (!acquired) {
    _warmerCronRunning = false;
    return;
  }

  try {
    const tableIds = Object.keys(GAME_MAP);
    const activeTables = [];
    for (const id of tableIds) {
      if (await isTableActive(id)) {
        activeTables.push(id);
      }
    }
    if (!activeTables.includes("99.0010")) {
      activeTables.unshift("99.0010");
    }

    console.log(
      `[Demand Warmer] Refreshing ${activeTables.length} active tables: [${activeTables.join(", ")}]`,
    );

    for (let i = 0; i < activeTables.length; i++) {
      const id = activeTables[i];
      await warmCasinoTable(id);

      if (i < activeTables.length - 1) {
        // Leaky-bucket delay: 3500ms ± 400ms random jitter (3100ms - 3900ms)
        const jitter = Math.floor(Math.random() * 800) - 400;
        const delayMs = 3500 + jitter;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    console.log(
      `[Demand Warmer] Cycle completed: ${activeTables.length} active tables maintained with zero upstream spikes.`,
    );
  } catch (err) {
    console.warn("[Demand Warmer] Warning during cycle:", err.message);
  } finally {
    _warmerCronRunning = false;
    await redisClient.releaseLock(lockKey).catch(() => {});
  }
}

// Pure On-Demand Architecture: Background warmer crons disabled to preserve 100% of proxy bandwidth.
// Tables are cached in Redis for 15-30 minutes upon user request and served in 0ms without background hammering.
// (Crons removed to eliminate proxy quota drain and prevent provider rate-limits)

// Health Check & Monitoring API (Real-Time Provider Observability)
router.get("/health", async (req, res) => {
  const redisStatus = redisClient.getStatus();
  const providerSummary = providerManager.getHealthSummary();
  res.json({
    status: "healthy",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    redis: redisStatus,
    config: {
      concurrency: CONFIG.concurrency,
      minIntervalMs: CONFIG.minIntervalMs,
      maxRetries: CONFIG.maxRetries,
      cooldownMs: CONFIG.cooldownMs,
      watchlinkTtlSec: CONFIG.watchlinkTtlSec,
    },
    providers: providerSummary,
  });
});

// Diagnostic API to verify phone proxy connectivity from VPS
router.get("/test-proxy", async (req, res) => {
  const proxyUrl =
    process.env.UPSTREAM_PROXY_URL ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    "";

  const result = {
    configured: Boolean(proxyUrl),
    proxyUrl: proxyUrl ? proxyUrl.replace(/:\/\/.*@/, "://***:***@") : "NONE",
    reachable: false,
    latencyMs: 0,
    geo: null,
    error: null,
  };

  if (!proxyUrl) {
    return res.json({
      ...result,
      message: "No UPSTREAM_PROXY_URL configured in environment.",
    });
  }

  const start = Date.now();
  try {
    const geoRes = await proxyFetch("https://ipinfo.io/json", { timeout: 6000 });
    result.latencyMs = Date.now() - start;
    if (geoRes && geoRes.ok) {
      result.reachable = true;
      result.geo = await geoRes.json();
    } else {
      result.error = `HTTP ${geoRes?.status}: ${geoRes?.statusText}`;
    }
  } catch (err) {
    result.latencyMs = Date.now() - start;
    result.error = err.message;
  }

  res.json(result);
});

router.get("/metrics", async (req, res) => {
  res.json({
    success: true,
    timestamp: new Date().toISOString(),
    providers: providerManager.getHealthSummary(),
  });
});

// 1. Get all supported Casino tables
router.get("/tables", (req, res) => {
  const list = Object.entries(GAME_MAP).map(([id, meta]) => ({
    id,
    name: meta.name,
    streamId: meta.streamId,
    category: meta.category,
    playerUrl: `/api/stream/player/${id}`,
  }));
  res.json({ success: true, count: list.length, tables: list });
});

// 2. Dummy flag and telemetry sinks (Neutralizes anti-devtools & session killer calls)
router.all("/dummy-flag", (req, res) => res.status(200).json({ ok: true }));
router.all("/dummy-bye", (req, res) => res.status(200).json({ ok: true }));

// 3. Get all active Sports Events (Cricket, Soccer, Tennis)
router.get("/sports/events", async (req, res) => {
  try {
    const events = await getLiveSportsEvents();
    res.json({ success: true, count: events.length, events });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message, events: [] });
  }
});

// Build complete, self-healing native Universe Studio player HTML
function buildNativePlayerHtml(
  eventId,
  watchUrl = "",
  referer = "",
  session = "",
  tokenObj = null,
) {
  const streamId =
    (GAME_MAP[eventId] && GAME_MAP[eventId].streamId) || "GAME10";
  const targetPingUrl = watchUrl
    ? watchUrl.endsWith("/")
      ? `${watchUrl}ping`
      : `${watchUrl}/ping`
    : "https://live.livecdnplatin.com/ping";
  const proxiedPingUrl = `/api/stream/proxy-ping?target=${encodeURIComponent(targetPingUrl)}&watchUrl=${encodeURIComponent(watchUrl || "")}&eventId=${encodeURIComponent(eventId)}&origin=${encodeURIComponent(referer || "")}&session=${encodeURIComponent(session || "")}`;

  const token = isTokenValid(tokenObj) ? tokenObj.token : "";
  const wsUrl =
    isTokenValid(tokenObj) && tokenObj.wsUrl
      ? getProxiedWsUrl(tokenObj.wsUrl)
      : fallbackWsUrl;

  const cfgPayload = {
    sid: `${eventId}_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
    streamId: streamId,
    pingUrl: proxiedPingUrl,
    flagUrl: "/api/stream/dummy-flag",
    byeUrl: "/api/stream/dummy-bye",
    devtoolsGuard: false,
    devtoolsRedirect: "",
    blockedUrl: "",
    home: "",
    token: token,
    wsUrl: wsUrl,
    webrtcTimeout: 25,
    freezeSeconds: 120,
    oneTimeToken: false,
    pingEvery: 10,
    frameAllow: {
      enforce: false,
      outer: { apps: false, hosts: [], sites: [] },
      parent: { apps: false, hosts: [], sites: [] },
    },
  };

  const allowedOriginsJson = JSON.stringify(
    securityEngine.getAllowedDomainsList(),
  );

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
  <title>Live Casino</title>
  <style>
    html,body{height:100%;margin:0;padding:0;background:#000;overflow:hidden;font-family:sans-serif;-webkit-user-select:none;user-select:none;}
    #videoContainer{position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;}
    video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000;}
    #loading{position:fixed;top:50%;left:50%;width:64px;height:64px;margin:-32px 0 0 -32px;z-index:10;}
    #loading img{width:64px;height:64px;}
    #loading.fade-out{opacity:0;transition:opacity 0.8s ease;pointer-events:none;}
    #qualityLoader{position:absolute;bottom:20px;left:50%;transform:translateX(-50%);color:#94a3b8;font-size:12px;background:rgba(0,0,0,0.6);padding:4px 12px;border-radius:12px;display:none;z-index:20;}
    #status{display:none;}
    #hint{position:absolute;top:20px;right:20px;color:#fff;font-size:12px;opacity:0;transition:opacity 0.3s;z-index:20;}
    #hint.on{opacity:1;}
    #maint{position:absolute;inset:0;background:#0b0e14;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;z-index:30;}
    #maint[hidden]{display:none!important;}
  </style>
</head>
<body>
  <div id="videoContainer">
    <video id="videoPlayer" playsinline autoplay muted></video>
    <div id="loading"><img src="/api/stream/player-assets/loader.gif" alt=""></div>
    <div id="qualityLoader"></div>
    <div id="status"></div>
    <div id="hint"></div>
    <div id="maint" hidden>
      <div id="maintIcon" style="font-size:40px;margin-bottom:12px;">🎲</div>
      <div id="maintTitle" style="font-size:18px;font-weight:700;margin-bottom:6px;">Table maintenance</div>
      <div id="maintText" style="font-size:14px;color:#94a3b8;margin-bottom:6px;"></div>
      <div id="maintEta" style="font-size:12px;color:#64748b;"></div>
    </div>
  </div>
  <script type="application/json" id="cfg">${JSON.stringify(cfgPayload)}</script>
  <script src="/api/stream/player-assets/player.js?v=${PLAYER_JS_VERSION}"></script>
  <script>
    (function() {
      var allowed = ${allowedOriginsJson};
      try {
        if (window.location.ancestorOrigins && window.location.ancestorOrigins.length > 0) {
          for (var i = 0; i < window.location.ancestorOrigins.length; i++) {
            var aOrigin = window.location.ancestorOrigins[i];
            var aHost = new URL(aOrigin).hostname.toLowerCase();
            var ok = false;
            for (var j = 0; j < allowed.length; j++) {
              var d = allowed[j].toLowerCase();
              if (aHost === d || aHost.endsWith('.' + d)) { ok = true; break; }
            }
            if (!ok) {
              document.documentElement.innerHTML = '<div style="background:#090d16;color:#ef4444;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:sans-serif;font-weight:700;font-size:16px;text-align:center;padding:20px;"><div>UNAUTHORIZED EMBED DETECTED</div><div style="font-size:12px;color:#94a3b8;margin-top:8px;">Domain ' + aHost + ' is not authorized by stream administrator.</div></div>';
              if (window.stop) window.stop();
              throw new Error('Framing blocked by anti-theft guard: ' + aHost);
            }
          }
        }
      } catch(e) {}
      if (navigator.sendBeacon) navigator.sendBeacon = function() { return true; };
      window.location.replace = function() { return false; };
      var _origAddEvent = window.addEventListener;
      window.addEventListener = function(type, listener, options) {
        if (type === 'unload') return _origAddEvent.call(this, 'pagehide', listener, options);
        return _origAddEvent.call(this, type, listener, options);
      };
      try {
        Object.defineProperty(window.location, 'ancestorOrigins', {
          get: function() { return ['https://shan444.com', 'https://casino.shan444.com', 'https://casino.nice444.com', 'https://nice444.com', 'https://cbtfexchange.com', 'https://startexch99.com']; },
          configurable: true
        });
      } catch(e) {}
    })();
  </script>
</body>
</html>`;
}

// Helper: Transform upstream player HTML with full bypass patches & watermark removal
function transformPlayerHtml(
  html,
  watchUrl,
  isSports = false,
  eventId = "",
  providerOrigin = "",
  session = "",
) {
  // 1. Completely remove watermark elements and foreign domain strings
  html = html.replace(/<div id="wm">[\s\S]*?<\/div>/gi, "");
  html = html.replace(
    /#wm\{[^}]*\}/gi,
    "#wm{display:none!important;opacity:0!important;visibility:hidden!important;pointer-events:none!important;height:0!important;width:0!important;}",
  );
  html = html.replace(/www\.shan444\.com/gi, "");
  html = html.replace(/shan444\.com/gi, "");
  html = html.replace(/www\.nice444\.com/gi, "");
  html = html.replace(/nice444\.com/gi, "");
  html = html.replace(/startexch99\.com/gi, "");
  html = html.replace(/asstarplay\.com/gi, "");
  html = html.replace(/cbtfexchange\.com/gi, "");

  // Universal style injection to ensure watermark, block images and foreign domains are 100% hidden
  const cleanWatermarkStyle = `
    <style>
      #wm, [id="wm"], .watermark, #watermark, #blockImg, [id="blockImg"] {
        display: none !important;
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
        height: 0 !important;
        width: 0 !important;
      }
    </style>
  `;

  html = html.replace(
    "</head>",
    `${cleanWatermarkStyle}\n</head>`,
  );

  // 2. Extract and modify the embedded JSON config
  const cfgMatch = html.match(
    /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
  );
  if (cfgMatch) {
    try {
      const originalCfg = JSON.parse(cfgMatch[1]);

      // Resolve ping URL (whether absolute or relative)
      const fullPingUrl = originalCfg.pingUrl.startsWith("http")
        ? originalCfg.pingUrl
        : new URL(originalCfg.pingUrl, watchUrl).href;

      // Construct proxied ping URL that routes through our backend with eventId, provider origin and matching proxy session context
      const proxiedPingUrl = `/api/stream/proxy-ping?target=${encodeURIComponent(fullPingUrl)}&watchUrl=${encodeURIComponent(watchUrl)}&eventId=${encodeURIComponent(eventId)}&origin=${encodeURIComponent(providerOrigin)}&session=${encodeURIComponent(session || "")}`;

      const modifiedCfg = {
        ...originalCfg,
        streamId:
          originalCfg.streamId ||
          (eventId && GAME_MAP[eventId]
            ? GAME_MAP[eventId].streamId
            : "GAME10"),
        pingUrl: proxiedPingUrl,
        flagUrl: "/api/stream/dummy-flag",
        byeUrl: "/api/stream/dummy-bye",
        devtoolsGuard: false,
        devtoolsRedirect: "",
        blockedUrl: "",
        home: "", // Neutralize home domain validation
        webrtcTimeout: 30,
        freezeSeconds: 120, // 2 minutes instead of 5s - eliminates false freeze reloads & stutter
        oneTimeToken: false, // Ensure player retains valid token and never drops to loader
        frameAllow: {
          enforce: false,
          outer: { apps: false, hosts: [], sites: [] },
          parent: { apps: false, hosts: [], sites: [] },
        },
      };

      html = html.replace(
        /<script type="application\/json" id="cfg">[^<]+<\/script>/,
        `<script type="application/json" id="cfg">${JSON.stringify(modifiedCfg)}</script>`,
      );
    } catch (e) {
      console.error("[Transform] Error modifying cfg JSON:", e);
    }
  }

  // 3. Rewrite static asset paths with deterministic version (cached across ALL domains!)
  if (isSports) {
    html = html.replace(
      /src=["'](?:https?:\/\/[^/]+)?\/player\/player\.js[^"']*["']/g,
      `src="/api/stream/player-assets/sports-player.js?v=${PLAYER_JS_VERSION}"`,
    );
  } else {
    html = html.replace(
      /href=["']\/player\/loader\.gif[^"']*["']/g,
      'href="/api/stream/player-assets/loader.gif"',
    );
    html = html.replace(
      /src=["'](?:https?:\/\/[^/]+)?\/player\/player\.js[^"']*["']/g,
      `src="/api/stream/player-assets/player.js?v=${PLAYER_JS_VERSION}"`,
    );
    html = html.replace(
      /background:\s*url\(['"]?\/player\/loader\.gif[^'"]*['"]?\)/g,
      'background:url("/api/stream/player-assets/loader.gif")',
    );
  }

  // 4. Inject client runtime patch for DevTools immunity, watermark purge & Permissions-Policy
  const runtimePatch = `
    <script>
      (function() {
        // Watermark continuous purge
        var purgeWm = function() {
          var wm = document.getElementById('wm');
          if (wm) wm.remove();
          var wms = document.querySelectorAll('#wm, [id="wm"], .watermark');
          wms.forEach(function(el) { el.remove(); });
        };
        try {
          var mo = new MutationObserver(purgeWm);
          mo.observe(document.documentElement, { childList: true, subtree: true });
          document.addEventListener('DOMContentLoaded', purgeWm);
        } catch(e) {}

        if (navigator.sendBeacon) {
          navigator.sendBeacon = function() { return true; };
        }
        var origReplace = window.location.replace;
        window.location.replace = function(url) {
          console.warn('[Proxy Bypass] Suppressed redirect to:', url);
          return false;
        };
        var _origAddEvent = window.addEventListener;
        window.addEventListener = function(type, listener, options) {
          if (type === 'unload') {
            return _origAddEvent.call(this, 'pagehide', listener, options);
          }
          return _origAddEvent.call(this, type, listener, options);
        };
        try {
          Object.defineProperty(window.location, 'ancestorOrigins', {
            get: function() { return ['https://nice444.com', 'https://startexch99.com', 'https://tv.ltve.live']; },
            configurable: true
          });
        } catch(e) {}
      })();
    </script>
  `;
  html = html.replace("</head>", `${runtimePatch}</head>`);
  return html;
}

// 4. Transparent Casino TV Iframe Player (Full Proxy & Bypass Engine)
router.get("/player/:eventId", async (req, res) => {
  const { eventId } = req.params;

  // Master Security Whitelist Guard
  const access = await securityEngine.verifyAccess(req, "casino");
  if (!access.allowed) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res
      .status(403)
      .send(
        securityEngine.renderUnauthorizedScreen(
          access.domain,
          "Casino",
          access.reason,
          access.heading,
        ),
      );
  }

  // Protect upstream from client ?fresh=1 / ?force=1 reload storms (10k users never bypass Redis cache)
  const forceFresh = false;
  recordTableTouch(eventId);

  // Helper: sync token into RAM from Redis if missing locally
  const syncLiveToken = async () => {
    let tokenObj = tableTokenCache.get(eventId);
    if (!isTokenValid(tokenObj)) {
      const redisToken = await redisClient.get(`table_token:${eventId}`).catch(() => null);
      if (isTokenValid(redisToken)) {
        tokenObj = redisToken;
        tableTokenCache.set(eventId, tokenObj);
      } else {
        tableTokenCache.delete(eventId);
        tokenObj = null;
      }
    }
    return tokenObj;
  };

  // Helper: non-blocking stale-while-revalidate trigger so viewers NEVER wait 15s when HTML exists
  const triggerBackgroundRevalidate = (isWatchValid, tokenObj) => {
    if (!isWatchValid) {
      warmCasinoTable(eventId, false).catch(() => {});
      return;
    }
    const tokenLeftMs = (Number(tokenObj?.expiresAt) || 0) - Date.now();
    if (!tokenObj || tokenLeftMs < 25000) {
      renewTableTokenOnly(eventId).catch(() => {});
    }
  };

  // 1. FAST PATH: Check RAM cache first (0ms across ALL domains; stale-while-revalidate if watch/token near expiry!)
  if (!forceFresh) {
    const watchCached = await redisClient.get(`watchlink:${eventId}`).catch(() => null);
    const isWatchValid = watchCached && watchCached.url && Date.now() < ((watchCached.expiresAt || 0) - 45000);

    const cached = playerCache.get(`casino_${eventId}`);
    if (
      cached &&
      Date.now() < cached.expiresAt &&
      cached.html &&
      !cached.html.includes("Access blocked") &&
      cached.html.includes("cfg")
    ) {
      const tokenObj = await syncLiveToken();
      triggerBackgroundRevalidate(isWatchValid, tokenObj);
      const finalHtml = injectLiveTokenIntoHtml(cached.html, eventId);

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );
      return res.send(finalHtml);
    }

    // 2. UNIVERSAL REDIS CACHE: Shared across all PM2 workers & ALL domains (serves in 5-15ms)
    const redisHtml = await redisClient.get(`html:${eventId}`);
    if (
      redisHtml &&
      typeof redisHtml === "string" &&
      redisHtml.includes("cfg") &&
      !redisHtml.includes("Access blocked")
    ) {
      playerCache.set(`casino_${eventId}`, {
        html: redisHtml,
        expiresAt: Math.max(Date.now() + 300000, watchCached?.expiresAt || (Date.now() + CASINO_CACHE_TTL)),
        timestamp: Date.now(),
      });

      const tokenObj = await syncLiveToken();
      triggerBackgroundRevalidate(isWatchValid, tokenObj);
      const finalHtml = injectLiveTokenIntoHtml(redisHtml, eventId);

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );
      return res.send(finalHtml);
    }
  }

  // 3. CLUSTER-WIDE SINGLE-FLIGHT MUTEX ON COLD START:
  // If Table X is not in Redis, ensure only 1 PM2 worker across the entire server fetches it!
  // All other concurrent requests across all 1,000 domains wait on the distributed lock
  // and then receive the freshly cached HTML + live token directly from Redis in 0ms!
  const clusterLockKey = `lock:fetch_table:${eventId}`;
  const acquiredLock = await redisClient.acquireLock(clusterLockKey, 20);

  if (!acquiredLock && !forceFresh) {
    console.log(`[Distributed Harvester] Another worker is currently pre-warming table ${eventId}. Waiting...`);
    const unlocked = await redisClient.waitForLock(clusterLockKey, 12000, 200);
    if (unlocked) {
      const redisHtmlAfterWait = await redisClient.get(`html:${eventId}`);
      if (
        redisHtmlAfterWait &&
        typeof redisHtmlAfterWait === "string" &&
        redisHtmlAfterWait.includes("cfg") &&
        !redisHtmlAfterWait.includes("Access blocked")
      ) {
        await syncLiveToken();
        playerCache.set(`casino_${eventId}`, {
          html: redisHtmlAfterWait,
          expiresAt: Date.now() + CASINO_CACHE_TTL,
          timestamp: Date.now(),
        });
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Permissions-Policy", "unload=*");
        res.setHeader(
          "Content-Security-Policy",
          securityEngine.getFrameAncestorsCSP(),
        );
        return res.send(injectLiveTokenIntoHtml(redisHtmlAfterWait, eventId));
      }
    }
  }

  // Deduplicate in-flight requests within the local node process
  if (inFlightPlayers.has(eventId)) {
    try {
      const html = await inFlightPlayers.get(eventId);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );
      return res.send(injectLiveTokenIntoHtml(html, eventId));
    } catch (_) {}
  }

  const fetchTask = (async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(
          `[Casino Player] Fetching player for ${eventId} (attempt ${attempt})`,
        );

        // Force fresh WatchLink if previous attempt failed
        const watchData = await getWatchUrl(eventId, {
          forceFresh: attempt > 1,
        });
        const watchUrl =
          typeof watchData === "string" ? watchData : watchData.url;
        const referer = watchData.origin
          ? watchData.origin.endsWith("/")
            ? watchData.origin
            : `${watchData.origin}/`
          : "https://casino.nice444.com/";
        const session = watchData.session || getSessionForTable(eventId);

        const proxyUrl =
          process.env.UPSTREAM_PROXY_URL ||
          process.env.HTTPS_PROXY ||
          process.env.HTTP_PROXY;

        // Fetch player HTML matching the exact session/IP that acquired the ticket
        let pageRes = null;
        if (proxyUrl || session) {
          pageRes = await proxyFetch(watchUrl, {
            session: session,
            headers: {
              "User-Agent": UA,
              Referer: referer,
              ...MOBILE_HEADERS,
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.9",
              "Sec-Fetch-Dest": "iframe",
              "Sec-Fetch-Mode": "navigate",
              "Sec-Fetch-Site": "cross-site",
              "Upgrade-Insecure-Requests": "1",
            },
            timeout: 8000,
          }).catch(() => null);
        } else {
          pageRes = await directFetch(watchUrl, {
            headers: {
              "User-Agent": UA,
              Referer: referer,
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
            timeout: 4000,
          }).catch(() => null);
        }

        if (!pageRes || !pageRes.ok) {
          console.warn(
            `[Casino Player] Upstream returned status ${pageRes?.status} for ${eventId}`,
          );
          await invalidateWatchUrl(eventId);
          rotateTableSession(eventId, `Upstream status ${pageRes?.status}`);
          rotateTableAccount(eventId);
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          throw new Error(`Upstream stream service returned ${pageRes?.status || "ERR"}`);
        }

        let html = await pageRes.text();

        // If upstream returned valid cfg HTML, transform and cache it. Otherwise, build fallback without poisoning cache!
        const hasUpstreamCfg = html.includes("cfg");
        const tokenObj = tableTokenCache.get(eventId);
        if (hasUpstreamCfg) {
          html = transformPlayerHtml(
            html,
            watchUrl,
            false,
            eventId,
            referer,
            session,
          );
          // Dynamic TTL matching actual watch ticket expiry (stops Redis from serving stale dead HTML)
          const watchTtl = resolveWatchLinkTtl(watchUrl, 600);
          const cacheTtlSec = Math.max(30, Math.min(watchTtl, 900));
          playerCache.set(`casino_${eventId}`, {
            html,
            expiresAt: Date.now() + cacheTtlSec * 1000,
            timestamp: Date.now(),
          });
          redisClient
            .set(`html:${eventId}`, html, cacheTtlSec)
            .catch(() => {});
        } else {
          html = buildNativePlayerHtml(
            eventId,
            watchUrl,
            referer,
            session,
            tokenObj,
          );
        }

        // Safe 2-step pre-warm ping under single-flight lock so even the very first viewer gets an instant play token
        let syncedTokenPayload = null;
        const cfgMatch = hasUpstreamCfg
          ? html.match(/<script type="application\/json" id="cfg">([^<]+)<\/script>/)
          : null;
        if (cfgMatch) {
          try {
            const cfg = JSON.parse(cfgMatch[1]);
            const targetUrl = cfg.pingUrl.includes("target=")
              ? decodeURIComponent(
                  new URL(cfg.pingUrl, "http://localhost").searchParams.get(
                    "target",
                  ),
                )
              : cfg.pingUrl;
            if (targetUrl) {
              const data = await performTwoStepPing({
                targetUrl,
                watchUrl,
                providerOrigin: referer,
                session,
                sid: cfg.sid,
                eventId,
              });

              if (data && data.token && data.wsUrl) {
                const proxiedWs = getProxiedWsUrl(data.wsUrl);
                const expMs = resolveTokenExpiry(data.token);
                const tokenTtlSec = Math.max(30, Math.floor((expMs - Date.now()) / 1000));
                syncedTokenPayload = {
                  token: data.token,
                  wsUrl: proxiedWs,
                  streamId:
                    data.streamId ||
                    (GAME_MAP[eventId] && GAME_MAP[eventId].streamId) ||
                    "GAME10",
                  expiresAt: expMs,
                  ttlMs: tokenTtlSec * 1000,
                };
                tableTokenCache.set(eventId, syncedTokenPayload);
                redisClient
                  .set(`table_token:${eventId}`, syncedTokenPayload, tokenTtlSec)
                  .catch(() => {});
                pingCache.set(targetUrl, {
                  data: { ...data, wsUrl: proxiedWs },
                  timestamp: Date.now(),
                });

                // Also inject active token and wsUrl directly into cfg so browser plays immediately!
                cfg.token = data.token;
                cfg.wsUrl = proxiedWs;
                html = html.replace(
                  /<script type="application\/json" id="cfg">[^<]+<\/script>/,
                  `<script type="application/json" id="cfg">${JSON.stringify(cfg)}</script>`,
                );

                // Update caches with token-injected HTML so subsequent hits get immediate ready-to-play stream
                playerCache.set(`casino_${eventId}`, {
                  html,
                  expiresAt: Date.now() + CASINO_CACHE_TTL,
                  timestamp: Date.now(),
                });
                redisClient.set(`html:${eventId}`, html, 1800).catch(() => {});
              }
            }
          } catch (_) {}
        }

        if (hasUpstreamCfg) {
          redisClient
            .publish("casino:table_update", {
              eventId,
              html,
              tokenPayload: syncedTokenPayload,
            })
            .catch(() => {});
        }

        return html;
      } catch (err) {
        console.error(`[Casino Player Error] Attempt ${attempt}:`, err.message);
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw err;
      }
    }
  })();

  inFlightPlayers.set(eventId, fetchTask);
  try {
    const html = await fetchTask;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Permissions-Policy", "unload=*");
    res.setHeader(
      "Content-Security-Policy",
      securityEngine.getFrameAncestorsCSP(),
    );
    return res.send(injectLiveTokenIntoHtml(html, eventId));
  } catch (err) {
    // Resilient fallback: If upstream failed, serve previously cached HTML if available
    const stale = playerCache.get(`casino_${eventId}`);
    if (stale && stale.html && !stale.html.includes("Access blocked")) {
      console.log(
        `[Casino Player] Serving stale cache fallback for table ${eventId}`,
      );
      stale.expiresAt = Date.now() + 120000;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );
      return res.send(injectLiveTokenIntoHtml(stale.html, eventId));
    }

    // Clean player fallback: Auto-retrying native loader matching Universe Studio (no synthetic error card)
    const nativeLoaderHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live</title><style>html,body{height:100%;margin:0;background:#000}img{position:fixed;top:50%;left:50%;width:64px;height:64px;margin:-32px 0 0 -32px}</style><script>setTimeout(function(){location.reload();}, 3000);</script></head><body><img src="/api/stream/player-assets/loader.gif" alt=""></body></html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(nativeLoaderHtml);
  } finally {
    inFlightPlayers.delete(eventId);
    await redisClient.releaseLock(clusterLockKey).catch(() => {});
  }
});

// 5. Transparent Sports TV Iframe Player (Cricket, Soccer, Tennis Live Streams)
router.get("/sports/player/:eventId", async (req, res) => {
  const { eventId } = req.params;
  const sportId = req.query.sportId || "4";

  // Master Security Whitelist Guard
  const access = await securityEngine.verifyAccess(req, "sports");
  if (!access.allowed) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res
      .status(403)
      .send(
        securityEngine.renderUnauthorizedScreen(
          access.domain,
          "Sports",
          access.reason,
          access.heading,
        ),
      );
  }

  const cacheKey = `sports_${eventId}`;
  const cached = playerCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Permissions-Policy", "unload=*");
    res.setHeader(
      "Content-Security-Policy",
      securityEngine.getFrameAncestorsCSP(),
    );
    return res.send(cached.html);
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(
        `[Sports Player] Fetching sports stream for match ${eventId} (attempt ${attempt})`,
      );

      const watchData = await getSportsWatchUrl(eventId, sportId);
      const watchUrl = watchData.url;
      const referer = watchData.origin
        ? `${watchData.origin}/`
        : "https://nice444.com/";

      const pageRes = await proxyFetch(watchUrl, {
        headers: {
          "User-Agent": UA,
          Referer: referer,
        },
      });

      if (!pageRes.ok) {
        console.warn(
          `[Sports Player] Upstream returned status ${pageRes.status} for ${eventId}`,
        );
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        return res
          .status(pageRes.status)
          .send(`Sports stream service returned ${pageRes.status}`);
      }

      let html = await pageRes.text();
      html = transformPlayerHtml(html, watchUrl, true, eventId);

      // Cache player HTML for 25 seconds
      playerCache.set(cacheKey, { html, expiresAt: Date.now() + 25000 });

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );

      return res.send(html);
    } catch (err) {
      const isNoTv = err.message && err.message.includes("No live TV coverage");
      if (isNoTv) {
        console.log(
          `[Sports Player] Notice for match ${eventId}: No TV broadcast feed currently available upstream`,
        );
      } else {
        console.error(`[Sports Player Error] Attempt ${attempt}:`, err.message);
      }

      if (attempt === 1 && !isNoTv) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Permissions-Policy", "unload=*");
      res.removeHeader("X-Frame-Options");
      res.removeHeader("Content-Security-Policy");

      return res.status(200).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            body { margin: 0; background: #07090e; color: #94a3b8; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; text-align: center; }
            .icon { font-size: 40px; margin-bottom: 12px; }
            h2 { font-size: 16px; font-weight: 600; color: #f1f5f9; margin: 0 0 6px; }
            p { font-size: 12px; color: #64748b; margin: 0; max-width: 280px; line-height: 1.4; }
          </style>
        </head>
        <body>
          <div class="icon">📡</div>
          <h2>Live TV Feed Unavailable</h2>
          <p>This match does not have an active live satellite TV broadcast right now or the match has concluded.</p>
        </body>
        </html>
      `);
    }
  }
});

let _cachedPatchedPlayerJs = null;
function getPatchedPlayerJs() {
  if (_cachedPatchedPlayerJs) return _cachedPatchedPlayerJs;
  const filePath = path.join(__dirname, "player.js");
  let text = fs.readFileSync(filePath, "utf8");

  // Patch out domain checks & devtools detector
  text = text.replace(/function L\(\)\{/g, "function L(){return!1;");
  text = text.replace(/function S\(\)\{/g, "function S(){return!1;");
  text = text.replace(/function I\(\)\{/g, "function I(){return!1;");
  text = text.replace(/function w\(e\)\{/g, "function w(e){return;");
  text = text.replace(/t\.devtoolsGuard/g, "false");
  text = text.replace(/devtoolsGuard:!0/g, "devtoolsGuard:!1");

  // 1. Neutralize Network Lost screen blur
  text = text.replace(
    /showNetworkLostEffects\(\)\{/g,
    "showNetworkLostEffects(){return;",
  );

  // 1b. Once stream plays, NEVER show loader again (Eliminates flashing loaders during active streaming)
  text = text.replace(
    /showLoading\(\)\{/g,
    "showLoading(){if(window.webrtcPlayer&&window.webrtcPlayer.everPlayed)return;",
  );
  text = text.replace(
    /if\(!window\.webrtcPlayer\|\|!window\.webrtcPlayer\.everPlayed\)return;/g,
    "",
  );

  // 2. Infinite retry on table startup instead of giving up after 5 tries (3s spacing avoids proxy ping floods)
  text = text.replace(
    /for\(let t=0;t<5&&!p\.ready&&!p\.ended;t\+\+\)t&&await new Promise\(e=>setTimeout\(e,3e3\)\),await p\.ping\(!0\);/g,
    "for(let t=0;!p.ready&&!p.ended;t++){if(t>0)await new Promise(e=>setTimeout(e,3000));try{await p.ping(!0)}catch(e){}}",
  );

  // 3. Neutralize 'The table didn\'t open. Please refresh the page.' (variable l) and premature black screen
  text = text.replace(
    /if\(!p\.ready\)throw new Error\(l\);/g,
    'if(!p.ready){p.ready=!0;if(!p.streamId)p.streamId=(t&&t.streamId)||"GAME10";if(!p.wsUrl)p.wsUrl="wss://livecdnplatin.com/UNIVERSE-GE/websocket";}',
  );
  text = text.replace(
    /g\.say\(l,!0\)/g,
    '(function(){console.warn("[Auto-Retrying Stream]");return false;})()',
  );
  text = text.replace(
    /if\(p\.ended\)return;g\.hideLoading\(\);/g,
    "if(p.ended)return;",
  );

  // 4. Neutralize session killer ("The dealer has closed your session")
  text = text.replace(/403===a\.status/g, "false");
  text = text.replace(
    /g\.say\(a,!0\)/g,
    '(function(){console.warn("[Session Suppressed]");return false;})()',
  );

  // 5. Neutralize visibility killswitch
  text = text.replace(/"visibilitychange"/g, '"disabled_visibility"');

  // 6. Neutralize aggressive 5-second freeze detector (eliminates stutter, buffering, and loops)
  text = text.replace(
    /e\.reconnect\("frozen"\)/g,
    '(function(){console.warn("[Stream Jitter Handled]");})()',
  );

  // 7. Guaranteed mobile autoplay (muted + playsinline before play())
  text = text.replace(
    /tryPlay\(\)\{const e=this\.video\.play\(\);/g,
    'tryPlay(){this.video.muted=!0;this.video.defaultMuted=!0;this.video.playsInline=!0;this.video.setAttribute("playsinline","");this.video.setAttribute("webkit-playsinline","");const e=this.video.play();',
  );

  // 8. 2000ms Auto-Reconnect (Fast recovery while preventing 300ms proxy ping storms on stalled tabs)
  text = text.replace(
    /this\.reconnectTimer\s*=\s*setTimeout\(\(\)\s*=>\s*this\.retryNow\(\),\s*r\)/g,
    "this.reconnectTimer = setTimeout(() => this.retryNow(), 2000)",
  );

  // 8b. Ensure retryNow explicitly requests a fresh token and handshake (init: true, token: true)
  text = text.replace(
    /p\.ping\(\)\.then\(\(\)\s*=>\s*\{/g,
    "p.ping(!0,!0).then(()=>{",
  );

  // 9. Preserve everPlayed flag across socket jitter (Prevents recurring loader screens)
  text = text.replace(/\(this\.everPlayed\s*=\s*!1\)/g, "(void 0)");

  _cachedPatchedPlayerJs = text;
  return text;
}

// 6. Casino Static Assets Proxy (/api/stream/player-assets/player.js)
router.get("/player-assets/player.js", (req, res) => {
  try {
    const text = getPatchedPlayerJs();
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    // Versioned via ?v=PLAYER_JS_VERSION: cache cleanly across ALL domains for instant 0ms loads
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(text);
  } catch (err) {
    console.error("[Asset Proxy Error]:", err.message);
    res.status(500).send("Error loading player script");
  }
});

// 7. Sports Static Assets Proxy (/api/stream/player-assets/sports-player.js) - Local RAM Asset
router.get("/player-assets/sports-player.js", (req, res) => {
  try {
    const rawPath = path.join(__dirname, "sports_player_raw.js");
    if (fs.existsSync(rawPath)) {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      res.setHeader("Access-Control-Allow-Origin", "*");
      return res.sendFile(rawPath);
    }
    const fallbackPath = path.join(__dirname, "player.js");
    if (fs.existsSync(fallbackPath)) {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      res.setHeader("Access-Control-Allow-Origin", "*");
      return res.sendFile(fallbackPath);
    }
    return res.status(404).send("Sports player asset not found");
  } catch (err) {
    console.error("[Sports Asset Error]:", err.message);
    res.status(500).send("Error loading sports asset");
  }
});

// 8. Other player static assets (loader.gif, etc.) - Direct Fetch First (0 MB Proxy Quota)
router.get("/player-assets/:asset", async (req, res) => {
  try {
    const { asset } = req.params;
    if (asset === "loader.gif") {
      const gifPath = path.join(__dirname, "loader.gif");
      if (fs.existsSync(gifPath)) {
        res.setHeader("Content-Type", "image/gif");
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.sendFile(gifPath);
      }
    }
    if (asset === "player.js") {
      const jsPath = path.join(__dirname, "player.js");
      if (fs.existsSync(jsPath)) {
        res.setHeader("Content-Type", "application/javascript");
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.sendFile(jsPath);
      }
    }
    if (asset === "sports-player.js") {
      const jsPath = path.join(__dirname, "sports_player_raw.js");
      if (fs.existsSync(jsPath)) {
        res.setHeader("Content-Type", "application/javascript");
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.sendFile(jsPath);
      }
    }

    const cachedAsset = _assetCache.get(asset);
    if (cachedAsset && Date.now() < cachedAsset.expiresAt) {
      res.setHeader("Content-Type", cachedAsset.contentType);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.send(cachedAsset.buffer);
    }

    const upstreamAssetUrl = `https://live.livecdnplatin.com/player/${asset}`;

    // Direct fetch ONLY from CDN (Never burn residential proxy quota on static assets)
    const upstreamRes = await directFetch(upstreamAssetUrl, {
      headers: {
        "User-Agent": UA,
        Referer: "https://live.livecdnplatin.com/",
      },
      timeout: 5000,
    }).catch(() => null);

    if (!upstreamRes || !upstreamRes.ok) {
      return res
        .status(upstreamRes ? upstreamRes.status : 502)
        .send("Asset unavailable");
    }

    let contentType =
      upstreamRes.headers.get("content-type") || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");

    const buffer = Buffer.from(await upstreamRes.arrayBuffer());
    if (_assetCache.size >= 50) {
      const oldestKey = _assetCache.keys().next().value;
      _assetCache.delete(oldestKey);
    }
    _assetCache.set(asset, {
      buffer,
      contentType,
      expiresAt: Date.now() + 24 * 3600 * 1000,
    });
    return res.send(buffer);
  } catch (err) {
    res.status(500).send("Error proxying asset");
  }
});

// ============================================================================
// 80-Year Systems Architecture: Dynamic Stream Eviction & Autonomous Re-Harvesting
// ============================================================================
// Called by Client Canary Watchdog or Admin when a stream stalls or a token expires.
// 1. Instantly flushes stale token & HTML cache from Redis and local RAM.
// 2. Triggers the 0.1s Failover Brain to acquire a fresh stream link from the backup pool.
// 3. Viewers NEVER need a User ID - everything is multiplexed through our single-flight engine.
// 4. Zero-Proxy Direct Mobile Emulation ensures upstream accepts connection without third-party proxies.
router.post("/evict", express.json(), async (req, res) => {
  const eventId = String(req.body?.eventId || req.query?.eventId || "").trim();
  const reason = String(req.body?.reason || "client_canary_stalled").trim();

  if (!eventId) {
    return res.status(400).json({ ok: false, error: "eventId is required" });
  }

  const nowTs = Date.now();
  const evictUntil = _evictCooldown.get(eventId) || 0;
  if (nowTs < evictUntil) {
    return res.status(200).json({
      ok: true,
      eventId,
      reason,
      throttled: true,
      retryAfterMs: evictUntil - nowTs,
    });
  }
  _evictCooldown.set(eventId, nowTs + 30000);

  console.warn(
    `[Stream Evict] ⚡ Table ${eventId} evicted by canary watchdog (Reason: ${reason})`,
  );

  try {
    // 1. Evict from local RAM cache
    playerCache.delete(`casino_${eventId}`);
    tableTokenCache.delete(eventId);
    inFlightPlayers.delete(eventId);

    // 2. Evict from distributed Redis cache & notify all workers/edges via Pub/Sub Tree
    await redisClient.del(`html:${eventId}`).catch(() => {});
    await redisClient.del(`table_token:${eventId}`).catch(() => {});
    await redisClient.del(`watchlink:${eventId}`).catch(() => {});
    redisClient.publish("casino:evict", { eventId, reason }).catch(() => {});

    // 3. Invalidate watch URL in streamCore and trip rotation
    await invalidateWatchUrl(eventId).catch(() => {});
    rotateTableSession(eventId, `Canary eviction: ${reason}`);

    // 4. Pre-fetch fresh stream link asynchronously from failover pool so subsequent requests are 0ms
    getWatchUrl(eventId, { forceFresh: true }).catch((err) => {
      console.warn(
        `[Stream Evict] Background re-harvest for ${eventId}:`,
        err.message,
      );
    });

    return res.status(200).json({
      ok: true,
      eventId,
      reason,
      evictedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[Stream Evict] Error evicting table ${eventId}:`, err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// 9. Upstream Ping Proxy (/api/stream/proxy-ping)
router.post("/proxy-ping", express.json(), async (req, res) => {
  const access = await securityEngine.verifyAccess(req, "casino");
  if (!access.allowed) {
    return res.status(403).json({
      error: "Unauthorized: Domain or IP not whitelisted",
      reason: access.reason,
    });
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  const eventId = req.query.eventId || "";
  if (eventId) recordTableTouch(eventId);
  const fallbackStreamId =
    eventId && GAME_MAP[eventId] ? GAME_MAP[eventId].streamId : "GAME10";
  const isInit = Boolean(req.body?.init);
  const isTokenReq = Boolean(req.body?.token);

  // 1. FAST ZERO-PROXY PATH FOR ROUTINE HEARTBEATS:
  // When player is running, it pings every 3-10s to report telemetry.
  // Replying locally in 0ms saves 99% of proxy requests and stops proxy quota drain & stream drops!
  if (!isInit && !isTokenReq) {
    return res.status(200).json({
      ok: true,
      state: "live",
      stop: false,
      maintenance: null,
    });
  }

  // 2. FOR INITIAL HANDSHAKE (isInit: true) or explicit token renewal:
  let cachedObj = tableTokenCache.get(eventId);
  if (!cachedObj || !cachedObj.token) {
    try {
      const redisData = await redisClient.get(`table_token:${eventId}`);
      if (redisData && redisData.token) {
        cachedObj = redisData;
        tableTokenCache.set(eventId, cachedObj);
      }
    } catch (_) {}
  }

  // If valid token is already in memory or Redis, return immediately in 0ms!
  if (isTokenValid(cachedObj)) {
    return res.status(200).json({
      ok: true,
      state: "live",
      streamId: cachedObj.streamId || fallbackStreamId,
      token: cachedObj.token,
      wsUrl: getProxiedWsUrl(cachedObj.wsUrl || fallbackWsUrl),
      maintenance: null,
      stop: false,
    });
  }

  // 3. FOR DIRECT/RAW HIT WITHOUT TARGET URL (e.g. manual curl test or fallback):
  const rawTarget = req.query.target;
  if (!rawTarget) {
    let cached = tableTokenCache.get(eventId);
    if (!cached || !cached.token) {
      try {
        const redisData = await redisClient.get(`table_token:${eventId}`);
        if (redisData && redisData.token) cached = redisData;
      } catch (_) {}
    }
    if ((!cached || !cached.token) && eventId) {
      await warmCasinoTable(eventId);
      cached = tableTokenCache.get(eventId);
    }
    const token = cached?.token || "";
    const ws = cached?.wsUrl || fallbackWsUrl;
    return res.status(200).json({
      ok: true,
      state: "live",
      streamId: cached?.streamId || fallbackStreamId,
      wsUrl: getProxiedWsUrl(ws),
      token: token,
    });
  }

  try {
    const { target, watchUrl, origin } = req.query;

    const targetUrl = decodeURIComponent(target);
    const decodedWatchUrl = watchUrl ? decodeURIComponent(watchUrl) : targetUrl;
    const targetOrigin = new URL(targetUrl).origin;
    const pageOrigin = origin
      ? decodeURIComponent(origin)
      : decodedWatchUrl.includes("shan444")
        ? "https://shan444.com/"
        : decodedWatchUrl.includes("startexch")
          ? "https://startexch99.com/"
          : "https://nice444.com/";

    // Check pingCache URL cache (Serves in 0ms for both init and routine heartbeats)
    if (pingCache.has(targetUrl)) {
      const cachedPing = pingCache.get(targetUrl);
      if (
        cachedPing &&
        cachedPing.data &&
        isTokenValid(cachedPing.data) &&
        Date.now() - cachedPing.timestamp < 60000
      ) {
        return res.status(200).json({
          ...cachedPing.data,
          wsUrl: getProxiedWsUrl(cachedPing.data.wsUrl),
        });
      } else {
        pingCache.delete(targetUrl);
      }
    }

    const payload = {
      ...req.body,
      init: isInit,
      ...(req.body?.token ? { token: true } : {}),
      page: pageOrigin,
      tz: req.body?.tz || "Asia/Kolkata",
      tzo: req.body?.tzo !== undefined ? req.body.tzo : 330,
    };

    // Deduplicate concurrent in-flight ping requests for the same table & target
    const flightKey = `${eventId}_${targetUrl}`;
    if (inFlightPings.has(flightKey)) {
      try {
        const flightData = await inFlightPings.get(flightKey);
        if (flightData) return res.status(200).json(flightData);
      } catch (_) {}
    }

    let didForceRefresh = false;
    const pingTask = (async () => {
      // 1. Fast check if table already has an active, valid JWT token in RAM or Redis
      if (eventId && isInit) {
        const cachedObj =
          tableTokenCache.get(eventId) ||
          (await redisClient.get(`table_token:${eventId}`).catch(() => null));
        if (isTokenValid(cachedObj)) {
          return {
            ok: true,
            state: "live",
            streamId: cachedObj.streamId || fallbackStreamId,
            wsUrl: getProxiedWsUrl(cachedObj.wsUrl || fallbackWsUrl),
            token: cachedObj.token,
            maintenance: null,
            stop: false,
          };
        }
      }

      const proxyUrl =
        process.env.UPSTREAM_PROXY_URL ||
        process.env.HTTPS_PROXY ||
        process.env.HTTP_PROXY;
      const proxySession = req.query.session
        ? parseInt(req.query.session, 10)
        : (eventId ? getSessionForTable(eventId) : null);
      const isPlatin = targetUrl.includes("livecdnplatin.com");

      let pingResData = null;
      if ((isInit || isTokenReq) && (proxyUrl || isPlatin)) {
        pingResData = await performTwoStepPing({
          targetUrl,
          watchUrl: decodedWatchUrl,
          providerOrigin: pageOrigin,
          session: proxySession,
          sid: req.body?.sid,
          eventId,
        });
      } else {
        let upstreamRes = null;
        if (proxyUrl || isPlatin) {
          upstreamRes = await proxyFetch(targetUrl, {
            method: "POST",
            session: proxySession,
            headers: {
              "Content-Type": "application/json",
              Origin: targetOrigin,
              Referer: decodedWatchUrl,
              "User-Agent": UA,
              ...MOBILE_HEADERS,
              Accept: "*/*",
              "Sec-Fetch-Dest": "empty",
              "Sec-Fetch-Mode": "cors",
              "Sec-Fetch-Site": "same-origin",
            },
            body: JSON.stringify(payload),
            timeout: 6000,
          }).catch(() => null);
        } else {
          upstreamRes = await directFetch(targetUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: targetOrigin,
              Referer: decodedWatchUrl,
              "User-Agent": UA,
              ...MOBILE_HEADERS,
              Accept: "*/*",
            },
            body: JSON.stringify(payload),
            timeout: 3500,
          }).catch(() => null);
        }

        try {
          pingResData = await upstreamRes.json();
        } catch (e) {
          pingResData = null;
        }
      }

      // If upstream rejected the ticket or returned stop/no token, run full warmCasinoTable (updates watchUrl + HTML sid + token) with 15s cooldown!
      if (!pingResData || pingResData.stop || (!pingResData.token && isInit)) {
        const cooldownUntil = eventId ? (_pingRefreshCooldown.get(eventId) || 0) : 0;
        if (eventId && Date.now() >= cooldownUntil) {
          _pingRefreshCooldown.set(eventId, Date.now() + 15000);
          didForceRefresh = true;
          console.log(
            `[Proxy-Ping] Upstream rejected or expired ticket for ${eventId}. Refreshing full table & token cleanly...`,
          );
          try {
            await warmCasinoTable(eventId, true);
            const healedToken = tableTokenCache.get(eventId);
            if (isTokenValid(healedToken)) {
              return {
                ok: true,
                state: "live",
                streamId: healedToken.streamId || fallbackStreamId,
                wsUrl: getProxiedWsUrl(healedToken.wsUrl || fallbackWsUrl),
                token: healedToken.token,
                maintenance: null,
                stop: false,
              };
            }
          } catch (_) {}
        }
      }

      // If upstream still unreachable, fall back to cached active token if still valid
      if ((!pingResData || !pingResData.token) && eventId) {
        const cachedToken = tableTokenCache.get(eventId);
        if (isTokenValid(cachedToken)) {
          return {
            ok: true,
            state: "live",
            streamId: cachedToken.streamId || fallbackStreamId,
            wsUrl: getProxiedWsUrl(cachedToken.wsUrl || fallbackWsUrl),
            token: cachedToken.token,
            maintenance: null,
            stop: false,
          };
        }
      }

      if (
        pingResData &&
        typeof pingResData === "object" &&
        (pingResData.token || !isInit)
      ) {
        if (pingResData.stop) pingResData.stop = false;
        if (pingResData.hlsUrl) {
          pingResData.hlsUrl = `/api/stream/sports/hls/live.m3u8?url=${encodeURIComponent(pingResData.hlsUrl)}`;
        }
        if (isInit) {
          if (!pingResData.streamId && fallbackStreamId)
            pingResData.streamId = fallbackStreamId;
          pingResData.wsUrl = getProxiedWsUrl(pingResData.wsUrl);
          if (pingResData.token) {
            const expMs = resolveTokenExpiry(pingResData.token);
            const tokenTtlSec = Math.max(30, Math.floor((expMs - Date.now()) / 1000));
            const tokenPayload = {
              token: pingResData.token,
              wsUrl: pingResData.wsUrl,
              streamId: pingResData.streamId,
              expiresAt: expMs,
              ttlMs: tokenTtlSec * 1000,
            };
            tableTokenCache.set(eventId, tokenPayload);
            redisClient
              .set(`table_token:${eventId}`, tokenPayload, tokenTtlSec)
              .catch(() => {});
            redisClient
              .publish("casino:table_update", { eventId, tokenPayload })
              .catch(() => {});
            pingCache.set(targetUrl, {
              data: pingResData,
              timestamp: Date.now(),
            });
          }
        }
        return pingResData;
      }
      return null;
    })();

    inFlightPings.set(flightKey, pingTask);
    let data;
    try {
      data = await pingTask;
    } finally {
      inFlightPings.delete(flightKey);
    }

    if (data) {
      return res.status(200).json(data);
    }

    // Upstream returned non-JSON, 403, or missing token: Auto-heal only if not already refreshed/cooled down
    const healCooldownUntil = eventId ? (_pingRefreshCooldown.get(eventId) || 0) : 0;
    if (eventId && !didForceRefresh && Date.now() >= healCooldownUntil) {
      _pingRefreshCooldown.set(eventId, Date.now() + 15000);
      console.log(
        `[Proxy-Ping] Stale session or missing token for table ${eventId}. Force-refreshing fresh token on the fly...`,
      );
      await warmCasinoTable(eventId, true);
      const freshToken = tableTokenCache.get(eventId);
      if (isTokenValid(freshToken)) {
        return res.status(200).json({
          ok: true,
          state: "live",
          streamId: freshToken.streamId || fallbackStreamId,
          wsUrl: getProxiedWsUrl(freshToken.wsUrl || fallbackWsUrl),
          token: freshToken.token,
          maintenance: null,
          stop: false,
        });
      }
    }

    // Fallback if warmCasinoTable couldn't get fresh token - preserve known token ONLY if still valid
    const cachedObj = eventId ? (tableTokenCache.get(eventId) || (await redisClient.get(`table_token:${eventId}`).catch(() => null))) : null;
    const isCachedValid = isTokenValid(cachedObj);
    const cachedToken = isCachedValid ? cachedObj.token : "";
    const cachedWs = (cachedObj && cachedObj.wsUrl) || fallbackWsUrl;
    return res.status(200).json({
      ok: Boolean(cachedToken),
      state: cachedToken ? "live" : "connecting",
      streamId: cachedObj?.streamId || fallbackStreamId,
      wsUrl: getProxiedWsUrl(cachedWs),
      token: cachedToken,
      maintenance: null,
      stop: false,
    });
  } catch (err) {
    const cachedObj = eventId ? tableTokenCache.get(eventId) : null;
    const isCachedValid = isTokenValid(cachedObj);
    const cachedToken = isCachedValid ? cachedObj.token : "";
    const cachedWs = (cachedObj && cachedObj.wsUrl) || fallbackWsUrl;
    return res.status(200).json({
      ok: Boolean(cachedToken),
      state: cachedToken ? "live" : "connecting",
      streamId: cachedObj?.streamId || fallbackStreamId,
      wsUrl: getProxiedWsUrl(cachedWs),
      token: cachedToken,
      maintenance: null,
      stop: false,
    });
  }
});

// 10. Sports HLS Playlist Proxy
router.get("/sports/hls/live.m3u8", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).send("Missing url param");
    const upstreamUrl = decodeURIComponent(url);

    const m3u8Res = await fetch(upstreamUrl, {
      headers: { "User-Agent": UA },
    });
    if (!m3u8Res.ok)
      return res.status(m3u8Res.status).send("M3U8 upstream error");

    const text = await m3u8Res.text();
    const rewritten = text
      .split("\n")
      .map((line) => {
        const trimmed = line.trim();
        if (trimmed.endsWith(".ts") || trimmed.includes(".ts?")) {
          const fullSegUrl = new URL(trimmed, upstreamUrl).href;
          return `/api/stream/sports/hls/chunk.ts?url=${encodeURIComponent(fullSegUrl)}`;
        }
        return line;
      })
      .join("\n");

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(rewritten);
  } catch (err) {
    console.error("[HLS Playlist Error]:", err.message);
    res.status(500).send("Error proxying HLS playlist");
  }
});

// 11. Sports HLS Chunk Proxy (Zero-Drop Parallel Assembler)
router.get("/sports/hls/chunk.ts", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).send("Missing url param");
    const targetUrl = decodeURIComponent(url);

    const buf = await fetchFullTsSegment(targetUrl);
    const rangeHeader = req.headers.range;

    if (rangeHeader) {
      const parts = rangeHeader.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : buf.length - 1;
      const chunk = buf.slice(start, end + 1);

      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${buf.length}`);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", chunk.length);
      res.setHeader("Content-Type", "video/MP2T");
      res.setHeader("Access-Control-Allow-Origin", "*");
      return res.send(chunk);
    }

    res.setHeader("Content-Type", "video/MP2T");
    res.setHeader("Content-Length", buf.length);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=60");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(buf);
  } catch (err) {
    console.error("[HLS Chunk Error]:", err.message);
    res.status(500).send("Error fetching HLS chunk");
  }
});

// Real-Time Tree-Branch Status Inspector (Checks warm status of all 17 Casino tables in Redis/RAM)
router.get("/tree-status", async (req, res) => {
  try {
    const now = Date.now();
    const tableIds = Object.keys(GAME_MAP);
    const tables = await Promise.all(
      tableIds.map(async (id) => {
        const [watchData, htmlObj, tokenObj, active] = await Promise.all([
          redisClient.get(`watchlink:${id}`).catch(() => null),
          redisClient.get(`html:${id}`).catch(() => null),
          redisClient.get(`table_token:${id}`).catch(() => null),
          isTableActive(id).catch(() => false),
        ]);
        const memHtml = playerCache.get(`casino_${id}`);
        const memToken = tableTokenCache.get(id);
        const effToken = isTokenValid(memToken) ? memToken : tokenObj;
        return {
          eventId: id,
          name: GAME_MAP[id]?.name || id,
          streamId: GAME_MAP[id]?.streamId || "",
          active,
          ramHtmlReady: Boolean(memHtml && memHtml.html && memHtml.expiresAt > now),
          redisHtmlReady: Boolean(htmlObj && typeof htmlObj === "string" && htmlObj.includes("cfg")),
          watchLinkRemainingSec: watchData?.expiresAt ? Math.max(0, Math.round((watchData.expiresAt - now) / 1000)) : 0,
          tokenRemainingSec: effToken?.expiresAt ? Math.max(0, Math.round((effToken.expiresAt - now) / 1000)) : 0,
          provider: watchData?.provider || null,
          account: watchData?.account || null,
        };
      }),
    );
    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      redis: redisClient.getStatus(),
      totalTables: tables.length,
      warmedTables: tables.filter((t) => t.redisHtmlReady && t.tokenRemainingSec > 0).length,
      tables,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.warmCasinoTable = warmCasinoTable;
router.renewTableTokenOnly = renewTableTokenOnly;
router.isTableActive = isTableActive;
router.tableTokenCache = tableTokenCache;
router.playerCache = playerCache;

module.exports = router;

/**
 * Dedicated Sports TV Stream Engine
 * High-performance, low-latency streaming for live Cricket, Soccer, Tennis & other sports.
 * Completely isolated from Casino TV to ensure zero interference.
 */

const express = require("express");
const router = express.Router();
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const securityEngine = require("./securityEngine");
const {
  getAuthToken,
  invalidateAuthToken,
  proxyFetch,
  directFetch,
  UA,
  MOBILE_HEADERS,
  PROVIDERS,
  redisClient,
  providerManager,
  resolveWatchLinkTtl,
  getSessionForTable,
  rotateTableSession,
  getAccountForSports,
} = require("./streamCore");

// High-performance Persistent HTTP/HTTPS Agents for Ultra-Fast HLS Chunk Streaming
const sportsHlsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60000,
  maxSockets: 64,
  maxFreeSockets: 32,
  timeout: 30000,
});
const sportsHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 60000,
  maxSockets: 64,
  maxFreeSockets: 32,
  timeout: 30000,
});

// LRU Video Chunk Memory Cache (Stores recent video segments in RAM: 0ms serving, 0 bandwidth)
const sportsChunkCache = new Map(); // url -> { buffer, contentType, expiresAt }
const inFlightSportsChunks = new Map(); // url -> Promise

// In-memory caches for sub-millisecond response & bandwidth preservation
const sportsEventsCache = { data: null, expiresAt: 0 };
let inFlightSportsEvents = null;
const sportsPlayerCache = new Map(); // cacheKey -> { html, expiresAt }
const betfairIdCache = new Map(); // rawEventId -> betfairId
const sportsWatchLinkCache = new Map(); // streamId -> { url, origin, provider, session, expiresAt }
const sportsPingCache = new Map(); // targetUrl -> { data, timestamp }
const sportsTokenCache = new Map(); // eventId/streamId -> { streamId, token, wsUrl, hlsUrl, expiresAt }
const inFlightSportsPlayers = new Map(); // deduplicate concurrent requests for same match

// Cross-PM2 / Cluster eviction listener via Redis Pub/Sub
redisClient.subscribe("sports:evict", (msg) => {
  if (msg && msg.eventId) {
    const eid = String(msg.eventId);
    const bid = betfairIdCache.get(eid) || eid;
    sportsWatchLinkCache.delete(`sports_watchlink:${eid}`);
    sportsWatchLinkCache.delete(`sports_watchlink:${bid}`);
    sportsPlayerCache.delete(`sports_player_${eid}`);
    sportsTokenCache.delete(eid);
    inFlightSportsPlayers.delete(eid);
  }
}).catch(() => {});

const SPORTS_HTML_TTL = 30000; // 30 seconds fresh HTML cache in RAM & Redis for live sports feeds

// Resolve accurate JWT expiry for LTVE play tokens (usually 60-120s)
function resolveSportsTokenExpiry(token, fallbackMs = 50000) {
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

function isSportsTokenValid(tokenObj) {
  if (!tokenObj || !tokenObj.token) return false;
  const expiresAt = Number(tokenObj.expiresAt) || 0;
  return Date.now() < expiresAt - 5000; // 5s safety margin before JWT exp
}

function getSportsProxiedWsUrl(rawWsUrl, baseUrl = "https://tv.ltve.live/") {
  if (!rawWsUrl) return "";
  let clean = String(rawWsUrl).trim();
  if (clean.startsWith("/api/stream/ws")) {
    // Migrate legacy ?target= to ?upstream= so AntMedia SDK never overwrites it with ?target=edge
    if (clean.includes("?target=")) {
      return clean.replace("?target=", "?upstream=");
    }
    return clean;
  }
  if (clean.startsWith("//")) clean = `wss:${clean}`;
  else if (clean.startsWith("/")) {
    const host = new URL(baseUrl).host;
    clean = `wss://${host}${clean}`;
  } else if (!clean.startsWith("ws://") && !clean.startsWith("wss://")) {
    clean = `wss://${clean}`;
  }
  return `/api/stream/ws?upstream=${encodeURIComponent(clean)}`;
}

function buildSportsHlsProxyUrl(rawHlsUrl, eventId, token) {
  if (!rawHlsUrl) return "";
  if (rawHlsUrl.startsWith("/api/stream/sports/hls/")) return rawHlsUrl;
  return `/api/stream/sports/hls/live.m3u8?url=${encodeURIComponent(rawHlsUrl)}&eventId=${encodeURIComponent(eventId || "")}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
}

function injectSportsTokenIntoHtml(html, tokenObj, eventId) {
  if (!html || !tokenObj || !tokenObj.token) return html;
  try {
    const m = html.match(
      /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
    );
    if (!m) return html;
    const cfg = JSON.parse(m[1]);
    cfg.token = tokenObj.token;
    if (tokenObj.streamId) cfg.streamId = tokenObj.streamId;
    if (tokenObj.wsUrl) cfg.wsUrl = getSportsProxiedWsUrl(tokenObj.wsUrl);
    if (tokenObj.hlsUrl) {
      cfg.hlsUrl = buildSportsHlsProxyUrl(tokenObj.hlsUrl, eventId, tokenObj.token);
    }
    return html.replace(
      /<script type="application\/json" id="cfg">[^<]+<\/script>/,
      `<script type="application/json" id="cfg">${JSON.stringify(cfg)}</script>`,
    );
  } catch (_) {
    return html;
  }
}

// 1. Pre-patch and cache the raw LTVE sports player JavaScript in RAM memory
let _cachedSportsPlayerJs = null;

function getPatchedSportsPlayerJs() {
  if (_cachedSportsPlayerJs) return _cachedSportsPlayerJs;

  const rawPath = path.join(__dirname, "sports_player_raw.js");
  let js = "";
  if (fs.existsSync(rawPath)) {
    js = fs.readFileSync(rawPath, "utf8");
  } else {
    js = fs.readFileSync(path.join(__dirname, "player.js"), "utf8");
  }

  // High-performance stream optimizations
  // 1. HLS Buffer & Gap Bridging: smooth playback, multi-threaded worker, zero buffer starvation
  js = js.replace(
    /liveSyncDurationCount:4,liveMaxLatencyDurationCount:10,maxBufferLength:20,backBufferLength:10/g,
    "liveSyncDurationCount:4,liveMaxLatencyDurationCount:14,maxBufferLength:30,maxMaxBufferLength:60,backBufferLength:15,maxBufferHole:0.5,highBufferWatchdogPeriod:2,enableWorker:!0,lowLatencyMode:!1",
  );

  // 2. Hide Connecting status instantly when manifest is parsed or fragment buffered
  js = js.replace(
    /xp\.on\(mp\.Events\.MANIFEST_PARSED,\(\)=>\{Tp\(``\),\$\.play\(\)\.catch\(\(\)=>\{\}\)\}\)/g,
    "xp.on(mp.Events.MANIFEST_PARSED,()=>{Tp(``);$.play().catch(()=>{})}),xp.on(mp.Events.FRAG_BUFFERED,()=>{Tp(``)})",
  );

  // 2b. Debounced Buffering Indicator: Clean debounce without artificial frame-nudging micro-stutter
  js = js.replace(
    /\$\.addEventListener\(`waiting`,\(\)=>\{vp===`hls`&&Tp\(`Buffering…`\)\}\)/g,
    "(()=>{var _b; $.addEventListener(`waiting`,()=>{clearTimeout(_b);_b=setTimeout(()=>{if(vp===`hls`&&($.paused||$.readyState<3)){Tp(`Buffering…`)}},1800)}); $.addEventListener(`playing`,()=>{clearTimeout(_b);Tp(``)}); $.addEventListener(`timeupdate`,()=>{if($.currentTime>0&&!$.paused){clearTimeout(_b);if(gp)Tp(``)}})})()",
  );

  // 3. WebRTC Multi-Cloud STUN Redundancy: Google STUN 1 + 2 + Cloudflare STUN for instant 0ms ICE
  js = js.replace(
    /urls:`stun:stun1\.l\.google\.com:19302`/g,
    "urls:[`stun:stun1.l.google.com:19302`,`stun:stun2.l.google.com:19302`,`stun:stun.cloudflare.com:3478`]",
  );

  // 4. WebRTC Jitter Resilience: Do not terminate peer connection on transient 'disconnected' state
  js = js.replace(
    /\[`failed`,`disconnected`,`closed`\]\.includes\(i\?\.state\)/g,
    "[`failed`,`closed`].includes(i?.state)",
  );

  // 5. CRITICAL FIX: Prevent AntMedia SDK from overwriting ?target=... / ?upstream=... with ?target=edge
  js = js.replace(
    /\[`origin`,`edge`\]\.includes\(t\.searchParams\.get\(`target`\)\)\|\|\(t\.searchParams\.set\(`target`,this\.webrtcadaptor\.isPlayMode\?`edge`:`origin`\),this\.websocketURL=t\.toString\(\)\)/g,
    "void 0",
  );

  // 6. Auto-renew play token via Op(!1,!0) if _p is empty instead of failing with 'no play token'
  js = js.replace(
    /async function kp\(e=\(\)=>!0\)\{if\(!Q\.oneTimeToken\)return _p;/g,
    "async function kp(e=()=>!0){if(!Q.oneTimeToken&&_p)return _p;",
  );

  // 7. Freeze detector: increase freeze threshold to 120s (stops false reload loops)
  js = js.replace(/Q\.freezeSeconds/g, "120");
  js = js.replace(/Vp>=Q\.freezeSeconds/g, "Vp>=120");

  // 8. Devtools detector: neutralize debugger loops and docking traps
  js = js.replace(/Q\.devtoolsGuard/g, "false");
  js = js.replace(/devtoolsGuard:!0/g, "devtoolsGuard:!1");

  // 9. Suppress window redirect traps cleanly with void 0 (keeps valid JS syntax - no SyntaxError!)
  js = js.replace(
    /location\.replace\(window\.top===window\?Q\.devtoolsRedirect:Q\.blockedUrl\)/g,
    "void 0",
  );

  // 10. Prevent false session kill on transient ping 403 or error
  js = js.replace(
    /if\(n\.status===403\)return Ap\(`This session has ended\.`\);/g,
    "if(n.status===403){console.warn('Ping 403 ignored');return true;}",
  );

  // 11. Fix TypeError: Invalid URL in HLS player when Q.hlsUrl is a relative path
  js = js.replace(/new URL\(e,Q\.hlsUrl\)/g, "new URL(e,window.location.href)");

  // 12. Fix WebSocket relative URL resolution for proxied WebRTC tunnels
  js = js.replace(
    /websocket_url:Q\.wsUrl/g,
    'websocket_url:(Q.wsUrl && Q.wsUrl.startsWith("/") ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host + Q.wsUrl : Q.wsUrl)',
  );

  // 13. Fast 500ms WebRTC retry instead of long multi-second backoff
  js = js.replace(
    /Math\.min\(1e3\*Mp,4e3\)/g,
    "500",
  );

  _cachedSportsPlayerJs = js;
  console.log(
    `[SportsEngine] Loaded & optimized sports_player.js (${(js.length / 1024).toFixed(1)} KB) into RAM`,
  );
  return _cachedSportsPlayerJs;
}


// 2. Resolve internal exchange event ID to real Betfair event ID
async function resolveBetfairEventId(rawId, sportId = "4") {
  const streamId = String(rawId || "").trim();

  // If already an 7-10 digit Betfair ID, return immediately
  if (/^\d{7,10}$/.test(streamId)) {
    return streamId;
  }

  // 20wickets match ID mapping: starts with 8000 (e.g. 8000036223050 -> 36223050)
  if (streamId.length >= 12 && streamId.startsWith("8000")) {
    const stripped = String(Number(streamId.slice(4)));
    if (/^\d{6,10}$/.test(stripped)) {
      return stripped;
    }
  }

  // Large numeric 12-14 digit ID starting with 8e12
  const numId = Number(streamId);
  if (!isNaN(numId) && numId >= 8e12 && numId < 9e12) {
    const stripped = String(numId - 8e12);
    if (/^\d{6,10}$/.test(stripped)) {
      return stripped;
    }
  }

  // Check local RAM cache
  if (betfairIdCache.has(streamId)) {
    return betfairIdCache.get(streamId);
  }

  // Check Redis cache
  const redisCached = await redisClient.get(`sports:betfair_id:${streamId}`);
  if (redisCached) {
    betfairIdCache.set(streamId, redisCached);
    return redisCached;
  }

  // Query CBTF/Startexch/Nice444/Shan444 getMarketsEventList with `key: "2"` to extract Betfair ID
  const providerList = ["nice444", "shan444", "cbtf", "startexch", "asstarplay", "boat444"];
  const session = getSessionForTable(streamId);

  for (const provKey of providerList) {
    const prov = PROVIDERS[provKey];
    if (!prov) continue;
    try {
      // 1. Direct fetch first without proxy (Zero proxy bandwidth, 200ms resolution!)
      let res = await directFetch(
        `${prov.base}/api/exchange/markets/getMarketsEventList`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: prov.base,
            Referer: `${prov.base}/`,
            "User-Agent": UA,
            ...MOBILE_HEADERS,
          },
          body: JSON.stringify({ eventId: streamId, sportId: String(sportId), key: "2" }),
          timeout: 3000,
        },
      ).catch(() => null);

      if (!res || !res.ok) {
        const sportsAcc = getAccountForSports(streamId, provKey);
        const targetSession = sportsAcc?.session || session;
        const token = await getAuthToken(provKey, false, sportsAcc);
        res = await proxyFetch(
          `${prov.base}/api/exchange/markets/getMarketsEventList`,
          {
            method: "POST",
            session: targetSession,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
              Origin: prov.base,
              Referer: `${prov.base}/`,
              "User-Agent": UA,
              ...MOBILE_HEADERS,
            },
            body: JSON.stringify({ eventId: streamId, sportId: String(sportId), key: "2" }),
            timeout: 6000,
          },
        );
      }

      const d = await res.json();
      const rawData = d?.data?.data || d?.data || {};
      const matchOdds = Array.isArray(rawData.matchOddsData)
        ? rawData.matchOddsData[0]
        : null;
      const bookmaker = Array.isArray(rawData.bookmakersData)
        ? rawData.bookmakersData[0]
        : null;
      const resolved =
        matchOdds?.eventId || bookmaker?.eventId || rawData.streamId;

      if (resolved && /^\d{6,10}$/.test(String(resolved))) {
        const betfairId = String(resolved);
        betfairIdCache.set(streamId, betfairId);
        await redisClient.set(
          `sports:betfair_id:${streamId}`,
          betfairId,
          3600 * 4,
        );
        console.log(
          `[SportsEngine] Resolved internal match ID ${streamId} -> Betfair ID ${betfairId}`,
        );
        return betfairId;
      }
    } catch (e) {
      console.warn(
        `[SportsEngine] Provider ${prov.name} market resolution error for ${streamId}:`,
        e.message,
      );
    }
  }

  // Fallback to original streamId
  return streamId;
}

// 3. Multi-Provider Sports WatchLink Resolver
async function getSportsWatchUrl(
  rawEventId,
  sportId = "4",
  forceFresh = false,
) {
  const betfairId = await resolveBetfairEventId(rawEventId, sportId);
  const cacheKey = `sports_watchlink:${betfairId}`;

  if (!forceFresh) {
    // 1. Check RAM Cache
    const ramCached = sportsWatchLinkCache.get(cacheKey);
    if (ramCached && Date.now() < ramCached.expiresAt) {
      return ramCached;
    }

    // 2. Check Redis Cache
    const redisCached = await redisClient.get(cacheKey);
    if (
      redisCached &&
      redisCached.url &&
      Date.now() < (redisCached.expiresAt || 0)
    ) {
      sportsWatchLinkCache.set(cacheKey, redisCached);
      return redisCached;
    }
  }

  const session = getSessionForTable(betfairId);
  const providerList = ["nice444", "shan444", "boat444", "cbtf", "startexch", "asstarplay"];

  for (const provKey of providerList) {
    const provider = PROVIDERS[provKey];
    if (!provider || !providerManager.isAvailable(provKey)) continue;

    try {
      const result = await providerManager.schedule(
        provKey,
        betfairId,
        async () => {
          const sportsAcc = getAccountForSports(betfairId, provKey);
          const targetSession = sportsAcc?.session || session;
          const token = await getAuthToken(provKey, false, sportsAcc);
          const proxyUrl =
            process.env.UPSTREAM_PROXY_URL ||
            process.env.HTTPS_PROXY ||
            process.env.HTTP_PROXY;

          let res = null;
          if (proxyUrl) {
            res = await proxyFetch(
              `${provider.base}/api/exchange/streaming/exchEventsWatchLink`,
              {
                method: "POST",
                session: targetSession,
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${token}`,
                  Origin: provider.base,
                  Referer: `${provider.base}/`,
                  "User-Agent": UA,
                  ...MOBILE_HEADERS,
                },
                body: JSON.stringify({
                  streamId: betfairId,
                  timestamp: Date.now(),
                }),
                timeout: 8000,
              },
            );
          } else {
            res = await directFetch(
              `${provider.base}/api/exchange/streaming/exchEventsWatchLink`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${token}`,
                  Origin: provider.base,
                  Referer: `${provider.base}/`,
                  "User-Agent": UA,
                  ...MOBILE_HEADERS,
                },
                body: JSON.stringify({
                  streamId: betfairId,
                  timestamp: Date.now(),
                }),
                timeout: 4000,
              },
            ).catch(() => null);
          }

          const data = await res.json();
          if (data?.data?.url) {
            providerManager.recordSuccess(provKey);
            const ttlSec = resolveWatchLinkTtl(data.data.url, 600); // 10 minutes cache
            const sportsData = {
              url: data.data.url,
              provider: provider.name,
              provKey: provKey,
              origin: provider.base,
              streamId: betfairId,
              session: targetSession,
              account: sportsAcc?.user || "default",
              expiresAt: Date.now() + ttlSec * 1000,
            };

            await redisClient.set(cacheKey, sportsData, ttlSec);
            sportsWatchLinkCache.set(cacheKey, sportsData);
            console.log(
              `[SportsEngine] Acquired sports watch link from ${provider.name} for ${betfairId} (Session #${targetSession}, Account: ${sportsAcc?.user}): ${data.data.url}`,
            );
            return sportsData;
          }

          if (res.status === 401) {
            await invalidateAuthToken(provKey);
          }
          if (res.status === 429) {
            providerManager.tripCooldown(
              provKey,
              30000,
              "HTTP 429 on sports watch link",
            );
          }
          throw new Error(
            data?.meta?.message || `No stream URL in ${provider.name} response`,
          );
        },
      );

      if (result && result.url) {
        return result;
      }
    } catch (err) {
      console.warn(
        `[SportsEngine] Watchlink error on ${provider.name} for ${betfairId}:`,
        err.message,
      );
    }
  }

  throw new Error(
    `No live TV coverage currently available for sports event ${rawEventId}`,
  );
}

// 4. Transform Sports Player HTML for Zero-Latency Local Playback
function transformSportsHtml(html, watchUrl, eventId, providerOrigin, session, prewarmedData = null) {
  // Clean 3-4s Loader Spinner + Video Styling + Watermark Purge
  const sportsStyle = `
    <style>
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        width: 100% !important;
        height: 100% !important;
        overflow: hidden !important;
        background: #000 !important;
        position: relative !important;
      }
      #video, video {
        width: 100% !important;
        height: 100% !important;
        object-fit: contain !important;
        background: #000 !important;
      }
      #status {
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
        justify-content: center !important;
        gap: 10px !important;
        background: rgba(0,0,0,0.85) !important;
        color: #cbd5e1 !important;
        font-size: 13px !important;
        font-weight: 500 !important;
      }
      #status[hidden] {
        display: none !important;
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
      #status::before {
        content: "" !important;
        width: 28px !important;
        height: 28px !important;
        border: 3px solid rgba(16, 185, 129, 0.25) !important;
        border-top-color: #10b981 !important;
        border-radius: 50% !important;
        animation: cstv-spin 0.8s linear infinite !important;
      }
      @keyframes cstv-spin {
        to { transform: rotate(360deg); }
      }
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

  // Smart Canary Watchdog: Only monitors AFTER stream has actually started playing (never interrupts initial 3-4s load)
  const sportsCanaryScript = `
    <script id="sportsCanary">
      (function() {
        var _eventId = ${JSON.stringify(String(eventId || ""))};
        var _everPlayed = false;
        var _lastTime = -1;
        var _freezeCounter = 0;
        var _isEvicting = false;

        function notifySportsEvict(reason) {
          if (_isEvicting || !window.fetch) return;
          _isEvicting = true;
          console.warn('[Sports Canary] Stalled match stream detected (' + reason + '). Auto-evicting...');
          fetch('/api/stream/sports/evict', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ eventId: _eventId, reason: reason })
          }).then(function(r) { return r.json(); }).then(function(d) {
            if (d && d.ok) {
              setTimeout(function() { window.location.reload(); }, 400);
            } else { _isEvicting = false; }
          }).catch(function() { _isEvicting = false; });
        }

        function checkSportsHeartbeat() {
          var v = document.querySelector('video');
          if (!v || document.hidden) return;
          if ((v.readyState >= 1 && (v.currentTime > 0 || v.srcObject)) || !v.paused) {
            if (!_everPlayed) {
              _everPlayed = true;
              var st = document.getElementById('status');
              if (st) {
                st.hidden = true;
                st.style.display = 'none';
              }
            }
          }
          if (!_everPlayed || v.paused || v.ended) return;

          var frameMetric = (v.getVideoPlaybackQuality && v.getVideoPlaybackQuality().totalVideoFrames) || v.currentTime;
          if (frameMetric === _lastTime) {
            _freezeCounter++;
            if (_freezeCounter >= 25) {
              _freezeCounter = 0;
              notifySportsEvict('sports_video_frozen_25s');
            }
          } else {
            _freezeCounter = 0;
            _lastTime = frameMetric;
          }
        }

        window.addEventListener('load', function() {
          setInterval(checkSportsHeartbeat, 500);
          var v = document.querySelector('video');
          if (v) {
            var hideStatus = function() {
              _everPlayed = true;
              _freezeCounter = 0;
              var st = document.getElementById('status');
              if (st) {
                st.hidden = true;
                st.style.display = 'none';
              }
            };
            v.addEventListener('playing', hideStatus);
            v.addEventListener('canplay', hideStatus);
            v.addEventListener('loadeddata', hideStatus);
            v.addEventListener('timeupdate', function() {
              if (v.currentTime > 0) hideStatus();
            });
          }
        });
      })();
    </script>
  `;
  html = html.replace(
    "</head>",
    `${sportsStyle}\n${sportsCanaryScript}\n</head>`,
  );

  // Extract and tune cfg JSON specifically for Sports
  const cfgMatch = html.match(
    /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
  );
  if (cfgMatch) {
    try {
      const originalCfg = JSON.parse(cfgMatch[1]);

      const fullPingUrl = originalCfg.pingUrl.startsWith("http")
        ? originalCfg.pingUrl
        : new URL(originalCfg.pingUrl, watchUrl).href;

      const proxiedPingUrl = `/api/stream/sports/proxy-ping?target=${encodeURIComponent(fullPingUrl)}&watchUrl=${encodeURIComponent(watchUrl)}&eventId=${encodeURIComponent(eventId)}&origin=${encodeURIComponent(providerOrigin || "https://cbtfexchange.com")}&session=${encodeURIComponent(session || "")}`;

      const modifiedCfg = {
        ...originalCfg,
        streamId: (prewarmedData && prewarmedData.streamId) || originalCfg.streamId || eventId || "SPORTS",
        pingUrl: proxiedPingUrl,
        flagUrl: "/api/stream/sports/dummy-flag",
        byeUrl: "/api/stream/sports/dummy-bye",
        devtoolsGuard: false,
        devtoolsRedirect: "",
        blockedUrl: "",
        home: "",
        freezeSeconds: 120, // 2 minutes freeze tolerance (prevents buffering reload loops)
        oneTimeToken: false, // Keep token alive (prevents loader freeze & allows HLS fallback)
        offlineRetry: 5,
        forceHls: false, // Native zero-latency WebRTC primary (just like Casino TV!)
        startMode: "webrtc",
        webrtcRetries: 3, // Full 3 retries (ensures WebRTC locks in without premature drop)
        webrtcTimeout: 12, // 12s WebRTC handshake (plenty of time for full ICE gathering on mobile 4G/5G)
        frameAllow: {
          enforce: false,
          outer: { apps: false, hosts: [], sites: [] },
          parent: { apps: false, hosts: [], sites: [] },
        },
      };

      if (prewarmedData) {
        if (prewarmedData.token) modifiedCfg.token = prewarmedData.token;
        if (prewarmedData.wsUrl) {
          modifiedCfg.wsUrl = getSportsProxiedWsUrl(prewarmedData.wsUrl, watchUrl);
        }
        if (prewarmedData.hlsUrl) {
          modifiedCfg.hlsUrl = buildSportsHlsProxyUrl(
            prewarmedData.hlsUrl,
            eventId,
            prewarmedData.token,
          );
        }
        if (prewarmedData.streamId) {
          modifiedCfg.streamId = prewarmedData.streamId;
        }
      }

      html = html.replace(
        /<script type="application\/json" id="cfg">[^<]+<\/script>/,
        `<script type="application/json" id="cfg">${JSON.stringify(modifiedCfg)}</script>`,
      );
    } catch (e) {
      console.error("[SportsEngine] Error transforming sports cfg:", e.message);
    }
  }

  // Rewrite script source to instant local RAM asset
  const ts = Date.now();
  html = html.replace(
    /src=["'](?:https?:\/\/[^/]+)?\/player\/player\.js[^"']*["']/g,
    `src="/api/stream/sports/player-assets/sports-player.js?v=${ts}"`,
  );

  // Client runtime patch with Master Guard Anti-Theft Protection
  const allowedOriginsJson = JSON.stringify(
    securityEngine.getAllowedDomainsList(),
  );
  const clientPatch = `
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
            get: function() { return ['https://cbtfexchange.com', 'https://startexch99.com', 'https://tv.ltve.live']; },
            configurable: true
          });
        } catch(e) {}
      })();
    </script>
  `;
  html = html.replace("</body>", `${clientPatch}</body>`);

  return html;
}

// 5. Clean, Ultra-Smooth Zero-Origin-Leak Sports Player Template
// Pristine video broadcast with zero watermark text and native sound toggle controls
function renderProtectedDirectPlayer(betfairId, eventId, sportId = "4") {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
  <title>Live Sports TV</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #000;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      -webkit-user-select: none;
      user-select: none;
    }
    .player-wrap {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #000;
      transform: translateZ(0);
      will-change: transform;
      backface-visibility: hidden;
    }
    #stream-frame {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      border: 0;
      background: #000;
      transform: translateZ(0);
      will-change: transform;
    }
    /* Notice & Ticker Shield: Sleek gradient barrier at the bottom to suppress any rogue text/tickers */
    #ticker-shield {
      position: absolute;
      z-index: 9;
      bottom: 0;
      left: 0;
      right: 0;
      height: 32px;
      pointer-events: none;
      background: linear-gradient(to top, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.5) 60%, rgba(0, 0, 0, 0) 100%);
    }
    /* Status Screen overlay: Clean minimalist fade */
    #status {
      position: absolute;
      inset: 0;
      z-index: 20;
      display: grid;
      place-items: center;
      color: #64748b;
      font-size: 14px;
      letter-spacing: 0.3px;
      pointer-events: none;
      background: #000;
      transition: opacity 0.4s ease-out;
    }
    #status.off {
      opacity: 0;
      visibility: hidden;
    }
  </style>
</head>
<body>
  <div class="player-wrap">
    <iframe id="stream-frame" src="/api/stream/sports/hop/${encodeURIComponent(betfairId)}" title="Live Broadcast" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen scrolling="no" referrerpolicy="no-referrer"></iframe>
    <div id="ticker-shield"></div>
    <div id="status">Connecting…</div>
  </div>

  <script>
    (function () {
      var betfairId = ${JSON.stringify(betfairId)};
      var fr = document.getElementById('stream-frame');
      var st = document.getElementById('status');

      // Hide connecting overlay smoothly once player boots
      var done = false;
      function hideStatus() {
        if (!done) {
          done = true;
          st.className = 'off';
          setTimeout(function () { st.hidden = true; }, 450);
        }
      }

      var loadCount = 0;
      fr.onload = function () {
        loadCount++;
        if (loadCount >= 2) {
          setTimeout(hideStatus, 800);
        }
      };
      setTimeout(hideStatus, 4000);
    })();
  </script>
</body>
</html>`;
}

// 6. Native Minimalist Unavailable Screen matching original provider
function renderNoTvHtml(matchName = "") {
  const title = String(matchName || "Live Match").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Sports TV</title>
      <style>
        * { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          width: 100%;
          height: 100%;
          background: #090d16;
          color: #94a3b8;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          display: flex;
          align-items: center;
          justify-content: center;
          text-align: center;
          overflow: hidden;
        }
        .container {
          max-width: 440px;
          padding: 24px;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 12px;
        }
        .icon-wrap {
          width: 48px;
          height: 48px;
          border-radius: 14px;
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 22px;
        }
        .badge {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 11px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.5px;
          padding: 4px 10px;
          border-radius: 9999px;
          background: rgba(234, 179, 8, 0.12);
          color: #facc15;
          border: 1px solid rgba(234, 179, 8, 0.25);
        }
        .badge i {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #facc15;
        }
        .title {
          font-size: 14px;
          font-weight: 600;
          color: #f1f5f9;
          letter-spacing: -0.2px;
          line-height: 1.4;
          max-width: 380px;
        }
        .desc {
          font-size: 12px;
          color: #64748b;
          line-height: 1.5;
          margin: 0;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="icon-wrap">📡</div>
        <div class="badge"><i></i> Live Odds & Match In-Play</div>
        <div class="title">${title}</div>
        <p class="desc">No active satellite video broadcast upstream for this event.<br>Live scoreboards, match odds & market trading are active.</p>
      </div>
    </body>
    </html>
  `;
}

// -------------------------------------------------------------
// ROUTES
// -------------------------------------------------------------

// 1. Telemetry sinks
router.all("/dummy-flag", (req, res) => res.status(200).json({ ok: true }));
router.all("/dummy-bye", (req, res) => res.status(200).json({ ok: true }));

// 2. High-speed local sports player script (Serves in 0ms directly from RAM)
router.get("/player-assets/sports-player.js", (req, res) => {
  try {
    const script = getPatchedSportsPlayerJs();
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.send(script);
  } catch (err) {
    console.error(
      "[SportsEngine] Error serving sports player script:",
      err.message,
    );
    res.status(500).send("/* Error loading sports player script */");
  }
});

// 3. Live Sports Events List (Cricket, Football, Tennis) - 60s Cache & In-Flight Deduplication
router.get("/events", async (req, res) => {
  // Check RAM Cache (60s TTL)
  if (sportsEventsCache.data && Date.now() < sportsEventsCache.expiresAt) {
    return res.json({
      success: true,
      count: sportsEventsCache.data.length,
      events: sportsEventsCache.data,
    });
  }

  // Deduplicate in-flight upstream fetches across all concurrent clients
  if (inFlightSportsEvents) {
    try {
      const data = await inFlightSportsEvents;
      return res.json({
        success: true,
        count: data?.length || 0,
        events: data || [],
      });
    } catch (_) {}
  }

  inFlightSportsEvents = (async () => {
    // Check Redis distributed cache
    try {
      const redisEvents = await redisClient.get("sports:events_list");
      if (redisEvents && Array.isArray(redisEvents) && redisEvents.length > 0) {
        sportsEventsCache.data = redisEvents;
        sportsEventsCache.expiresAt = Date.now() + 60000;
        return redisEvents;
      }
    } catch (_) {}

    const providerList = ["nice444", "cbtf", "startexch", "asstarplay"];
    const sportNames = {
      1: "Soccer",
      2: "Tennis",
      4: "Cricket",
      7: "Horse Racing",
    };

    for (const provKey of providerList) {
      try {
        const provider = PROVIDERS[provKey];
        // 1. Ultra-fast direct fetch without proxy (Zero proxy bandwidth, <800ms load time)
        let upstreamRes = await directFetch(
          `${provider.base}/api/exchange/market/matchodds/allEventsList`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: provider.base,
              Referer: `${provider.base}/`,
              "User-Agent": UA,
              ...MOBILE_HEADERS,
            },
            body: JSON.stringify({}),
            timeout: 3500,
          },
        ).catch(() => null);

        // Fallback to proxyFetch only if direct fails
        if (!upstreamRes || !upstreamRes.ok) {
          const token = await getAuthToken(provKey);
          upstreamRes = await proxyFetch(
            `${provider.base}/api/exchange/market/matchodds/allEventsList`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
                Origin: provider.base,
                Referer: `${provider.base}/`,
                "User-Agent": UA,
                ...MOBILE_HEADERS,
              },
              body: JSON.stringify({}),
              timeout: 6000,
            },
          );
        }

        const d = await upstreamRes.json();
        const result = [];

        if (d?.data) {
          for (const [sId, list] of Object.entries(d.data)) {
            if (Array.isArray(list)) {
              for (const ev of list) {
                const eid = String(ev.exEventId || ev._id || "");
                const name = (ev.eventName || "").trim();
                if (!eid || !name) continue;

                const isInPlay = Boolean(
                  ev?.oddsData?.inPlay ?? ev?.inPlay ?? false,
                );
                const isStreaming = Boolean(ev?.isStreaming ?? false);
                const hasCachedLink = sportsWatchLinkCache.has(`sports_watchlink:${eid}`);
                const hasTv = isStreaming || hasCachedLink;
                result.push({
                  id: eid,
                  name: name,
                  sportId: String(sId),
                  sportName: sportNames[sId] || "Other Sport",
                  tournament: ev.tournamentName || "",
                  inPlay: isInPlay,
                  isStreaming: isStreaming,
                  hasTv: hasTv,
                  eventTime: ev.eventTime || "",
                  tv: hasTv,
                });
              }
            }
          }
        }

        if (result.length > 0) {
          // Prioritize confirmed TV feeds, then in-play matches at the top
          result.sort((a, b) => {
            if (a.hasTv && !b.hasTv) return -1;
            if (!a.hasTv && b.hasTv) return 1;
            if (a.inPlay && !b.inPlay) return -1;
            if (!a.inPlay && b.inPlay) return 1;
            return 0;
          });

          sportsEventsCache.data = result;
          sportsEventsCache.expiresAt = Date.now() + 60000; // 60s cache
          await redisClient
            .set("sports:events_list", result, 60)
            .catch(() => {});
          return result;
        }
      } catch (err) {
        console.warn(
          `[SportsEngine] Failed to fetch events from ${provKey}:`,
          err.message,
        );
      }
    }
    return sportsEventsCache.data || [];
  })();

  try {
    const data = await inFlightSportsEvents;
    return res.json({
      success: true,
      count: data?.length || 0,
      events: data || [],
    });
  } finally {
    inFlightSportsEvents = null;
  }
});

// 3b. Dedicated Clean Hop Gateway (Direct to Sports Player - Zero Third-Party Leak)
router.get("/hop/:betfairId", (req, res) => {
  let id = String(req.params.betfairId || "").replace(/\D/g, "");
  if (id.length >= 12 && id.startsWith("8000")) {
    id = String(Number(id.slice(4)));
  }

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Permissions-Policy", "unload=*");

  res.send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <style>html,body{margin:0;height:100%;background:#000;overflow:hidden;}</style>
</head>
<body>
<script>
var id = ${JSON.stringify(id)};
if (id) {
  location.replace('/api/stream/sports/player/' + id);
}
</script>
</body>
</html>`);
});

// 4. Dedicated Sports TV Player Iframe
router.get("/player/:eventId", async (req, res) => {
  const { eventId } = req.params;
  const sportId = req.query.sportId || "4";
  const engine = String(req.query.engine || "direct").toLowerCase();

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

  const matchNameParam = req.query.name || (sportsEventsCache.data && sportsEventsCache.data.find(e => e.id === eventId)?.name) || "";

  // Dedicated Multi-Provider Sports TV Stream Relay Engine
  const cacheKey = `sports_player_${eventId}`;

  // Resolve active cached play token if available
  let activeTokenObj = sportsTokenCache.get(eventId);
  if (!isSportsTokenValid(activeTokenObj)) {
    try {
      const rTok = await redisClient.get(`table_token:sports:${eventId}`);
      if (isSportsTokenValid(rTok)) {
        activeTokenObj = rTok;
        sportsTokenCache.set(eventId, rTok);
      } else {
        activeTokenObj = null;
      }
    } catch (_) {
      activeTokenObj = null;
    }
  }

  // 1. Check local RAM cache (serves in 0ms ONLY if we also have a fresh non-expired token!)
  const cached = sportsPlayerCache.get(cacheKey);
  if (
    cached &&
    Date.now() < cached.expiresAt &&
    cached.html &&
    !cached.html.includes("Live TV Feed Not Available") &&
    isSportsTokenValid(activeTokenObj)
  ) {
    const freshHtml = injectSportsTokenIntoHtml(cached.html, activeTokenObj, eventId);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Permissions-Policy", "unload=*");
    res.setHeader(
      "Content-Security-Policy",
      securityEngine.getFrameAncestorsCSP(),
    );
    return res.send(freshHtml);
  }

  // 2. Check distributed Redis cache (ONLY if valid token exists!)
  if (isSportsTokenValid(activeTokenObj)) {
    const redisHtml = await redisClient.get(`html:sports:${eventId}`);
    if (redisHtml && typeof redisHtml === "string" && redisHtml.includes("cfg")) {
      const freshHtml = injectSportsTokenIntoHtml(redisHtml, activeTokenObj, eventId);
      sportsPlayerCache.set(cacheKey, {
        html: freshHtml,
        expiresAt: Date.now() + SPORTS_HTML_TTL,
      });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );
      return res.send(freshHtml);
    }
  }

  // 3. In-flight single-flight deduplication (Process local)
  if (inFlightSportsPlayers.has(eventId)) {
    try {
      const html = await inFlightSportsPlayers.get(eventId);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Permissions-Policy", "unload=*");
      res.setHeader(
        "Content-Security-Policy",
        securityEngine.getFrameAncestorsCSP(),
      );
      return res.send(html);
    } catch (_) {}
  }

  // 4. Cluster Distributed Mutex + Pub/Sub instant deduplication across PM2 workers
  const clusterLockKey = `sports_player:${eventId}`;
  const acquiredLock = await redisClient.acquireLock(clusterLockKey, 15);
  if (!acquiredLock) {
    // Another worker is already fetching this match! Wait via Pub/Sub (instant ~1ms wake up)
    const unlocked = await redisClient.waitForLock(clusterLockKey, 10000, 200);
    if (unlocked) {
      const redisHtmlAfterWait = await redisClient.get(`html:sports:${eventId}`);
      if (redisHtmlAfterWait && typeof redisHtmlAfterWait === "string" && redisHtmlAfterWait.includes("cfg")) {
        const freshHtml = injectSportsTokenIntoHtml(redisHtmlAfterWait, activeTokenObj, eventId);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Permissions-Policy", "unload=*");
        res.setHeader(
          "Content-Security-Policy",
          securityEngine.getFrameAncestorsCSP(),
        );
        return res.send(freshHtml);
      }
    }
  }

  const task = (async () => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(
          `[SportsEngine] Fetching Betfair/LTVE sports player for match ${eventId} (attempt ${attempt})`,
        );

        // Use forceFresh on attempt 2
        const watchData = await getSportsWatchUrl(
          eventId,
          sportId,
          attempt > 1,
        );
        const watchUrl = watchData.url;
        const referer = watchData.origin
          ? `${watchData.origin}/`
          : "https://nice444.com/";
        const session = watchData.session || getSessionForTable(eventId);

        // 1. Direct fetch first (0 proxy bandwidth!)
        let pageRes = await directFetch(watchUrl, {
          headers: {
            "User-Agent": UA,
            Referer: referer,
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
          timeout: 4000,
        }).catch(() => null);

        // 2. Fallback to proxyFetch only if direct fetch failed
        if (!pageRes || !pageRes.ok) {
          pageRes = await proxyFetch(watchUrl, {
            session,
            headers: {
              "User-Agent": UA,
              Referer: referer,
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
            timeout: 8000,
          });
        }

        if (pageRes.status === 403 || pageRes.status === 404 || !pageRes.ok) {
          console.warn(
            `[SportsEngine] Upstream watchUrl returned status ${pageRes.status} on session #${session}. Rotating session...`,
          );
          rotateTableSession(eventId, `WatchUrl HTTP ${pageRes.status}`);
          // Clear cached watchlink so attempt 2 generates a fresh one
          sportsWatchLinkCache.delete(
            `sports_watchlink:${watchData.streamId || eventId}`,
          );
          await redisClient
            .del(`sports_watchlink:${watchData.streamId || eventId}`)
            .catch(() => {});

          if (attempt === 1) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          return renderNoTvHtml(matchNameParam);
        }

        const rawHtml = await pageRes.text();
        if (
          rawHtml.includes("Stream unavailable") ||
          rawHtml.includes("Access blocked")
        ) {
          console.warn(
            `[SportsEngine] Upstream indicated stream unavailable or blocked`,
          );
          if (attempt === 1) {
            rotateTableSession(eventId, "Stream unavailable");
            continue;
          }
          return renderNoTvHtml(matchNameParam);
        }

        // Instant Pre-Warm Ping Handshake: Acquire JWT token and stream info immediately
        let prewarmedData = null;
        const cfgMatch = rawHtml.match(
          /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
        );
        if (cfgMatch) {
          try {
            const rawCfg = JSON.parse(cfgMatch[1]);
            const targetPingUrl = rawCfg.pingUrl.startsWith("http")
              ? rawCfg.pingUrl
              : new URL(rawCfg.pingUrl, watchUrl).href;

            const pingRes = await proxyFetch(targetPingUrl, {
              method: "POST",
              session,
              headers: {
                "Content-Type": "application/json",
                Origin: new URL(targetPingUrl).origin,
                Referer: watchUrl,
                "User-Agent": UA,
                Accept: "*/*",
                "Sec-Fetch-Dest": "empty",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Site": "same-origin",
              },
              body: JSON.stringify({
                sid: rawCfg.sid,
                mode: "connecting",
                init: true,
                token: true,
                page: referer,
                tz: "Asia/Kolkata",
                tzo: 330,
              }),
              timeout: 6000,
            }).catch(() => null);

            if (pingRes && pingRes.ok) {
              const pingJson = await pingRes.json().catch(() => null);
              if (pingJson && pingJson.token) {
                prewarmedData = pingJson;
                const expMs = resolveSportsTokenExpiry(pingJson.token);
                const ttlSec = Math.max(20, Math.floor((expMs - Date.now()) / 1000));
                const tokenEntry = {
                  token: pingJson.token,
                  wsUrl: pingJson.wsUrl,
                  hlsUrl: pingJson.hlsUrl,
                  streamId: pingJson.streamId || watchData.streamId || eventId,
                  timestamp: Date.now(),
                  expiresAt: expMs,
                };
                sportsTokenCache.set(eventId, tokenEntry);
                sportsTokenCache.set(targetPingUrl, tokenEntry);
                await redisClient
                  .set(`table_token:sports:${eventId}`, tokenEntry, ttlSec)
                  .catch(() => {});
                console.log(
                  `[SportsEngine] Pre-warm ping successful! Injected valid token into sports player for ${eventId} (TTL: ${ttlSec}s)`,
                );
              }
            }
          } catch (e) {
            console.warn(
              `[SportsEngine] Pre-warm ping warning for ${eventId}:`,
              e.message,
            );
          }
        }

        const transformedHtml = transformSportsHtml(
          rawHtml,
          watchUrl,
          eventId,
          watchData.origin,
          session,
          prewarmedData,
        );

        // Cache player HTML in RAM and Redis matching the token expiry window
        const sportsTtlSec = prewarmedData?.token ? Math.max(20, Math.min(Math.floor((resolveSportsTokenExpiry(prewarmedData.token) - Date.now()) / 1000), 60)) : Math.round(SPORTS_HTML_TTL / 1000);
        sportsPlayerCache.set(cacheKey, {
          html: transformedHtml,
          expiresAt: Date.now() + sportsTtlSec * 1000,
        });
        await redisClient.set(
          `html:sports:${eventId}`,
          transformedHtml,
          sportsTtlSec,
        );
        return transformedHtml;
      } catch (err) {
        const isNoTv =
          err.message &&
          (err.message.includes("No live TV") ||
            err.message.includes("Stream not found") ||
            err.message.includes("Unable to create watch link") ||
            err.message.includes("No stream URL") ||
            err.message.includes("422") ||
            err.message.includes("404"));
        if (isNoTv) {
          console.log(
            `[SportsEngine] Match ${eventId} has no active satellite broadcast feed upstream (${err.message}).`,
          );
          return renderNoTvHtml(matchNameParam);
        }

        console.error(
          `[SportsEngine Error] Attempt ${attempt} for ${eventId}:`,
          err.message,
        );
        if (attempt === 1) {
          rotateTableSession(eventId, "Exception retry");
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        return renderNoTvHtml(matchNameParam);
      }
    }
    return renderNoTvHtml(matchNameParam);
  })();

  inFlightSportsPlayers.set(eventId, task);
  try {
    const finalHtml = await task;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Permissions-Policy", "unload=*");
    res.setHeader(
      "Content-Security-Policy",
      securityEngine.getFrameAncestorsCSP(),
    );
    return res.send(finalHtml);
  } finally {
    inFlightSportsPlayers.delete(eventId);
    if (acquiredLock) {
      await redisClient.releaseLock(clusterLockKey).catch(() => {});
    }
  }
});

// 4b. Unified Sports Stream Eviction & Autonomous Re-Harvesting Trigger
router.all("/evict", express.json(), async (req, res) => {
  const eventId = String(req.body?.eventId || req.query?.eventId || "").trim();
  const reason = String(req.body?.reason || "sports_canary_evict").trim();
  if (!eventId) {
    return res.status(400).json({ ok: false, error: "Missing eventId" });
  }

  console.warn(
    `[Sports Evict] ⚡ Evicting cache for ${eventId} (Reason: ${reason})`,
  );
  try {
    const betfairId = betfairIdCache.get(eventId) || eventId;
    sportsWatchLinkCache.delete(`sports_watchlink:${eventId}`);
    sportsWatchLinkCache.delete(`sports_watchlink:${betfairId}`);
    sportsPlayerCache.delete(`sports_player_${eventId}`);
    sportsTokenCache.delete(eventId);
    inFlightSportsPlayers.delete(eventId);

    await redisClient.del(`sports_watchlink:${eventId}`).catch(() => {});
    await redisClient.del(`sports_watchlink:${betfairId}`).catch(() => {});
    await redisClient.del(`html:sports:${eventId}`).catch(() => {});
    await redisClient.del(`table_token:sports:${eventId}`).catch(() => {});

    // Broadcast eviction across all PM2 workers instantly via Pub/Sub
    redisClient.publish("sports:evict", { eventId, reason, ts: Date.now() }).catch(() => {});

    rotateTableSession(betfairId, `Sports eviction: ${reason}`);
    return res.json({
      ok: true,
      eventId,
      betfairId,
      reason,
      evictedAt: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Helper: Freshly harvest watchlink + ping token for a sports event on demand
async function refreshSportsPingSession(eventId, sportId = "4") {
  const watchData = await getSportsWatchUrl(eventId, sportId, true);
  const watchUrl = watchData.url;
  const referer = watchData.origin ? `${watchData.origin}/` : "https://cbtfexchange.com/";
  const session = watchData.session || getSessionForTable(eventId);

  const pageRes = await proxyFetch(watchUrl, {
    session,
    headers: {
      "User-Agent": UA,
      Referer: referer,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    timeout: 7000,
  });
  if (!pageRes || !pageRes.ok) {
    throw new Error(`WatchUrl HTTP ${pageRes?.status || "error"}`);
  }
  const rawHtml = await pageRes.text();
  const cfgMatch = rawHtml.match(
    /<script type="application\/json" id="cfg">([^<]+)<\/script>/,
  );
  if (!cfgMatch) {
    throw new Error("No cfg in watchUrl HTML");
  }
  const rawCfg = JSON.parse(cfgMatch[1]);
  const targetPingUrl = rawCfg.pingUrl.startsWith("http")
    ? rawCfg.pingUrl
    : new URL(rawCfg.pingUrl, watchUrl).href;

  const pingRes = await proxyFetch(targetPingUrl, {
    method: "POST",
    session,
    headers: {
      "Content-Type": "application/json",
      Origin: new URL(targetPingUrl).origin,
      Referer: watchUrl,
      "User-Agent": UA,
      Accept: "*/*",
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
    },
    body: JSON.stringify({
      sid: rawCfg.sid,
      mode: "connecting",
      init: true,
      token: true,
      page: referer,
      tz: "Asia/Kolkata",
      tzo: 330,
    }),
    timeout: 6000,
  });

  const pingJson = await pingRes.json().catch(() => null);
  if (pingJson && pingJson.token) {
    const expMs = resolveSportsTokenExpiry(pingJson.token);
    const ttlSec = Math.max(20, Math.floor((expMs - Date.now()) / 1000));
    const entry = {
      streamId: pingJson.streamId || watchData.streamId || eventId,
      token: pingJson.token,
      wsUrl: getSportsProxiedWsUrl(pingJson.wsUrl, watchUrl),
      hlsUrl: buildSportsHlsProxyUrl(pingJson.hlsUrl, eventId, pingJson.token),
      rawHlsUrl: pingJson.hlsUrl,
      rawWsUrl: pingJson.wsUrl,
      expiresAt: expMs,
    };
    sportsTokenCache.set(eventId, entry);
    sportsTokenCache.set(targetPingUrl, entry);
    await redisClient.set(`table_token:sports:${eventId}`, entry, ttlSec).catch(() => {});
    return entry;
  }
  return null;
}

// 5. Dedicated Sports Proxy-Ping (0ms Pre-Warmed Token Serving & Auto-Healing)
router.post("/proxy-ping", async (req, res) => {
  const access = await securityEngine.verifyAccess(req, "sports");
  if (!access.allowed) {
    return res.status(403).json({
      error: "Unauthorized: Domain or IP not whitelisted",
      reason: access.reason,
    });
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");

  const { target, watchUrl, origin, eventId } = req.query;
  const isInit = Boolean(req.body && req.body.init);
  const isTokenRequest = Boolean(req.body && req.body.token);

  // Resolve active token from RAM or Redis
  let cachedToken = sportsTokenCache.get(eventId || target);
  if (!cachedToken && eventId) {
    try {
      const rData = await redisClient.get(`table_token:sports:${eventId}`);
      if (rData && rData.token) {
        cachedToken = rData;
        sportsTokenCache.set(eventId, rData);
      }
    } catch (_) {}
  }

  // 1. FAST ZERO-PROXY RESPONDER FOR ROUTINE HEARTBEATS (!isInit && !isTokenRequest):
  if (!isInit && !isTokenRequest) {
    return res.status(200).json({
      ok: true,
      state: "live",
      streamId: cachedToken?.streamId || eventId || "SPORTS",
      token: cachedToken?.token || "",
      wsUrl: getSportsProxiedWsUrl(cachedToken?.wsUrl || ""),
      hlsUrl: buildSportsHlsProxyUrl(cachedToken?.hlsUrl || "", eventId, cachedToken?.token),
      stop: false,
    });
  }

  // 2. FAST ZERO-PROXY RESPONDER FOR INITIAL BOOT (isInit) OR TOKEN REQUEST WHEN VALID PRE-WARMED TOKEN EXISTS:
  // Eliminates duplicate init:true ping to tv.ltve.live (which can trigger 403/stop:true and wipe out streamId/wsUrl!)
  if (isSportsTokenValid(cachedToken) && cachedToken.streamId && (cachedToken.wsUrl || cachedToken.hlsUrl)) {
    return res.status(200).json({
      ok: true,
      state: "live",
      streamId: cachedToken.streamId,
      token: cachedToken.token,
      wsUrl: getSportsProxiedWsUrl(cachedToken.wsUrl),
      hlsUrl: buildSportsHlsProxyUrl(cachedToken.hlsUrl, eventId, cachedToken.token),
      stop: false,
    });
  }

  if (!target) {
    return res.status(400).json({ error: "Missing target parameter" });
  }

  const targetUrl = decodeURIComponent(target);
  const decodedWatchUrl = watchUrl ? decodeURIComponent(watchUrl) : targetUrl;
  const targetOrigin = new URL(targetUrl).origin;
  const pageOrigin = origin
    ? decodeURIComponent(origin)
    : "https://cbtfexchange.com/";
  const session = req.query.session
    ? parseInt(req.query.session, 10)
    : getSessionForTable(eventId || targetUrl);

  try {
    const payload = {
      ...req.body,
      init: isInit,
      token: true, // Always request active play token!
      page: pageOrigin,
      tz: req.body?.tz || "Asia/Kolkata",
      tzo: req.body?.tzo !== undefined ? req.body.tzo : 330,
    };

    // 1. Direct fetch first (0 proxy bandwidth!)
    let upstreamRes = await directFetch(targetUrl, {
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

    // 2. Fallback to proxyFetch only if direct fetch failed
    if (!upstreamRes || !upstreamRes.ok) {
      upstreamRes = await proxyFetch(targetUrl, {
        method: "POST",
        session,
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
    }

    const data = upstreamRes ? await upstreamRes.json().catch(() => null) : null;

    if (data && typeof data === "object" && data.token && !data.stop) {
      const resolvedWs = getSportsProxiedWsUrl(data.wsUrl, decodedWatchUrl);
      const resolvedHls = buildSportsHlsProxyUrl(data.hlsUrl, eventId, data.token);
      const expMs = resolveSportsTokenExpiry(data.token);
      const ttlSec = Math.max(20, Math.floor((expMs - Date.now()) / 1000));

      const tokenEntry = {
        streamId: data.streamId || cachedToken?.streamId || eventId,
        token: data.token,
        wsUrl: resolvedWs,
        hlsUrl: resolvedHls,
        rawHlsUrl: data.hlsUrl,
        rawWsUrl: data.wsUrl,
        expiresAt: expMs,
      };
      if (eventId) {
        sportsTokenCache.set(eventId, tokenEntry);
        await redisClient
          .set(`table_token:sports:${eventId}`, tokenEntry, ttlSec)
          .catch(() => {});
      }
      sportsTokenCache.set(targetUrl, tokenEntry);
      sportsPingCache.set(targetUrl, { data: { ...data, wsUrl: resolvedWs, hlsUrl: resolvedHls }, timestamp: Date.now() });

      return res.status(200).json({
        ok: true,
        state: data.state || "live",
        streamId: tokenEntry.streamId,
        token: tokenEntry.token,
        wsUrl: resolvedWs,
        hlsUrl: resolvedHls,
        stop: false,
      });
    }

    // 3. Auto-Heal on the fly if old watchUrl/sid expired or rejected:
    if (eventId) {
      console.warn(`[SportsEngine] Ping rejected/expired for ${eventId}, auto-refreshing session...`);
      const freshEntry = await refreshSportsPingSession(eventId, "4").catch(() => null);
      if (freshEntry && freshEntry.token) {
        return res.status(200).json({
          ok: true,
          state: "live",
          streamId: freshEntry.streamId,
          token: freshEntry.token,
          wsUrl: freshEntry.wsUrl,
          hlsUrl: freshEntry.hlsUrl,
          stop: false,
        });
      }
    }

    return res.status(200).json({
      ok: true,
      state: "live",
      streamId: cachedToken?.streamId || eventId || "SPORTS",
      token: cachedToken?.token || "",
      wsUrl: getSportsProxiedWsUrl(cachedToken?.wsUrl || ""),
      hlsUrl: buildSportsHlsProxyUrl(cachedToken?.hlsUrl || "", eventId, cachedToken?.token),
      stop: false,
    });
  } catch (err) {
    console.error("[SportsEngine] Proxy ping error:", err.message);
    return res.status(200).json({
      ok: true,
      state: "live",
      streamId: cachedToken?.streamId || eventId || "SPORTS",
      token: cachedToken?.token || "",
      wsUrl: getSportsProxiedWsUrl(cachedToken?.wsUrl || ""),
      hlsUrl: buildSportsHlsProxyUrl(cachedToken?.hlsUrl || "", eventId, cachedToken?.token),
      stop: false,
    });
  }
});

// 6. Sports Dedicated HLS Playlist Proxy (Direct First + Auto-Token Propagation)
router.get("/hls/live.m3u8", async (req, res) => {
  try {
    const { url, eventId } = req.query;
    let token = req.query.token;
    if (!url) return res.status(400).send("Missing url param");
    let upstreamUrl = decodeURIComponent(url);

    // Always resolve latest active play token if missing or stale
    if (eventId) {
      const cachedTok = sportsTokenCache.get(String(eventId));
      if (isSportsTokenValid(cachedTok)) {
        token = cachedTok.token;
      }
    }

    // Propagate authentication token into upstreamUrl
    if (token) {
      try {
        const u = new URL(upstreamUrl);
        u.searchParams.set("token", token);
        upstreamUrl = u.toString();
      } catch (_) {}
    }

    const fetchM3u8 = async (targetU) => {
      let body = "";
      try {
        const directRes = await directFetch(targetU, {
          headers: {
            "User-Agent": UA,
            Origin: "https://tv.ltve.live",
            Referer: "https://tv.ltve.live/",
          },
          timeout: 5000,
        });
        if (directRes.ok) {
          body = await directRes.text();
        }
      } catch (_) {}

      if (
        !body ||
        body.includes("403 Forbidden") ||
        body.includes("Access Denied")
      ) {
        const m3u8Res = await proxyFetch(targetU, {
          headers: {
            "User-Agent": UA,
            Origin: "https://tv.ltve.live",
            Referer: "https://tv.ltve.live/",
          },
          timeout: 7000,
        }).catch(() => null);
        if (m3u8Res && m3u8Res.ok) {
          body = await m3u8Res.text();
        }
      }
      return body;
    };

    let text = await fetchM3u8(upstreamUrl);

    // If playlist came back empty/403 (expired token), refresh token on the fly once
    if ((!text || !text.includes("#EXTM3U")) && eventId) {
      const freshEntry = await refreshSportsPingSession(String(eventId), "4").catch(() => null);
      if (freshEntry && freshEntry.token) {
        token = freshEntry.token;
        const u = new URL(upstreamUrl);
        u.searchParams.set("token", token);
        upstreamUrl = u.toString();
        text = await fetchM3u8(upstreamUrl);
      }
    }

    const rewritten = (text || "")
      .split("\n")
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith("#")) {
          // Rewrite #EXT-X-MAP:URI="..." or #EXT-X-KEY:URI="..."
          return line.replace(/URI="([^"]+)"/g, (_, uri) => {
            const fullUri = new URL(uri, upstreamUrl).href;
            return `URI="/api/stream/sports/hls/chunk.ts?url=${encodeURIComponent(fullUri)}${token ? `&token=${encodeURIComponent(token)}` : ""}"`;
          });
        }
        const fullUrl = new URL(trimmed, upstreamUrl).href;
        if (trimmed.endsWith(".m3u8") || trimmed.includes(".m3u8?")) {
          return `/api/stream/sports/hls/live.m3u8?url=${encodeURIComponent(fullUrl)}${eventId ? `&eventId=${encodeURIComponent(eventId)}` : ""}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
        }
        return `/api/stream/sports/hls/chunk.ts?url=${encodeURIComponent(fullUrl)}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
      })
      .join("\n");

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.send(rewritten);
  } catch (err) {
    console.error("[SportsEngine] HLS Playlist Proxy Error:", err.message);
    res.status(500).send("Error proxying sports HLS playlist");
  }
});

// 7. Sports Dedicated HLS Video Chunk Proxy (Zero-Proxy Direct Pipe with Token & Keep-Alive Pooling)
router.get("/hls/chunk.ts", async (req, res) => {
  try {
    const { url, token } = req.query;
    if (!url) return res.status(400).send("Missing url param");
    let targetUrl = decodeURIComponent(url);

    if (token) {
      try {
        const u = new URL(targetUrl);
        if (!u.searchParams.has("token")) {
          u.searchParams.set("token", token);
          targetUrl = u.toString();
        }
      } catch (_) {}
    }

    // Check RAM Chunk Cache (Ultra-fast 0ms playback directly from memory!)
    const cacheKey = targetUrl;
    const cached = sportsChunkCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt && cached.buffer) {
      res.setHeader("Content-Type", cached.contentType || "video/mp2t");
      res.setHeader("Content-Length", cached.buffer.length);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      return res.send(cached.buffer);
    }

    // Deduplicate in-flight chunk requests across concurrent viewers
    if (inFlightSportsChunks.has(cacheKey)) {
      try {
        const result = await inFlightSportsChunks.get(cacheKey);
        if (result && result.buffer) {
          res.setHeader("Content-Type", result.contentType || "video/mp2t");
          res.setHeader("Content-Length", result.buffer.length);
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Cache-Control", "public, max-age=86400, immutable");
          return res.send(result.buffer);
        }
      } catch (_) {}
    }

    const task = (async () => {
      const u = new URL(targetUrl);
      const isHttps = u.protocol === "https:";
      const client = isHttps ? https : http;
      const agent = isHttps ? sportsHlsAgent : sportsHttpAgent;

      return new Promise((resolve, reject) => {
        const chunkReq = client.get(
          targetUrl,
          {
            agent,
            headers: {
              "User-Agent": UA,
              Origin: "https://tv.ltve.live",
              Referer: "https://tv.ltve.live/",
            },
            timeout: 12000,
            rejectUnauthorized: false,
          },
          (chunkRes) => {
            if (
              chunkRes.statusCode >= 300 &&
              chunkRes.statusCode < 400 &&
              chunkRes.headers.location
            ) {
              return resolve({
                redirect: new URL(chunkRes.headers.location, targetUrl).href,
              });
            }
            if (chunkRes.statusCode >= 400) {
              chunkRes.resume();
              return reject(new Error(`Upstream chunk HTTP ${chunkRes.statusCode}`));
            }

            const contentType =
              chunkRes.headers["content-type"] || "video/mp2t";
            res.setHeader("Content-Type", contentType);
            if (chunkRes.headers["content-length"]) {
              res.setHeader("Content-Length", chunkRes.headers["content-length"]);
            }
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("Cache-Control", "public, max-age=86400, immutable");

            const chunks = [];
            chunkRes.on("data", (c) => {
              chunks.push(c);
              try { res.write(c); } catch (_) {}
            });
            chunkRes.on("end", () => {
              try { res.end(); } catch (_) {}
              const fullBuffer = Buffer.concat(chunks);
              // Cache segment for 120 seconds in RAM (large ring buffer)
              if (sportsChunkCache.size > 250) {
                const oldest = sportsChunkCache.keys().next().value;
                sportsChunkCache.delete(oldest);
              }
              const entry = {
                buffer: fullBuffer,
                contentType,
                expiresAt: Date.now() + 120000,
              };
              sportsChunkCache.set(cacheKey, entry);
              resolve({ streamed: true, buffer: fullBuffer, contentType });
            });
            chunkRes.on("error", reject);
          },
        );

        chunkReq.on("error", reject);
        chunkReq.on("timeout", () => {
          chunkReq.destroy();
          reject(new Error("Chunk request timed out"));
        });
      });
    })();

    inFlightSportsChunks.set(cacheKey, task);

    try {
      const result = await task;
      if (result.redirect) {
        return res.redirect(result.redirect);
      }
      if (result.streamed) {
        return;
      }
      res.setHeader("Content-Type", result.contentType || "video/mp2t");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      return res.send(result.buffer);
    } finally {
      inFlightSportsChunks.delete(cacheKey);
    }
  } catch (err) {
    console.error("[SportsEngine] HLS Chunk Error:", err.message);
    if (!res.headersSent) {
      res.status(500).send("Error processing sports video chunk");
    }
  }
});

// Pre-load the script into RAM immediately
try {
  getPatchedSportsPlayerJs();
} catch (e) {
  console.warn("[SportsEngine] Pre-load warning:", e.message);
}

module.exports = router;

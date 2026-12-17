/**
 * D247 Raw Diamond Compat Router (/api/d247/*)
 * Exposes exact Diamond Online schema (t1/t2/sub/section/odds/accstatepopup/rules/tv)
 * powered by D247SyncEngine's authenticated session, IPv4-first DNS & RAM coalescing.
 * Strictly guarded by MasterGuard.
 */

const express = require("express");
const https = require("https");
const axios = require("axios");
const WebSocket = require("ws");
const masterGuard = require("../masterGuard");
const sportsResultService = require("../sportsResultService");
const upstreamAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 64,
  maxFreeSockets: 16,
  family: 4,
});

// Shared dimclscore Socket.IO client state for scard=1 (virtual/e-cricket & legacy)
const dimclCache = new Map(); // `${providerId}:${eventId}` -> { summary, ts }
const dimclSubs = new Map(); // `${providerId}:${eventId}` -> { eventId, providerId, lastAccess, waiters: [] }
const dimclEventToMatch = new Map(); // `${providerId}:${eventId}` -> { gmid, etid }
let dimclWs = null;
let dimclConnected = false;
let dimclPingTimer = null;

function ensureDimclSocket() {
  if (dimclWs && (dimclWs.readyState === WebSocket.OPEN || dimclWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    dimclWs = new WebSocket("wss://dimclscore.external247services.com/socket.io/?EIO=4&transport=websocket");
    dimclWs.on("open", () => {});
    dimclWs.on("message", (raw) => {
      const msg = String(raw || "");
      if (msg.startsWith("0")) {
        let pingMs = 25000;
        try {
          const hs = JSON.parse(msg.slice(1));
          if (hs?.pingInterval) pingMs = hs.pingInterval;
        } catch (e) {}
        if (dimclPingTimer) clearInterval(dimclPingTimer);
        dimclPingTimer = setInterval(() => {
          try { if (dimclWs?.readyState === WebSocket.OPEN) dimclWs.send("3"); } catch (e) {}
        }, pingMs);
        try { dimclWs.send("40"); } catch (e) {}
        return;
      }
      if (msg.startsWith("40")) {
        dimclConnected = true;
        for (const sub of dimclSubs.values()) {
          try {
            dimclWs.send("42" + JSON.stringify(["subscribe_event", { eventId: String(sub.eventId), providerId: String(sub.providerId) }]));
          } catch (e) {}
        }
        return;
      }
      if (msg === "2") {
        try { dimclWs.send("3"); } catch (e) {}
        return;
      }
      if (msg.startsWith("42")) {
        try {
          const parsed = JSON.parse(msg.slice(2));
          if (!Array.isArray(parsed)) return;
          const [evName, payload] = parsed;
          if ((evName === "summary_snapshot" || evName === "summary_update") && payload?.summary) {
            const key = `${payload.providerId}:${payload.eventId}`;
            const sum = payload.summary;
            dimclCache.set(key, { summary: sum, ts: Date.now() });
            const mapped = dimclEventToMatch.get(key) || { gmid: payload.eventId, etid: 4 };
            try {
              sportsResultService.ingestDimclSummary(mapped.gmid, sum, mapped.etid);
            } catch (e) {}
            const sub = dimclSubs.get(key);
            if (sub && sub.waiters.length > 0) {
              const ws = sub.waiters.splice(0, sub.waiters.length);
              ws.forEach((fn) => fn(sum));
            }
          }
        } catch (e) {}
      }
    });
    const cleanup = () => {
      dimclConnected = false;
      if (dimclPingTimer) { clearInterval(dimclPingTimer); dimclPingTimer = null; }
      dimclWs = null;
    };
    dimclWs.on("close", cleanup);
    dimclWs.on("error", cleanup);
  } catch (e) {}
}

async function getDimclScoreSnapshot(eventId, providerId = "7", timeoutMs = 2000) {
  if (!eventId) return null;
  const key = `${String(providerId)}:${String(eventId)}`;
  const now = Date.now();
  const cached = dimclCache.get(key);
  let sub = dimclSubs.get(key);
  if (!sub) {
    sub = { eventId: String(eventId), providerId: String(providerId), lastAccess: now, waiters: [] };
    dimclSubs.set(key, sub);
  } else {
    sub.lastAccess = now;
  }

  ensureDimclSocket();
  if (dimclConnected && dimclWs?.readyState === WebSocket.OPEN) {
    try {
      dimclWs.send("42" + JSON.stringify(["subscribe_event", { eventId: String(eventId), providerId: String(providerId) }]));
    } catch (e) {}
  }

  if (cached && now - cached.ts < 30000) {
    return cached.summary;
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const idx = sub.waiters.indexOf(onData);
      if (idx !== -1) sub.waiters.splice(idx, 1);
      resolve(dimclCache.get(key)?.summary || null);
    }, timeoutMs);
    const onData = (sum) => {
      clearTimeout(timer);
      resolve(sum);
    };
    sub.waiters.push(onData);
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [key, sub] of dimclSubs.entries()) {
    if (now - sub.lastAccess > 120000) {
      if (dimclConnected && dimclWs?.readyState === WebSocket.OPEN) {
        try {
          dimclWs.send("42" + JSON.stringify(["unsubscribe_event", { eventId: sub.eventId, providerId: sub.providerId }]));
        } catch (e) {}
      }
      dimclSubs.delete(key);
    }
  }
}, 30000);

module.exports = function (syncEngine) {
  const router = express.Router();

  const ramCache = new Map(); // key -> { data, ts, emptyCount }
  const inFlight = new Map(); // key -> Promise
  const hotRegistry = new Map(); // key -> { fetcher, intervalMs, lastAccess, lastRefresh }

  function isPayloadPopulated(data) {
    if (data === null || data === undefined) return false;
    if (Array.isArray(data)) return data.length > 0;
    if (typeof data === "object") {
      if ("t1" in data && "t2" in data && !("mid" in data) && !("sub" in data)) {
        return (Array.isArray(data.t1) && data.t1.length > 0) || (Array.isArray(data.t2) && data.t2.length > 0);
      }
      if ("sub" in data || "t2" in data || "mid" in data) {
        const hasSub = Array.isArray(data.sub) && data.sub.length > 0;
        const hasT2 = Array.isArray(data.t2) && data.t2.length > 0;
        const hasMid = Boolean(data.mid || data?.t1?.mid || data?.t1?.oldgmid);
        return hasSub || hasT2 || hasMid;
      }
      return Object.keys(data).length > 0;
    }
    return true;
  }

  function writeRamCache(key, data) {
    const existing = ramCache.get(key);
    if (isPayloadPopulated(data)) {
      ramCache.set(key, { data, ts: Date.now(), emptyCount: 0 });
      return data;
    }
    // Never overwrite valid cached odds/markets with a transient empty blip
    if (existing && isPayloadPopulated(existing.data)) {
      const nextEmpty = (existing.emptyCount || 0) + 1;
      const maxEmptyPolls = key.startsWith("gamedata:") ? 4 : 8;
      const maxStaleMs = key.startsWith("gamedata:") ? 3000 : 12000;
      if (nextEmpty < maxEmptyPolls && Date.now() - existing.ts < maxStaleMs) {
        existing.emptyCount = nextEmpty;
        return existing.data;
      }
    }
    if (data !== null && data !== undefined) {
      ramCache.set(key, { data, ts: Date.now(), emptyCount: 0 });
    }
    return data;
  }

  function refreshHotKey(key, fetcher) {
    if (inFlight.has(key)) return inFlight.get(key);
    const p = Promise.resolve()
      .then(() => fetcher())
      .then((data) => {
        if (data !== null && data !== undefined) {
          return writeRamCache(key, data);
        }
        return ramCache.get(key)?.data ?? null;
      })
      .catch(() => ramCache.get(key)?.data ?? null)
      .finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
  }

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hotRegistry.entries()) {
      if (now - entry.lastAccess > 25000) {
        hotRegistry.delete(key);
        continue;
      }
      if (now - entry.lastRefresh >= entry.intervalMs && !inFlight.has(key)) {
        entry.lastRefresh = now;
        refreshHotKey(key, entry.fetcher);
      }
    }
  }, 80);

  async function runHotLive(key, maxAgeMs, intervalMs, fetcher) {
    const now = Date.now();
    const existing = ramCache.get(key);
    hotRegistry.set(key, {
      fetcher,
      intervalMs,
      lastAccess: now,
      lastRefresh: existing ? existing.ts : 0,
    });

    if (existing && now - existing.ts <= maxAgeMs) {
      return existing.data;
    }

    // Non-blocking SWR for up to 12s while background refreshes immediately
    if (existing && isPayloadPopulated(existing.data) && now - existing.ts <= 12000) {
      refreshHotKey(key, fetcher);
      return existing.data;
    }

    return await refreshHotKey(key, fetcher);
  }

  async function cachedCoalesced(key, ttlMs, fetcher, staleMs = Math.max(ttlMs * 10, 60000)) {
    const existing = ramCache.get(key);
    const now = Date.now();
    if (existing && now - existing.ts < ttlMs) {
      return existing.data;
    }

    const triggerFetch = () => {
      if (inFlight.has(key)) return inFlight.get(key);
      const p = (async () => {
        try {
          const data = await fetcher();
          if (data !== null && data !== undefined) {
            return writeRamCache(key, data);
          }
        } catch (e) {
        } finally {
          inFlight.delete(key);
        }
        return existing ? existing.data : null;
      })();
      inFlight.set(key, p);
      return p;
    };

    if (existing && now - existing.ts < staleMs) {
      triggerFetch();
      return existing.data;
    }

    return await triggerFetch();
  }

  const EXACT_COMPAT_ALIAS = {
    lucky6: "lucky5",
    cricketv2: "superover3",
    ab150: "ab4",
    pdt20: "dt20",
    tdt20: "dt20",
    pdt6: "dt6",
    tdt6: "dt6",
    pteen20: "teen20",
    tteen20: "teen20",
    teen20v1: "teen20",
    pteen: "teen",
    tteen: "teen",
    plucky7: "lucky7",
    tlucky7: "lucky7",
    pcard32: "card32",
    tcard32: "card32",
    pbaccarat: "baccarat",
    tbaccarat: "baccarat",
  };

  function resolveSlug(raw) {
    const s = String(raw || "").trim().toLowerCase();
    return EXACT_COMPAT_ALIAS[s] || s;
  }

  // 1. Sports Tree ({ t1, t2 })
  router.all("/treedata", masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const data = await cachedCoalesced("treedata", 30000, async () => {
      if (!syncEngine.sportsTree?.t1?.length) {
        await syncEngine.fetchSportsTree();
      }
      return syncEngine.sportsTree || { t1: [], t2: [] };
    });
    res.json({ success: true, data: data || { t1: [], t2: [] } });
  });

  // 2. Highlight Home Raw ({ t1, t2 } with section/odds/sno/iplay/tv/f/bm/iscc)
  router.all(["/highlight/:etid", "/highlighthomePrivate"], masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const etid = Number(req.params.etid ?? req.body?.etid ?? req.query?.etid ?? 4);
    const fetchHighlight = async () => {
      // Prefer authenticated highlighthomePrivate so live in-play (t2) & eCricket (e) match upstream exact order
      const priv = await syncEngine.executeUpstream(`/highlighthomePrivate?etid=${etid}`, { etid, type: "all" }, false, 3000);
      if (priv?.data && ((priv.data.t1?.length || 0) > 0 || (priv.data.t2?.length || 0) > 0)) {
        const formatted = {
          t1: Array.isArray(priv.data.t1) ? priv.data.t1 : [],
          t2: Array.isArray(priv.data.t2) ? priv.data.t2 : [],
        };
        syncEngine.rawHighlightCache?.set(etid, { ...formatted, ts: Date.now() });
        return formatted;
      }

      try {
        const openResp = await axios.post(
          "https://diamondonline7.com/api/front/get_highlight_open_data",
          { etid },
          {
            headers: {
              accept: "application/json, text/plain, */*",
              "content-type": "application/json",
              origin: "https://diamondonline7.com",
              referer: "https://diamondonline7.com/home",
              "user-agent": syncEngine.config?.headers?.["user-agent"] || "Mozilla/5.0",
            },
            httpsAgent: upstreamAgent,
            timeout: 3500,
            validateStatus: () => true,
          }
        );
        if (openResp.status >= 200 && openResp.status < 300) {
          const j = openResp.data;
          if (j && j.status === 200 && j.data) {
            const formatted = {
              t1: Array.isArray(j.data.t1) ? j.data.t1 : [],
              t2: Array.isArray(j.data.t2) ? j.data.t2 : [],
            };
            syncEngine.rawHighlightCache?.set(etid, { ...formatted, ts: Date.now() });
            return formatted;
          }
        }
      } catch (e) {}

      return null;
    };

    const warm = syncEngine.rawHighlightCache?.get(etid);
    if (warm && Date.now() - warm.ts <= 1500) {
      return res.json({ success: true, data: { t1: warm.t1, t2: warm.t2 } });
    }
    const data = await runHotLive(`highlight:${etid}`, 800, 800, fetchHighlight);
    res.json({ success: true, data: data || (warm ? { t1: warm.t1, t2: warm.t2 } : { t1: [], t2: [] }) });
  });

  // 3. Game Detail Private (upstream first so scard/oldgmid/gtv are preserved; local highlight/inPlay fallback)
  router.all("/gamedetail", masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const etid = req.body?.etid ?? req.query?.etid ?? 4;
    const gmid = req.body?.gmid ?? req.query?.gmid ?? "";
    const numEtid = Number(etid);
    const strGmid = String(gmid);

    const hc = syncEngine.rawHighlightCache?.get(numEtid);
    const fromHighlight = [...(hc?.t1 || []), ...(hc?.t2 || [])].find(
      (m) => String(m?.gmid) === strGmid
    );

    const qs = gmid ? `?etid=${encodeURIComponent(etid)}&gmid=${encodeURIComponent(gmid)}` : "";
    const data = await cachedCoalesced(`gamedetail:${etid}:${gmid}`, 4000, async () => {
      const up = await syncEngine.executeUpstream(`/gamedetailPrivate${qs}`, {
        ...(req.body || {}),
        etid: Number(etid) || etid,
        gmid: Number(gmid) || gmid,
      });
      if (Array.isArray(up?.data) && up.data.length > 0) return up.data;
      if (up?.data && !Array.isArray(up.data) && typeof up.data === "object" && up.data.gmid) return [up.data];
      return null;
    });

    if (Array.isArray(data) && data.length > 0) {
      const merged = data.map((row) => ({
        ...fromHighlight,
        ...row,
        iscc: row.iscc ?? fromHighlight?.iscc ?? 0,
      }));
      return res.json({ success: true, data: merged });
    }

    if (fromHighlight) {
      return res.json({ success: true, data: [fromHighlight] });
    }

    const fromInPlay = (syncEngine.inPlayEvents || []).find(
      (m) => String(m?.gmid) === strGmid
    );
    if (fromInPlay) {
      return res.json({
        success: true,
        data: [{
          gmid: fromInPlay.gmid,
          ename: fromInPlay.eventName,
          etid: fromInPlay.etid,
          cname: fromInPlay.competition,
          iplay: fromInPlay.inPlay,
          stime: fromInPlay.stime,
          tv: Boolean(fromInPlay.tv),
          bm: Boolean(fromInPlay.bm),
          f: Boolean(fromInPlay.fancy),
          gscode: fromInPlay.gscode ?? 1,
          oldgmid: fromInPlay.oldgmid || fromInPlay.gmid,
          gtype: "match",
        }],
      });
    }

    res.json({ success: true, data: [] });
  });

  // 4. Raw Game Data Private (0ms hot RAM live sync every 90ms)
  router.all(["/gamedata/:etid/:gmid", "/gamedataPrivate"], masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const etid = req.params.etid ?? req.body?.etid ?? req.query?.etid ?? 4;
    const gmid = req.params.gmid ?? req.body?.gmid ?? req.query?.gmid;
    if (!gmid) return res.status(400).json({ success: false, message: "gmid is required" });

    const data = await runHotLive(`gamedata:${etid}:${gmid}`, 90, 90, async () => {
      const up = await syncEngine.executeUpstream(
        `/gamedataPrivate?etid=${encodeURIComponent(etid)}&gmid=${encodeURIComponent(gmid)}`,
        { etid: parseInt(etid) || etid, gmid: parseInt(gmid) || gmid, vir: true },
      );
      if (up && up.success && Array.isArray(up.data)) {
        const numEtid = Number(etid) || 4;
        const hc = syncEngine.rawHighlightCache?.get(numEtid);
        const hcMeta = [...(hc?.t1 || []), ...(hc?.t2 || [])].find((m) => String(m?.gmid) === String(gmid)) || {};
        sportsResultService.observeGamedata(numEtid, String(gmid), up.data, hcMeta);
        return up.data;
      }
      if (Array.isArray(up?.data)) return up.data;
      return null;
    });

    res.json({ success: true, data: data || [] });
  });

  // 4b. Sports Declared Results (per-market & full match settlement)
  router.all(["/sports/results", "/sportsresults"], masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const { etid, gmid, status, limit, refresh } = { ...(req.query || {}), ...(req.body || {}) };
    if (gmid && String(refresh) !== "false") {
      const numEtid = Number(etid) || 4;
      const hc = syncEngine.rawHighlightCache?.get(numEtid);
      const hcMeta = [...(hc?.t1 || []), ...(hc?.t2 || [])].find((m) => String(m?.gmid) === String(gmid)) || {};
      await sportsResultService.getMatchResults(String(gmid), numEtid, { refresh: true, meta: hcMeta });
    }
    const list = sportsResultService.getAllResults({ etid, gmid, status, limit });
    res.json({ success: true, total: list.length, data: list });
  });

  router.get("/sports/results/:gmid", masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const gmid = String(req.params.gmid);
    const numEtid = Number(req.query?.etid || 4);
    const hc = syncEngine.rawHighlightCache?.get(numEtid);
    const hcMeta = [...(hc?.t1 || []), ...(hc?.t2 || [])].find((m) => String(m?.gmid) === gmid) || {};
    const data = await sportsResultService.getMatchResults(gmid, numEtid, {
      refresh: req.query?.refresh !== "false",
      meta: hcMeta,
    });
    res.json({ success: true, gmid, data });
  });

  // 5. Raw Casino Data (0ms hot RAM live sync every 200ms)
  router.all(["/casino/data/:gType", "/casino/data2"], masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.params.gType || req.query?.gType || req.body?.gType || req.body?.type;
    if (!rawType) return res.status(400).json({ success: false, message: "gType is required" });
    const targetSlug = resolveSlug(rawType);

    const data = await runHotLive(`casinoData:${targetSlug}`, 250, 200, async () => {
      const up = await syncEngine.executeUpstream("/casino/data", { type: targetSlug });
      if (!up || !up.data) return null;

      const d = up.data;
      if (Array.isArray(d)) {
        return {
          mid: d[0]?.mid ?? 1,
          gtype: targetSlug,
          lt: 0,
          ft: 0,
          card: "1,1,1",
          remark: "",
          sub: d,
          t1: d,
          t2: [],
        };
      }
      const t1 = d.t1 && typeof d.t1 === "object" ? d.t1 : {};
      const t2 = Array.isArray(d.t2) ? d.t2 : [];

      let sub = Array.isArray(d.sub) ? d.sub : Array.isArray(t1.sub) ? t1.sub : null;
      if (!sub && t2.length > 0) {
        sub = [];
        for (const m of t2) {
          if (Array.isArray(m.section)) {
            for (const sec of m.section) {
              let b = sec.b ?? 0;
              let bs = sec.bs ?? 0;
              let l = sec.l ?? 0;
              let ls = sec.ls ?? 0;
              if (Array.isArray(sec.odds)) {
                for (const o of sec.odds) {
                  const ot = String(o.otype || "").toLowerCase();
                  if (ot === "back" && !b && o.odds > 0) { b = o.odds; bs = o.size || 0; }
                  if (ot === "lay" && !l && o.odds > 0) { l = o.odds; ls = o.size || 0; }
                }
              }
              sub.push({
                ...sec,
                subtype: sec.subtype || m.gtype || targetSlug,
                b,
                bs,
                l,
                ls,
              });
            }
          } else if (m.sid !== undefined || m.nat !== undefined) {
            sub.push(m);
          }
        }
      }

      return {
        ...t1,
        ...d,
        mid: d.mid ?? t1.mid ?? t1.oldgmid,
        gtype: d.gtype ?? t1.gtype ?? targetSlug,
        lt: d.lt ?? t1.lt ?? 0,
        ft: d.ft ?? t1.ft ?? 20,
        card: d.card ?? t1.card ?? "",
        remark: d.remark ?? d.rem ?? t1.remark ?? t1.rem ?? "",
        sub: sub || [],
        t1: Object.keys(t1).length ? t1 : {
          mid: d.mid,
          gtype: d.gtype || targetSlug,
          lt: d.lt,
          ft: d.ft,
          card: d.card || "",
          oldgmid: d.oldgmid,
        },
        t2,
      };
    });

    if (!data) {
      return res.status(502).json({ success: false, message: "Upstream casino data unavailable" });
    }
    res.json({ success: true, data });
  });

  // 6. Raw Casino Last Results ({ res: [...], g: [...] }) - 500ms hot sync
  router.all(["/casino/lastresults/:gType", "/casino/lastresults2"], masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.params.gType || req.query?.gType || req.query?.type || req.body?.gType || req.body?.type || "teen20";
    const targetSlug = resolveSlug(rawType);

    const data = await runHotLive(`lastresults:${targetSlug}`, 1000, 1000, async () => {
      const up = await syncEngine.executeUpstream("/casino/lastresults", { gType: targetSlug, type: targetSlug, ismob: 1 });
      return up?.data || null;
    });

    res.json({ success: true, data: data || { res: [], g: [] } });
  });

  // 7. Raw Round Result Detail Popup (/accstatepopup) across ALL casino tables
  router.all("/accstatepopup", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = String(req.body?.gtype || req.body?.gType || req.body?.cType || req.query?.gtype || req.query?.gType || "teen20").trim().toLowerCase();
    const targetSlug = resolveSlug(rawType);
    const mid = req.body?.mid ?? req.query?.mid;
    const gmid = req.body?.gmid ?? req.query?.gmid ?? 0;
    const dtype = req.body?.dtype ?? req.query?.dtype ?? "cs";
    if (!mid) return res.status(400).json({ success: false, message: "mid is required" });

    const normalizePopup = (raw) => {
      if (!raw || typeof raw !== "object") return null;
      let t1 = Array.isArray(raw.t1) ? raw.t1[0] : (raw.t1 || (raw.rid ? raw : null));
      if (!t1 || typeof t1 !== "object") return null;
      const rid = String(t1.rid ?? mid);
      const normalizedT1 = {
        ...t1,
        rid,
        card: t1.card !== undefined && t1.card !== null ? String(t1.card) : "",
        rdesc: t1.rdesc !== undefined && t1.rdesc !== null ? String(t1.rdesc) : (t1.desc ? String(t1.desc) : ""),
        winnat: t1.winnat !== undefined && t1.winnat !== null ? String(t1.winnat) : "",
        win: t1.win !== undefined && t1.win !== null ? String(t1.win) : "",
      };
      const out = { t1: normalizedT1 };
      if (raw.t2 !== undefined) out.t2 = raw.t2;
      return out;
    };

    const data = await cachedCoalesced(`popup:${rawType}:${mid}`, 60000, async () => {
      const slugsToTry = rawType !== targetSlug ? [rawType, targetSlug] : [targetSlug];
      const dtypesToTry = ["ballbyball", "goal2", "goal", "superover", "superover2", "superover3", "cricketv3"].includes(targetSlug)
        ? [dtype, "sp"]
        : [dtype];

      for (const dt of dtypesToTry) {
        for (const s of slugsToTry) {
          const up = await syncEngine.executeUpstream("/accstatepopup", {
            gmid,
            mid: String(mid),
            gtype: s,
            dtype: dt,
          }, false, 2000);
          const norm = normalizePopup(up?.data);
          if (norm?.t1?.rid) return norm;
        }
      }

      // Fallback from cached lastresults / table metadata so clicking recent result always opens modal cleanly
      const lrCached = ramCache.get(`lastresults:${targetSlug}`)?.data;
      const lrItem = Array.isArray(lrCached?.res)
        ? lrCached.res.find((r) => String(r?.mid) === String(mid))
        : null;
      const winVal = lrItem?.win !== undefined ? String(lrItem.win) : "";
      const tableMeta = (syncEngine.constructor.EXACT_77_CASINO_TABLES || []).find(
        (t) => t.slug === targetSlug || t.slug === rawType
      );
      const nowStr = new Date().toLocaleString("en-US", {
        month: "2-digit",
        day: "2-digit",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      }).replace(",", "");
      return {
        t1: {
          rid: String(mid),
          mtime: nowStr,
          ename: lrCached?.res1?.cname || tableMeta?.name || rawType.toUpperCase(),
          rdesc: winVal ? `Winner: ${winVal}#Result Declared` : "Result Declared",
          card: "",
          winnat: winVal,
          win: winVal,
        },
      };
    });

    res.json({ success: true, data: data || {} });
  });

  // 8. Casino Table List / Tablist / Alllist
  router.all("/casino/tablelist", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const data = await cachedCoalesced("casino:tablelist", 30000, async () => {
      const up = await syncEngine.executeUpstream("/casino/tablelist", req.body || { gmid: 35, ismob: 1 });
      if (up?.data?.t1?.length) return up.data;
      const list = (syncEngine.constructor.EXACT_79_CASINO_TABLES || []).map((t) => ({
        gmid: t.slug,
        gtype: t.slug,
        cname: t.name,
        category: t.category,
        img: `/api/casino/image/${t.slug}`,
      }));
      return { t1: list };
    });
    res.json({ success: true, data });
  });

  router.all("/casino/alllist", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const data = await cachedCoalesced("casino:alllist", 30000, async () => {
      const up = await syncEngine.executeUpstream("/casino/alllist", req.body || {});
      if (up?.data) return up.data;
      return syncEngine.casinoTables || [];
    });
    res.json({ success: true, data: data || [] });
  });

  router.all("/casino/tablist", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const type = req.body?.type ?? req.query?.type ?? "all";
    const data = await cachedCoalesced(`casino:tablist:${type}`, 30000, async () => {
      const up = await syncEngine.executeUpstream("/casino/tablist", { type });
      return up?.data || [];
    });
    res.json({ success: true, data: data || [] });
  });

  router.all("/tablist", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const data = await cachedCoalesced("front:tablist", 30000, async () => {
      const up = await syncEngine.executeUpstream("/tablist", req.body || {});
      return up?.data || [];
    });
    res.json({ success: true, data: data || [] });
  });

  // 9. Rules Endpoints
  router.all(["/casino/rules/:gType", "/casino/rules"], masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.params.gType || req.body?.gtype || req.body?.gType || req.query?.gtype || "teen20";
    const targetSlug = resolveSlug(rawType);
    const data = await cachedCoalesced(`casino:rules:${targetSlug}`, 300000, async () => {
      const up = await syncEngine.executeUpstream("/casinorules", { gtype: targetSlug, type: targetSlug });
      return up?.data || [];
    });
    res.json({ success: true, data: data || [] });
  });

  router.all("/casinorules", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.body?.gtype || req.body?.gType || req.body?.type || "teen20";
    const targetSlug = resolveSlug(rawType);
    const data = await cachedCoalesced(`casinorules:${targetSlug}`, 300000, async () => {
      const up = await syncEngine.executeUpstream("/casinorules", { ...(req.body || {}), gtype: targetSlug });
      return up?.data || [];
    });
    res.json({ success: true, data: data || [] });
  });

  router.all("/rules", masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const data = await cachedCoalesced("front:rules", 300000, async () => {
      const up = await syncEngine.executeUpstream("/rules", req.body || {});
      return up?.data || [];
    });
    res.json({ success: true, data: data || [] });
  });

  // 10. Misc Front Proxies (highlightproduct, cricketvdata, worlisectiondata, casinoresults, searchgame, get_latest_events, launchother, welcomebanners)
  router.all("/worlisectiondata", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const body = req.body || {};
    const sidNum = Number(body.sid ?? 1);
    const bodyStr = JSON.stringify(body);
    const defaultBySid = () => {
      if (sidNum === 1) return { Table: [{ single: 9.5, multi: 9.5, msg: "" }] };
      if (sidNum === 2) return { Table: [{ sp: 140, dp: 240, tp: 700, msg: "" }] };
      if (sidNum === 3) return { Table: [{ sp: 140, msg: "" }] };
      if (sidNum === 4) return { Table: [{ dp: 240, msg: "" }] };
      if (sidNum === 5) return { Table: [{ tp: 700, msg: "" }] };
      return { Table: [{ jodi: 95, single: 9.5, multi: 9.5, sp: 140, dp: 240, tp: 700, msg: "" }] };
    };
    const data = await cachedCoalesced(`proxy:/worlisectiondata:${bodyStr}`, 30000, async () => {
      const up = await syncEngine.executeUpstream("/worlisectiondata", body, false, 2000);
      if (up?.data?.Table?.length) return up.data;
      if (["worli3", "worli"].includes(String(body.gType || "").toLowerCase())) {
        if (String(body.gType || "").toLowerCase() === "worli3") {
          const fb = await syncEngine.executeUpstream("/worlisectiondata", { ...body, gType: "worli" }, false, 2000);
          if (fb?.data?.Table?.length) return fb.data;
        }
        return defaultBySid();
      }
      return up?.data ?? {};
    });
    res.json({ success: true, data: data ?? {} });
  });

  const genericProxies = [
    ["/highlightproduct", "/highlightproduct", "sportsApi", 30000],
    ["/cricketvdata", "/cricketvdata", "casinoApi", 1000],
    ["/casinoresults", "/casinoresults", "casinoApi", 5000],
    ["/searchgame", "/searchgame", "sportsApi", 2000],
    ["/get_latest_events", "/get_latest_events", "sportsApi", 5000],
    ["/casino/launchother", "/casino/launchother", "sportsApi", 30000],
    ["/welcomebanners", "/welcomebanners", "sportsApi", 60000],
  ];

  for (const [routePath, upstreamEp, perm, ttl] of genericProxies) {
    router.all(routePath, masterGuard.guardMiddleware(perm), async (req, res) => {
      const bodyStr = JSON.stringify(req.body || {});
      const data = await cachedCoalesced(`proxy:${upstreamEp}:${bodyStr}`, ttl, async () => {
        const up = await syncEngine.executeUpstream(upstreamEp, req.body || {});
        return up?.data ?? null;
      });
      res.json({ success: true, data: data ?? {} });
    });
  }

  // 11. Sports Scoreboard & Live TV Endpoints
  router.get(["/sport/:etid/:gmid", "/dmd-score/:etid/:gmid"], masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const { etid, gmid } = req.params;
    const numEtid = Number(etid) || 4;
    const strGmid = String(gmid);

    let scoreboard = null;

    if (strGmid !== "superover2" && strGmid !== "goal2") {
      const hc = syncEngine.rawHighlightCache?.get(numEtid);
      const fromHc = [...(hc?.t1 || []), ...(hc?.t2 || [])].find(
        (m) => String(m?.gmid) === strGmid
      );

      let gdRow = null;
      try {
        const gd = await cachedCoalesced(`gamedetail:${numEtid}:${strGmid}`, 4000, async () => {
          const up = await syncEngine.executeUpstream(`/gamedetailPrivate?etid=${encodeURIComponent(etid)}&gmid=${encodeURIComponent(gmid)}`, {
            etid: numEtid,
            gmid: Number(gmid) || gmid,
          });
          return Array.isArray(up?.data) ? up.data : (up?.data ? [up.data] : []);
        });
        gdRow = gd?.[0] || null;
      } catch (e) {}

      const scardVal = Number(gdRow?.scard ?? fromHc?.scard ?? 0);
      const isccVal = Number(gdRow?.iscc ?? fromHc?.iscc ?? 0);
      const oldgmidVal = String(gdRow?.oldgmid || fromHc?.oldgmid || (scardVal === 1 ? strGmid : ""));

      if (scardVal === 2) {
        scoreboard = {
          gmid: strGmid,
          scard: 2,
          embedUrl: `https://dzfytm4o128av.cloudfront.net/embed/${strGmid}?theme=dark`,
        };
      } else if ((scardVal === 1 || isccVal === 4) && oldgmidVal) {
        const providerId = isccVal === 4 ? "7" : "1";
        dimclEventToMatch.set(`${providerId}:${oldgmidVal}`, { gmid: strGmid, etid: numEtid });
        const snap = await getDimclScoreSnapshot(oldgmidVal, providerId, 2000);
        if (snap) {
          try {
            sportsResultService.ingestDimclSummary(strGmid, snap, numEtid);
          } catch (e) {}
          if (providerId === "7" || snap.teams) {
            scoreboard = {
              gmid: strGmid,
              oldgmid: oldgmidVal,
              scard: 1,
              iscc: isccVal,
              ...snap,
            };
          } else {
            const payload = snap.data && typeof snap.data === "object" ? snap.data : snap;
            scoreboard = {
              gmid: strGmid,
              oldgmid: oldgmidVal,
              scard: 1,
              iscc: isccVal,
              ...payload,
            };
          }
        }
      }
    }

    if (!scoreboard) {
      const cachedScore = syncEngine.matchCache?.get(strGmid)?.scoreboard || syncEngine.matchCache?.get(Number(gmid))?.scoreboard || null;
      if (cachedScore && cachedScore.scard === 2) {
        scoreboard = cachedScore;
      }
    }

    if (req.path.includes("/dmd-score/")) {
      return res.json({
        ok: true,
        scorecard: { data: scoreboard },
      });
    }
    return res.json({
      success: true,
      data: { scoreboard },
    });
  });

  router.get(["/dmd-tv/:etid/:gmid", "/livetv/:etid/:gmid"], masterGuard.guardMiddleware("tvStream"), async (req, res) => {
    const { etid, gmid } = req.params;
    const rawIp =
      req.query?.ip ||
      req.headers["cf-connecting-ip"] ||
      req.headers["x-real-ip"] ||
      req.headers["x-forwarded-for"] ||
      req.socket.remoteAddress ||
      "191.215.48.170";
    const clientIp = syncEngine.sanitizeIpv4(rawIp);
    const tv = await syncEngine.getSportsTvUrl(gmid, etid, clientIp);
    return res.json({
      ok: true,
      livetv: { url: tv.streamUrl },
      streamUrl: tv.streamUrl,
      sources: tv.sources,
    });
  });

  return router;
};

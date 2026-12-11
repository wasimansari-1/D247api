/**
 * D247 Raw Diamond Compat Router (/api/d247/*)
 * Exposes exact Diamond Online schema (t1/t2/sub/section/odds/accstatepopup/rules/tv)
 * powered by D247SyncEngine's authenticated session, IPv4-first DNS & RAM coalescing.
 * Strictly guarded by MasterGuard.
 */

const express = require("express");
const masterGuard = require("../masterGuard");

module.exports = function (syncEngine) {
  const router = express.Router();

  const ramCache = new Map(); // key -> { data, ts }
  const inFlight = new Map(); // key -> Promise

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
            ramCache.set(key, { data, ts: Date.now() });
            return data;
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

    // Stale-While-Revalidate: return warm RAM instantaneously (<1ms) and refresh in background
    if (existing && now - existing.ts < staleMs) {
      triggerFetch();
      return existing.data;
    }

    return await triggerFetch();
  }

  function resolveSlug(raw) {
    const s = String(raw || "").trim();
    const map = syncEngine?.constructor?.CASINO_SLUG_MAP || {};
    return map[s.toLowerCase()] || s;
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
      try {
        const openResp = await fetch("https://diamondonline7.com/api/front/get_highlight_open_data", {
          method: "POST",
          headers: {
            accept: "application/json, text/plain, */*",
            "content-type": "application/json",
            origin: "https://diamondonline7.com",
            referer: "https://diamondonline7.com/home",
            "user-agent": syncEngine.config?.headers?.["user-agent"] || "Mozilla/5.0",
          },
          body: JSON.stringify({ etid }),
          signal: AbortSignal.timeout(3000),
        });
        if (openResp.ok) {
          const j = await openResp.json();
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

      const priv = await syncEngine.executeUpstream(`/highlighthomePrivate?etid=${etid}`, { etid, type: "all" }, false, 3000);
      if (priv?.data) {
        const formatted = {
          t1: Array.isArray(priv.data.t1) ? priv.data.t1 : [],
          t2: Array.isArray(priv.data.t2) ? priv.data.t2 : [],
        };
        if (formatted.t1.length || formatted.t2.length) {
          syncEngine.rawHighlightCache?.set(etid, { ...formatted, ts: Date.now() });
        }
        return formatted;
      }
      return null;
    };

    const warm = syncEngine.rawHighlightCache?.get(etid);
    if (warm && Date.now() - warm.ts < 60000) {
      if (Date.now() - warm.ts >= 2000) {
        cachedCoalesced(`highlight:${etid}`, 2000, fetchHighlight, 60000).catch(() => {});
      }
      return res.json({ success: true, data: { t1: warm.t1, t2: warm.t2 } });
    }
    const data = await cachedCoalesced(`highlight:${etid}`, 2000, fetchHighlight, 60000);
    res.json({ success: true, data: data || { t1: [], t2: [] } });
  });

  // 3. Game Detail Private
  router.all("/gamedetail", masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const etid = req.body?.etid ?? req.query?.etid ?? 4;
    const gmid = req.body?.gmid ?? req.query?.gmid ?? "";
    const qs = gmid ? `?etid=${encodeURIComponent(etid)}&gmid=${encodeURIComponent(gmid)}` : "";
    const data = await cachedCoalesced(`gamedetail:${etid}:${gmid}`, 5000, async () => {
      const up = await syncEngine.executeUpstream(`/gamedetailPrivate${qs}`, {
        ...(req.body || {}),
        etid,
        gmid,
      });
      return up?.data ?? up ?? [];
    });
    res.json({ success: true, data: data || [] });
  });

  // 4. Raw Game Data Private (markets[{ mid, mname, gtype, dtype, status, section[{ sid, nat, odds }] }])
  router.all(["/gamedata/:etid/:gmid", "/gamedataPrivate"], masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const etid = req.params.etid ?? req.body?.etid ?? req.query?.etid ?? 4;
    const gmid = req.params.gmid ?? req.body?.gmid ?? req.query?.gmid;
    if (!gmid) return res.status(400).json({ success: false, message: "gmid is required" });

    const data = await cachedCoalesced(`gamedata:${etid}:${gmid}`, 400, async () => {
      const up = await syncEngine.executeUpstream(
        `/gamedataPrivate?etid=${encodeURIComponent(etid)}&gmid=${encodeURIComponent(gmid)}`,
        { etid: parseInt(etid) || etid, gmid: parseInt(gmid) || gmid, vir: true },
      );
      if (up && up.success && Array.isArray(up.data)) {
        return up.data;
      }
      if (Array.isArray(up?.data)) return up.data;
      return null;
    });

    res.json({ success: true, data: data || [] });
  });

  // 5. Raw Casino Data (ensures both sub[] and t1/t2 + top-level lt/ft/mid/card/aall/ball/ares/bres)
  router.all(["/casino/data/:gType", "/casino/data2"], masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.params.gType || req.query?.gType || req.body?.gType || req.body?.type;
    if (!rawType) return res.status(400).json({ success: false, message: "gType is required" });
    const targetSlug = resolveSlug(rawType);

    const data = await cachedCoalesced(`casinoData:${targetSlug}`, 350, async () => {
      const up = await syncEngine.executeUpstream("/casino/data", { type: targetSlug });
      if (!up || !up.data) return null;

      const d = up.data;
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

  // 6. Raw Casino Last Results ({ res: [...], g: [...] })
  router.all(["/casino/lastresults/:gType", "/casino/lastresults2"], masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.params.gType || req.query?.gType || req.query?.type || req.body?.gType || req.body?.type || "teen20";
    const targetSlug = resolveSlug(rawType);

    const data = await cachedCoalesced(`lastresults:${targetSlug}`, 2000, async () => {
      const up = await syncEngine.executeUpstream("/casino/lastresults", { gType: targetSlug, type: targetSlug, ismob: 1 });
      return up?.data || null;
    });

    res.json({ success: true, data: data || { res: [], g: [] } });
  });

  // 7. Raw Round Result Detail Popup (/accstatepopup)
  router.all("/accstatepopup", masterGuard.guardMiddleware("casinoApi"), async (req, res) => {
    const rawType = req.body?.gtype || req.body?.gType || req.body?.cType || req.query?.gtype || req.query?.gType || "teen20";
    const targetSlug = resolveSlug(rawType);
    const mid = req.body?.mid ?? req.query?.mid;
    const gmid = req.body?.gmid ?? req.query?.gmid ?? 0;
    const dtype = req.body?.dtype ?? req.query?.dtype ?? "cs";
    if (!mid) return res.status(400).json({ success: false, message: "mid is required" });

    const data = await cachedCoalesced(`popup:${targetSlug}:${mid}`, 60000, async () => {
      const up = await syncEngine.executeUpstream("/accstatepopup", {
        gmid,
        mid: String(mid),
        gtype: targetSlug,
        dtype,
      });
      if (up?.data) return up.data;
      const fallback = await syncEngine.fetchCasinoRoundDetail(targetSlug, mid);
      return fallback ? { t1: fallback } : null;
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
  const genericProxies = [
    ["/highlightproduct", "/highlightproduct", "sportsApi", 30000],
    ["/cricketvdata", "/cricketvdata", "casinoApi", 1000],
    ["/worlisectiondata", "/worlisectiondata", "casinoApi", 1000],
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
    const matchData = await syncEngine.fetchLiveMatchData(gmid, etid);
    const scoreboard = matchData?.scoreboard || null;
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
    const clientIp = req.headers["x-forwarded-for"]?.split(",")[0] || req.socket.remoteAddress || "103.21.244.2";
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

const express = require('express');
const masterGuard = require('../masterGuard');
const sportsResultService = require('../sportsResultService');

module.exports = function(syncEngine) {
  const router = express.Router();

  // Get In-Play & Upcoming Events across ALL 37 Sports + Racing
  router.get('/in-play', masterGuard.guardMiddleware("sportsApi"), (req, res) => {
    const acceptEnc = req.headers["accept-encoding"] || "";
    if (acceptEnc.includes("gzip") && syncEngine.inPlayGzipBuffer) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      return res.send(syncEngine.inPlayGzipBuffer);
    }
    if (syncEngine.inPlayJsonBuffer) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.send(syncEngine.inPlayJsonBuffer);
    }
    res.json({
      success: true,
      total: syncEngine.inPlayEvents.length,
      data: syncEngine.inPlayEvents
    });
  });

  // Get Complete Sports Navigation Tree (37 Sports + Racing)
  router.get('/tree', masterGuard.guardMiddleware("sportsApi"), (req, res) => {
    res.json({
      success: true,
      data: syncEngine.sportsTree || { t1: [], t2: [] }
    });
  });

  // Get Horse Racing (10) or Greyhound Racing (65) Country/Track/Race Meeting Tree
  router.get('/racing/:etid', masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    try {
      const tree = await syncEngine.getRacingTree(req.params.etid);
      res.json({
        success: true,
        etid: parseInt(req.params.etid),
        data: tree
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // Get specific match odds & live markets (ALWAYS FRESH UPSTREAM DATA)
  router.get('/match/:gmid', masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    const gmid = req.params.gmid;
    const etid = req.query.etid || 4;

    try {
      const matchData = await syncEngine.fetchLiveMatchData(gmid, etid);
      if (matchData) {
        return res.json({ success: true, data: matchData });
      }
    } catch (err) {
      console.error(`Error fetching match ${gmid}:`, err.message);
    }

    const cached = syncEngine.matchCache.get(gmid);
    if (cached) {
      return res.json({ success: true, data: cached });
    }

    res.status(404).json({ success: false, message: "Match not found" });
  });

  // Get Live TV Stream Details & Multi-Source Endpoints for Match
  router.get(
    ['/:etid/:gmid/livetv', '/stream/:gmid', '/:gmid/livetv', '/:gmid/stream'],
    masterGuard.guardMiddleware("tvStream"),
    async (req, res) => {
      const gmid = req.params.gmid;
      const etid = req.params.etid || req.query.etid || 4;
      const clientIp = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || '103.21.244.2';

      try {
        const streamData = await syncEngine.getSportsTvUrl(gmid, etid, clientIp);
        if (!streamData || streamData.available === false || !streamData.streamUrl) {
          return res.status(404).json({
            success: false,
            available: false,
            gmid,
            etid,
            provider: streamData?.provider || null,
            streamUrl: null,
            scoreboardUrl: streamData?.scoreboardUrl || `/api/sports/scorecard/${gmid}`,
            message: streamData?.message || 'No authorized Sports TV stream configured.',
            sources: []
          });
        }
        return res.json({
          success: true,
          available: true,
          provider: streamData.provider || 'official',
          gmid,
          etid,
          streamUrl: streamData.streamUrl,
          sources: streamData.sources || []
        });
      } catch (err) {
        return res.status(502).json({
          success: false,
          available: false,
          gmid,
          etid,
          streamUrl: null,
          scoreboardUrl: `/api/sports/scorecard/${gmid}`,
          message: err.message,
          sources: []
        });
      }
    }
  );

  // Get Live Match Scorecard (H1 fix: backed by live sportsResultService scorecard)
  router.get(
    ['/:etid/:gmid/scorecard', '/scorecard/:gmid'],
    masterGuard.guardMiddleware("sportsApi"),
    async (req, res) => {
      const gmid = String(req.params.gmid);
      const match = syncEngine.inPlayEvents.find(e => String(e.gmid) === gmid);
      const cached = syncEngine.matchCache.get(gmid);
      const etid = Number(req.params.etid || req.query.etid || match?.etid || 4);

      try {
        const sr = await sportsResultService.getMatchResults(gmid, etid, {
          refresh: req.query.refresh !== 'false',
          meta: match || {},
        });
        if (sr && (sr.scoreSummary || (sr.inningsTeams && sr.inningsTeams.length > 0) || sr.winner)) {
          const teams = (sr.inningsTeams || []).map((t) => t.teamName).filter(Boolean);
          const battingTeam = sr.scoreSummary?.battingTeam || teams[teams.length - 1] || match?.eventName?.split(/\s+v\s+/i)[0] || '';
          const bowlingTeam = teams.find((t) => t !== battingTeam) || match?.eventName?.split(/\s+v\s+/i)[1] || '';
          return res.json({
            success: true,
            gmid,
            data: {
              eventName: sr.eventName,
              matchStatus: sr.matchStatus,
              battingTeam,
              bowlingTeam,
              runs: sr.scoreSummary?.runs ?? 0,
              wickets: sr.scoreSummary?.wickets ?? 0,
              overs: sr.scoreSummary?.overs ?? '0.0',
              runRate: sr.scoreSummary?.runRate ?? null,
              target: sr.scoreSummary?.target ?? null,
              toss: sr.toss || null,
              winner: sr.winner || null,
              resultText: sr.resultText || null,
              inningsTeams: sr.inningsTeams || [],
              oversCompleted: sr.oversCompleted || [],
              fallOfWickets: sr.fallOfWickets || [],
              updatedAt: sr.updatedAt,
            }
          });
        }
      } catch (err) {}

      if (cached && cached.scoreboard) {
        return res.json({ success: true, gmid, data: cached.scoreboard });
      }

      if (!match && !cached) {
        return res.status(404).json({ success: false, message: 'Scorecard not found' });
      }

      return res.json({
        success: true,
        gmid,
        data: {
          eventName: match?.eventName || cached?.eventName || '',
          battingTeam: match?.eventName?.split(/\s+v\s+/i)[0] || '',
          bowlingTeam: match?.eventName?.split(/\s+v\s+/i)[1] || '',
          runs: 0,
          wickets: 0,
          overs: '0.0',
          currentOver: [],
          target: null,
        }
      });
    }
  );

  async function refreshSuperOverIfNeeded(gmid) {
    const id = String(gmid || "").toLowerCase();
    if (id !== "superover2" && id !== "superover") return;
    const [rawRes, recentRes] = await Promise.all([
      syncEngine.executeUpstream("/casino/data", { type: id }),
      syncEngine.fetchCasinoRecentResults(id),
    ]);
    const targetMid = (recentRes && recentRes[0]?.mid) || null;
    const detail = targetMid
      ? await syncEngine.fetchCasinoRoundDetail(id, targetMid)
      : null;
    sportsResultService.ingestSuperOverRound(
      id,
      rawRes?.success ? rawRes.data : null,
      recentRes || [],
      detail,
    );
  }

  // Get Declared Sports Results across ALL matches (M4 fix: pagination support)
  router.get('/results', masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    try {
      const { etid, gmid, status, page = 1, limit = 50 } = req.query || {};
      if (gmid && req.query?.refresh !== 'false') {
        const strGmid = String(gmid).toLowerCase();
        if (strGmid === 'superover2' || strGmid === 'superover') {
          await refreshSuperOverIfNeeded(strGmid);
        } else {
          const numEtid = Number(etid || 4);
          const matchMeta = syncEngine.inPlayEvents.find((e) => String(e.gmid) === String(gmid)) || {};
          await sportsResultService.getMatchResults(String(gmid), numEtid, { refresh: true, meta: matchMeta });
        }
      }
      const paged = sportsResultService.getAllResultsPaginated({ etid, gmid, status, page, limit });
      res.json({
        success: true,
        total: paged.total,
        page: paged.page,
        limit: paged.limit,
        totalPages: paged.totalPages,
        hasMore: paged.hasMore,
        data: paged.data,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // Get All Declared & Pending Market Results for a Specific Match (H6 fix: 404 on unknown gmid)
  router.get('/results/:gmid', masterGuard.guardMiddleware("sportsApi"), async (req, res) => {
    try {
      const gmid = String(req.params.gmid);
      const lowerGmid = gmid.toLowerCase();
      if (lowerGmid === 'superover2' || lowerGmid === 'superover') {
        await refreshSuperOverIfNeeded(lowerGmid);
        const requestedMid = req.query.mid ? String(req.query.mid) : null;
        if (requestedMid) {
          const specDetail = await syncEngine.fetchCasinoRoundDetail(lowerGmid, requestedMid);
          if (specDetail) {
            sportsResultService.ingestSuperOverRound(lowerGmid, null, [], specDetail);
          }
        }
        const out = await sportsResultService.getMatchResults(lowerGmid, 4, { refresh: false });
        return res.json({ success: true, gmid: lowerGmid, data: out });
      }
      const existedBefore = sportsResultService.matches.has(gmid);
      const matchMeta = syncEngine.inPlayEvents.find((e) => String(e.gmid) === gmid) || null;
      const numEtid = Number(req.query.etid || matchMeta?.etid || 4);
      const result = await sportsResultService.getMatchResults(gmid, numEtid, {
        refresh: req.query.refresh !== 'false',
        meta: matchMeta || {},
      });
      const isEmptyFake =
        !existedBefore &&
        !matchMeta &&
        result &&
        result.eventName === `Match ${gmid}` &&
        !result.winner &&
        !result.scoreSummary &&
        (!result.declaredMarkets || result.declaredMarkets.length === 0) &&
        (!result.pendingMarkets || result.pendingMarkets.length === 0) &&
        (!result.inningsTeams || result.inningsTeams.length === 0);
      if (isEmptyFake) {
        sportsResultService.matches.delete(gmid);
        return res.status(404).json({ success: false, message: "Match not found" });
      }
      res.json({ success: true, gmid, data: result });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  return router;
};

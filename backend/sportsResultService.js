/**
 * Sports Declared Result Scraper & Real-Time WebSocket Settlement Tracker
 * Scrapes live & completed scorecards (CloudFront /v1/events/:gmid/bootstrap)
 * and subscribes to wss://dzfytm4o128av.cloudfront.net/ws delivery-by-delivery
 * to resolve every market accurately per-team & per-innings with zero guessing.
 */

const fs = require("fs");
const path = require("path");
const https = require("https");
const axios = require("axios");
const WebSocket = require("ws");

const DATA_DIR = path.join(__dirname, "data");
const RESULTS_FILE = path.join(DATA_DIR, "sportsResults.json");
const MAX_STORED_MATCHES = 300;
const STALE_CUTOFF_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_WS_TRACKERS = 25;
const EVAL_VERSION = 4;

const GENERIC_TEAM_WORDS = new Set([
  "united",
  "city",
  "town",
  "rovers",
  "athletic",
  "sporting",
  "fc",
  "sc",
  "cf",
  "ac",
  "afc",
  "kings",
  "capitals",
  "royals",
  "super",
  "giants",
  "titans",
  "knight",
  "knights",
  "riders",
  "warriors",
  "challengers",
  "sunrisers",
  "dragons",
  "lions",
  "eagles",
  "tigers",
  "wolves",
  "hawks",
  "stars",
  "heat",
  "strikers",
  "hurricanes",
  "scorchers",
  "renegades",
  "sixers",
  "thunder",
  "women",
  "men",
  "t10",
  "t20",
  "xi",
  "club",
  "sports",
  "cricket",
  "team",
]);

const CAUGHT_WICKET_TYPES = new Set([
  "CAUGHT",
  "CAUGHT_AND_BOWLED",
  "CAUGHT_BEHIND",
]);

const NON_CAUGHT_WICKET_TYPES = new Set([
  "BOWLED",
  "LBW",
  "RUN_OUT",
  "STUMPED",
  "HIT_WICKET",
  "OBSTRUCTING_THE_FIELD",
  "TIMED_OUT",
  "RETIRED_OUT",
  "HANDLED_THE_BALL",
]);

const STOP_WORDS = new Set([
  "over",
  "overs",
  "only",
  "run",
  "runs",
  "inn",
  "innings",
  "inning",
  "wkt",
  "wkts",
  "wicket",
  "wickets",
  "fall",
  "odd",
  "even",
  "line",
  "adv",
  "will",
  "win",
  "toss",
  "caught",
  "out",
  "lead",
  "lambi",
  "match",
  "winner",
  "top",
  "batsman",
  "batter",
  "bowler",
  "total",
  "fours",
  "four",
  "sixes",
  "six",
  "boundaries",
  "boundary",
  "ball",
  "balls",
  "meter",
  "bhav",
  "team",
  "the",
  "and",
  "for",
  "vs",
  "club",
  "xi",
]);

const cfAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 32,
  family: 4,
});

function rawClean(s) {
  return String(s || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normText(s) {
  return String(s || "")
    .replace(/\u00a0/g, " ")
    .replace(/[_]+/g, " ")
    .replace(/\./g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWholeToken(haystackNorm, tokenNorm) {
  if (!haystackNorm || !tokenNorm) return false;
  if (haystackNorm === tokenNorm) return true;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(tokenNorm)}(?:$|[^a-z0-9])`);
  return re.test(haystackNorm);
}

function teamMatches(a, b) {
  const na = normText(a);
  const nb = normText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 3 && hasWholeToken(nb, na)) return true;
  if (nb.length >= 3 && hasWholeToken(na, nb)) return true;
  const wa = na
    .split(" ")
    .filter((w) => w.length > 3 && !STOP_WORDS.has(w) && !GENERIC_TEAM_WORDS.has(w));
  const wb = nb
    .split(" ")
    .filter((w) => w.length > 3 && !STOP_WORDS.has(w) && !GENERIC_TEAM_WORDS.has(w));
  return wa.some((w) => wb.includes(w));
}

function findMatchingRunner(runners, targetName, targetCode) {
  if (!Array.isArray(runners) || runners.length === 0) return null;
  const tName = normText(targetName || "");
  const tCode = normText(targetCode || "");
  if (!tName && !tCode) return null;

  const isDrawTarget = tName === "draw" || tName === "the draw";
  if (isDrawTarget) {
    return (
      runners.find((r) => {
        const rn = normText(r.nat);
        return rn === "draw" || rn === "the draw";
      }) || null
    );
  }

  // Words common to 2+ runners in this market are non-distinguishing (e.g. "capitals" in Dubai vs Delhi Capitals)
  const wordCounts = new Map();
  for (const r of runners) {
    const words = new Set(normText(r.nat).split(" ").filter((w) => w.length >= 3));
    for (const w of words) {
      wordCounts.set(w, (wordCounts.get(w) || 0) + 1);
    }
  }

  let bestScore = 0;
  let bestRunners = [];
  for (const r of runners) {
    const rn = normText(r.nat);
    if (!rn || rn === "draw" || rn === "the draw") continue;

    let score = 0;
    if (tName && rn === tName) score = 100;
    else if (tCode && rn === tCode) score = 95;
    else if (tCode && tCode.length >= 2 && hasWholeToken(rn, tCode)) score = 90;
    else if (tName && hasWholeToken(rn, tName)) score = 85;
    else if (tName && rn.length >= 4 && hasWholeToken(tName, rn)) score = 80;
    else if (tName) {
      const rWords = rn
        .split(" ")
        .filter(
          (w) =>
            w.length >= 4 &&
            !STOP_WORDS.has(w) &&
            !GENERIC_TEAM_WORDS.has(w) &&
            (wordCounts.get(w) || 0) === 1,
        );
      const tWords = new Set(tName.split(" ").filter(Boolean));
      const matchedUnique = rWords.filter((w) => tWords.has(w));
      if (matchedUnique.length > 0) score = 10 * matchedUnique.length;
    }

    if (score > bestScore) {
      bestScore = score;
      bestRunners = [r];
    } else if (score > 0 && score === bestScore) {
      bestRunners.push(r);
    }
  }

  return bestScore > 0 && bestRunners.length === 1 ? bestRunners[0] : null;
}

function teamMatchesStrict(textNorm, team, otherTeam) {
  if (!textNorm || !team) return false;
  const tName = normText(team.teamName || team.name || "");
  const tCode = normText(team.teamCode || team.code || "");
  const oName = normText(otherTeam?.teamName || otherTeam?.name || "");
  const oCode = normText(otherTeam?.teamCode || otherTeam?.code || "");

  if (tName && hasWholeToken(textNorm, tName)) return true;
  if (tCode && tCode !== oCode && hasWholeToken(textNorm, tCode)) return true;

  if (tName) {
    const otherWords = new Set(oName.split(" ").filter(Boolean));
    const words = tName
      .split(" ")
      .filter((w) => w.length >= 4 && !STOP_WORDS.has(w) && !otherWords.has(w));
    if (words.some((w) => hasWholeToken(textNorm, w))) return true;
  }
  return false;
}

function teamObjMatches(a, b) {
  if (!a || !b) return false;
  const aCode = normText(a.teamCode || a.code || "");
  const bCode = normText(b.teamCode || b.code || "");
  if (aCode && bCode) return aCode === bCode;
  const aName = normText(a.teamName || a.name || a.team || "");
  const bName = normText(b.teamName || b.name || b.team || "");
  if (aName && bName) {
    if (aName === bName) return true;
    if (aName.length >= 4 && hasWholeToken(bName, aName)) return true;
    if (bName.length >= 4 && hasWholeToken(aName, bName)) return true;
    return teamMatches(aName, bName);
  }
  if (aCode && bName && hasWholeToken(bName, aCode)) return true;
  if (bCode && aName && hasWholeToken(aName, bCode)) return true;
  return false;
}

function playerNameMatches(fullName, queryName) {
  const fn = normText(fullName);
  const qn = normText(queryName);
  if (!fn || !qn) return false;
  if (fn === qn) return true;
  if (qn.length >= 5 && hasWholeToken(fn, qn)) return true;
  if (fn.length >= 5 && hasWholeToken(qn, fn)) return true;

  const fw = fn.split(" ").filter(Boolean);
  const qw = qn.split(" ").filter(Boolean);
  if (fw.length >= 2 && qw.length >= 2) {
    const fLast = fw[fw.length - 1];
    const qLast = qw[qw.length - 1];
    if (fLast.length >= 3 && fLast === qLast) {
      const fFirst = fw[0];
      const qFirst = qw[0];
      if (fFirst === qFirst) return true;
      if (qFirst.length <= 2 && fFirst.startsWith(qFirst[0])) return true;
      if (fFirst.length <= 2 && qFirst.startsWith(fFirst[0])) return true;
    }
  }
  return false;
}

function mergeScoreDelta(target, delta) {
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) {
    return delta;
  }
  const out = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(delta)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = mergeScoreDelta(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

class SportsResultService {
  constructor() {
    this.matches = new Map();
    this.inFlightScrape = new Map();
    this.wsTrackers = new Map();
    this.dimclWs = null;
    this.dimclConnected = false;
    this.dimclPingTimer = null;
    this.dimclSubs = new Map(); // `1:${gmid}` -> { gmid, etid, providerId }
    this.dirty = false;
    this.loadFromDisk();

    setInterval(() => {
      if (this.dirty) {
        this.dirty = false;
        this.saveToDisk();
      }
    }, 5000);
  }

  loadFromDisk() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      if (!fs.existsSync(RESULTS_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(RESULTS_FILE, "utf8"));
      const list = Array.isArray(raw?.matches) ? raw.matches : [];
      const cutoff = Date.now() - STALE_CUTOFF_MS;
      for (const m of list) {
        if (m?.gmid && (m.updatedAtMs || 0) >= cutoff) {
          m.inningsTeams = m.inningsTeams || {};
          m.inningsTotals = m.inningsTotals || {};
          m.playerTeams = m.playerTeams || {};
          m.playersById = m.playersById || {};
          m.fowByKey = m.fowByKey || {};
          m.wicketDismissals = m.wicketDismissals || {};
          this.matches.set(String(m.gmid), m);
        }
      }
    } catch (e) {
      console.error("[SportsResults] Load error:", e.message);
    }
  }

  saveToDisk() {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const arr = Array.from(this.matches.values())
        .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
        .slice(0, MAX_STORED_MATCHES);
      fs.writeFileSync(
        RESULTS_FILE,
        JSON.stringify({ updatedAt: new Date().toISOString(), matches: arr }, null, 2),
      );
    } catch (e) {
      console.error("[SportsResults] Save error:", e.message);
    }
  }

  ensureMatchRecord(gmid, etid = 4, meta = {}) {
    const id = String(gmid);
    let rec = this.matches.get(id);
    if (!rec) {
      rec = {
        gmid: id,
        etid: Number(etid) || 4,
        eventName: meta.eventName || meta.ename || `Match ${id}`,
        competition: meta.competition || meta.cname || "",
        matchStatus: meta.iplay ? "IN_PLAY" : "OPEN",
        cfEventUuid: null,
        teams: null,
        winner: null,
        resultText: null,
        toss: null,
        scoreSummary: null,
        maxOvers: null,
        inningsTeams: {}, // innNum -> { inningsNumber, teamName, teamCode, runs, wickets, overs, completed, declared }
        inningsTotals: {},
        playerTeams: {}, // normPlayerName -> { name, teamName, teamCode }
        playersById: {}, // playerId -> { id, name, teamName, teamCode }
        oversCompleted: {}, // `${inn}:${ov}` -> { inningsNumber, overNumber, cumulativeRuns, cumulativeWickets, overRuns, team, teamCode }
        fowByKey: {}, // `${inn}:${wktNum}` -> { inningsNumber, wicketNumber, runs, batter, over, team, teamCode }
        fallOfWickets: [],
        wicketDismissals: {}, // `${inn}:${wktNum}` -> { inningsNumber, wicketNumber, wicketType, isCaughtOut, knownType, batter, dismissedPlayerId, commentary }
        batters: {}, // `${inn}:${normName}` -> { name, runs, balls, fours, sixes, isOut, inningsNumber }
        markets: {},
        missingPollCount: {},
        updatedAt: new Date().toISOString(),
        updatedAtMs: Date.now(),
      };
      this.matches.set(id, rec);
    } else {
      if (meta.eventName || meta.ename) rec.eventName = meta.eventName || meta.ename;
      if (meta.competition || meta.cname) rec.competition = meta.competition || meta.cname;
      if (etid) rec.etid = Number(etid) || rec.etid;
      rec.inningsTeams = rec.inningsTeams || {};
      rec.inningsTotals = rec.inningsTotals || {};
      rec.playerTeams = rec.playerTeams || {};
      rec.playersById = rec.playersById || {};
      rec.fowByKey = rec.fowByKey || {};
      rec.wicketDismissals = rec.wicketDismissals || {};
    }
    return rec;
  }

  _resolveTeamInfo(rec, rawTeam, rawCode) {
    let name = "";
    let code = String(rawCode || "").trim();
    if (typeof rawTeam === "string") {
      name = rawTeam.trim();
    } else if (rawTeam && typeof rawTeam === "object") {
      name = String(rawTeam.name || rawTeam.teamName || "").trim();
      if (!code && rawTeam.code) code = String(rawTeam.code).trim();
    }

    const candidates = [rec.teams?.home, rec.teams?.away].filter(Boolean);
    for (const c of candidates) {
      if ((code && c.code && normText(code) === normText(c.code)) ||
          (name && c.name && teamMatches(name, c.name))) {
        return {
          teamName: c.name || name,
          teamCode: c.code || code,
        };
      }
    }
    return { teamName: name, teamCode: code };
  }

  _upsertInningsTeam(rec, innNum, info, stats = {}) {
    if (!innNum || innNum < 1) return;
    const prev = rec.inningsTeams[innNum] || { inningsNumber: innNum };
    const next = {
      inningsNumber: innNum,
      teamName: info?.teamName || prev.teamName || "",
      teamCode: info?.teamCode || prev.teamCode || "",
      runs: stats.runs !== undefined ? stats.runs : prev.runs,
      wickets: stats.wickets !== undefined ? stats.wickets : prev.wickets,
      overs: stats.overs !== undefined ? stats.overs : prev.overs,
      completed: stats.completed !== undefined ? Boolean(stats.completed) : Boolean(prev.completed),
      declared: stats.declared !== undefined ? Boolean(stats.declared) : Boolean(prev.declared),
    };
    rec.inningsTeams[innNum] = next;
    if (next.runs !== undefined) {
      rec.inningsTotals[innNum] = {
        inningsNumber: innNum,
        team: next.teamName,
        teamCode: next.teamCode,
        runs: Number(next.runs),
        wickets: Number(next.wickets ?? 0),
        overs: next.overs || "",
        completed: Boolean(next.completed),
      };
    }
  }

  _recordFowEntry(rec, innNum, fow, teamInfo) {
    if (!innNum || !fow) return;
    const wNum = Number(fow.wicketNumber ?? fow.wicket ?? 0);
    if (!wNum) return;
    const key = `${innNum}:${wNum}`;
    const batterRaw =
      typeof fow.batter === "string"
        ? fow.batter
        : fow.batter?.name || fow.batterName || "";
    const batter = String(batterRaw || "").replace(/\u00a0/g, " ").trim();
    const runs = Number(fow.runs ?? fow.score ?? 0);
    const prev = rec.fowByKey[key];
    const resolvedTeam =
      teamInfo?.teamName || teamInfo?.teamCode
        ? teamInfo
        : rec.inningsTeams[innNum] || {};

    rec.fowByKey[key] = {
      inningsNumber: innNum,
      wicketNumber: wNum,
      runs,
      batter: batter || prev?.batter || "",
      over: String(fow.over || prev?.over || ""),
      team: resolvedTeam.teamName || prev?.team || "",
      teamCode: resolvedTeam.teamCode || prev?.teamCode || "",
    };

    if (batter) {
      const bKey = `${innNum}:${normText(batter)}`;
      const prevBat = rec.batters[bKey] || {};
      rec.batters[bKey] = {
        name: batter,
        runs: prevBat.hasFinalVerifiedRuns ? prevBat.runs : undefined,
        balls: prevBat.balls ?? 0,
        fours: prevBat.fours ?? 0,
        sixes: prevBat.sixes ?? 0,
        isOut: true,
        hasFinalVerifiedRuns: Boolean(prevBat.hasFinalVerifiedRuns),
        inningsNumber: innNum,
      };
    }

    rec.fallOfWickets = Object.values(rec.fowByKey).sort(
      (a, b) => a.inningsNumber - b.inningsNumber || a.wicketNumber - b.wicketNumber,
    );
  }

  observeGamedata(etid, gmid, rawMarkets, meta = {}) {
    if (!gmid || !Array.isArray(rawMarkets) || rawMarkets.length === 0) return;
    const rec = this.ensureMatchRecord(gmid, etid, meta);
    const now = Date.now();
    const seenKeys = new Set();

    for (const m of rawMarkets) {
      const mname = m.mname || "Market";
      const gtype = m.gtype || "match";
      const sections = Array.isArray(m.section) ? m.section : [];

      if (["fancy", "fancy1", "oddeven", "meter"].includes(gtype)) {
        for (const s of sections) {
          const sKey = `${m.mid || gtype}:${s.sid || normText(s.nat)}`;
          seenKeys.add(sKey);
          rec.missingPollCount[sKey] = 0;

          const existing = rec.markets[sKey] || {
            marketKey: sKey,
            mid: String(m.mid || ""),
            sid: s.sid,
            mname: s.nat || mname,
            parentMarket: mname,
            gtype,
            status: "OPEN",
            result: null,
            declaredAt: null,
            source: null,
          };

          const back = (s.odds || []).find(
            (o) => String(o.otype).toLowerCase() === "back" && Number(o.odds) > 0,
          );
          const lay = (s.odds || []).find(
            (o) => String(o.otype).toLowerCase() === "lay" && Number(o.odds) > 0,
          );
          if (back || lay) {
            existing.lastLine = {
              back: back?.odds || 0,
              backSize: back?.size || 0,
              lay: lay?.odds || 0,
              laySize: lay?.size || 0,
              ts: now,
            };
          }
          existing.lastSeenAt = now;
          if (!existing.result) {
            existing.status =
              Number(s.gscode) === 0 || String(s.gstatus).toUpperCase() === "SUSPENDED"
                ? "SUSPENDED"
                : "OPEN";
          }
          rec.markets[sKey] = existing;
        }
      } else {
        const mKey = `${m.mid || normText(mname)}`;
        seenKeys.add(mKey);
        rec.missingPollCount[mKey] = 0;

        const existing = rec.markets[mKey] || {
          marketKey: mKey,
          mid: String(m.mid || ""),
          mname,
          gtype,
          runners: [],
          status: "OPEN",
          result: null,
          resultSid: null,
          declaredAt: null,
          source: null,
        };

        const snapshotRunners = sections.map((s) => {
          const back = (s.odds || [])
            .filter((o) => String(o.otype).toLowerCase() === "back" && Number(o.odds) > 0)
            .sort((a, b) => Number(a.tno ?? 99) - Number(b.tno ?? 99))[0];
          const lay = (s.odds || [])
            .filter((o) => String(o.otype).toLowerCase() === "lay" && Number(o.odds) > 0)
            .sort((a, b) => Number(a.tno ?? 99) - Number(b.tno ?? 99))[0];
          return {
            sid: s.sid,
            nat: String(s.nat || "").trim(),
            back: back ? Number(back.odds) : 0,
            lay: lay ? Number(lay.odds) : 0,
            gscode: Number(s.gscode ?? 1),
            gstatus: String(s.gstatus || ""),
          };
        });

        if (snapshotRunners.some((r) => r.back > 0 || r.lay > 0)) {
          existing.lastOpenRunners = snapshotRunners;
        }
        existing.runners = snapshotRunners;
        existing.lastSeenAt = now;

        const hasOpenRunner = snapshotRunners.some(
          (r) => r.gscode === 1 && (r.back > 0 || r.lay > 0),
        );
        if (!existing.result) {
          existing.status = hasOpenRunner ? "OPEN" : "SUSPENDED";
        }
        rec.markets[mKey] = existing;
      }
    }

    // Disappeared markets move strictly to CLOSED_PENDING (ZERO odds-based winner guessing!)
    for (const [mKey, mkt] of Object.entries(rec.markets)) {
      if (seenKeys.has(mKey) || mkt.result) continue;
      const missing = (rec.missingPollCount[mKey] || 0) + 1;
      rec.missingPollCount[mKey] = missing;

      if (missing >= 3 && !mkt.result) {
        mkt.status = "CLOSED_PENDING";
      }
    }

    this.evaluateMarketsAgainstScorecard(rec);
    rec.updatedAt = new Date().toISOString();
    rec.updatedAtMs = now;
    this.dirty = true;
  }

  ensureLiveTracker(gmid, etid = 4, meta = {}) {
    const id = String(gmid);
    if (Number(etid) !== 4 || !/^\d+$/.test(id)) return;
    const rec = this.ensureMatchRecord(id, etid, meta);
    if (rec.matchStatus === "COMPLETED") {
      this._closeWsTracker(id);
      return;
    }
    if (rec.cfEventUuid) {
      this._connectWsTracker(id, rec.cfEventUuid);
    }
  }

  _closeWsTracker(gmid) {
    const id = String(gmid);
    const t = this.wsTrackers.get(id);
    if (!t) return;
    t.closed = true;
    if (t.reconnectTimer) clearTimeout(t.reconnectTimer);
    if (t.pingTimer) clearInterval(t.pingTimer);
    try {
      t.ws?.terminate();
    } catch (e) {}
    this.wsTrackers.delete(id);
  }

  _connectWsTracker(gmid, eventUuid) {
    const id = String(gmid);
    if (!eventUuid) return;
    const existing = this.wsTrackers.get(id);
    if (existing && !existing.closed && existing.eventUuid === eventUuid) {
      return;
    }
    if (existing) {
      this._closeWsTracker(id);
    }

    if (this.wsTrackers.size >= MAX_ACTIVE_WS_TRACKERS) {
      // Evict oldest finished or oldest tracker
      for (const [oldId, tr] of this.wsTrackers.entries()) {
        const oldRec = this.matches.get(oldId);
        if (!oldRec || oldRec.matchStatus === "COMPLETED") {
          this._closeWsTracker(oldId);
          break;
        }
      }
      if (this.wsTrackers.size >= MAX_ACTIVE_WS_TRACKERS) return;
    }

    const tracker = {
      gmid: id,
      eventUuid,
      ws: null,
      lastScoreObj: null,
      reconnectTimer: null,
      pingTimer: null,
      closed: false,
    };
    this.wsTrackers.set(id, tracker);

    const connect = () => {
      if (tracker.closed) return;
      const rec = this.matches.get(id);
      if (rec?.matchStatus === "COMPLETED") {
        this._closeWsTracker(id);
        return;
      }

      try {
        const ws = new WebSocket("wss://dzfytm4o128av.cloudfront.net/ws", {
          headers: {
            Origin: "https://dzfytm4o128av.cloudfront.net",
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
          },
          handshakeTimeout: 6000,
        });
        tracker.ws = ws;

        ws.on("open", () => {
          if (tracker.closed) {
            ws.close();
            return;
          }
          try {
            ws.send(
              JSON.stringify({
                v: 1,
                type: "subscribe_score",
                eventId: eventUuid,
                scoreDeltaVersion: 1,
              }),
            );
          } catch (e) {}
        });

        ws.on("message", (buf) => {
          if (tracker.closed) return;
          try {
            const msg = JSON.parse(buf.toString());
            const r = this.matches.get(id);
            if (!r) return;

            if (msg.score) {
              tracker.lastScoreObj = msg.score;
              this._ingestBootstrapScore(r, msg.score);
              this.evaluateMarketsAgainstScorecard(r);
              r.updatedAt = new Date().toISOString();
              r.updatedAtMs = Date.now();
              this.dirty = true;
            } else if (msg.scoreDelta) {
              if (tracker.lastScoreObj) {
                tracker.lastScoreObj = mergeScoreDelta(tracker.lastScoreObj, msg.scoreDelta);
                this._ingestBootstrapScore(r, tracker.lastScoreObj);
              } else {
                this._ingestBootstrapScore(r, msg.scoreDelta);
              }
              this.evaluateMarketsAgainstScorecard(r);
              r.updatedAt = new Date().toISOString();
              r.updatedAtMs = Date.now();
              this.dirty = true;
            }

            if (r.matchStatus === "COMPLETED" || r.matchStatus === "ABANDONED") {
              this._closeWsTracker(id);
            }
          } catch (e) {}
        });

        ws.on("close", () => {
          if (tracker.closed) return;
          const r = this.matches.get(id);
          if (!r || r.matchStatus === "COMPLETED" || r.matchStatus === "ABANDONED") {
            this._closeWsTracker(id);
            return;
          }
          tracker.reconnectTimer = setTimeout(connect, 5000);
        });

        ws.on("error", () => {});
      } catch (e) {
        if (!tracker.closed) {
          tracker.reconnectTimer = setTimeout(connect, 8000);
        }
      }
    };

    connect();
  }

  async scrapeMatchScorecard(gmid, etid = 4, meta = {}) {
    const id = String(gmid);
    if (this.inFlightScrape.has(id)) {
      return await this.inFlightScrape.get(id);
    }

    const p = (async () => {
      const rec = this.ensureMatchRecord(id, etid, meta);
      if (Number(rec.etid) !== 4 && Number(etid) !== 4) {
        this.evaluateMarketsAgainstScorecard(rec);
        return rec;
      }

      try {
        if (rec.cfSupported !== false) {
          const res = await axios.get(
            `https://dzfytm4o128av.cloudfront.net/v1/events/${encodeURIComponent(id)}/bootstrap`,
            {
              headers: {
                Accept: "application/json",
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
              },
              httpsAgent: cfAgent,
              timeout: 4500,
              validateStatus: () => true,
            },
          );

          if (res.status === 200 && res.data?.score) {
            rec.cfSupported = true;
            this._ingestBootstrapScore(rec, res.data.score);
            this.evaluateMarketsAgainstScorecard(rec);
            rec.updatedAt = new Date().toISOString();
            rec.updatedAtMs = Date.now();
            this.dirty = true;

            if (rec.cfEventUuid && rec.matchStatus !== "COMPLETED" && rec.matchStatus !== "ABANDONED") {
              this._connectWsTracker(id, rec.cfEventUuid);
            } else if (rec.matchStatus === "COMPLETED" || rec.matchStatus === "ABANDONED") {
              this._closeWsTracker(id);
            }
          } else if (res.status === 404) {
            rec.cfSupported = false;
            if (
              meta?.isVirtual ||
              Number(meta?.scard) === 1 ||
              [1, 2].includes(Number(meta?.iscc)) ||
              /\b(?:t10|xi)\b/i.test(rec.eventName || "")
            ) {
              this.ensureDimclSubscription(id, Number(meta?.etid) || 4, "1");
            }
          }
        } else if (
          rec.cfSupported === false &&
          rec.matchStatus !== "COMPLETED" &&
          rec.matchStatus !== "ABANDONED" &&
          (meta?.isVirtual ||
            Number(meta?.scard) === 1 ||
            [1, 2].includes(Number(meta?.iscc)) ||
            /\b(?:t10|xi)\b/i.test(rec.eventName || ""))
        ) {
          this.ensureDimclSubscription(id, Number(meta?.etid) || 4, "1");
        }
      } catch (e) {}
      return rec;
    })().finally(() => this.inFlightScrape.delete(id));

    this.inFlightScrape.set(id, p);
    return await p;
  }

  _ingestBootstrapScore(rec, score) {
    if (!score || typeof score !== "object") return;
    const ev = score.event || {};
    const sd = score.sportDetails || {};
    const cs = sd.currentState || {};
    const detail = ev.detail || sd.detail || {};

    if (ev.eventId && typeof ev.eventId === "string") {
      rec.cfEventUuid = ev.eventId;
    } else if (score.eventId && typeof score.eventId === "string") {
      rec.cfEventUuid = score.eventId;
    }

    if (ev.eventName) rec.eventName = ev.eventName;
    const rawMaxOvers = cs.maxOvers ?? sd.maxOvers ?? null;
    if (rawMaxOvers !== null && rawMaxOvers !== undefined) {
      rec.maxOvers = Number(rawMaxOvers) || rec.maxOvers;
    }
    if (score.status) {
      const st = String(score.status).toLowerCase();
      rec.matchStatus =
        st === "finished" || st === "completed" ? "COMPLETED" : st.toUpperCase();
    }

    const homeName = detail.homeTeam?.name || ev.match?.home?.name || "";
    const awayName = detail.awayTeam?.name || ev.match?.away?.name || "";
    const homeCode = detail.homeTeam?.code || ev.match?.home?.code || "";
    const awayCode = detail.awayTeam?.code || ev.match?.away?.code || "";
    if (homeName || awayName || homeCode || awayCode) {
      rec.teams = {
        home: {
          name: homeName || rec.teams?.home?.name || "",
          code: homeCode || rec.teams?.home?.code || "",
        },
        away: {
          name: awayName || rec.teams?.away?.name || "",
          code: awayCode || rec.teams?.away?.code || "",
        },
      };
    }

    // Register full squad + impact subs -> team mapping
    const registerPlayers = (players, teamInfo) => {
      if (!Array.isArray(players)) return;
      for (const p of players) {
        if (!p?.name) continue;
        const cleanName = String(p.name).replace(/\u00a0/g, " ").trim();
        rec.playerTeams[normText(cleanName)] = {
          name: cleanName,
          teamName: teamInfo.teamName || "",
          teamCode: teamInfo.teamCode || "",
        };
        if (p.id !== undefined && p.id !== null) {
          rec.playersById[p.id] = {
            id: p.id,
            name: cleanName,
            teamName: teamInfo.teamName || "",
            teamCode: teamInfo.teamCode || "",
          };
        }
      }
    };

    registerPlayers(detail.homeTeam?.players, {
      teamName: rec.teams?.home?.name || homeName,
      teamCode: rec.teams?.home?.code || homeCode,
    });
    registerPlayers(detail.awayTeam?.players, {
      teamName: rec.teams?.away?.name || awayName,
      teamCode: rec.teams?.away?.code || awayCode,
    });

    const impactSubs =
      sd.impactSubstitutions || cs.impactSubstitutions || [];
    if (Array.isArray(impactSubs)) {
      for (const sub of impactSubs) {
        const tInfo = this._resolveTeamInfo(rec, sub.team, sub.team?.code);
        registerPlayers([sub.in, sub.out], tInfo);
      }
    }

    // Toss
    if (sd.toss?.winner || sd.toss?.text) {
      let rawWinner =
        typeof sd.toss.winner === "string"
          ? sd.toss.winner
          : sd.toss.winner?.name || null;
      let tCode =
        typeof sd.toss.winner === "object" ? sd.toss.winner?.code || null : null;
      if (!rawWinner && sd.toss.text) {
        const tm = String(sd.toss.text).match(/^(.+?)\s+won\s+the\s+toss/i);
        if (tm) rawWinner = tm[1].trim();
      }
      if (rawWinner) {
        const resolved = this._resolveTeamInfo(rec, rawWinner, tCode);
        rec.toss = {
          winner: resolved.teamName || rawWinner,
          winnerCode: resolved.teamCode || tCode,
          decision: sd.toss.decision || null,
          text: sd.toss.text || null,
        };
      }
    }

    // Build authoritative innings -> team mapping from sd.innings[] first
    const inningsList = Array.isArray(sd.innings) ? sd.innings : [];
    for (let idx = 0; idx < inningsList.length; idx++) {
      const inn = inningsList[idx];
      if (!inn) continue;
      const innNum = Number(inn.number ?? inn.inningsNumber ?? idx + 1);
      const tInfo = this._resolveTeamInfo(
        rec,
        inn.battingTeam || inn.teamName,
        inn.battingCode,
      );
      this._upsertInningsTeam(rec, innNum, tInfo, {
        runs: inn.runs,
        wickets: inn.wickets,
        overs: inn.overs,
        completed: inn.completed ?? inn.isComplete,
        declared: inn.declared,
      });

      for (const b of inn.batters || []) {
        if (!b?.name) continue;
        const bKey = `${innNum}:${normText(b.name)}`;
        const prev = rec.batters[bKey];
        const hasValidRuns = b.runs !== undefined && b.runs !== null;
        rec.batters[bKey] = {
          name: String(b.name).replace(/\u00a0/g, " ").trim(),
          runs: hasValidRuns ? Number(b.runs) : prev?.runs,
          balls: Number(b.balls ?? prev?.balls ?? 0),
          fours: Number(b.fours ?? prev?.fours ?? 0),
          sixes: Number(b.sixes ?? prev?.sixes ?? 0),
          isOut: Boolean(b.dismissal || b.isOut || b.out || prev?.isOut),
          hasFinalVerifiedRuns: hasValidRuns || Boolean(prev?.hasFinalVerifiedRuns),
          inningsNumber: innNum,
        };
      }

      if (Array.isArray(inn.fallOfWickets)) {
        for (const fow of inn.fallOfWickets) {
          this._recordFowEntry(rec, innNum, fow, tInfo);
        }
      }
    }

    // Current active innings & batting team
    const activeInn = Number(cs.activeInningsNumber || sd.inningsNumber || 0);
    const activeBtRaw = sd.battingTeam || cs.battingTeam || null;
    const activeTeamInfo = this._resolveTeamInfo(rec, activeBtRaw);
    if (activeInn > 0 && (activeTeamInfo.teamName || activeTeamInfo.teamCode)) {
      this._upsertInningsTeam(rec, activeInn, activeTeamInfo);
    }

    if (score.score && activeInn > 0) {
      rec.scoreSummary = {
        inningsNumber: activeInn,
        battingTeam:
          activeTeamInfo.teamName || rec.inningsTeams[activeInn]?.teamName || "",
        battingCode:
          activeTeamInfo.teamCode || rec.inningsTeams[activeInn]?.teamCode || "",
        runs: score.score.runs ?? 0,
        wickets: score.score.wickets ?? 0,
        overs: score.score.overs ?? "0.0",
        runRate: score.score.runRate ?? 0,
        target: cs.target ?? sd.target ?? null,
      };
    }

    // Record completed overs strictly tied to their exact inningsNumber & battingTeam
    const addCompletedOver = (ov) => {
      if (!ov || !ov.overNumber || ov.isVoided || ov.isComplete === false) return;
      const inn = Number(ov.inningsNumber || activeInn);
      if (!inn || inn < 1) return;
      const ovNum = Number(ov.overNumber);

      let ovTeamInfo = this._resolveTeamInfo(rec, ov.currentState?.battingTeam);
      if (!ovTeamInfo.teamName && !ovTeamInfo.teamCode) {
        ovTeamInfo = rec.inningsTeams[inn] || { teamName: "", teamCode: "" };
      } else {
        this._upsertInningsTeam(rec, inn, ovTeamInfo);
      }

      if (ov.cumulativeRuns !== undefined && ov.cumulativeRuns !== null) {
        const key = `${inn}:${ovNum}`;
        const prevOv = rec.oversCompleted[key];
        const nextCum = Number(ov.cumulativeRuns);
        const nextWkt = Number(ov.cumulativeWickets ?? 0);
        const nextOverRuns = ov.runs !== undefined && ov.runs !== null ? Number(ov.runs) : null;
        const nowMs = Date.now();
        const unchanged =
          prevOv &&
          prevOv.cumulativeRuns === nextCum &&
          prevOv.overRuns === nextOverRuns;
        rec.oversCompleted[key] = {
          inningsNumber: inn,
          overNumber: ovNum,
          cumulativeRuns: nextCum,
          cumulativeWickets: nextWkt,
          overRuns: nextOverRuns,
          team: ovTeamInfo.teamName || prevOv?.team || "",
          teamCode: ovTeamInfo.teamCode || prevOv?.teamCode || "",
          firstSeenAtMs: prevOv?.firstSeenAtMs || nowMs,
          lastChangedAtMs: unchanged ? prevOv.lastChangedAtMs : nowMs,
        };
      }

      // Extract per-over FOW & batters strictly scoped to `inn`
      if (Array.isArray(ov.currentState?.fallOfWickets)) {
        for (const fow of ov.currentState.fallOfWickets) {
          this._recordFowEntry(rec, inn, fow, ovTeamInfo);
        }
      }
      for (const bat of [ov.currentState?.striker, ov.currentState?.nonStriker]) {
        if (bat?.name) {
          const bKey = `${inn}:${normText(bat.name)}`;
          const prev = rec.batters[bKey];
          const liveRuns = bat.runs !== undefined && bat.runs !== null ? Number(bat.runs) : prev?.runs;
          rec.batters[bKey] = {
            name: String(bat.name).replace(/\u00a0/g, " ").trim(),
            runs: liveRuns !== undefined ? Math.max(liveRuns, prev?.runs ?? 0) : prev?.runs,
            balls: Math.max(Number(bat.balls ?? 0), prev?.balls ?? 0),
            fours: Math.max(Number(bat.fours ?? 0), prev?.fours ?? 0),
            sixes: Math.max(Number(bat.sixes ?? 0), prev?.sixes ?? 0),
            isOut: Boolean(prev?.isOut),
            hasFinalVerifiedRuns: Boolean(prev?.hasFinalVerifiedRuns),
            inningsNumber: inn,
          };
        }
      }
    };

    if (sd.overCompleted) addCompletedOver(sd.overCompleted);
    for (const ov of sd.completedOverRefs || []) addCompletedOver(ov);
    for (const ov of sd.recentOvers || []) addCompletedOver(ov);

    // Top-level FOW ONLY belongs to activeInn!
    if (activeInn > 0) {
      const topFow = Array.isArray(cs.fallOfWickets) && cs.fallOfWickets.length > 0
        ? cs.fallOfWickets
        : Array.isArray(sd.fallOfWickets)
          ? sd.fallOfWickets
          : [];
      for (const fow of topFow) {
        this._recordFowEntry(rec, activeInn, fow, rec.inningsTeams[activeInn]);
      }

      // Current active batters strictly scoped to activeInn
      const liveBatters = [
        sd.striker,
        sd.nonStriker,
        cs.striker,
        cs.nonStriker,
        ...(Array.isArray(sd.batters) ? sd.batters : []),
      ];
      for (const bat of liveBatters) {
        if (bat?.name) {
          const bKey = `${activeInn}:${normText(bat.name)}`;
          const prev = rec.batters[bKey];
          const liveRuns = bat.runs !== undefined && bat.runs !== null ? Number(bat.runs) : prev?.runs;
          const innDone = Boolean(rec.inningsTeams?.[activeInn]?.completed || rec.matchStatus === "COMPLETED");
          rec.batters[bKey] = {
            name: String(bat.name).replace(/\u00a0/g, " ").trim(),
            runs: liveRuns !== undefined ? liveRuns : prev?.runs,
            balls: Number(bat.balls ?? prev?.balls ?? 0),
            fours: Number(bat.fours ?? prev?.fours ?? 0),
            sixes: Number(bat.sixes ?? prev?.sixes ?? 0),
            isOut: Boolean(prev?.isOut),
            hasFinalVerifiedRuns:
              Boolean(prev?.hasFinalVerifiedRuns) ||
              (innDone && !prev?.isOut && liveRuns !== undefined),
            inningsNumber: activeInn,
          };
        }
      }
    }

    // Delivery-level wicket dismissal capture (Catches vs Bowled/LBW/Run-out/Stumped)
    if (sd.isWicket) {
      const wInn = Number(sd.inningsNumber || cs.activeInningsNumber || activeInn);
      const wNum = Number(
        sd.cumulativeWickets ?? cs.score?.wickets ?? score.score?.wickets ?? 0,
      );
      const rawType = String(
        sd.wicketType || sd.dismissal?.wicketType || "",
      )
        .toUpperCase()
        .trim();

      const pid = sd.dismissal?.dismissedPlayerId ?? sd.dismissedPlayerId;
      const pName =
        (pid !== undefined && pid !== null && rec.playersById[pid]?.name) ||
        rec.fowByKey[`${wInn}:${wNum}`]?.batter ||
        "";

      // Extract exact batter final runs from official dismissal commentary: "— BATTER 14(9)"
      const commText = String(sd.commentary?.text || "");
      const commMatch = commText.match(/[—–-]\s*([A-Za-z0-9 .'\u00a0-]+?)\s+(\d+)\((\d+)\)\s*$/);
      if (commMatch && wInn > 0) {
        const commBatter = commMatch[1].replace(/\u00a0/g, " ").trim();
        const commRuns = Number(commMatch[2]);
        const commBalls = Number(commMatch[3]);
        if (!pName || playerNameMatches(pName, commBatter)) {
          const finalName = pName || commBatter;
          const bKey = `${wInn}:${normText(finalName)}`;
          const prev = rec.batters[bKey] || {};
          rec.batters[bKey] = {
            name: finalName,
            runs: commRuns,
            balls: commBalls,
            fours: prev.fours ?? 0,
            sixes: prev.sixes ?? 0,
            isOut: true,
            hasFinalVerifiedRuns: true,
            inningsNumber: wInn,
          };
        }
      }

      if (wInn > 0 && wNum > 0 && rawType) {
        const isCaught =
          CAUGHT_WICKET_TYPES.has(rawType) || rawType.startsWith("CAUGHT");
        const isKnownNonCaught = NON_CAUGHT_WICKET_TYPES.has(rawType);
        const knownType = isCaught || isKnownNonCaught;

        rec.wicketDismissals[`${wInn}:${wNum}`] = {
          inningsNumber: wInn,
          wicketNumber: wNum,
          wicketType: rawType,
          isCaughtOut: isCaught,
          knownType,
          dismissedPlayerId: pid ?? null,
          batter: pName,
          commentary: commText,
          recordedAt: new Date().toISOString(),
        };
      }
    }

    // Final winner / result / draw / tie / abandoned
    const winnerRaw =
      cs.winner?.name ||
      cs.winner ||
      sd.winner?.name ||
      ev.match?.winner?.name ||
      null;
    const csResCode = String(cs.result || "").toUpperCase().trim();
    const resTextRaw = cs.resultText || cs.result || sd.resultText || null;
    const resTextStr = resTextRaw
      ? typeof resTextRaw === "object"
        ? JSON.stringify(resTextRaw)
        : String(resTextRaw)
      : "";

    if (resTextRaw) {
      rec.resultText = resTextStr;
    }

    const isAbandoned =
      csResCode === "NO_RESULT" ||
      csResCode === "ABANDONED" ||
      csResCode === "CANCELLED" ||
      /\b(?:abandoned|no\s*result|washed\s*out|cancelled)\b/i.test(resTextStr);

    if (isAbandoned) {
      rec.matchStatus = "ABANDONED";
      rec.winner = null;
      rec.winnerCode = null;
    } else if (winnerRaw) {
      const resolvedW = this._resolveTeamInfo(
        rec,
        winnerRaw,
        typeof winnerRaw === "object" ? winnerRaw.code : undefined,
      );
      rec.winner = resolvedW.teamName || (typeof winnerRaw === "object" ? winnerRaw.name || winnerRaw.code : String(winnerRaw));
      rec.winnerCode = resolvedW.teamCode || (typeof winnerRaw === "object" ? winnerRaw.code || null : null);
      rec.matchStatus = "COMPLETED";
    } else if (
      rec.matchStatus === "COMPLETED" &&
      (csResCode === "DRAW" || /\bmatch\s+drawn\b|\bdrawn\b/i.test(resTextStr))
    ) {
      rec.winner = "Draw";
      rec.winnerCode = null;
    }

    if (
      Boolean(cs.superOverNumber) ||
      csResCode === "TIE" ||
      /\btied\b|\bmatch\s+tie\b|\bsuper\s*over\b/i.test(resTextStr)
    ) {
      rec.isTied = true;
    }
  }

  /**
   * Resolve unambiguous team mentioned in a market name, or null if ambiguous / paired ("VS").
   */
  resolveMarketTeam(rec, marketName) {
    if (!rec?.teams?.home || !rec?.teams?.away) return { team: null, isPairedVs: false };
    const textNorm = normText(marketName);
    const matchesHome = teamMatchesStrict(textNorm, rec.teams.home, rec.teams.away);
    const matchesAway = teamMatchesStrict(textNorm, rec.teams.away, rec.teams.home);
    if (matchesHome && matchesAway) return { team: null, isPairedVs: true };
    if (/\bvs?\b/i.test(textNorm) && (matchesHome || matchesAway)) {
      return { team: null, isPairedVs: true };
    }
    if (matchesHome) return { team: rec.teams.home, isPairedVs: false };
    if (matchesAway) return { team: rec.teams.away, isPairedVs: false };
    return { team: null, isPairedVs: false };
  }

  /**
   * Resolve unambiguous player in a market name to their team descriptor.
   */
  resolvePlayerFromMatch(rec, queryName) {
    const matches = [];
    const seen = new Set();
    for (const p of Object.values(rec.playerTeams || {})) {
      if (playerNameMatches(p.name, queryName)) {
        const k = normText(p.name);
        if (!seen.has(k)) {
          seen.add(k);
          matches.push(p);
        }
      }
    }
    if (matches.length === 1) return matches[0];
    return null;
  }

  /**
   * Strict per-team & per-innings resolver. NEVER falls back to innings 1!
   */
  resolveMarketInnings(rec, marketName) {
    const rawStr = rawClean(marketName);
    const textNorm = normText(marketName);
    const allInns = Object.values(rec.inningsTeams || {}).sort(
      (a, b) => a.inningsNumber - b.inningsNumber,
    );

    const innPrefixMatch = rawStr.match(/\b(\d+)(?:st|nd|rd|th)?\s*inn(?:ings?)?\b/i);
    const explicitInn = innPrefixMatch ? Number(innPrefixMatch[1]) : null;
    const textForTrailing2 = textNorm.replace(/\s+adv$/i, "").trim();
    const hasTrailing2 = /(?:^|\s)2\s*$/.test(textForTrailing2);

    const { team: matchedTeam, isPairedVs } = this.resolveMarketTeam(rec, marketName);

    // 1. Single team unambiguously mentioned in market name
    if (matchedTeam && !isPairedVs) {
      const teamInns = allInns.filter((inn) => teamObjMatches(inn, matchedTeam));
      if (teamInns.length === 0) return null; // That team has NOT batted yet!

      // e.g. "20 over run odd even NWD 2" -> strictly team's 2nd batting innings
      if (hasTrailing2) {
        return teamInns[1]?.inningsNumber ?? null;
      }
      if (explicitInn) {
        const isLimitedOvers = Boolean(rec.maxOvers && rec.maxOvers <= 50);
        if (isLimitedOvers) {
          return (
            teamInns.find((inn) => inn.inningsNumber === explicitInn)
              ?.inningsNumber ?? null
          );
        }
        return teamInns[explicitInn - 1]?.inningsNumber ?? null;
      }
      return teamInns[0].inningsNumber;
    }

    // 2. Paired "MIE VS DC" OR team-less ("1st Innings 6 Overs Line", "2nd inn 10 over run odd even")
    if (explicitInn && explicitInn >= 1 && explicitInn <= 4) {
      return rec.inningsTeams?.[explicitInn] ? explicitInn : explicitInn;
    }

    // 3. Fallback via unambiguous player squad lookup (when no team & no innings prefix)
    if (!isPairedVs && allInns.length > 0) {
      const cleanPlayerHint = marketName
        .replace(/^\d+(?:st|nd|rd|th)?\s*w(?:ic)?k(?:e)?t\s+out\s+/i, "")
        .replace(/\s+(?:runs?|meter)(?:\s+adv)?$/i, "")
        .trim();
      const playerInfo = this.resolvePlayerFromMatch(rec, cleanPlayerHint);
      if (playerInfo) {
        const teamInns = allInns.filter((inn) => teamObjMatches(inn, playerInfo));
        if (teamInns.length === 0) return null;
        return hasTrailing2 ? (teamInns[1]?.inningsNumber ?? null) : teamInns[0].inningsNumber;
      }
    }

    return null;
  }

  _isOverStable(rec, innNum, ovNum, ovData) {
    if (!ovData) return false;
    if (rec.matchStatus === "COMPLETED" || rec.matchStatus === "ABANDONED") return true;
    if (rec.inningsTeams?.[innNum]?.completed) return true;
    // Next over has already been recorded -> this over is locked by upstream
    if (rec.oversCompleted?.[`${innNum}:${ovNum + 1}`]) return true;
    const sumInn = Number(rec.scoreSummary?.inningsNumber || 0);
    const sumOv = parseFloat(rec.scoreSummary?.overs || 0);
    if (sumInn > innNum || (sumInn === innNum && sumOv > ovNum)) return true;
    // Require 4s stability window when no subsequent over has arrived yet
    if (ovData.lastChangedAtMs && Date.now() - ovData.lastChangedAtMs >= 4000) return true;
    if (!ovData.lastChangedAtMs) return true;
    return false;
  }

  _applyDeclaredValue(mkt, nextResult, extras, nowIso) {
    const nextStr = String(nextResult);
    const hasPrev = mkt.result !== null && mkt.result !== undefined && mkt.status === "DECLARED";
    if (hasPrev && String(mkt.result) === nextStr) {
      if (extras.numericScore !== undefined && mkt.numericScore !== extras.numericScore) {
        mkt.numericScore = extras.numericScore;
        return true;
      }
      return false;
    }
    if (hasPrev && String(mkt.result) !== nextStr) {
      mkt.previousResult = String(mkt.result);
      mkt.correctedAt = nowIso;
      mkt.correctionReason = "scorecard_adjusted";
      mkt.revision = (Number(mkt.revision) || 1) + 1;
    } else if (!mkt.revision) {
      mkt.revision = 1;
    }
    mkt.status = "DECLARED";
    mkt.result = nextStr;
    if (extras.resultSid !== undefined) mkt.resultSid = extras.resultSid;
    if (extras.numericScore !== undefined) mkt.numericScore = extras.numericScore;
    if (extras.dismissalType !== undefined) mkt.dismissalType = extras.dismissalType;
    mkt.declaredAt = hasPrev ? mkt.declaredAt || nowIso : nowIso;
    mkt.source = "scorecard";
    mkt.evalVersion = EVAL_VERSION;
    return true;
  }

  evaluateMarketsAgainstScorecard(rec) {
    const nowIso = new Date().toISOString();
    for (const mkt of Object.values(rec.markets)) {
      const rawLower = rawClean(mkt.mname);
      const nameLower = normText(mkt.mname);
      const gtype = mkt.gtype;
      const alreadyDeclared = Boolean(
        mkt.result &&
        mkt.source === "scorecard" &&
        mkt.evalVersion === EVAL_VERSION
      );

      // Re-evaluate over / innings / winner markets even if already declared to publish corrections (C1 fix).
      // Other market types skip once declared.
      const isOverCorrectable =
        /(?<![.\d-])(\d+)\s*overs?\b/i.test(rawLower) &&
        !/\bw(?:ic)?k(?:e)?t\b/i.test(rawLower);
      const isFullInnCorrectable =
        /\b\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?\b/i.test(rawLower) &&
        (/\blambi\b/i.test(rawLower) ||
          /\bodd\s*even\b/i.test(rawLower) ||
          /\bruns?\s*line\b/i.test(rawLower) ||
          /\bruns?\b/i.test(rawLower));
      if (alreadyDeclared && !isOverCorrectable && !isFullInnCorrectable) {
        continue;
      }

      // 1. MATCH_ODDS / Bookmaker / Bookmaker 2 winner
      if (
        [
          "match odds",
          "match_odds",
          "bookmaker",
          "bookmaker 2",
          "match winner",
          "match result",
          "winner",
        ].includes(nameLower) ||
        (gtype === "match1" && /bookmaker/i.test(mkt.mname))
      ) {
        if (rec.winner && rec.matchStatus !== "ABANDONED") {
          const runners = mkt.runners || [];
          const matchedRunner = findMatchingRunner(
            runners,
            rec.winner,
            rec.winnerCode,
          );
          if (runners.length >= 2 && !matchedRunner) {
            // Never declare ambiguous or unmatched multi-runner market!
            continue;
          }
          mkt.status = "DECLARED";
          mkt.result = matchedRunner ? matchedRunner.nat : rec.winner;
          mkt.resultSid = matchedRunner?.sid || null;
          mkt.declaredAt = nowIso;
          mkt.source = "scorecard";
          mkt.evalVersion = EVAL_VERSION;
        }
        continue;
      }

      // 2. Tied Match
      if (nameLower === "tied match") {
        if (
          rec.matchStatus === "COMPLETED" &&
          (rec.winner || rec.resultText || rec.isTied)
        ) {
          const isTie =
            Boolean(rec.isTied) ||
            (/\btie\b|\btied\b|\bsuper\s*over\b/i.test(
              String(rec.winner || ""),
            ) &&
              !/\bdraw\b/i.test(String(rec.winner || ""))) ||
            /\btied\b|\bmatch\s+tie\b|\bsuper\s*over\b/i.test(
              String(rec.resultText || ""),
            );
          mkt.status = "DECLARED";
          mkt.result = isTie ? "YES" : "NO";
          mkt.declaredAt = nowIso;
          mkt.source = "scorecard";
          mkt.evalVersion = EVAL_VERSION;
        }
        continue;
      }

      // 3. Toss markets ("SA Will Win Toss", "ENG Will Win Toss", "Toss Winner")
      if (
        nameLower.includes("win toss") ||
        nameLower === "toss" ||
        nameLower.includes("toss winner")
      ) {
        if (rec.toss?.winner) {
          if (mkt.runners?.length) {
            const matched = findMatchingRunner(
              mkt.runners,
              rec.toss.winner,
              rec.toss.winnerCode,
            );
            if (!matched) continue;
            mkt.status = "DECLARED";
            mkt.result = matched.nat;
            mkt.resultSid = matched.sid || null;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          } else {
            const { team: marketTeam } = this.resolveMarketTeam(rec, mkt.mname);
            const teamPart = mkt.mname.replace(/will win toss/i, "").trim();
            if (marketTeam) {
              const won = teamObjMatches(marketTeam, {
                teamName: rec.toss.winner,
                teamCode: rec.toss.winnerCode,
              });
              mkt.status = "DECLARED";
              mkt.result = won ? "YES" : "NO";
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            } else if (teamPart) {
              const won =
                teamMatches(teamPart, rec.toss.winner) ||
                (rec.toss.winnerCode &&
                  hasWholeToken(normText(teamPart), normText(rec.toss.winnerCode)));
              mkt.status = "DECLARED";
              mkt.result = won ? "YES" : "NO";
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            }
          }
        }
        continue;
      }

      // 4. 1st Innings Lead ("1st Inn Lead AUS")
      const leadMatch = rawLower.match(/^1st\s*inn(?:ings?)?\s*lead\s+(.+)$/i);
      if (leadMatch) {
        const inn1 = rec.inningsTeams?.[1];
        const inn2 = rec.inningsTeams?.[2];
        if (
          inn1?.completed &&
          inn2?.completed &&
          inn1.runs !== undefined &&
          inn2.runs !== undefined
        ) {
          const { team: marketTeam } = this.resolveMarketTeam(rec, leadMatch[1]);
          if (marketTeam) {
            let teamRuns = null;
            let oppRuns = null;
            if (teamObjMatches(inn1, marketTeam)) {
              teamRuns = Number(inn1.runs);
              oppRuns = Number(inn2.runs);
            } else if (teamObjMatches(inn2, marketTeam)) {
              teamRuns = Number(inn2.runs);
              oppRuns = Number(inn1.runs);
            }
            if (teamRuns !== null && oppRuns !== null) {
              mkt.status = "DECLARED";
              mkt.result = teamRuns > oppRuns ? "YES" : "NO";
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            }
          }
        }
        continue;
      }

      // 5. Nth Wicket Caught Out ("1st wkt Caught out MIE", "3rd wkt Caught out DC")
      const caughtMatch = rawLower.match(
        /^(\d+)(?:st|nd|rd|th)?\s*w(?:ic)?k(?:e)?t\s+caught\s*out\b/i,
      );
      if (caughtMatch) {
        const wNum = Number(caughtMatch[1]);
        const innNum = this.resolveMarketInnings(rec, mkt.mname);
        if (innNum && wNum > 0) {
          const wd = rec.wicketDismissals?.[`${innNum}:${wNum}`];
          if (wd && wd.knownType) {
            mkt.status = "DECLARED";
            mkt.result = wd.isCaughtOut ? "YES" : "NO";
            mkt.dismissalType = wd.wicketType;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          }
        }
        continue;
      }

      // 6. Nth Wicket Out <Player> ("1st wkt out K Mayers", "3rd wkt out Rashid Khan")
      const wktOutPlayerMatch = String(mkt.mname || "")
        .replace(/\u00a0/g, " ")
        .trim()
        .match(/^(\d+)(?:st|nd|rd|th)?\s*w(?:ic)?k(?:e)?t\s+out\s+(.+)$/i);
      if (wktOutPlayerMatch) {
        const wNum = Number(wktOutPlayerMatch[1]);
        const targetPlayerQuery = wktOutPlayerMatch[2].trim();
        const innNum = this.resolveMarketInnings(rec, mkt.mname);
        if (innNum && wNum > 0) {
          const fow = rec.fowByKey?.[`${innNum}:${wNum}`];
          if (fow && fow.batter) {
            const isTargetOut = playerNameMatches(fow.batter, targetPlayerQuery);
            // If not an exact match, ensure targetPlayerQuery maps uniquely or doesn't share ambiguous surname
            mkt.status = "DECLARED";
            mkt.result = isTargetOut ? "YES" : "NO";
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          }
        }
        continue;
      }

      // Guards for numeric run / FOW evaluators
      const isBhav = /\bbhav\b/i.test(rawLower);
      const isNonRunProp =
        /\b(?:boundaries|boundary|four|fours|six|sixes|ball|balls|dot|dots|wide|wides|noball|no ball|extra|extras|duck|partnership|pship|maiden|hattrick|highest|high|low|top|most|largest|margin|cup|tournament|man of the match|top batsman|top bowler|lunch)\b/i.test(
          rawLower,
        );
      const isFractionalOver = /\d+\.\d+\s*overs?\b/i.test(rawLower);
      const isRangeOver = /\d+\s*[-–]\s*\d+\s*overs?\b|\d+\s+to\s+\d+\s*overs?\b/i.test(
        rawLower,
      );

      if (isBhav || isNonRunProp || isFractionalOver || isRangeOver) {
        continue;
      }

      // 7. Over-by-over / N over runs / Overs Line / Over Odd-Even / Cricket Casino Over
      const strippedInn = rawLower.replace(
        /\b\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?\b/gi,
        " ",
      );
      const overNumMatch = strippedInn.match(/(?<![.\d-])(\d+)\s*overs?\b/i);
      if (overNumMatch && !/\bw(?:ic)?k(?:e)?t\b/i.test(rawLower)) {
        const ovNum = Number(overNumMatch[1]);
        const innNum = this.resolveMarketInnings(rec, mkt.mname);
        if (innNum && ovNum > 0) {
          const ovData = rec.oversCompleted?.[`${innNum}:${ovNum}`];
          if (ovData) {
            // Double check team alignment when market specifies a single team
            const { team: marketTeam, isPairedVs } = this.resolveMarketTeam(
              rec,
              mkt.mname,
            );
            const ovTeamObj = {
              teamName: ovData.team,
              teamCode: ovData.teamCode,
            };
            if (
              marketTeam &&
              !isPairedVs &&
              (ovTeamObj.teamName || ovTeamObj.teamCode) &&
              !teamObjMatches(ovTeamObj, marketTeam)
            ) {
              continue;
            }

            const isOnly = /\bonly\b/i.test(rawLower);
            // Reconcile final completed over against authoritative inningsTotals when scorecard adjusts late (e.g. 173 -> 177)
            const innTotal = rec.inningsTotals?.[innNum] || rec.inningsTeams?.[innNum] || null;
            const ovMatchesFinalInn = Boolean(
              innTotal &&
              (innTotal.completed || rec.matchStatus === "COMPLETED") &&
              Number.isFinite(Number(innTotal.runs)) &&
              parseFloat(innTotal.overs) === ovNum
            );
            let effectiveCum = ovData.cumulativeRuns;
            let effectiveOverRuns = ovData.overRuns;
            if (ovMatchesFinalInn && Number(innTotal.runs) !== effectiveCum) {
              effectiveCum = Number(innTotal.runs);
              const prevOv = rec.oversCompleted?.[`${innNum}:${ovNum - 1}`];
              if (prevOv && Number.isFinite(prevOv.cumulativeRuns)) {
                effectiveOverRuns = effectiveCum - prevOv.cumulativeRuns;
              } else if (ovNum === 1) {
                effectiveOverRuns = effectiveCum;
              }
            }

            const val = isOnly ? effectiveOverRuns : effectiveCum;
            if (val === null || val === undefined || !Number.isFinite(val)) {
              continue;
            }

            // Wait for stability window on first declaration; allow immediate correction if already declared
            if (!mkt.result && !this._isOverStable(rec, innNum, ovNum, ovData)) {
              continue;
            }

            if (gtype === "oddeven" || /\bodd\s*even\b/i.test(rawLower)) {
              this._applyDeclaredValue(mkt, val % 2 === 0 ? "EVEN" : "ODD", { numericScore: val }, nowIso);
            } else if (gtype === "cricketcasino") {
              const digit = ((val % 10) + 10) % 10;
              const targetLabel = `${digit} Number`;
              const matchedDigitRunner = (mkt.runners || []).find(
                (r) => normText(r.nat) === normText(targetLabel),
              );
              this._applyDeclaredValue(
                mkt,
                matchedDigitRunner ? matchedDigitRunner.nat : targetLabel,
                { resultSid: matchedDigitRunner?.sid || null, numericScore: val },
                nowIso,
              );
            } else {
              this._applyDeclaredValue(mkt, String(val), { numericScore: val }, nowIso);
            }
          }
        }
        continue;
      }

      // 8. Full Innings Odd-Even / Lambi / Runs Line / Innings Run (no specific over number)
      const innTokenPos = rawLower.search(/\b\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?\b/i);
      const prefixBeforeInn = innTokenPos > 0 ? rawLower.slice(0, innTokenPos).trim() : "";
      const prefixIsTeam =
        !prefixBeforeInn ||
        (() => {
          const pr = this.resolveMarketTeam(rec, prefixBeforeInn);
          return Boolean(pr.team || pr.isPairedVs);
        })();
      const isFullInnMarket =
        innTokenPos !== -1 &&
        prefixIsTeam &&
        (/\blambi\b/i.test(rawLower) ||
          /\bodd\s*even\b/i.test(rawLower) ||
          /\bruns?\s*line\b/i.test(rawLower) ||
          /\b\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?\s+runs?(?:\s+(?:adv|[a-z0-9 ]+))?$/i.test(rawLower) ||
          gtype === "oddeven" ||
          gtype === "cricketcasino") &&
        !/\bmakes?\b|\bfirst\b/i.test(rawLower);
      if (isFullInnMarket && !overNumMatch) {
        const innNum = this.resolveMarketInnings(rec, mkt.mname);
        const innTotal = innNum ? rec.inningsTotals?.[innNum] : null;
        if (
          innTotal &&
          (innTotal.completed || rec.matchStatus === "COMPLETED") &&
          Number.isFinite(innTotal.runs)
        ) {
          const val = Number(innTotal.runs);
          if (gtype === "oddeven" || /\bodd\s*even\b/i.test(rawLower)) {
            this._applyDeclaredValue(mkt, val % 2 === 0 ? "EVEN" : "ODD", { numericScore: val }, nowIso);
          } else if (gtype === "cricketcasino") {
            const digit = ((val % 10) + 10) % 10;
            const targetLabel = `${digit} Number`;
            const matchedDigitRunner = (mkt.runners || []).find(
              (r) => normText(r.nat) === normText(targetLabel),
            );
            this._applyDeclaredValue(
              mkt,
              matchedDigitRunner ? matchedDigitRunner.nat : targetLabel,
              { resultSid: matchedDigitRunner?.sid || null, numericScore: val },
              nowIso,
            );
          } else {
            this._applyDeclaredValue(mkt, String(val), { numericScore: val }, nowIso);
          }
        }
        continue;
      }

      // 9. Fall of Wicket ("Fall of 1st Wicket", "1st wkt MIE", "2nd wkt DC")
      const isNonFowRun =
        nameLower.includes("meter") ||
        /\b(?:caught|bowled|lbw|stumped|out|method)\b/i.test(rawLower);
      const fowMatch =
        !isNonFowRun &&
        rawLower.match(
          /^(?:fall\s+of\s+)?(\d+)(?:st|nd|rd|th)?\s*w(?:ic)?k(?:e)?t\b/i,
        );
      if (fowMatch && gtype !== "fancy1") {
        const wNum = Number(fowMatch[1]);
        const innNum = this.resolveMarketInnings(rec, mkt.mname);
        if (innNum && wNum > 0) {
          const hit = rec.fowByKey?.[`${innNum}:${wNum}`];
          if (hit) {
            const { team: marketTeam, isPairedVs } = this.resolveMarketTeam(
              rec,
              mkt.mname,
            );
            const hitTeamObj = {
              teamName: hit.team,
              teamCode: hit.teamCode,
            };
            if (
              marketTeam &&
              !isPairedVs &&
              (hitTeamObj.teamName || hitTeamObj.teamCode) &&
              !teamObjMatches(hitTeamObj, marketTeam)
            ) {
              continue;
            }
            mkt.status = "DECLARED";
            mkt.result = String(hit.runs);
            mkt.numericScore = hit.runs;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          }
        }
        continue;
      }

      // 9b. Score More Runs (Player A Vs Player B)
      const vsMatch = String(mkt.mname || "")
        .replace(/\u00a0/g, " ")
        .match(/score more runs\s*\(([^)]+?)\s+vs\s+([^)]+?)\)/i);
      if (vsMatch) {
        const findVerifiedBatter = (qName) => {
          const cands = Object.values(rec.batters || []).filter(
            (b) => playerNameMatches(b.name, qName) && b.hasFinalVerifiedRuns && b.runs !== undefined && b.runs !== null,
          );
          if (cands.length !== 1) return null;
          const b = cands[0];
          const innDone = Boolean(rec.inningsTeams?.[b.inningsNumber]?.completed || rec.matchStatus === "COMPLETED");
          return b.isOut || innDone ? b : null;
        };
        const b1 = findVerifiedBatter(vsMatch[1].trim());
        const b2 = findVerifiedBatter(vsMatch[2].trim());
        if (b1 && b2 && b1.runs !== b2.runs) {
          const winnerBatter = b1.runs > b2.runs ? b1.name : b2.name;
          const matchedRunner = findMatchingRunner(mkt.runners || [], winnerBatter);
          if (!mkt.runners?.length || matchedRunner) {
            mkt.status = "DECLARED";
            mkt.result = matchedRunner ? matchedRunner.nat : winnerBatter;
            mkt.resultSid = matchedRunner?.sid || null;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          }
        }
        continue;
      }

      // 10. Individual Batter Runs / Meter ("P Salt run", "A Markram 1st Inn run", "S Dhawan run V adv", "D Mitchell meter")
      if (
        /\s+(?:runs?|meter)(?:\s+v|\s+2|\s+adv)*$/i.test(rawLower) &&
        !/\bover\b/i.test(rawLower) &&
        !/\bwin\b/i.test(rawLower) &&
        !/^\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?\s+runs?\b/i.test(rawLower) &&
        !/\bw(?:ic)?k(?:e)?t\b/i.test(rawLower)
      ) {
        const innHintMatch = rawLower.match(/\b(\d+)(?:st|nd|rd|th)?\s*inn(?:ings?)?\b/i);
        const wantSecondInn =
          /\s+2(?:\s+adv)?$/.test(rawLower) ||
          (innHintMatch && Number(innHintMatch[1]) === 2);
        const pName = String(mkt.mname || "")
          .replace(/\u00a0/g, " ")
          .replace(/\s+adv$/i, "")
          .replace(/\s+v$/i, "")
          .replace(/\s+2$/i, "")
          .replace(/\s+(?:runs?|meter)$/i, "")
          .replace(/\s+\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?$/i, "")
          .trim();

        const candidates = Object.values(rec.batters || []).filter((b) =>
          playerNameMatches(b.name, pName),
        );

        let chosen = null;
        if (candidates.length === 1 && !wantSecondInn) {
          chosen = candidates[0];
        } else if (candidates.length >= 1) {
          const playerInfo = this.resolvePlayerFromMatch(rec, pName);
          if (playerInfo) {
            const allInns = Object.values(rec.inningsTeams || {}).sort(
              (a, b) => a.inningsNumber - b.inningsNumber,
            );
            const teamInns = allInns.filter((inn) =>
              teamObjMatches(inn, playerInfo),
            );
            const targetInn = wantSecondInn
              ? teamInns[1]?.inningsNumber
              : teamInns[0]?.inningsNumber;
            if (targetInn) {
              chosen =
                candidates.find((c) => c.inningsNumber === targetInn) || null;
            }
          }
        }

        if (chosen && chosen.hasFinalVerifiedRuns && chosen.runs !== undefined && chosen.runs !== null) {
          const innDone = Boolean(
            rec.inningsTeams?.[chosen.inningsNumber]?.completed,
          );
          if (chosen.isOut || innDone || rec.matchStatus === "COMPLETED") {
            mkt.status = "DECLARED";
            mkt.result = String(chosen.runs);
            mkt.numericScore = chosen.runs;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          }
        }
      }
    }
  }

  formatMatchOutput(rec) {
    const allMarkets = Object.values(rec.markets || {});
    const declaredMarkets = allMarkets
      .filter((m) => m.status === "DECLARED" || m.result !== null)
      .map((m) => ({
        mid: m.mid,
        sid: m.sid || null,
        roundId: m.roundId || null,
        marketName: m.mname,
        parentMarket: m.parentMarket || null,
        gtype: m.gtype,
        status: m.status,
        result: m.result,
        resultSid: m.resultSid || null,
        numericScore: m.numericScore ?? null,
        finalOdds: m.finalOdds ?? null,
        dismissalType: m.dismissalType || null,
        source: m.source || "tracked",
        declaredAt: m.declaredAt || rec.updatedAt,
        revision: m.revision || 1,
        ...(m.previousResult !== undefined ? { previousResult: m.previousResult } : {}),
        ...(m.correctedAt ? { correctedAt: m.correctedAt } : {}),
        ...(m.correctionReason ? { correctionReason: m.correctionReason } : {}),
      }));

    const isEnded = ["COMPLETED", "ABANDONED", "TIED", "DRAW"].includes(rec.matchStatus);
    const activeOrPendingMarkets = allMarkets
      .filter((m) => !m.result)
      .map((m) => {
        const lowerName = rawClean(m.mname);
        const isUnsupportedProp =
          isEnded &&
          (/\bbhav\b/i.test(lowerName) ||
            /\b(?:boundaries|boundary|four|fours|six|sixes|ball|balls|dot|dots|wide|wides|noball|no ball|extra|extras|duck|partnership|pship|maiden|hattrick)\b/i.test(lowerName) ||
            /\d+\.\d+\s*overs?\b/i.test(lowerName) ||
            /\d+\s*[-–]\s*\d+\s*overs?\b|\d+\s+to\s+\d+\s*overs?\b/i.test(lowerName));
        return {
          mid: m.mid,
          sid: m.sid || null,
          marketName: m.mname,
          parentMarket: m.parentMarket || null,
          gtype: m.gtype,
          status: m.status,
          ...(isUnsupportedProp ? { settlementStatus: "UNSUPPORTED_BY_SCORECARD" } : {}),
          runners: (m.runners || []).map((r) => ({
            sid: r.sid,
            name: r.nat,
            back: r.back,
            lay: r.lay,
          })),
        };
      });

    const topLevelResult =
      rec.winner ||
      (rec.matchStatus === "DRAW"
        ? "The Draw"
        : rec.matchStatus === "ABANDONED"
          ? "NO_RESULT"
          : null);

    return {
      gmid: rec.gmid,
      etid: rec.etid,
      eventName: rec.eventName,
      competition: rec.competition,
      matchStatus: rec.matchStatus,
      winner: rec.winner,
      result: topLevelResult,
      resultText: rec.resultText,
      toss: rec.toss,
      scoreSummary: rec.scoreSummary,
      inningsTeams: Object.values(rec.inningsTeams || {}),
      oversCompleted: Object.values(rec.oversCompleted || {}),
      fallOfWickets: rec.fallOfWickets || [],
      wicketDismissals: Object.values(rec.wicketDismissals || {}),
      totalDeclaredMarkets: declaredMarkets.length,
      declaredMarkets,
      results: declaredMarkets,
      pendingMarketsCount: activeOrPendingMarkets.length,
      pendingMarkets: activeOrPendingMarkets,
      ...(rec.currentRoundId ? { currentRoundId: rec.currentRoundId } : {}),
      ...(rec.latestSettledRoundId ? { latestSettledRoundId: rec.latestSettledRoundId } : {}),
      ...(Array.isArray(rec.roundResults) ? { roundResults: rec.roundResults } : {}),
      updatedAt: rec.updatedAt,
    };
  }

  /**
   * Ingest official Diamond Super Over / Super Over 2 (/casino/data + /accstatepopup) round details.
   * Keyed strictly by exact settled roundId (rid) so rapid rounds never cross-contaminate.
   */
  ingestSuperOverRound(gmid, liveRawData = null, recentResults = [], roundDetail = null) {
    const id = String(gmid || "").toLowerCase();
    if (id !== "superover2" && id !== "superover") return null;

    const rec = this.ensureMatchRecord(id, 4, {
      eventName:
        liveRawData?.t1?.ename ||
        (id === "superover" ? "IND Vs ENG Super Over" : "IND Vs ENG Super Over2"),
      competition: "Diamond Virtual Cricket",
      iplay: true,
    });
    rec.cfSupported = false;

    const now = Date.now();
    const t1 = liveRawData?.t1 || {};
    const t2 = Array.isArray(liveRawData?.t2) ? liveRawData.t2 : [];
    const curRoundId = t1.gmid || t1.oldgmid ? String(t1.gmid || t1.oldgmid) : rec.currentRoundId || null;
    rec.currentRoundId = curRoundId;

    rec.superOverKnownMarkets = rec.superOverKnownMarkets || {};
    rec.roundMarketsHistory = rec.roundMarketsHistory || {};
    if (t2.length > 0) {
      rec.superOverTemplateMarkets = t2;
      const mergeMarketInto = (destMap, m) => {
        const key = `${m.gtype || "match"}:${m.mname || "Market"}`;
        const prevM = destMap[key] || { mid: String(m.mid || ""), mname: m.mname || "Market", gtype: m.gtype || "match", sectionMap: {} };
        if (m.mid) prevM.mid = String(m.mid);
        for (const s of Array.isArray(m.section) ? m.section : []) {
          const sk = String(s.sid || normText(s.nat));
          prevM.sectionMap[sk] = { sid: s.sid, nat: String(s.nat || "").trim() };
        }
        destMap[key] = prevM;
      };
      for (const m of t2) {
        mergeMarketInto(rec.superOverKnownMarkets, m);
        if (curRoundId) {
          rec.roundMarketsHistory[curRoundId] = rec.roundMarketsHistory[curRoundId] || {};
          mergeMarketInto(rec.roundMarketsHistory[curRoundId], m);
        }
      }
      const histKeys = Object.keys(rec.roundMarketsHistory);
      if (histKeys.length > 15) {
        for (const oldK of histKeys.slice(0, histKeys.length - 15)) {
          delete rec.roundMarketsHistory[oldK];
        }
      }
    }

    // Store pending live markets specifically for the active roundId
    const nextMarkets = {};
    for (const m of rec.superOverTemplateMarkets || t2) {
      const mname = m.mname || "Market";
      const gtype = m.gtype || "match";
      const sections = Array.isArray(m.section) ? m.section : [];
      if (["fancy", "fancy1", "oddeven"].includes(gtype)) {
        for (const s of sections) {
          const sKey = `live:${m.mid || gtype}:${s.sid || normText(s.nat)}`;
          nextMarkets[sKey] = {
            marketKey: sKey,
            mid: String(m.mid || ""),
            sid: s.sid,
            roundId: curRoundId,
            mname: s.nat || mname,
            parentMarket: mname,
            gtype,
            status: Number(s.gscode) === 0 || String(s.gstatus).toUpperCase() === "SUSPENDED" ? "SUSPENDED" : "OPEN",
            result: null,
            runners: [],
          };
        }
      } else {
        const mKey = `live:${m.mid || normText(mname)}`;
        const snapshotRunners = sections.map((s) => ({
          sid: s.sid,
          nat: String(s.nat || "").trim(),
          back: Number((s.odds || []).find((o) => String(o.otype).toLowerCase() === "back")?.odds || 0),
          lay: Number((s.odds || []).find((o) => String(o.otype).toLowerCase() === "lay")?.odds || 0),
        }));
        nextMarkets[mKey] = {
          marketKey: mKey,
          mid: String(m.mid || ""),
          roundId: curRoundId,
          mname,
          gtype,
          runners: snapshotRunners,
          status: snapshotRunners.some((r) => r.back > 0 || r.lay > 0) ? "OPEN" : "SUSPENDED",
          result: null,
          resultSid: null,
        };
      }
    }

    // Store official settled round results keyed strictly by rid
    rec.settledRoundsMap = rec.settledRoundsMap || {};
    const applySettledRoundToMarkets = (dmList) => {
      for (const dm of dmList || []) {
        const dKey = `settled:${dm.roundId}:${dm.mid}:${dm.sid || normText(dm.marketName)}`;
        nextMarkets[dKey] = {
          marketKey: dKey,
          mid: dm.mid,
          sid: dm.sid,
          roundId: dm.roundId,
          mname: dm.marketName,
          parentMarket: dm.parentMarket,
          gtype: dm.gtype,
          status: "DECLARED",
          result: dm.result,
          resultSid: dm.resultSid,
          numericScore: dm.numericScore,
          source: dm.source || "accstatepopup",
          declaredAt: dm.declaredAt,
        };
      }
    };

    if (!roundDetail && rec.latestSettledRoundId && rec.settledRoundsMap[rec.latestSettledRoundId]) {
      applySettledRoundToMarkets(rec.settledRoundsMap[rec.latestSettledRoundId].declaredMarkets);
    }

    if (roundDetail && roundDetail.rid && roundDetail.winnat) {
      const rid = String(roundDetail.rid);
      const winnat = String(roundDetail.winnat).trim();
      const rdesc = String(roundDetail.rdesc || "").trim();
      const balls = Array.isArray(roundDetail.score) ? roundDetail.score : [];

      // Group deliveries per team & cross-verify exact sum against rdesc ("IND : 9 | ENG : 14")
      const teamBalls = {};
      const teamTotals = {};
      for (const b of balls) {
        const team = String(b.nat || "").trim().toUpperCase();
        if (!team) continue;
        if (!teamBalls[team]) {
          teamBalls[team] = [];
          teamTotals[team] = 0;
        }
        teamBalls[team].push(b);
        teamTotals[team] += Number(b.run ?? 0);
      }

      const rdescTotals = {};
      for (const part of rdesc.split("|")) {
        const pm = part.match(/^\s*([A-Za-z0-9 ._-]+?)\s*:\s*(\d+)\s*$/);
        if (pm) rdescTotals[pm[1].trim().toUpperCase()] = Number(pm[2]);
      }

      const sourceMap = rec.roundMarketsHistory?.[rid] || rec.superOverKnownMarkets || {};
      const templateList =
        Object.keys(sourceMap).length > 0
          ? Object.values(sourceMap).map((x) => ({
              mid: x.mid,
              mname: x.mname,
              gtype: x.gtype,
              section: Object.values(x.sectionMap || {}),
            }))
          : rec.superOverTemplateMarkets || t2;
      const roundDeclared = [];
      const nowIso = new Date().toISOString();

      for (const m of templateList) {
        const mname = m.mname || "Market";
        const gtype = m.gtype || "match";
        const sections = Array.isArray(m.section) ? m.section : [];

        if (["fancy", "fancy1", "oddeven"].includes(gtype)) {
          for (const s of sections) {
            const title = String(s.nat || mname).replace(/\u00a0/g, " ").trim();
            const titleLow = rawClean(title);
            if (/\bbhav\b/i.test(titleLow)) continue;

            // A. "1 over run IND" / "1 over run ENG"
            const ovM = title.match(/^1\s*over\s*run\s+([A-Za-z0-9]+)$/i);
            if (ovM) {
              const tCode = ovM[1].toUpperCase();
              const ballSum = teamTotals[tCode];
              const descSum = rdescTotals[tCode];
              if (
                ballSum !== undefined &&
                (descSum === undefined || descSum === ballSum)
              ) {
                roundDeclared.push({
                  mid: String(m.mid || ""),
                  sid: s.sid,
                  roundId: rid,
                  marketName: title,
                  parentMarket: mname,
                  gtype,
                  status: "DECLARED",
                  result: String(ballSum),
                  resultSid: null,
                  numericScore: ballSum,
                  source: "accstatepopup",
                  declaredAt: nowIso,
                });
              }
              continue;
            }

            // B. "0.6 Over Wicket IND" / "0.6 Over Zero IND" / "0.6 Over One IND" / "Two" / "Three" / "Boundry" / "Four" / "Six"
            const ballM = title.match(
              /^0\.([1-6])\s*over\s+(wicket|zero|one|two|three|four|six|boundry|boundary)\s+([A-Za-z0-9]+)$/i,
            );
            if (ballM) {
              const ballIdx = Number(ballM[1]) - 1;
              const outcome = ballM[2].toLowerCase();
              const tCode = ballM[3].toUpperCase();
              const b = teamBalls[tCode]?.[ballIdx];
              if (b) {
                const isWkt = Boolean(b.wkt);
                const run = Number(b.run ?? 0);
                let hit = null;
                if (outcome === "wicket") hit = isWkt;
                else if (outcome === "zero") hit = !isWkt && run === 0;
                else if (outcome === "one") hit = !isWkt && run === 1;
                else if (outcome === "two") hit = !isWkt && run === 2;
                else if (outcome === "three") hit = !isWkt && run === 3;
                else if (outcome === "four") hit = !isWkt && run === 4;
                else if (outcome === "six") hit = !isWkt && run === 6;
                else if (outcome === "boundry" || outcome === "boundary") {
                  hit = !isWkt && (run === 4 || run === 6);
                }
                if (hit !== null) {
                  roundDeclared.push({
                    mid: String(m.mid || ""),
                    sid: s.sid,
                    roundId: rid,
                    marketName: title,
                    parentMarket: mname,
                    gtype,
                    status: "DECLARED",
                    result: hit ? "YES" : "NO",
                    resultSid: null,
                    numericScore: run,
                    source: "accstatepopup",
                    declaredAt: nowIso,
                  });
                }
              }
            }
          }
        } else if (normText(mname) === "bookmaker" || normText(mname) === "match odds") {
          const matchedRunner = findMatchingRunner(
            sections.map((s) => ({ sid: s.sid, nat: String(s.nat || "").trim() })),
            winnat,
            winnat,
          );
          if (matchedRunner || winnat) {
            roundDeclared.push({
              mid: String(m.mid || ""),
              sid: null,
              roundId: rid,
              marketName: mname,
              parentMarket: null,
              gtype,
              status: "DECLARED",
              result: matchedRunner ? matchedRunner.nat : winnat,
              resultSid: matchedRunner?.sid || null,
              numericScore: null,
              source: "accstatepopup",
              declaredAt: nowIso,
            });
          }
        }
      }

      // If no template markets were loaded yet, still record Bookmaker/Team Runs from official detail
      if (roundDeclared.length === 0) {
        roundDeclared.push({
          mid: "bookmaker",
          sid: null,
          roundId: rid,
          marketName: "Bookmaker",
          parentMarket: null,
          gtype: "match1",
          status: "DECLARED",
          result: winnat,
          resultSid: winnat === "IND" ? 1 : winnat === "ENG" ? 2 : null,
          numericScore: null,
          source: "accstatepopup",
          declaredAt: nowIso,
        });
        for (const [tCode, val] of Object.entries(rdescTotals)) {
          if (teamTotals[tCode] === undefined || teamTotals[tCode] === val) {
            roundDeclared.push({
              mid: "fancy",
              sid: null,
              roundId: rid,
              marketName: `1 over run ${tCode}`,
              parentMarket: "Fancy",
              gtype: "fancy",
              status: "DECLARED",
              result: String(val),
              resultSid: null,
              numericScore: val,
              source: "accstatepopup",
              declaredAt: nowIso,
            });
          }
        }
      }

      rec.settledRoundsMap[rid] = {
        mid: rid,
        mtime: roundDetail.mtime || null,
        winner: winnat,
        winSid: roundDetail.win || null,
        rdesc,
        teamRuns: Object.keys(rdescTotals).length > 0 ? rdescTotals : teamTotals,
        ballsCountByTeam: Object.fromEntries(
          Object.entries(teamBalls).map(([k, v]) => [k, v.length]),
        ),
        declaredMarkets: roundDeclared,
        settledAt: nowIso,
      };
      rec.latestSettledRoundId = rid;
      rec.winner = winnat;
      rec.resultText = rdesc;
      rec.matchStatus = "COMPLETED";

      for (const dm of roundDeclared) {
        const dKey = `settled:${rid}:${dm.mid}:${dm.sid || normText(dm.marketName)}`;
        nextMarkets[dKey] = {
          marketKey: dKey,
          mid: dm.mid,
          sid: dm.sid,
          roundId: rid,
          mname: dm.marketName,
          parentMarket: dm.parentMarket,
          gtype: dm.gtype,
          status: "DECLARED",
          result: dm.result,
          resultSid: dm.resultSid,
          numericScore: dm.numericScore,
          source: "accstatepopup",
          declaredAt: dm.declaredAt,
        };
      }
    }

    // Also include recentResults list order (last 15 settled rounds)
    const orderedRounds = [];
    const seenRids = new Set();
    for (const rr of recentResults || []) {
      const rid = String(rr.mid || "");
      if (!rid || seenRids.has(rid)) continue;
      seenRids.add(rid);
      if (rec.settledRoundsMap[rid]) {
        orderedRounds.push(rec.settledRoundsMap[rid]);
      } else if (rr.winner) {
        orderedRounds.push({
          mid: rid,
          winner: rr.winner,
          rdesc: rr.desc || "",
          declaredMarkets: [],
        });
      }
    }
    for (const [rid, val] of Object.entries(rec.settledRoundsMap)) {
      if (!seenRids.has(rid)) orderedRounds.unshift(val);
    }

    // Keep map bounded to last 20 settled rounds
    if (orderedRounds.length > 20) {
      const keepSet = new Set(orderedRounds.slice(0, 20).map((x) => x.mid));
      for (const k of Object.keys(rec.settledRoundsMap)) {
        if (!keepSet.has(k)) delete rec.settledRoundsMap[k];
      }
    }

    rec.roundResults = orderedRounds.slice(0, 15);
    rec.markets = nextMarkets;
    rec.updatedAt = new Date().toISOString();
    rec.updatedAtMs = now;
    this.dirty = true;
    return rec;
  }

  async getMatchResults(gmid, etid = 4, options = {}) {
    const id = String(gmid);
    if (options.refresh !== false) {
      await this.scrapeMatchScorecard(id, etid, options.meta || {});
    }
    const rec = this.matches.get(id);
    return rec ? this.formatMatchOutput(rec) : null;
  }

  getPendingCricketGmids(limit = 10) {
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    return Array.from(this.matches.values())
      .filter(
        (m) =>
          Number(m.etid) === 4 &&
          /^\d+$/.test(String(m.gmid)) &&
          m.matchStatus !== "COMPLETED" &&
          m.matchStatus !== "ABANDONED" &&
          (m.updatedAtMs || 0) >= cutoff &&
          Object.keys(m.markets || {}).length > 0,
      )
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .slice(0, limit)
      .map((m) => String(m.gmid));
  }

  getAllResults({ etid, gmid, status, limit = 100 } = {}) {
    let list = Array.from(this.matches.values());
    if (etid) list = list.filter((m) => Number(m.etid) === Number(etid));
    if (gmid) list = list.filter((m) => String(m.gmid) === String(gmid));

    let formatted = list
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .map((r) => this.formatMatchOutput(r));

    if (status === "declared") {
      formatted = formatted.filter(
        (m) => m.declaredMarkets.length > 0 || m.winner,
      );
    }
    return formatted.slice(0, Math.min(Number(limit) || 100, 300));
  }

  getAllResultsPaginated({ etid, gmid, status, page = 1, limit = 50 } = {}) {
    let list = Array.from(this.matches.values());
    if (etid) list = list.filter((m) => Number(m.etid) === Number(etid));
    if (gmid) list = list.filter((m) => String(m.gmid) === String(gmid));

    let formatted = list
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .map((r) => this.formatMatchOutput(r));

    if (status === "declared") {
      formatted = formatted.filter(
        (m) => m.declaredMarkets.length > 0 || m.winner,
      );
    }
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const safePage = Math.max(1, Number(page) || 1);
    const total = formatted.length;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const start = (safePage - 1) * safeLimit;
    const data = formatted.slice(start, start + safeLimit);
    return {
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: safePage < totalPages,
      data,
    };
  }

  /**
   * Ingest dimclscore Socket.IO snapshots for Virtual Cricket T10 (iscc=2, scard=1).
   * Strictly records only exact whole-over (.0) completions and consecutive-over deltas.
   */
  ingestDimclSummary(gmid, summary, etid = 4) {
    if (!gmid || !summary || typeof summary !== "object") return;
    const payload =
      summary.data && typeof summary.data === "object" ? summary.data : summary;
    if (!payload.spnnation1 || !payload.spnnation2) return;

    const rec = this.ensureMatchRecord(String(gmid), etid);
    const t1 = {
      name: String(payload.spnnation1).trim(),
      code: String(payload.spnnation1).trim(),
    };
    const t2 = {
      name: String(payload.spnnation2).trim(),
      code: String(payload.spnnation2).trim(),
    };
    rec.teams = rec.teams || { home: t1, away: t2 };
    if (!rec.eventName || rec.eventName.startsWith("Match ")) {
      rec.eventName = `${t1.name} v ${t2.name}`;
    }

    const parseSpn = (str) => {
      const m = String(str || "").match(/^(\d+)-(\d+)\s*\((\d+)\.(\d+)\)/);
      if (!m) return null;
      return {
        runs: Number(m[1]),
        wickets: Number(m[2]),
        oversInt: Number(m[3]),
        ballsInOver: Number(m[4]),
      };
    };

    const s1 = parseSpn(payload.score1);
    const s2 = parseSpn(payload.score2);
    const s1Started = Boolean(s1 && (s1.oversInt > 0 || s1.ballsInOver > 0));
    const s2Started = Boolean(s2 && (s2.oversInt > 0 || s2.ballsInOver > 0));
    const active1 = String(payload.activenation1) === "1";
    const active2 = String(payload.activenation2) === "1";

    let inn1Team = rec.inningsTeams?.[1] || null;
    if (!inn1Team) {
      if (s1Started && !s2Started) {
        this._upsertInningsTeam(rec, 1, { teamName: t1.name, teamCode: t1.code });
        inn1Team = rec.inningsTeams[1];
      } else if (s2Started && !s1Started) {
        this._upsertInningsTeam(rec, 1, { teamName: t2.name, teamCode: t2.code });
        inn1Team = rec.inningsTeams[1];
      } else if (s1Started && s2Started) {
        // When both started, whoever is NOT currently active batted 1st
        if (active2 && !active1) {
          this._upsertInningsTeam(rec, 1, { teamName: t1.name, teamCode: t1.code });
          inn1Team = rec.inningsTeams[1];
        } else if (active1 && !active2) {
          this._upsertInningsTeam(rec, 1, { teamName: t2.name, teamCode: t2.code });
          inn1Team = rec.inningsTeams[1];
        }
      }
    }

    if (inn1Team) {
      const t1IsInn1 = teamObjMatches(inn1Team, t1);
      const inn1Side = t1IsInn1
        ? { info: t1, sc: s1, active: active1 }
        : { info: t2, sc: s2, active: active2 };
      const inn2Side = t1IsInn1
        ? { info: t2, sc: s2, active: active2 }
        : { info: t1, sc: s1, active: active1 };

      const msg = String(payload.spnmessage || "").trim();
      const hasWonMsg =
        /\bwon\s+(?:the\s+match|by)\b/i.test(msg) &&
        !/\b(?:need|needed|require|required|to\s+win)\b/i.test(msg);
      const matchFinished = String(payload.isfinished) === "1" || hasWonMsg;

      const recordSide = (innNum, side) => {
        if (!side.sc || (side.sc.oversInt === 0 && side.sc.ballsInOver === 0)) return;
        const tInfo = { teamName: side.info.name, teamCode: side.info.code };
        const done =
          innNum === 1
            ? (inn2Side.sc && (inn2Side.sc.oversInt > 0 || inn2Side.sc.ballsInOver > 0)) ||
              (active2 !== active1 && !side.active)
            : matchFinished;

        this._upsertInningsTeam(rec, innNum, tInfo, {
          runs: side.sc.runs,
          wickets: side.sc.wickets,
          overs: `${side.sc.oversInt}.${side.sc.ballsInOver}`,
          completed: Boolean(done),
        });

        if (side.sc.ballsInOver === 0 && side.sc.oversInt >= 1) {
          const ovNum = side.sc.oversInt;
          const prevOv = rec.oversCompleted[`${innNum}:${ovNum - 1}`];
          const exactOverRuns =
            ovNum === 1
              ? side.sc.runs
              : prevOv && Number.isFinite(prevOv.cumulativeRuns)
                ? side.sc.runs - prevOv.cumulativeRuns
                : null;
          rec.oversCompleted[`${innNum}:${ovNum}`] = {
            inningsNumber: innNum,
            overNumber: ovNum,
            cumulativeRuns: side.sc.runs,
            cumulativeWickets: side.sc.wickets,
            overRuns: exactOverRuns,
            team: tInfo.teamName,
            teamCode: tInfo.teamCode,
          };
        }
      };

      recordSide(1, inn1Side);
      recordSide(2, inn2Side);

      if (matchFinished) {
        rec.matchStatus = "COMPLETED";
        if (msg) {
          rec.resultText = msg;
          if (/\b(?:abandoned|no\s*result|cancelled)\b/i.test(msg)) {
            rec.matchStatus = "ABANDONED";
            rec.winner = null;
          } else if (/\bwon\b/i.test(msg)) {
            const matched = findMatchingRunner(
              [{ nat: t1.name }, { nat: t2.name }],
              msg,
            );
            if (matched) {
              rec.winner = matched.nat;
              rec.winnerCode = matched.nat;
            }
          }
        }
      } else {
        rec.matchStatus = "LIVE";
      }
    }

    this.evaluateMarketsAgainstScorecard(rec);
    rec.updatedAt = new Date().toISOString();
    rec.updatedAtMs = Date.now();
    this.dirty = true;
  }

  ensureDimclSubscription(gmid, etid = 4, providerId = "1") {
    const id = String(gmid);
    const key = `${providerId}:${id}`;
    if (!this.dimclSubs.has(key)) {
      if (this.dimclSubs.size >= 25) {
        for (const [k, s] of this.dimclSubs.entries()) {
          const r = this.matches.get(s.gmid);
          if (!r || r.matchStatus === "COMPLETED" || r.matchStatus === "ABANDONED") {
            this.dimclSubs.delete(k);
          }
        }
      }
      if (this.dimclSubs.size >= 25) return;
      this.dimclSubs.set(key, { gmid: id, etid, providerId });
    }

    if (
      !this.dimclWs ||
      (this.dimclWs.readyState !== WebSocket.OPEN &&
        this.dimclWs.readyState !== WebSocket.CONNECTING)
    ) {
      try {
        this.dimclWs = new WebSocket(
          "wss://dimclscore.external247services.com/socket.io/?EIO=4&transport=websocket",
        );
        this.dimclWs.on("message", (raw) => {
          const msg = String(raw || "");
          if (msg.startsWith("0")) {
            let pingMs = 25000;
            try {
              const hs = JSON.parse(msg.slice(1));
              if (hs?.pingInterval) pingMs = hs.pingInterval;
            } catch (e) {}
            if (this.dimclPingTimer) clearInterval(this.dimclPingTimer);
            this.dimclPingTimer = setInterval(() => {
              try {
                if (this.dimclWs?.readyState === WebSocket.OPEN) this.dimclWs.send("3");
              } catch (e) {}
            }, pingMs);
            try {
              this.dimclWs.send("40");
            } catch (e) {}
            return;
          }
          if (msg.startsWith("40")) {
            this.dimclConnected = true;
            for (const sub of this.dimclSubs.values()) {
              try {
                this.dimclWs.send(
                  "42" +
                    JSON.stringify([
                      "subscribe_event",
                      { eventId: sub.gmid, providerId: sub.providerId },
                    ]),
                );
              } catch (e) {}
            }
            return;
          }
          if (msg === "2") {
            try {
              this.dimclWs.send("3");
            } catch (e) {}
            return;
          }
          if (msg.startsWith("42")) {
            try {
              const parsed = JSON.parse(msg.slice(2));
              if (!Array.isArray(parsed)) return;
              const [evName, payload] = parsed;
              if (
                (evName === "summary_snapshot" || evName === "summary_update") &&
                payload?.summary &&
                payload?.eventId
              ) {
                const sub = this.dimclSubs.get(`${payload.providerId || "1"}:${payload.eventId}`);
                this.ingestDimclSummary(payload.eventId, payload.summary, sub?.etid || 4);
              }
            } catch (e) {}
          }
        });
        const cleanup = () => {
          this.dimclConnected = false;
          if (this.dimclPingTimer) {
            clearInterval(this.dimclPingTimer);
            this.dimclPingTimer = null;
          }
          this.dimclWs = null;
        };
        this.dimclWs.on("close", cleanup);
        this.dimclWs.on("error", cleanup);
      } catch (e) {}
    } else if (this.dimclConnected && this.dimclWs?.readyState === WebSocket.OPEN) {
      try {
        this.dimclWs.send(
          "42" +
            JSON.stringify([
              "subscribe_event",
              { eventId: id, providerId: String(providerId) },
            ]),
        );
      } catch (e) {}
    }
  }
}

module.exports = new SportsResultService();

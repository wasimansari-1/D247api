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
const EVAL_VERSION = 2;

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
  const wa = na.split(" ").filter((w) => w.length > 3 && !STOP_WORDS.has(w));
  const wb = nb.split(" ").filter((w) => w.length > 3 && !STOP_WORDS.has(w));
  return wa.some((w) => wb.includes(w));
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
  if (aCode && bCode && aCode === bCode) return true;
  const aName = normText(a.teamName || a.name || a.team || "");
  const bName = normText(b.teamName || b.name || b.team || "");
  if (aName && bName && teamMatches(aName, bName)) return true;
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
        runs: prevBat.runs ?? 0,
        balls: prevBat.balls ?? 0,
        fours: prevBat.fours ?? 0,
        sixes: prevBat.sixes ?? 0,
        isOut: true,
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

      if (["fancy", "fancy1", "oddeven", "cricketcasino"].includes(gtype)) {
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

    // Track disappeared markets as CLOSED_PENDING (never guess Cricket winners from odds!)
    for (const [mKey, mkt] of Object.entries(rec.markets)) {
      if (seenKeys.has(mKey) || mkt.result) continue;
      const missing = (rec.missingPollCount[mKey] || 0) + 1;
      rec.missingPollCount[mKey] = missing;

      if (missing >= 3 && !mkt.result) {
        if (
          Number(rec.etid) !== 4 &&
          Array.isArray(mkt.lastOpenRunners) &&
          mkt.lastOpenRunners.length >= 2 &&
          missing >= 6
        ) {
          const activeFavs = mkt.lastOpenRunners
            .filter((r) => r.back > 0)
            .sort((a, b) => a.back - b.back);
          const fav = activeFavs[0];
          const second = activeFavs[1];
          if (fav && fav.back <= 1.02 && (!second || second.back >= 25)) {
            mkt.status = "DECLARED";
            mkt.result = fav.nat;
            mkt.resultSid = fav.sid;
            mkt.finalOdds = fav.back;
            mkt.declaredAt = new Date().toISOString();
            mkt.source = "market_lifecycle";
            mkt.evalVersion = EVAL_VERSION;
            this.dirty = true;
            continue;
          }
        }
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

            if (r.matchStatus === "COMPLETED") {
              this._closeWsTracker(id);
            }
          } catch (e) {}
        });

        ws.on("close", () => {
          if (tracker.closed) return;
          const r = this.matches.get(id);
          if (!r || r.matchStatus === "COMPLETED") {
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
          this._ingestBootstrapScore(rec, res.data.score);
          this.evaluateMarketsAgainstScorecard(rec);
          rec.updatedAt = new Date().toISOString();
          rec.updatedAtMs = Date.now();
          this.dirty = true;

          if (rec.cfEventUuid && rec.matchStatus !== "COMPLETED") {
            this._connectWsTracker(id, rec.cfEventUuid);
          } else if (rec.matchStatus === "COMPLETED") {
            this._closeWsTracker(id);
          }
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
        rec.batters[bKey] = {
          name: String(b.name).replace(/\u00a0/g, " ").trim(),
          runs: Number(b.runs ?? prev?.runs ?? 0),
          balls: Number(b.balls ?? prev?.balls ?? 0),
          fours: Number(b.fours ?? prev?.fours ?? 0),
          sixes: Number(b.sixes ?? prev?.sixes ?? 0),
          isOut: Boolean(b.dismissal || b.isOut || b.out || prev?.isOut),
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
      if (!ov || !ov.overNumber) return;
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
        rec.oversCompleted[key] = {
          inningsNumber: inn,
          overNumber: ovNum,
          cumulativeRuns: Number(ov.cumulativeRuns),
          cumulativeWickets: Number(ov.cumulativeWickets ?? 0),
          overRuns: Number(ov.runs ?? 0),
          team: ovTeamInfo.teamName || "",
          teamCode: ovTeamInfo.teamCode || "",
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
          rec.batters[bKey] = {
            name: String(bat.name).replace(/\u00a0/g, " ").trim(),
            runs: Math.max(Number(bat.runs ?? 0), prev?.runs ?? 0),
            balls: Math.max(Number(bat.balls ?? 0), prev?.balls ?? 0),
            fours: Math.max(Number(bat.fours ?? 0), prev?.fours ?? 0),
            sixes: Math.max(Number(bat.sixes ?? 0), prev?.sixes ?? 0),
            isOut: Boolean(prev?.isOut),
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
          rec.batters[bKey] = {
            name: String(bat.name).replace(/\u00a0/g, " ").trim(),
            runs: Number(bat.runs ?? prev?.runs ?? 0),
            balls: Number(bat.balls ?? prev?.balls ?? 0),
            fours: Number(bat.fours ?? prev?.fours ?? 0),
            sixes: Number(bat.sixes ?? prev?.sixes ?? 0),
            isOut: Boolean(prev?.isOut),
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

      if (wInn > 0 && wNum > 0 && rawType) {
        const isCaught =
          CAUGHT_WICKET_TYPES.has(rawType) || rawType.startsWith("CAUGHT");
        const isKnownNonCaught = NON_CAUGHT_WICKET_TYPES.has(rawType);
        const knownType = isCaught || isKnownNonCaught;

        const pid = sd.dismissal?.dismissedPlayerId ?? sd.dismissedPlayerId;
        const pName =
          (pid !== undefined && pid !== null && rec.playersById[pid]?.name) ||
          rec.fowByKey[`${wInn}:${wNum}`]?.batter ||
          "";

        rec.wicketDismissals[`${wInn}:${wNum}`] = {
          inningsNumber: wInn,
          wicketNumber: wNum,
          wicketType: rawType,
          isCaughtOut: isCaught,
          knownType,
          dismissedPlayerId: pid ?? null,
          batter: pName,
          commentary: sd.commentary?.text || "",
          recordedAt: new Date().toISOString(),
        };
      }
    }

    // Final winner / result
    const winnerRaw =
      cs.winner?.name ||
      cs.winner ||
      sd.winner?.name ||
      ev.match?.winner?.name ||
      null;
    const resText = cs.resultText || cs.result || sd.resultText || null;
    if (winnerRaw) {
      rec.winner =
        typeof winnerRaw === "object"
          ? winnerRaw.name || winnerRaw.code
          : String(winnerRaw);
      rec.matchStatus = "COMPLETED";
    }
    if (resText) {
      rec.resultText =
        typeof resText === "object" ? JSON.stringify(resText) : String(resText);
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
    const hasTrailing2 = /(?:^|\s)2\s*$/.test(textNorm);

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

  evaluateMarketsAgainstScorecard(rec) {
    const nowIso = new Date().toISOString();
    for (const mkt of Object.values(rec.markets)) {
      if (
        mkt.result &&
        mkt.source === "scorecard" &&
        mkt.evalVersion === EVAL_VERSION
      ) {
        continue;
      }

      const rawLower = rawClean(mkt.mname);
      const nameLower = normText(mkt.mname);
      const gtype = mkt.gtype;

      // 1. MATCH_ODDS / Bookmaker / Bookmaker 2 winner
      if (
        ["match_odds", "bookmaker", "bookmaker 2", "match winner"].includes(
          nameLower,
        ) ||
        (gtype === "match1" && /bookmaker/i.test(mkt.mname))
      ) {
        if (rec.winner) {
          const matchedRunner = (mkt.runners || []).find((r) =>
            teamMatches(r.nat, rec.winner),
          );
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
        if (rec.matchStatus === "COMPLETED" && (rec.winner || rec.resultText)) {
          const isTie =
            /\btie\b|\btied\b/i.test(String(rec.winner || "")) ||
            /\btie\b|\btied\b/i.test(String(rec.resultText || ""));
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
            const matched = mkt.runners.find(
              (r) =>
                teamMatches(r.nat, rec.toss.winner) ||
                (rec.toss.winnerCode && teamMatches(r.nat, rec.toss.winnerCode)),
            );
            mkt.status = "DECLARED";
            mkt.result = matched ? matched.nat : rec.toss.winner;
            mkt.resultSid = matched?.sid || null;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          } else {
            const { team: marketTeam } = this.resolveMarketTeam(rec, mkt.mname);
            const teamPart = mkt.mname.replace(/will win toss/i, "").trim();
            if (marketTeam) {
              const won =
                teamMatches(marketTeam.name || "", rec.toss.winner) ||
                (marketTeam.code &&
                  rec.toss.winnerCode &&
                  normText(marketTeam.code) === normText(rec.toss.winnerCode)) ||
                teamMatches(marketTeam.code || "", rec.toss.winner);
              mkt.status = "DECLARED";
              mkt.result = won ? "YES" : "NO";
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            } else if (teamPart) {
              const won =
                teamMatches(teamPart, rec.toss.winner) ||
                (rec.toss.winnerCode && teamMatches(teamPart, rec.toss.winnerCode));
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
        /\b(?:boundaries|boundary|four|fours|six|sixes|ball|balls|dot|dots|wide|wides|noball|no ball|extra|extras|duck|partnership|maiden|hattrick|highest|man of the match|top batsman|top bowler|lunch|most)\b/i.test(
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

            const isOnly = /^only\s+/i.test(rawLower);
            const val = isOnly ? ovData.overRuns : ovData.cumulativeRuns;

            if (gtype === "oddeven" || /\bodd\s*even\b/i.test(rawLower)) {
              mkt.status = "DECLARED";
              mkt.result = val % 2 === 0 ? "EVEN" : "ODD";
              mkt.numericScore = val;
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            } else if (gtype === "cricketcasino") {
              const digit = ((val % 10) + 10) % 10;
              mkt.status = "DECLARED";
              mkt.result = `${digit} Number`;
              mkt.numericScore = val;
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            } else {
              mkt.status = "DECLARED";
              mkt.result = String(val);
              mkt.numericScore = val;
              mkt.declaredAt = nowIso;
              mkt.source = "scorecard";
              mkt.evalVersion = EVAL_VERSION;
            }
          }
        }
        continue;
      }

      // 8. Full Innings Odd-Even / Lambi / Runs Line (no specific over number)
      const isFullInnMarket =
        /\b\d+(?:st|nd|rd|th)?\s*inn(?:ings?)?\b/i.test(rawLower) &&
        (/\blambi\b/i.test(rawLower) ||
          /\bodd\s*even\b/i.test(rawLower) ||
          /\bruns?\s*line\b/i.test(rawLower) ||
          gtype === "oddeven" ||
          gtype === "cricketcasino");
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
            mkt.status = "DECLARED";
            mkt.result = val % 2 === 0 ? "EVEN" : "ODD";
            mkt.numericScore = val;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          } else if (gtype === "cricketcasino") {
            const digit = ((val % 10) + 10) % 10;
            mkt.status = "DECLARED";
            mkt.result = `${digit} Number`;
            mkt.numericScore = val;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
          } else {
            mkt.status = "DECLARED";
            mkt.result = String(val);
            mkt.numericScore = val;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            mkt.evalVersion = EVAL_VERSION;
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

      // 10. Individual Batter Runs / Meter ("P Salt run", "M Waseem run", "S Gill meter")
      if (
        /\s+(?:runs?|meter)(?:\s+2|\s+adv)*$/i.test(rawLower) &&
        !/\bover\b/i.test(rawLower) &&
        !/\bwin\b/i.test(rawLower)
      ) {
        const wantSecondInn = /\s+2$/.test(rawLower);
        const pName = String(mkt.mname || "")
          .replace(/\u00a0/g, " ")
          .replace(/\s+2$/i, "")
          .replace(/\s+adv$/i, "")
          .replace(/\s+(?:runs?|meter)$/i, "")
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

        if (chosen) {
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
      }));

    const activeOrPendingMarkets = allMarkets
      .filter((m) => !m.result)
      .map((m) => ({
        mid: m.mid,
        sid: m.sid || null,
        marketName: m.mname,
        parentMarket: m.parentMarket || null,
        gtype: m.gtype,
        status: m.status,
        runners: (m.runners || []).map((r) => ({
          sid: r.sid,
          name: r.nat,
          back: r.back,
          lay: r.lay,
        })),
      }));

    return {
      gmid: rec.gmid,
      etid: rec.etid,
      eventName: rec.eventName,
      competition: rec.competition,
      matchStatus: rec.matchStatus,
      winner: rec.winner,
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
      updatedAt: rec.updatedAt,
    };
  }

  async getMatchResults(gmid, etid = 4, options = {}) {
    const id = String(gmid);
    if (options.refresh !== false) {
      await this.scrapeMatchScorecard(id, etid, options.meta || {});
    }
    const rec = this.matches.get(id);
    return rec ? this.formatMatchOutput(rec) : null;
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
}

module.exports = new SportsResultService();

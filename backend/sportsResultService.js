/**
 * Sports Declared Result Scraper & Settlement Tracker
 * Scrapes live & completed scorecards (CloudFront /v1/events/:gmid/bootstrap)
 * and tracks live Exchange/Bookmaker/Fancy market snapshots to declare results
 * for every market (Match Odds, Bookmaker, Toss, Over Runs, Odd/Even, FOW, Player Runs, Game/Set Winners).
 */

const fs = require("fs");
const path = require("path");
const https = require("https");
const axios = require("axios");

const DATA_DIR = path.join(__dirname, "data");
const RESULTS_FILE = path.join(DATA_DIR, "sportsResults.json");
const MAX_STORED_MATCHES = 300;
const STALE_CUTOFF_MS = 7 * 24 * 60 * 60 * 1000;

const cfAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 32,
  family: 4,
});

function normText(s) {
  return String(s || "")
    .replace(/[_.]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function teamMatches(a, b) {
  const na = normText(a);
  const nb = normText(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const wa = na.split(" ").filter((w) => w.length > 2);
  const wb = nb.split(" ").filter((w) => w.length > 2);
  return wa.some((w) => wb.includes(w));
}

class SportsResultService {
  constructor() {
    this.matches = new Map(); // gmid -> match result record
    this.inFlightScrape = new Map(); // gmid -> Promise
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
        winner: null,
        resultText: null,
        toss: null,
        scoreSummary: null,
        oversCompleted: {}, // `${inningsNum}:${overNum}` -> { runs, wickets, overRuns }
        fallOfWickets: [], // [{ wicketNumber, runs, batter }]
        batters: {}, // normalizedName -> { name, runs, balls, isOut, inningsNumber }
        markets: {}, // marketKey -> { mid, mname, gtype, runners, status, result, resultSid, declaredAt, source, lastOpenOdds, lastSeenAt }
        missingPollCount: {},
        updatedAt: new Date().toISOString(),
        updatedAtMs: Date.now(),
      };
      this.matches.set(id, rec);
    } else {
      if (meta.eventName || meta.ename) rec.eventName = meta.eventName || meta.ename;
      if (meta.competition || meta.cname) rec.competition = meta.competition || meta.cname;
      if (etid) rec.etid = Number(etid) || rec.etid;
    }
    return rec;
  }

  /**
   * Track live market snapshots so any closed/settled market across ANY sport
   * captures its runners and auto-declares winner if closed decisively.
   */
  observeGamedata(etid, gmid, rawMarkets, meta = {}) {
    if (!gmid || !Array.isArray(rawMarkets) || rawMarkets.length === 0) return;
    const rec = this.ensureMatchRecord(gmid, etid, meta);
    const now = Date.now();
    const seenKeys = new Set();

    for (const m of rawMarkets) {
      const mname = m.mname || "Market";
      const gtype = m.gtype || "match";
      const sections = Array.isArray(m.section) ? m.section : [];

      // Track each section separately for fancy/fancy1/oddeven; track whole market for match/match1/fancy2
      if (["fancy", "fancy1", "oddeven"].includes(gtype)) {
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

          const back = (s.odds || []).find((o) => String(o.otype).toLowerCase() === "back" && Number(o.odds) > 0);
          const lay = (s.odds || []).find((o) => String(o.otype).toLowerCase() === "lay" && Number(o.odds) > 0);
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

    // Check if previously tracked Exchange markets disappeared from feed (e.g. Game Winner / Next Goal settled)
    for (const [mKey, mkt] of Object.entries(rec.markets)) {
      if (seenKeys.has(mKey) || mkt.result) continue;
      const missing = (rec.missingPollCount[mKey] || 0) + 1;
      rec.missingPollCount[mKey] = missing;

      if (missing >= 3 && !mkt.result && Array.isArray(mkt.lastOpenRunners) && mkt.lastOpenRunners.length >= 2) {
        const activeFavs = mkt.lastOpenRunners
          .filter((r) => r.back > 0)
          .sort((a, b) => a.back - b.back);
        if (activeFavs.length >= 1) {
          const fav = activeFavs[0];
          const second = activeFavs[1];
          // Clear terminal odds favorite when market closes & leaves the board
          if (fav.back <= 1.25 && (!second || second.back >= 3.5)) {
            mkt.status = "DECLARED";
            mkt.result = fav.nat;
            mkt.resultSid = fav.sid;
            mkt.finalOdds = fav.back;
            mkt.declaredAt = new Date().toISOString();
            mkt.source = "market_lifecycle";
            this.dirty = true;
          } else {
            mkt.status = "CLOSED_PENDING";
          }
        }
      }
    }

    this.evaluateMarketsAgainstScorecard(rec);
    rec.updatedAt = new Date().toISOString();
    rec.updatedAtMs = now;
    this.dirty = true;
  }

  /**
   * Scrape CloudFront live/finished Cricket scorecard (/v1/events/:gmid/bootstrap)
   * and extract exact match winner, toss, over-by-over runs, FOW, and batter totals.
   */
  async scrapeMatchScorecard(gmid, etid = 4, meta = {}) {
    const id = String(gmid);
    if (this.inFlightScrape.has(id)) {
      return await this.inFlightScrape.get(id);
    }

    const p = (async () => {
      const rec = this.ensureMatchRecord(id, etid, meta);
      if (Number(rec.etid) !== 4 && Number(etid) !== 4) {
        // Non-cricket: evaluate whatever market snapshots we have
        this.evaluateMarketsAgainstScorecard(rec);
        return rec;
      }

      try {
        const res = await axios.get(
          `https://dzfytm4o128av.cloudfront.net/v1/events/${encodeURIComponent(id)}/bootstrap`,
          {
            headers: {
              Accept: "application/json",
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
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
        }
      } catch (e) {}
      return rec;
    })().finally(() => this.inFlightScrape.delete(id));

    this.inFlightScrape.set(id, p);
    return await p;
  }

  _ingestBootstrapScore(rec, score) {
    const ev = score.event || {};
    const sd = score.sportDetails || {};
    const cs = sd.currentState || {};
    const detail = ev.detail || sd.detail || {};

    if (ev.eventName) rec.eventName = ev.eventName;
    if (score.status) {
      const st = String(score.status).toLowerCase();
      rec.matchStatus = st === "finished" || st === "completed" ? "COMPLETED" : st.toUpperCase();
    }

    const homeName = detail.homeTeam?.name || ev.match?.home?.name || "";
    const awayName = detail.awayTeam?.name || ev.match?.away?.name || "";
    const homeCode = detail.homeTeam?.code || ev.match?.home?.code || "";
    const awayCode = detail.awayTeam?.code || ev.match?.away?.code || "";
    rec.teams = {
      home: { name: homeName, code: homeCode },
      away: { name: awayName, code: awayCode },
    };

    // Toss result (fallback to toss.text if toss.winner object is null)
    if (sd.toss?.winner?.name || sd.toss?.text) {
      let tWinner = sd.toss.winner?.name || null;
      let tCode = sd.toss.winner?.code || null;
      if (!tWinner && sd.toss.text) {
        const tm = String(sd.toss.text).match(/^(.+?)\s+won\s+the\s+toss/i);
        if (tm) {
          tWinner = tm[1].trim();
          if (teamMatches(tWinner, homeName)) {
            tWinner = homeName || tWinner;
            tCode = homeCode || tCode;
          } else if (teamMatches(tWinner, awayName)) {
            tWinner = awayName || tWinner;
            tCode = awayCode || tCode;
          }
        }
      }
      rec.toss = {
        winner: tWinner,
        winnerCode: tCode,
        decision: sd.toss.decision || null,
        text: sd.toss.text || null,
      };
    }

    // Current live score & innings
    const activeInn = Number(cs.activeInningsNumber || sd.inningsNumber || 1);
    const curBattingTeam = sd.battingTeam?.name || cs.battingTeam?.name || "";
    if (score.score) {
      rec.scoreSummary = {
        inningsNumber: activeInn,
        battingTeam: curBattingTeam,
        runs: score.score.runs ?? 0,
        wickets: score.score.wickets ?? 0,
        overs: score.score.overs ?? "0.0",
        runRate: score.score.runRate ?? 0,
        target: cs.target ?? sd.target ?? null,
      };
    }

    // Completed over-by-over snapshots
    const addCompletedOver = (ov, innNumFallback) => {
      if (!ov || !ov.overNumber) return;
      const inn = Number(ov.inningsNumber || innNumFallback || activeInn);
      const ovNum = Number(ov.overNumber);
      const key = `${inn}:${ovNum}`;
      if (ov.cumulativeRuns !== undefined && ov.cumulativeRuns !== null) {
        rec.oversCompleted[key] = {
          inningsNumber: inn,
          overNumber: ovNum,
          cumulativeRuns: Number(ov.cumulativeRuns),
          cumulativeWickets: Number(ov.cumulativeWickets ?? 0),
          overRuns: Number(ov.runs ?? 0),
          team: curBattingTeam,
        };
      }
    };

    if (sd.overCompleted) addCompletedOver(sd.overCompleted, activeInn);
    for (const ov of sd.completedOverRefs || []) addCompletedOver(ov, activeInn);
    for (const ov of sd.recentOvers || []) addCompletedOver(ov, activeInn);

    // Innings data (batters, fallOfWickets, totals)
    const inningsList = Array.isArray(sd.innings) ? sd.innings : [];
    for (const inn of inningsList) {
      const innNum = Number(inn.inningsNumber || inn.number || 1);
      const innTeam = inn.battingTeam?.name || inn.teamName || "";
      if (innTeam && inn.runs !== undefined) {
        rec.inningsTotals = rec.inningsTotals || {};
        rec.inningsTotals[innNum] = {
          inningsNumber: innNum,
          team: innTeam,
          runs: Number(inn.runs),
          wickets: Number(inn.wickets ?? 0),
          overs: inn.overs || "",
          isCompleted: Boolean(inn.isComplete || inn.completed),
        };
      }
      for (const b of inn.batters || []) {
        if (!b?.name) continue;
        rec.batters[normText(b.name)] = {
          name: b.name,
          runs: Number(b.runs ?? 0),
          balls: Number(b.balls ?? 0),
          fours: Number(b.fours ?? 0),
          sixes: Number(b.sixes ?? 0),
          isOut: Boolean(b.dismissal || b.isOut || b.out),
          inningsNumber: innNum,
        };
      }
      for (const fow of inn.fallOfWickets || sd.fallOfWickets || []) {
        const wNum = Number(fow.wicketNumber || fow.wicket || 0);
        if (!wNum) continue;
        if (!rec.fallOfWickets.some((x) => x.inningsNumber === innNum && x.wicketNumber === wNum)) {
          rec.fallOfWickets.push({
            inningsNumber: innNum,
            wicketNumber: wNum,
            runs: Number(fow.runs ?? fow.score ?? 0),
            batter: fow.batter?.name || fow.batterName || "",
          });
        }
      }
    }

    // Current striker / nonStriker
    for (const bat of [sd.striker, sd.nonStriker, cs.striker, cs.nonStriker]) {
      if (bat?.name) {
        const prev = rec.batters[normText(bat.name)];
        rec.batters[normText(bat.name)] = {
          name: bat.name,
          runs: Number(bat.runs ?? prev?.runs ?? 0),
          balls: Number(bat.balls ?? prev?.balls ?? 0),
          fours: Number(bat.fours ?? prev?.fours ?? 0),
          sixes: Number(bat.sixes ?? prev?.sixes ?? 0),
          isOut: prev?.isOut || false,
          inningsNumber: activeInn,
        };
      }
    }

    // Final winner / result
    const winnerRaw = cs.winner?.name || cs.winner || sd.winner?.name || ev.match?.winner?.name || null;
    const resText = cs.resultText || cs.result || sd.resultText || null;
    if (winnerRaw) {
      rec.winner = typeof winnerRaw === "object" ? winnerRaw.name || winnerRaw.code : String(winnerRaw);
      rec.matchStatus = "COMPLETED";
    }
    if (resText) {
      rec.resultText = typeof resText === "object" ? JSON.stringify(resText) : String(resText);
    }
  }

  /**
   * Resolve individual tracked markets using scraped scorecard + toss + completed overs + FOW + batters.
   */
  evaluateMarketsAgainstScorecard(rec) {
    const nowIso = new Date().toISOString();
    for (const mkt of Object.values(rec.markets)) {
      if (mkt.result && mkt.source === "scorecard") continue;
      const nameLower = normText(mkt.mname);
      const gtype = mkt.gtype;

      // 1. MATCH_ODDS / Bookmaker / Bookmaker 2 winner
      if (["match_odds", "bookmaker", "bookmaker 2", "match winner"].includes(nameLower) ||
          (gtype === "match1" && /bookmaker/i.test(mkt.mname))) {
        if (rec.winner) {
          const matchedRunner = (mkt.runners || []).find((r) => teamMatches(r.nat, rec.winner));
          mkt.status = "DECLARED";
          mkt.result = matchedRunner ? matchedRunner.nat : rec.winner;
          mkt.resultSid = matchedRunner?.sid || null;
          mkt.declaredAt = nowIso;
          mkt.source = "scorecard";
          continue;
        }
      }

      // 2. Tied Match
      if (nameLower === "tied match" && rec.winner && rec.matchStatus === "COMPLETED") {
        const isTie = /\btie\b|\btied\b/i.test(String(rec.winner)) || /\btie\b|\btied\b/i.test(String(rec.resultText || ""));
        mkt.status = "DECLARED";
        mkt.result = isTie ? "YES" : "NO";
        mkt.declaredAt = nowIso;
        mkt.source = "scorecard";
        continue;
      }

      // 3. Toss markets ("IND Will Win Toss", "AUS Will Win Toss", "Toss Winner")
      if (nameLower.includes("win toss") || nameLower === "toss" || nameLower.includes("toss winner")) {
        if (rec.toss?.winner) {
          if (mkt.runners?.length) {
            const matched = mkt.runners.find((r) => teamMatches(r.nat, rec.toss.winner));
            mkt.status = "DECLARED";
            mkt.result = matched ? matched.nat : rec.toss.winner;
            mkt.resultSid = matched?.sid || null;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
          } else {
            // fancy1 section like "IND Will Win Toss"
            const teamPart = mkt.mname.replace(/will win toss/i, "").trim();
            const won = teamMatches(teamPart, rec.toss.winner) || teamMatches(teamPart, rec.toss.winnerCode);
            mkt.status = "DECLARED";
            mkt.result = won ? "YES" : "NO";
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
          }
          continue;
        }
      }

      // 4. Over-by-over / N over runs / Odd-Even ("6 over run IND adv", "1st Innings 10 Overs Line", "Only 4 over run", "1st inn 10 over run odd even")
      // Skip bhav rate markets and fractional mid-over markets like "6.3 over run IND"
      const rawLower = String(mkt.mname || "").replace(/\s+/g, " ").trim().toLowerCase();
      const isBhav = /\bbhav\b/i.test(rawLower);
      const overMatch = !isBhav && (
        rawLower.match(/(?:(\d+)(?:st|nd|rd|th)?\s*inn(?:ings?)?.*?)?(?<![.\d])(\d+)\s*over\b/) ||
        rawLower.match(/\bonly\s*(?<![.\d])(\d+)\s*over\b/)
      );
      if (overMatch) {
        let innNum = overMatch[1] ? Number(overMatch[1]) : (nameLower.includes("2nd") ? 2 : null);
        const ovNum = Number(overMatch[2] || overMatch[1]);
        if (!innNum) {
          const allOversForN = Object.values(rec.oversCompleted || {}).filter((o) => o.overNumber === ovNum);
          const matchedInn = allOversForN.find((o) => o.team && teamMatches(mkt.mname, o.team));
          innNum = matchedInn ? matchedInn.inningsNumber : 1;
        }
        const ovData = rec.oversCompleted?.[`${innNum}:${ovNum}`];
        if (ovData) {
          const val = nameLower.startsWith("only ") ? ovData.overRuns : ovData.cumulativeRuns;
          if (gtype === "oddeven" || nameLower.includes("odd even")) {
            mkt.status = "DECLARED";
            mkt.result = val % 2 === 0 ? "EVEN" : "ODD";
            mkt.numericScore = val;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
          } else if (gtype === "cricketcasino") {
            const digit = ((val % 10) + 10) % 10;
            mkt.status = "DECLARED";
            mkt.result = `${digit} Number`;
            mkt.numericScore = val;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
          } else {
            mkt.status = "DECLARED";
            mkt.result = String(val);
            mkt.numericScore = val;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
          }
          continue;
        }
      }

      // 5. Fall of Wicket ("Fall of 1st Wicket", "1st wkt NZ", skipping bhav/meter/boundaries/four/six/ball/dismissal-method markets)
      const isNonRunWkt = /\b(?:boundaries|boundary|four|fours|six|sixes|ball|balls|caught|bowled|lbw|stumped|duck)\b/i.test(rawLower);
      const fowMatch = !isBhav && !nameLower.includes("meter") && !isNonRunWkt && nameLower.match(/(?:fall of\s*)?(\d+)(?:st|nd|rd|th)?\s*w(?:ic)?k(?:e)?t\b/);
      if (fowMatch) {
        const wNum = Number(fowMatch[1]);
        const innNum = nameLower.includes("2nd") ? 2 : 1;
        const hit = (rec.fallOfWickets || []).find(
          (w) => w.wicketNumber === wNum && (!w.inningsNumber || w.inningsNumber === innNum),
        );
        if (hit) {
          mkt.status = "DECLARED";
          mkt.result = String(hit.runs);
          mkt.numericScore = hit.runs;
          mkt.declaredAt = nowIso;
          mkt.source = "scorecard";
          continue;
        }
      }

      // 6. Score More Runs (Player A Vs Player B)
      const vsMatch = mkt.mname.match(/score more runs\s*\(([^)]+?)\s+vs\s+([^)]+?)\)/i);
      if (vsMatch) {
        const b1 = rec.batters?.[normText(vsMatch[1])];
        const b2 = rec.batters?.[normText(vsMatch[2])];
        if (b1 && b2 && ((b1.isOut && b2.isOut) || rec.matchStatus === "COMPLETED")) {
            const winName = b1.runs > b2.runs ? b1.name : b2.runs > b1.runs ? b2.name : "Tie";
            mkt.status = "DECLARED";
            mkt.result = winName;
            mkt.declaredAt = nowIso;
            mkt.source = "scorecard";
            continue;
        }
      }

      // 7. Individual Batter Runs / Meter ("Virat Kohli runs", "S Gill meter")
      if (nameLower.endsWith(" runs") || nameLower.endsWith(" run") || nameLower.endsWith(" meter")) {
        const pName = mkt.mname.replace(/\s+(?:runs?|meter)$/i, "").replace(/\s+adv$/i, "").trim();
        const bat = rec.batters?.[normText(pName)] || Object.values(rec.batters || {}).find((b) => teamMatches(b.name, pName));
        if (bat && (bat.isOut || rec.matchStatus === "COMPLETED")) {
          mkt.status = "DECLARED";
          mkt.result = String(bat.runs);
          mkt.numericScore = bat.runs;
          mkt.declaredAt = nowIso;
          mkt.source = "scorecard";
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
        source: m.source || "tracked",
        declaredAt: m.declaredAt || rec.updatedAt,
      }));

    const activeOrPendingMarkets = allMarkets
      .filter((m) => !m.result)
      .map((m) => ({
        mid: m.mid,
        sid: m.sid || null,
        marketName: m.mname,
        gtype: m.gtype,
        status: m.status,
        runners: (m.runners || []).map((r) => ({ sid: r.sid, name: r.nat, back: r.back, lay: r.lay })),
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
      oversCompleted: Object.values(rec.oversCompleted || {}),
      fallOfWickets: rec.fallOfWickets || [],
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
      formatted = formatted.filter((m) => m.declaredMarkets.length > 0 || m.winner);
    }
    return formatted.slice(0, Math.min(Number(limit) || 100, 300));
  }
}

module.exports = new SportsResultService();

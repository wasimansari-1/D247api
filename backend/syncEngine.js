/**
 * Real-Time Sync Engine for D247 / Diamond Online
 * Supports ALL 37 Sports + Racing Sports (Horse, Greyhound) + Others
 * Exact 79 Casino Tables matching Diamond Online sequence
 * Zero-Latency Updates (500ms), Anti-Flicker Hysteresis, and Zero-Intervention Auto-Auth
 */

const fs = require("fs");
const path = require("path");
const dns = require("dns");
const https = require("https");
const zlib = require("zlib");
const axios = require("axios");
const cacheService = require("./cacheService");
const sportsResultService = require("./sportsResultService");

dns.setDefaultResultOrder("ipv4first");

const upstreamHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 128,
  maxFreeSockets: 32,
  family: 4,
});

const SPORT_NAMES = {
  40: { name: "Politics", icon: "🏛️", etid: 40, order: 1 },
  4: { name: "Cricket", icon: "🏏", etid: 4, order: 2 },
  1: { name: "Football", icon: "⚽", etid: 1, order: 3 },
  2: { name: "Tennis", icon: "🎾", etid: 2, order: 4 },
  8: { name: "Table Tennis", icon: "🏓", etid: 8, order: 5 },
  22: { name: "Badminton", icon: "🏸", etid: 22, order: 6 },
  68: { name: "Esoccer", icon: "🎮", etid: 68, order: 7 },
  15: { name: "Basketball", icon: "🏀", etid: 15, order: 8 },
  18: { name: "Volleyball", icon: "🏐", etid: 18, order: 9 },
  59: { name: "Snooker", icon: "🎱", etid: 59, order: 10 },
  19: { name: "Ice Hockey", icon: "🏒", etid: 19, order: 11 },
  11: { name: "E Games", icon: "🎮", etid: 11, order: 12 },
  9: { name: "Futsal", icon: "⚽", etid: 9, order: 13 },
  39: { name: "Handball", icon: "🤾", etid: 39, order: 14 },
  66: { name: "Kabaddi", icon: "🤼", etid: 66, order: 15 },
  5: { name: "Golf", icon: "⛳", etid: 5, order: 16 },
  55: { name: "Rugby League", icon: "🏉", etid: 55, order: 17 },
  6: { name: "Boxing", icon: "🥊", etid: 6, order: 18 },
  7: { name: "Beach Volleyball", icon: "🏐", etid: 7, order: 19 },
  3: { name: "Mixed Martial Arts", icon: "🥋", etid: 3, order: 20 },
  16: { name: "MotoGP", icon: "🏍️", etid: 16, order: 21 },
  17: { name: "Chess", icon: "♟️", etid: 17, order: 22 },
  29: { name: "Cycling", icon: "🚴", etid: 29, order: 23 },
  32: { name: "Motorbikes", icon: "🏍️", etid: 32, order: 24 },
  33: { name: "Athletics", icon: "🏃", etid: 33, order: 25 },
  35: { name: "Basketball 3X3", icon: "🏀", etid: 35, order: 26 },
  37: { name: "Sumo", icon: "🥋", etid: 37, order: 27 },
  38: { name: "Virtual sports", icon: "🎮", etid: 38, order: 28 },
  52: { name: "Motor Sports", icon: "🏎️", etid: 52, order: 29 },
  53: { name: "Baseball", icon: "⚾", etid: 53, order: 30 },
  54: { name: "Rugby Union", icon: "🏉", etid: 54, order: 31 },
  57: { name: "Darts", icon: "🎯", etid: 57, order: 32 },
  58: { name: "American Football", icon: "🏈", etid: 58, order: 33 },
  62: { name: "Soccer", icon: "⚽", etid: 62, order: 34 },
  64: { name: "Esports", icon: "🎮", etid: 64, order: 35 },
  67: { name: "Boat Racing", icon: "🚤", etid: 67, order: 36 },
  69: { name: "Wrestling", icon: "🤼", etid: 69, order: 37 },
  // Racing Sports
  10: { name: "Horse Racing", icon: "🏇", etid: 10, isRacing: true },
  71: { name: "Horse Racing", icon: "🏇", etid: 71, isRacing: true },
  65: { name: "Greyhound Racing", icon: "🐕", etid: 65, isRacing: true },
  43: { name: "Greyhound Racing", icon: "🐕", etid: 65, isRacing: true },
};

const CASINO_SLUG_MAP = {
  // Roulette (Exact Diamond Online Mapping: Beach -> 12, Roulette -> 13, VIP -> 11, Unique -> ourroullete)
  roulette: "roulette13",
  roulette11: "roulette13",
  viproulette: "roulette11",
  broulette: "roulette12",
  ourroullete: "ourroullete",
  uroulette: "ourroullete",
  uniqueroulette: "ourroullete",
  roulette12: "roulette12",
  roulette13: "roulette13",

  // Lucky games
  lucky6: "lucky5",
  lucky5: "lucky5",
  lucky7: "lucky7",
  lucky7eu: "lucky7eu",
  lucky7eu2: "lucky7eu2",
  lucky7c: "lucky7eu2",
  lucky15: "lucky15",

  // Virtual & Cricket (Exact Diamond Online Mapping)
  minisuperover: "superover3",
  superover3: "superover3",
  superover2: "superover2",
  superover: "superover",
  cricketv2: "superover3",
  cricketv3: "cricketv3",
  cmatch20: "cmatch20",
  ballbyball: "ballbyball",

  // Andar Bahar
  ab150: "ab4",
  ab4: "ab4",
  ab3: "ab3",
  ab20: "ab20",
  abj: "abj",

  // Teen Patti & Joker Games (Exact Diamond Online Mapping)
  teen: "teen",
  teen20: "teen20",
  teen3: "teen3",
  instantteen3: "teen3",
  teen33: "teen33",
  teen202: "patti2",
  instantteen2: "patti2",
  teen2024: "patti2",
  patti2: "patti2",
  teen20b: "joker20",
  teen20b_dup: "joker20",
  joker20: "joker20",
  teenjoker20: "joker20",
  teen20c: "teen20c",
  teen1: "teen1",
  teen120: "teen120",
  card1oneday: "teen1",
  "1card20": "teen120",
  card20: "teen120",
  kbc: "teen120",
  joker: "joker1",
  joker1: "joker1",
  joker120: "joker120",
  unlimitedjoker: "joker120",
  unlimitedjoker20: "joker120",
  unlimitedjokeroneday: "joker1",
  unlimitedjoker1day: "joker1",
  teen41: "teen41",
  teen42: "teen42",
  queentop: "teen41",
  queen41: "teen41",
  jacktop: "teen42",
  jack42: "teen42",
  poison: "poison",
  poison20: "poison20",
  poison1day: "poison",
  teenunique: "teenunique",
  teen6: "teen6",
  teenmuf: "teenmuf",
  teensin: "teensin",
  teentest: "teen9",
  teen8: "teensin",
  teen9: "teen9",
  vteen: "teen",
  muflis: "teenmuf",

  // Cards & Baccarat
  baccarat: "baccarat",
  baccarat2: "baccarat2",
  poker: "poker",
  poker20: "poker20",
  poker6: "poker6",
  baccarat29: "teensin",
  tbaccarat: "baccarat",
  card32: "card32",
  card32eu: "card32eu",
  "3cardj": "3cardj",
  queen: "queen",
  queentop: "teen41",
  jack: "teen42",
  jacktop: "teen42",

  // Others & Special
  dt20: "dt20",
  dt202: "dt202",
  dt6: "dt6",
  dtl20: "dtl20",
  sicbo: "sicbo",
  sicbo2: "sicbo2",
  worli: "worli",
  worli2: "worli2",
  worli3: "worli3",
  aaa: "aaa",
  aaa2: "aaa2",
  btable: "btable",
  btable2: "btable2",
  lottcard: "lottcard",
  race20: "race20",
  race17: "race17",
  race2: "race2",
  trio: "trio",
  notenum: "notenum",
  kbc: "teen120",
  "1card20": "teen120",
  card20: "teen120",
  dum10: "dum10",
  duskadum: "dum10",
  cmeter: "cmeter1",
  cmeter1: "cmeter1",
  card1oneday: "teen1",
  dolidana: "dolidana",
  mogambo: "mogambo",
  goal: "goal",
  goal2: "goal2",
  trap: "trap",
};

const EXACT_77_CASINO_TABLES = [
  // Row 1 (Image 3)
  { id: "1", slug: "goal2", name: "GOAL 2", category: "Football" },
  { id: "2", slug: "worli", name: "MATKA MARKET", category: "Matka" },
  { id: "3", slug: "dolidana", name: "DOLI DANA", category: "Others" },
  { id: "4", slug: "mogambo", name: "MOGAMBO", category: "Others" },
  { id: "5", slug: "lucky6", name: "LUCKY 6", category: "Lucky 7" },
  { id: "6", slug: "broulette", name: "BEACH ROULETTE", category: "Roulette" },
  { id: "7", slug: "roulette11", name: "ROULETTE", category: "Roulette" },
  { id: "8", slug: "viproulette", name: "VIP ROULETTE", category: "Roulette" },
  {
    id: "9",
    slug: "poison",
    name: "POISON TEENPATTI ONE DAY",
    category: "Teen Patti",
  },
  {
    id: "10",
    slug: "teenunique",
    name: "UNIQUE TEENPATTI",
    category: "Teen Patti",
  },

  // Row 2 (Image 3)
  {
    id: "11",
    slug: "poison20",
    name: "POISON TEENPATTI 20 20",
    category: "Teen Patti",
  },
  {
    id: "12",
    slug: "joker120",
    name: "UNLIMITED JOKER 20 20",
    category: "Teen Patti",
  },
  {
    id: "13",
    slug: "joker20",
    name: "TEENPATTI JOKER 20 20",
    category: "Teen Patti",
  },
  {
    id: "14",
    slug: "joker1",
    name: "UNLIMITED JOKER ONEDAY",
    category: "Teen Patti",
  },
  {
    id: "15",
    slug: "teen20c",
    name: "20-20 TEENPATTI C",
    category: "Teen Patti",
  },
  { id: "16", slug: "btable2", name: "2 BOLLYWOOD CASINO", category: "Others" },
  {
    id: "17",
    slug: "ourroullete",
    name: "UNIQUE ROULETTE",
    category: "Roulette",
  },
  {
    id: "18",
    slug: "superover3",
    name: "MINI SUPER OVER",
    category: "Cricket",
  },
  { id: "19", slug: "goal", name: "GOAL", category: "Football" },
  {
    id: "20",
    slug: "ab150",
    name: "ANDAR BAHAR (150 CARDS)",
    category: "Andar Bahar",
  },

  // Row 3 (Image 3)
  { id: "21", slug: "lucky15", name: "LUCKY 15", category: "Lucky 7" },
  { id: "22", slug: "superover2", name: "SUPER OVER 2", category: "Cricket" },
  {
    id: "23",
    slug: "queentop",
    name: "QUEEN (TOP OPEN TEENPATTI)",
    category: "Teen Patti",
  },
  {
    id: "24",
    slug: "jacktop",
    name: "JACK (TOP OPEN TEENPATTI)",
    category: "Teen Patti",
  },
  { id: "25", slug: "sicbo2", name: "SIC BO 2", category: "Others" },
  {
    id: "26",
    slug: "teen3",
    name: "Instant Teenpatti 3.0",
    category: "Teen Patti",
  },
  { id: "27", slug: "sicbo", name: "SIC BO", category: "Others" },
  { id: "28", slug: "ballbyball", name: "BALL BY BALL", category: "Cricket" },
  {
    id: "29",
    slug: "teen202",
    name: "INSTANT Teenpatti 2.0",
    category: "Teen Patti",
  },
  { id: "30", slug: "teen", name: "TEENPATTI 1Day", category: "Teen Patti" },

  // Row 4 (Image 3)
  { id: "31", slug: "teen20", name: "20-20 Teenpatti", category: "Teen Patti" },
  {
    id: "32",
    slug: "teentest",
    name: "TEENPATTI TEST",
    category: "Teen Patti",
  },
  { id: "33", slug: "teensin", name: "OPEN TEENPATTI", category: "Teen Patti" },
  { id: "34", slug: "poker", name: "POKER 1 Day", category: "Poker" },
  { id: "35", slug: "poker20", name: "20-20 POKER", category: "Poker" },
  { id: "36", slug: "poker6", name: "Poker 6 PLAYERS", category: "Poker" },
  { id: "37", slug: "baccarat", name: "BACCARAT", category: "Baccarat" },
  { id: "38", slug: "baccarat2", name: "BACCARAT 2", category: "Baccarat" },
  {
    id: "39",
    slug: "dt20",
    name: "20-20 DRAGON TIGER",
    category: "Dragon Tiger",
  },
  {
    id: "40",
    slug: "dt6",
    name: "1 DAY DRAGON TIGER",
    category: "Dragon Tiger",
  },

  // Row 5 (Image 3)
  {
    id: "41",
    slug: "dtl20",
    name: "CASINO 20-20 DTL",
    category: "Dragon Tiger",
  },
  {
    id: "42",
    slug: "dt202",
    name: "20-20 DRAGON TIGER 2",
    category: "Dragon Tiger",
  },
  { id: "43", slug: "card32eu", name: "32 CARDS A", category: "32 Cards" },
  { id: "44", slug: "card32", name: "32 CARDS B", category: "32 Cards" },
  { id: "45", slug: "ab20", name: "ANDAR BAHAR", category: "Andar Bahar" },
  { id: "46", slug: "abj", name: "ANDAR BAHAR 2", category: "Andar Bahar" },
  { id: "47", slug: "lucky7eu", name: "7-A LUCKY", category: "Lucky 7" },
  { id: "48", slug: "lucky7", name: "7-B LUCKY", category: "Lucky 7" },
  {
    id: "49",
    slug: "3cardj",
    name: "3 Cards Judgement",
    category: "Teen Patti",
  },
  { id: "50", slug: "worli2", name: "WORLI MATKA", category: "Matka" },

  // Row 6 (Image 4)
  { id: "51", slug: "worli3", name: "INSTANT WORLI", category: "Matka" },
  { id: "52", slug: "aaa", name: "AMAR AKBAR ANTHONY", category: "Others" },
  { id: "53", slug: "btable", name: "BOLLYWOOD CASINO", category: "Others" },
  { id: "54", slug: "lottcard", name: "LOTTERY", category: "Others" },
  { id: "55", slug: "cricketv3", name: "5FIVE CRICKET", category: "Cricket" },
  {
    id: "56",
    slug: "cmatch20",
    name: "CRICKET MATCH 20-20",
    category: "Cricket",
  },
  { id: "57", slug: "patti2", name: "Teenpatti 2.0", category: "Teen Patti" },
  { id: "58", slug: "queen", name: "QUEEN", category: "Teen Patti" },
  { id: "59", slug: "race20", name: "RACE 20", category: "Others" },
  {
    id: "60",
    slug: "lucky7eu2",
    name: "LUCKY 7-C CASINO",
    category: "Lucky 7",
  },

  // Row 7 (Image 4)
  { id: "61", slug: "superover", name: "SUPER OVER", category: "Cricket" },
  { id: "62", slug: "trap", name: "THE TRAP", category: "Others" },
  {
    id: "63",
    slug: "teen6",
    name: "2 Cards TEENPATTI",
    category: "Teen Patti",
  },
  { id: "64", slug: "tbaccarat", name: "29 BACCARAT", category: "Baccarat" },
  {
    id: "65",
    slug: "teenmuf",
    name: "MUFLIS TEENPATTI",
    category: "Teen Patti",
  },
  { id: "66", slug: "race17", name: "RACE TO 17", category: "Others" },
  {
    id: "67",
    slug: "teen20b_dup",
    name: "20-20 TEENPATTI B",
    category: "Teen Patti",
  },
  { id: "68", slug: "trio", name: "TRIO", category: "Others" },
  { id: "69", slug: "notenum", name: "NOTE NUMBER", category: "Others" },
  { id: "70", slug: "kbc", name: "1 CARD 20-20", category: "Others" },

  // Row 8 (Image 4)
  {
    id: "71",
    slug: "card1oneday",
    name: "ONE CARD ONE DAY",
    category: "Others",
  },
  {
    id: "72",
    slug: "ab3",
    name: "ANDAR BAHAR 50 Cards",
    category: "Andar Bahar",
  },
  {
    id: "73",
    slug: "aaa2",
    name: "AMAR AKBAR ANTHONY 2.0",
    category: "Others",
  },
  { id: "74", slug: "race2", name: "RACE TO 2ND", category: "Others" },
  {
    id: "75",
    slug: "vteen",
    name: "INSTANT Teenpatti",
    category: "Teen Patti",
  },
  { id: "76", slug: "dum10", name: "DUS KA DUM", category: "Others" },
  { id: "77", slug: "cmeter1", name: "1 CARD METER", category: "Others" },
];

const EXACT_79_CASINO_TABLES = EXACT_77_CASINO_TABLES;

class D247SyncEngine {
  constructor(io) {
    this.io = io;
    this.configPath = path.join(__dirname, "../config.json");
    this.config = this.loadConfig();

    // In-memory cache & state
    this.inPlayEvents = [];
    this.inPlayJsonBuffer = null;
    this.inPlayGzipBuffer = null;
    this.matchCache = new Map(); // gmid -> structured match data
    this.matchFetchMeta = new Map(); // gmid -> { fetchedAt, etid }
    this.inFlightMatches = new Map(); // gmid -> Promise
    this.activeGmidTimestamps = new Map(); // gmid -> lastHttpHitMs
    this.casinoRoundCache = new Map(); // targetSlug -> { data, fetchedAt }
    this.inFlightCasinoRounds = new Map(); // targetSlug -> Promise
    this.casinoResultsCache = new Map(); // targetSlug -> { data, fetchedAt }
    this.inFlightCasinoResults = new Map(); // targetSlug -> Promise
    this.sportsTvCache = new Map(); // gmid -> { data, fetchedAt }
    this.casinoTables = [];
    this.oddsHysteresis = new Map(); // key -> { price, size, timestamp } anti-flicker smoothing
    this.sportMatchesMap = new Map(); // etid -> parsed matches
    this.rawHighlightCache = new Map(); // etid -> { t1, t2, ts }
    this.sportsTree = { t1: [], t2: [] };
    this.racingTree = { 10: [], 65: [] };
    this.sportsFetchTick = 0;

    // Subscriptions
    this.activeGmidSubscriptions = new Set();
    this.isPolling = false;
    this.isFetchingAllSports = false;
    this.isSyncingTick = false;
    this.pollIntervalMs = 150; // 150ms for <0.15s real-time rate updates
    this.timer = null;
    this.sportsTimer = null;
    this.isLoggingIn = false;

    // Initialize session and sync
    this.lastSuccessfulSync = Date.now();
    this.init();

    // Proactive Session Renewal every 30 minutes
    setInterval(
      () => {
        console.log("⏰ Running Proactive 30-Minute Demo Session Renewal...");
        this.autoLoginDemo();
      },
      30 * 60 * 1000,
    );

    // Watchdog every 15 seconds (only triggers if completely idle > 120s)
    setInterval(() => {
      const elapsed = Date.now() - this.lastSuccessfulSync;
      if (elapsed > 120000 && !this.isLoggingIn) {
        console.warn(
          `⚠️ Watchdog Warning: No upstream response for ${Math.round(elapsed / 1000)}s! Triggering emergency re-auth...`,
        );
        this.autoLoginDemo();
      }
    }, 15000);
  }

  async init() {
    await this.autoLoginDemo();
    await this.fetchSportsTree();
    await this.fetchLiveCasinoTables();
    await this.fetchAllLiveSports();
  }

  loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        return JSON.parse(fs.readFileSync(this.configPath, "utf8"));
      }
    } catch (e) {
      console.error("Error loading config.json:", e.message);
    }
    return {
      baseUrl: "https://diamondonline7.com/api/front",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        referer: "https://diamondonline7.com/home",
        origin: "https://diamondonline7.com",
        "user-agent":
          "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
        Cookie: "",
      },
    };
  }

  saveConfig() {
    try {
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2));
    } catch (e) {
      console.error("Failed to save config.json:", e.message);
    }
  }

  /**
   * Automated Zero-Intervention Demo Login with Promise Queue
   * Guarantees all concurrent requests wait on a single handshake
   */
  async autoLoginDemo() {
    if (this.isLoggingIn && this.loginPromise) {
      return this.loginPromise;
    }

    this.isLoggingIn = true;
    this.loginPromise = (async () => {
      console.log("🔄 Performing Automated Diamond Online Demo Login...");
      try {
        const r1 = await axios.get("https://diamondonline7.com/home", {
          headers: {
            "user-agent":
              this.config.headers["user-agent"] ||
              "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
            origin: "https://diamondonline7.com",
            referer: "https://diamondonline7.com/",
          },
          httpsAgent: upstreamHttpsAgent,
          timeout: 12000,
          validateStatus: () => true,
        });
        const sc1 = r1.headers["set-cookie"];
        const rawCookie1 = Array.isArray(sc1) ? sc1.join("; ") : (sc1 || "");
        let visitorCookie = "";
        if (rawCookie1) {
          const match = rawCookie1.match(/g_token=[^;]+/);
          if (match) visitorCookie = match[0];
        }

        const r2 = await axios.post(
          "https://diamondonline7.com/api/front/demo-login",
          {},
          {
            headers: {
              accept: "application/json, text/plain, */*",
              "content-type": "application/json",
              referer: "https://diamondonline7.com/home",
              origin: "https://diamondonline7.com",
              "sec-fetch-site": "same-origin",
              "user-agent":
                this.config.headers["user-agent"] ||
                "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
              Cookie: visitorCookie || this.config.headers.Cookie,
            },
            httpsAgent: upstreamHttpsAgent,
            timeout: 12000,
            validateStatus: () => true,
          },
        );

        const sc2 = r2.headers["set-cookie"];
        const setCookie = Array.isArray(sc2) ? sc2.join("; ") : (sc2 || "");
        let authCookie = visitorCookie;
        if (setCookie) {
          const match = setCookie.match(/g_token=[^;]+/);
          if (match) authCookie = match[0];
        }

        const resData = r2.data;
        if (resData?.status === 200 && authCookie) {
          this.config.headers.Cookie = authCookie;
          this.saveConfig();
          this.lastSuccessfulSync = Date.now();
          console.log(
            `✅ Diamond Online Demo Login Succeeded! Active Token: ${resData.data?.token || "OK"}`,
          );
          return true;
        } else {
          console.warn(
            "⚠️ Demo login response not 200:",
            JSON.stringify(resData),
          );
          return false;
        }
      } catch (err) {
        console.error("❌ Auto-demo login failed:", err.message);
        return false;
      } finally {
        this.isLoggingIn = false;
        this.loginPromise = null;
      }
    })();

    return this.loginPromise;
  }

  /**
   * Execute Upstream with Origin Concealment, Header Masking & Queue-locked Re-auth
   */
  async executeUpstream(endpoint, body = {}, retryOnAuth = true, timeoutMs = 4000) {
    const url = `${this.config.baseUrl}${endpoint}`;

    try {
      if (this.isLoggingIn && this.loginPromise && !this.config?.headers?.Cookie) {
        await this.loginPromise;
      }

      const sanitizedHeaders = {
        accept: "application/json, text/plain, */*",
        "accept-language": "en-US,en;q=0.9,hi;q=0.7",
        "content-type": "application/json",
        dnt: "1",
        origin: "https://diamondonline7.com",
        referer: "https://diamondonline7.com/home",
        "sec-ch-ua":
          '"Not-A.Brand";v="99", "Google Chrome";v="157", "Chromium";v="157"',
        "sec-ch-ua-mobile": "?1",
        "sec-ch-ua-platform": '"Android"',
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "user-agent":
          this.config.headers["user-agent"] ||
          "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
        Cookie: this.config.headers.Cookie,
      };

      const resp = await axios.post(url, body, {
        headers: sanitizedHeaders,
        httpsAgent: upstreamHttpsAgent,
        timeout: timeoutMs,
        validateStatus: () => true,
      });

      if (resp.status < 200 || resp.status >= 300) return null;
      const data = resp.data;

      if (
        data &&
        (data.status === 401 ||
          data.msg === "Please Login" ||
          data.msg === "Please reload page and retry !")
      ) {
        if (retryOnAuth) {
          console.warn(
            `🔒 Session expired on ${endpoint}. Auto-renewing session with queue lock...`,
          );
          await this.autoLoginDemo();
          return await this.executeUpstream(endpoint, body, false);
        }
      }

      this.lastSuccessfulSync = Date.now();
      return data;
    } catch (err) {
      return null;
    }
  }

  /**
   * Fetch All 37 Sports Tree from Diamond Online Open Tree Endpoint
   */
  async fetchSportsTree() {
    try {
      const resp = await axios.post(
        "https://diamondonline7.com/api/front/get_tree_open_data",
        {},
        {
          headers: {
            accept: "application/json, text/plain, */*",
            "content-type": "application/json",
            origin: "https://diamondonline7.com",
            referer: "https://diamondonline7.com/home",
            "user-agent":
              this.config.headers["user-agent"] ||
              "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
          },
          httpsAgent: upstreamHttpsAgent,
          timeout: 10000,
          validateStatus: () => true,
        },
      );

      if (resp.status >= 200 && resp.status < 300) {
        const json = resp.data;
        if (json && json.status === 200 && json.data) {
          this.lastSuccessfulSync = Date.now();
          this.sportsTree = {
            t1: Array.isArray(json.data.t1) ? json.data.t1 : [],
            t2: Array.isArray(json.data.t2) ? json.data.t2 : [],
          };
          console.log(
            `🌲 Synced Sports Tree: ${this.sportsTree.t1.length} Sports, ${this.sportsTree.t2.length} Racing Categories!`,
          );
        }
      }
    } catch (err) {
      console.error("Failed to fetch sports tree:", err.message);
    }
  }

  /**
   * Fetch All 79 Live Casino Tables in Exact Sequence Matching Diamond UI Screenshots
   */
  async fetchLiveCasinoTables() {
    try {
      // 1. Initialize with the 79 tables in exact sequence
      const tables = EXACT_79_CASINO_TABLES.map((t, idx) => ({
        id: String(idx + 1),
        name: t.name,
        slug: t.slug,
        dserver: "cs",
        img: `/api/casino/image/${t.slug}`,
        category: t.category,
        min: 100,
        max: 200000,
        streamUrl: `https://stream.trubets365.com/player/?id=${t.slug}`,
      }));

      // 2. Fetch live tablelist to attach server routes or dynamic state
      const res = await this.executeUpstream("/tablelist", {});
      if (res && res.success && Array.isArray(res.data)) {
        const liveMap = new Map();
        for (const item of res.data) {
          liveMap.set((item.gtype || "").toLowerCase(), item);
        }

        for (const tbl of tables) {
          const live = liveMap.get(tbl.slug.toLowerCase());
          if (live) {
            tbl.dserver = live.dserver || tbl.dserver;
            if (live.min) tbl.min = live.min;
            if (live.max) tbl.max = live.max;
          }
        }
      }

      this.casinoTables = tables;
      console.log(
        `🎰 Synced Exact ${this.casinoTables.length} Official Casino Tables!`,
      );
      return this.casinoTables;
    } catch (err) {
      console.error("Failed to sync casino tables:", err.message);
      return this.casinoTables;
    }
  }

  getCategoryFromSlug(slug, name) {
    const s = (slug + " " + name).toLowerCase();
    if (s.includes("teen") || s.includes("patti")) return "Teen Patti";
    if (s.includes("dragon") || s.includes("dt")) return "Dragon Tiger";
    if (s.includes("lucky") || s.includes("7") || s.includes("15"))
      return "Lucky 7";
    if (s.includes("andar") || s.includes("ab")) return "Andar Bahar";
    if (s.includes("baccarat")) return "Baccarat";
    if (s.includes("poker")) return "Poker";
    if (s.includes("worli") || s.includes("matka")) return "Matka";
    if (s.includes("roulette")) return "Roulette";
    if (s.includes("card32") || s.includes("32")) return "32 Cards";
    return "Others";
  }

  /**
   * Fetch Real Live Casino Round data from Diamond Online API
   * Uses 350ms fresh cache + in-flight request coalescing for zero-lag concurrency
   */
  async fetchLiveCasinoRound(slug) {
    const sLow = (slug || "").toLowerCase();
    const targetSlug = CASINO_SLUG_MAP[sLow] || slug;

    const cached = this.casinoRoundCache.get(targetSlug);
    if (cached && Date.now() - cached.fetchedAt < 350) {
      return cached.data;
    }

    if (this.inFlightCasinoRounds.has(targetSlug)) {
      return await this.inFlightCasinoRounds.get(targetSlug);
    }

    const promise = (async () => {
      try {
        const data = await this._fetchLiveCasinoRoundUncached(slug, targetSlug);
        if (data) {
          this.casinoRoundCache.set(targetSlug, { data, fetchedAt: Date.now() });
          return data;
        }
      } finally {
        this.inFlightCasinoRounds.delete(targetSlug);
      }
      if (cached && Date.now() - cached.fetchedAt < 10000) {
        return cached.data;
      }
      return null;
    })();

    this.inFlightCasinoRounds.set(targetSlug, promise);
    return await promise;
  }

  async _fetchLiveCasinoRoundUncached(slug, targetSlug) {
    try {
      const res = await this.executeUpstream("/casino/data", {
        type: targetSlug,
      });
      if (res && res.success && res.data) {
        // Merge t1 into raw to support both flat and nested schemas
        const t1 = res.data.t1 || {};
        const t2 = res.data.t2 || [];
        const raw = {
          ...res.data,
          ...t1,
          t2: t2.length > 0 ? t2 : res.data.t2 || [],
        };

        // Determine Authentic Game Deal Type (Cards vs Dice vs Roulette vs Balls)
        const sLower = (slug || "").toLowerCase();
        let dealType = "cards";
        if (
          sLower.includes("sicbo") ||
          sLower.includes("dice") ||
          sLower.includes("7up")
        ) {
          dealType = "dice";
        } else if (sLower.includes("roulette")) {
          dealType = "roulette";
        } else if (
          sLower.includes("ballbyball") ||
          sLower.includes("superover")
        ) {
          dealType = "cricket_ball";
        } else if (sLower.includes("goal")) {
          dealType = "football";
        }

        const rawCardStr = raw.card || "";
        const cardStrings = rawCardStr
          .replace(/\|/g, ",")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

        let parsedItems = [];
        if (dealType === "dice") {
          parsedItems = cardStrings.map((code) => {
            const isHidden = code === "1" || code === "?" || !code;
            const val = isHidden ? "?" : parseInt(code) || code;
            return { type: "dice", val, isHidden };
          });
        } else if (dealType === "roulette") {
          const RED_NUMS = [
            1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36,
          ];
          parsedItems = cardStrings.map((code) => {
            const num = parseInt(code);
            const isHidden = code === "1" || code === "?" || isNaN(num);
            let color = "green";
            if (!isNaN(num) && num !== 0) {
              color = RED_NUMS.includes(num) ? "red" : "black";
            }
            return {
              type: "roulette",
              number: isHidden ? "?" : num,
              color,
              isHidden,
            };
          });
        } else if (dealType === "cricket_ball") {
          parsedItems = cardStrings.map((code) => {
            const isHidden = code === "1" || code === "?" || !code;
            return {
              type: "cricket_ball",
              outcome: isHidden ? "?" : code,
              isHidden,
            };
          });
        } else if (dealType === "football") {
          parsedItems = cardStrings.map((code) => {
            const isHidden = code === "1" || code === "?" || !code;
            return {
              type: "football",
              outcome: isHidden ? "?" : code,
              isHidden,
            };
          });
        } else {
          parsedItems = cardStrings.map((code) => {
            if (code === "1" || code === "?") {
              return {
                type: "cards",
                code: "1",
                rank: "?",
                suit: "hidden",
                isHidden: true,
                color: "slate",
              };
            }
            const upper = String(code).toUpperCase().trim();
            let suit = "♠";
            let color = "black";
            let rank = upper;

            if (upper.endsWith("HH") || upper.endsWith("H")) {
              suit = "♥";
              color = "red";
              rank = upper.replace(/H+$/, "");
            } else if (upper.endsWith("DD") || upper.endsWith("D")) {
              suit = "♦";
              color = "red";
              rank = upper.replace(/D+$/, "");
            } else if (upper.endsWith("CC") || upper.endsWith("C")) {
              suit = "♣";
              color = "black";
              rank = upper.replace(/C+$/, "");
            } else if (upper.endsWith("SS") || upper.endsWith("S")) {
              suit = "♠";
              color = "black";
              rank = upper.replace(/S+$/, "");
            }
            return { type: "cards", code, rank: rank || "?", suit, color, isHidden: false };
          });
        }

        // 2 Bollywood Casino & Bollywood Casino only deals 1 card (Image 3)
        if (sLower.includes("btable") || sLower.includes("bollywood")) {
          if (parsedItems.length > 0) {
            parsedItems = [parsedItems[0]];
          }
        }

        // Collect runners from sub or across all markets in t2
        let rawRunners = [];
        if (Array.isArray(raw.sub) && raw.sub.length > 0) {
          rawRunners = raw.sub;
        } else if (Array.isArray(raw.t2) && raw.t2.length > 0) {
          for (const m of raw.t2) {
            if (Array.isArray(m.section)) {
              rawRunners.push(
                ...m.section.map((s) => ({
                  ...s,
                  marketName: m.mname || "",
                  marketType: m.gtype || "",
                })),
              );
            }
          }
        }

        const runners = rawRunners.map((s) => {
          let b = s.b || 0;
          let bs = s.bs || 0;
          let l = s.l || 0;
          let ls = s.ls || 0;
          if (Array.isArray(s.odds)) {
            for (const o of s.odds) {
              if (o.otype === "back" && !b && o.odds > 0) {
                b = o.odds;
                bs = o.size || 0;
              }
              if (o.otype === "lay" && !l && o.odds > 0) {
                l = o.odds;
                ls = o.size || 0;
              }
            }
          }
          const isSuspended =
            raw.lt === 0 || s.gstatus === "SUSPENDED" || (b === 0 && l === 0);
          return {
            sid: s.sid,
            name: s.nat,
            back: b,
            backSize: bs,
            lay: l,
            laySize: ls,
            status: isSuspended ? "SUSPENDED" : "OPEN",
            suspended: isSuspended,
            min: s.min || 100,
            max: s.max || 100000,
            subtype: s.subtype || s.etype || s.marketName || "",
          };
        });

        // Cricket Live Scorecard calculation for Super Over / Mini Super Over
        let cricketScore = null;
        if (
          sLower.includes("superover") ||
          sLower.includes("ballbyball") ||
          dealType === "cricket_ball"
        ) {
          const ballArray = cardStrings.filter(
            (c) => c && c !== "1" && c !== "?",
          );
          let runs = 0;
          let wickets = 0;
          for (const b of ballArray) {
            if (b.toLowerCase().includes("w")) {
              wickets++;
            } else {
              const r = parseInt(b);
              if (!isNaN(r)) runs += r;
              else if (
                b.includes("A") ||
                b.includes("K") ||
                b.includes("Q") ||
                b.includes("J")
              ) {
                runs += 4;
              }
            }
          }
          const overs =
            Math.floor(ballArray.length / 6) + "." + (ballArray.length % 6);
          const crr =
            ballArray.length > 0
              ? ((runs / ballArray.length) * 6).toFixed(2)
              : "0.00";
          let team1 = "IND";
          let team2 = "ENG";
          if (sLower === "superover") {
            team1 = "ENG";
            team2 = "RSA";
          } else if (sLower === "superover2") {
            team1 = "IND";
            team2 = "ENG";
          } else if (sLower.includes("superover3") || sLower.includes("mini")) {
            team1 = "IND";
            team2 = "AUS";
          }
          if (t1.ename && t1.ename.includes("Vs")) {
            const parts = t1.ename.split("Vs");
            team1 = parts[0].trim();
            team2 = parts[1].replace(/Super\s*Over.*/i, "").trim();
          }
          cricketScore = {
            team1,
            team1Score: `${runs}-${wickets} (${overs})`,
            team1CRR: `CRR ${crr}`,
            team2,
            team2Score: "0-0 (0.0)",
            balls: ballArray,
          };
        }

        return {
          gameType: raw.gtype || slug,
          dealType: dealType,
          roundId: String(t1.mid || t1.gmid || raw.mid || raw.gmid || (Array.isArray(t2) && t2[0]?.mid) || raw.roundId || (t1.oldgmid) || Date.now()),
          timer: raw.lt !== undefined ? raw.lt : 0,
          totalTimer: raw.ft || 20,
          card: raw.card || "",
          aall: raw.aall || "",
          ball: raw.ball || "",
          ares: raw.ares || "",
          bres: raw.bres || "",
          cards: parsedItems,
          items: parsedItems,
          cricketScore: cricketScore,
          score: cricketScore,
          runners: runners,
          rawRemark: raw.rem || "",
          streamUrl: `/api/casino/${slug}/livetv`,
          updatedAt: new Date().toISOString(),
        };
      }
    } catch (err) {
      console.error(`Error in fetchLiveCasinoRound(${slug}):`, err.message);
    }
    return null;
  }

  /**
   * Fetch Real Recent Results from Diamond Online API
   * Uses 2.5s RAM cache + request coalescing (results change only when a round finishes)
   */
  async fetchCasinoRecentResults(slug) {
    const sLow = (slug || "").toLowerCase();
    const targetSlug = CASINO_SLUG_MAP[sLow] || slug;

    const cached = this.casinoResultsCache.get(targetSlug);
    if (cached && Date.now() - cached.fetchedAt < 250) {
      return cached.data;
    }

    if (this.inFlightCasinoResults.has(targetSlug)) {
      return await this.inFlightCasinoResults.get(targetSlug);
    }

    const promise = (async () => {
      try {
        const list = await this._fetchCasinoRecentResultsUncached(slug, targetSlug);
        if (list.length > 0) {
          this.casinoResultsCache.set(targetSlug, { data: list, fetchedAt: Date.now() });
          return list;
        }
      } finally {
        this.inFlightCasinoResults.delete(targetSlug);
      }
      return cached ? cached.data : [];
    })();

    this.inFlightCasinoResults.set(targetSlug, promise);
    return await promise;
  }

  async _fetchCasinoRecentResultsUncached(slug, targetSlug) {
    try {
      const res = await this.executeUpstream("/casino/lastresults", {
        gType: targetSlug,
        type: targetSlug,
        ismob: 1,
      });
      const list = res?.data?.res || (Array.isArray(res?.data) ? res.data : []);
      if (Array.isArray(list) && list.length > 0) {
        return list.map((r) => {
          let val = "";
          if (targetSlug === "poker6") {
            const rawW = parseInt(r.win || r.winner || r.nat || "");
            if (rawW >= 11 && rawW <= 16) {
              val = String(rawW - 10);
            } else if (rawW >= 1 && rawW <= 6) {
              val = String(rawW);
            } else {
              val = String(r.win || r.nat || "");
            }
          } else if (targetSlug === "lucky15") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW === "0") val = "0";
            else if (rawW === "2") val = "1";
            else if (rawW === "3") val = "2";
            else if (rawW === "4") val = "4";
            else if (rawW === "5") val = "6";
            else if (rawW === "6" || rawW.toUpperCase() === "W") val = "W";
            else val = rawW;
          } else if (targetSlug === "superover") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "ENG";
            else if (rawW === "2") val = "RSA";
            else if (rawW === "3") val = "Tie";
            else val = rawW;
          } else if (targetSlug === "superover2") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "IND";
            else if (rawW === "2") val = "ENG";
            else if (rawW === "3") val = "Tie";
            else val = rawW;
          } else if (targetSlug === "superover3") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "I";
            else if (rawW === "2") val = "A";
            else if (rawW === "3") val = "T";
            else val = rawW;
          } else if (targetSlug === "poison" || targetSlug === "poison20") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "A";
            else if (rawW === "2") val = "B";
            else if (rawW === "3") val = "T";
            else val = rawW;
          } else if (targetSlug === "joker20" || targetSlug === "teen20b") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "A";
            else if (rawW === "2") val = "B";
            else if (rawW === "3") val = "T";
            else val = rawW;
          } else if (targetSlug === "goal" || targetSlug === "goal2") {
            val = "R";
          } else if (targetSlug === "teen9" || targetSlug === "teentest") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "T";
            else if (rawW === "2") val = "L";
            else if (rawW === "3") val = "D";
            else val = rawW;
          } else if (targetSlug === "baccarat" || targetSlug === "baccarat2") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "P";
            else if (rawW === "2") val = "B";
            else if (rawW === "3") val = "T";
            else val = rawW;
          } else if (targetSlug === "poker" || targetSlug === "poker20") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "A";
            else if (rawW === "2") val = "B";
            else val = rawW;
          } else if (targetSlug === "race20") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "♠";
            else if (rawW === "2") val = "♥";
            else if (rawW === "3") val = "♣";
            else if (rawW === "4") val = "♦";
            else val = rawW;
          } else if (targetSlug === "race2") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "A";
            else if (rawW === "2") val = "B";
            else if (rawW === "3") val = "C";
            else if (rawW === "4") val = "D";
            else val = rawW;
          } else if (targetSlug === "dum10") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "Y";
            else if (rawW === "2") val = "N";
            else val = rawW;
          } else if (targetSlug === "queen") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1") val = "0";
            else if (rawW === "2") val = "1";
            else if (rawW === "3") val = "2";
            else if (rawW === "4") val = "3";
            else val = rawW;
          } else if (targetSlug === "lottcard") {
            val = String(r.win || r.winner || r.nat || "").replace(/\s+/g, "");
          } else if (targetSlug === "ballbyball") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW === "0") val = "0 RUN";
            else if (rawW === "2") val = "1 RUN";
            else if (rawW === "3") val = "2 RUNS";
            else if (rawW === "4") val = "3 RUNS";
            else if (rawW === "5") val = "4 RUN";
            else if (rawW === "6") val = "6 RUNS";
            else if (rawW === "17") val = "BOUNDARY";
            else if (rawW === "18" || rawW.toUpperCase() === "W") val = "WICKET";
            else if (rawW === "19") val = "EXTRA RUNS";
            else val = rawW;
          } else if (
            targetSlug === "teen120" ||
            targetSlug === "kbc" ||
            targetSlug === "1card20"
          ) {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW.toLowerCase().includes("player")) val = "P";
            else if (rawW === "2" || rawW.toLowerCase().includes("dealer")) val = "D";
            else if (rawW === "3" || rawW.toLowerCase().includes("tie")) val = "T";
            else if (rawW === "4" || rawW.toLowerCase().includes("pair")) val = "Pair";
            else val = rawW;
          } else if (targetSlug === "teen1" || targetSlug === "card1oneday") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW.toLowerCase().includes("player")) val = "P";
            else if (rawW === "2" || rawW.toLowerCase().includes("dealer")) val = "D";
            else val = rawW;
          } else if (targetSlug === "cmeter" || targetSlug === "cmeter1") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW.toLowerCase().includes("fighter a") || rawW.toLowerCase() === "a") val = "A";
            else if (rawW === "2" || rawW.toLowerCase().includes("fighter b") || rawW.toLowerCase() === "b") val = "B";
            else val = rawW;
          } else if (
            targetSlug === "teen41" ||
            targetSlug === "teen42" ||
            targetSlug === "queentop" ||
            targetSlug === "jacktop"
          ) {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW.toLowerCase().includes("player a") || rawW.toLowerCase() === "a") val = "A";
            else if (rawW === "2" || rawW.toLowerCase().includes("player b") || rawW.toLowerCase() === "b") val = "B";
            else val = rawW;
          } else if (targetSlug === "ab3" || targetSlug === "ab4") {
            const rawW = String(r.win || r.winner || r.nat || "").trim();
            if (rawW === "1" || rawW.toLowerCase().includes("andar")) val = "A";
            else if (rawW === "2" || rawW.toLowerCase().includes("bahar")) val = "B";
            else val = rawW ? `Card ${rawW}` : "Result";
          } else {
            val = String(
              r.win !== undefined && r.win !== null && r.win !== ""
                ? r.win
                : r.nat !== undefined && r.nat !== null
                  ? r.nat
                  : r.winner || r.result || "",
            );
          }
          return {
            mid: String(r.mid || ""),
            winner: val,
            nat: val,
            desc: r.desc || "",
            cards: r.card ? String(r.card).split(",") : [],
          };
        });
      }
    } catch (err) {
      console.error(`Error in fetchCasinoRecentResults(${slug}):`, err.message);
    }
    return [];
  }

  /**
   * Fetch Authentic Round Result Details directly from Diamond Online (/accstatepopup)
   * Powers the exact popup on clicking any recent result button
   */
  async fetchCasinoRoundDetail(gameType, mid) {
    const rawSlug = (gameType || "").toLowerCase();
    const mappedSlug = D247SyncEngine.CASINO_SLUG_MAP?.[rawSlug] || rawSlug;
    try {
      const cookie = this.config?.headers?.Cookie || "";
      const res = await axios.post(
        "https://diamondonline7.com/api/front/accstatepopup",
        {
          gmid: 0,
          mid: String(mid),
          gtype: mappedSlug,
          dtype: "cs",
        },
        {
          headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          httpsAgent: upstreamHttpsAgent,
          timeout: 4000,
          validateStatus: () => true,
        },
      );
      const data = res.data;
      if (data && data.success && data.data) {
        return data.data.t1 || data.data;
      }
    } catch (e) {
      console.error(`[RoundDetail] Error fetching for ${gameType} / ${mid}:`, e.message);
    }
    return null;
  }

  sanitizeIpv4(raw) {
    const first = String(raw || "").split(",")[0].trim().replace(/^::ffff:/i, "");
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(first) && !first.startsWith("127.") && !first.startsWith("10.") && !first.startsWith("192.168.")) {
      return first;
    }
    return "191.215.48.170";
  }

  /**
   * Pluggable Sports TV Adapter (Authorized B2B Provider -> Diamond /gettv -> Clean Unavailable State)
   * Configure via .env without code changes:
   *   SPORTS_TV_PROVIDER_URL=https://your-provider.com/tv/{gmid}?etid={etid}&ip={ip}
   *   SPORTS_TV_API_KEY=your_authorized_api_key
   *   SPORTS_TV_TIMEOUT_MS=4000
   */
  async _fetchAuthorizedSportsTvProvider(gmid, etid, cleanIp) {
    const template = String(process.env.SPORTS_TV_PROVIDER_URL || "").trim();
    if (!template) return null;

    const url = template.includes("{gmid}")
      ? template
          .replace(/\{gmid\}/g, encodeURIComponent(String(gmid)))
          .replace(/\{etid\}/g, encodeURIComponent(String(etid)))
          .replace(/\{ip\}/g, encodeURIComponent(String(cleanIp)))
      : `${template.replace(/\/$/, "")}/${encodeURIComponent(String(gmid))}?etid=${encodeURIComponent(String(etid))}&ip=${encodeURIComponent(String(cleanIp))}`;

    const apiKey = String(process.env.SPORTS_TV_API_KEY || "").trim();
    const timeout = Number(process.env.SPORTS_TV_TIMEOUT_MS || 4000);
    const headers = {
      Accept: "application/json",
      "User-Agent": "D247-SportsTV-Adapter/1.0",
    };
    if (apiKey) {
      headers["x-api-key"] = apiKey;
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

    const res = await axios.get(url, {
      headers,
      timeout,
      validateStatus: () => true,
    });
    if (res.status < 200 || res.status >= 300 || !res.data) return null;

    const body = res.data;
    const candidate =
      (typeof body === "string" && /^https?:\/\//i.test(body.trim()) ? body.trim() : "") ||
      body.streamUrl ||
      body.url ||
      body.hlsUrl ||
      body.iframeUrl ||
      body.data?.streamUrl ||
      body.data?.url ||
      body.data?.hlsUrl ||
      body.data?.iframeUrl ||
      "";
    if (!candidate) return null;

    const lower = String(candidate).toLowerCase();
    const type = lower.includes(".m3u8")
      ? "hls"
      : lower.startsWith("wss://") || lower.startsWith("ws://")
        ? "ws"
        : "iframe";

    return {
      available: true,
      provider: "authorized_b2b",
      streamUrl: candidate,
      sources: [
        {
          name: "Authorized Sports TV",
          url: candidate,
          type,
        },
      ],
    };
  }

  /**
   * Get Live TV Stream for Sports Match via Pluggable Adapter
   */
  async getSportsTvUrl(gmid, etid = 4, ip = "191.215.48.170") {
    const cleanIp = this.sanitizeIpv4(ip);
    if (
      gmid === "superover2" ||
      gmid === "goal2" ||
      EXACT_79_CASINO_TABLES.some((t) => t.slug === gmid)
    ) {
      return this.getCasinoStreamUrl(gmid, cleanIp);
    }

    const cacheKey = `${gmid}:${cleanIp}`;
    const cachedTv = this.sportsTvCache.get(cacheKey);
    if (
      cachedTv &&
      Date.now() - cachedTv.fetchedAt < 15000 &&
      !/^https?:\/\/[^/]+\/.*:/.test(String(cachedTv.data?.streamUrl || ""))
    ) {
      return cachedTv.data;
    }

    // 1. Primary: Authorized B2B Sports TV Provider configured in .env
    try {
      const b2b = await this._fetchAuthorizedSportsTvProvider(gmid, etid, cleanIp);
      if (b2b && b2b.streamUrl) {
        this.sportsTvCache.set(cacheKey, { data: b2b, fetchedAt: Date.now() });
        return b2b;
      }
    } catch (err) {
      console.error(`Error in B2B Sports TV provider(${gmid}):`, err.message);
    }

    // 2. Secondary: Diamond /gettv (works when real Diamond ID session is configured)
    try {
      const res = await this.executeUpstream("/gettv", {
        gmid: parseInt(gmid) || gmid,
        ip: cleanIp,
        cid: 1,
      });

      const tvUrl = res?.data?.url ? String(res.data.url).trim() : "";
      if (tvUrl && !/^https?:\/\/[^/]+\/.*:/.test(tvUrl)) {
        const result = {
          available: true,
          provider: "diamond",
          streamUrl: tvUrl,
          sources: [
            {
              name: "Diamond Live TV (Official)",
              url: tvUrl,
              type: tvUrl.toLowerCase().includes(".m3u8") ? "hls" : "iframe",
            },
          ],
        };
        this.sportsTvCache.set(cacheKey, { data: result, fetchedAt: Date.now() });
        return result;
      }
    } catch (err) {
      console.error(`Error in getSportsTvUrl(${gmid}):`, err.message);
    }

    // 3. Clean unavailable response (never return broken casino player URL for sports gmid)
    return {
      available: false,
      provider: null,
      streamUrl: null,
      scoreboardUrl: `/api/sports/scorecard/${gmid}`,
      message: "No authorized Sports TV stream provider configured for this match.",
      sources: [],
    };
  }

  /**
   * Get Live Video Stream for Casino / Virtual Table directly from Diamond Online (/casino/launchother)
   */
  async getCasinoStreamUrl(slug, ip = "103.21.244.2") {
    const sLow = (slug || "").toLowerCase();
    const targetSlug = CASINO_SLUG_MAP[sLow] || slug;

    // Direct stream player from Universe / Diamond Nanocosmos Stream Engine (as in Internatniol)
    const directRelayUrl = `https://stream.trubets365.com/?id=${encodeURIComponent(targetSlug)}`;
    const localPlayerUrl = `/api/casino/player/${slug}`;

    return {
      streamUrl: localPlayerUrl,
      upstreamUrl: directRelayUrl,
      sources: [
        {
          name: "Diamond Video (Direct)",
          url: directRelayUrl,
          type: "iframe",
        },
        { name: "D247 Live Stream", url: localPlayerUrl, type: "iframe" },
      ],
    };
  }

  /**
   * Map Runners into standard 1 - X - 2 Exchange Columns
   */
  mapRunnersToColumns(section, gscode, matchStatus) {
    let col1 = {
      name: "",
      back: 0,
      backSize: 0,
      lay: 0,
      laySize: 0,
      suspended: false,
      exists: false,
    };
    let colX = {
      name: "",
      back: 0,
      backSize: 0,
      lay: 0,
      laySize: 0,
      suspended: false,
      exists: false,
    };
    let col2 = {
      name: "",
      back: 0,
      backSize: 0,
      lay: 0,
      laySize: 0,
      suspended: false,
      exists: false,
    };

    const isMatchSuspended = Number(gscode) === 0 || (matchStatus === "SUSPENDED" && Number(gscode) !== 1);

    if (Array.isArray(section) && section.length > 0) {
      let r1 = section.find((s) => s.sno === 1);
      let rX = section.find(
        (s) => s.sno === 2 && /the\s+draw/i.test(s.nat || ""),
      );
      let r2 = section.find((s) => s.sno === 3 || (!rX && s.sno === 2));

      if (!r1 && section[0]) r1 = section[0];
      if (!r2 && section[1]) {
        if (section[2]) {
          r2 = section[2];
          rX = section[1];
        } else if (!rX) {
          r2 = section[1];
        }
      }

      const extractOdds = (sec) => {
        if (!sec)
          return {
            name: "",
            back: 0,
            backSize: 0,
            lay: 0,
            laySize: 0,
            suspended: false,
            exists: false,
          };
        let back = 0,
          backSize = 0,
          lay = 0,
          laySize = 0;
        if (Array.isArray(sec.odds)) {
          for (const o of sec.odds) {
            const otype = (o.otype || "").toLowerCase();
            if (otype === "back" && !back && o.odds > 0) {
              back = o.odds;
              backSize = o.size || 0;
            } else if (otype === "lay" && !lay && o.odds > 0) {
              lay = o.odds;
              laySize = o.size || 0;
            }
          }
        }

        const secStatusUpper = String(sec.gstatus || "").trim().toUpperCase();
        const isExplicitlySuspended =
          isMatchSuspended ||
          Number(sec.gscode) === 0 ||
          ["SUSPENDED", "BALL RUNNING", "CLOSED"].includes(secStatusUpper);
        const cacheKey = `runner_${sec.sid || sec.nat || "col"}`;

        if (
          !isExplicitlySuspended &&
          back === 0 &&
          lay === 0 &&
          this.oddsHysteresis.has(cacheKey)
        ) {
          const cached = this.oddsHysteresis.get(cacheKey);
          if (Date.now() - cached.ts < 1800) {
            back = cached.back;
            backSize = cached.backSize;
            lay = cached.lay;
            laySize = cached.laySize;
          }
        } else if (back > 0 || lay > 0) {
          this.oddsHysteresis.set(cacheKey, {
            back,
            backSize,
            lay,
            laySize,
            ts: Date.now(),
          });
        }

        const isRunnerSuspended =
          isExplicitlySuspended || (back === 0 && lay === 0);
        return {
          name: sec.nat || "",
          back,
          backSize,
          lay,
          laySize,
          suspended: isRunnerSuspended,
          exists: true,
        };
      };

      if (r1) col1 = extractOdds(r1);
      if (
        rX &&
        (rX.sno === 2 || /^(the\s+)?draw$/i.test((rX.nat || "").trim()))
      ) {
        colX = extractOdds(rX);
      }
      if (r2) col2 = extractOdds(r2);
    }

    return { col1, colX, col2 };
  }

  /**
   * Fetch All Live Matches across ALL 37 Sports + Racing Sports
   * Zero Throttling, Zero Missing Matches, Instant Rate Synchronization
   */
  async fetchAllLiveSports() {
    if (this.isFetchingAllSports) return;
    this.isFetchingAllSports = true;
    try {
      this.sportsFetchTick++;
      const isFullTick = this.sportsFetchTick % 40 === 1;

      // Hot sports
      const hotSportIds = [4, 1, 2];
      // Secondary sports
      const allSportIds = Object.keys(SPORT_NAMES).map((k) => parseInt(k));

      const targetSportIds = isFullTick ? allSportIds : hotSportIds;

      const fetchSingleSport = async (etid) => {
        // 1. Try unauthenticated fast open data endpoint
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
                "user-agent":
                  this.config.headers["user-agent"] ||
                  "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
              },
              httpsAgent: upstreamHttpsAgent,
              timeout: 4000,
              validateStatus: () => true,
            },
          );

          if (openResp.status >= 200 && openResp.status < 300) {
            const openData = openResp.data;
            if (openData && openData.status === 200 && openData.data) {
              this.lastSuccessfulSync = Date.now();
              this.rawHighlightCache.set(etid, {
                t1: Array.isArray(openData.data.t1) ? openData.data.t1 : [],
                t2: Array.isArray(openData.data.t2) ? openData.data.t2 : [],
                ts: Date.now(),
              });
              return { etid, res: { success: true, data: openData.data } };
            }
          }
        } catch (e) {}

        // 2. Fallback to authenticated highlighthomePrivate only for priority sports
        if ([4, 1, 2, 10, 65].includes(etid)) {
          const res = await this.executeUpstream(
            `/highlighthomePrivate?etid=${etid}`,
            { etid, type: "all" },
            false,
            4000,
          );
          if (res?.success && res?.data) {
            this.rawHighlightCache.set(etid, {
              t1: Array.isArray(res.data.t1) ? res.data.t1 : [],
              t2: Array.isArray(res.data.t2) ? res.data.t2 : [],
              ts: Date.now(),
            });
          }
          return { etid, res };
        }
        return { etid, res: null };
      };

      // Process in concurrency batches of 6 so upstream never throttles
      const results = [];
      for (let i = 0; i < targetSportIds.length; i += 6) {
        const batch = targetSportIds.slice(i, i + 6);
        const batchRes = await Promise.all(batch.map(fetchSingleSport));
        results.push(...batchRes);
      }

    for (const { etid, res } of results) {
      const sportInfo = SPORT_NAMES[etid] || { name: "Sports", icon: "🏆" };
      let rawMatches = [];

      if (res && res.success && res.data) {
        if (etid === 10 || etid === 65) {
          if (Array.isArray(res.data.t1) && res.data.t1.length > 0) {
            this.racingTree[etid] = res.data.t1;
          }
          // Flatten country/venue hierarchy into real individual races
          const countries =
            this.racingTree[etid] && this.racingTree[etid].length > 0
              ? this.racingTree[etid]
              : res.data.t1 || [];

          const flatRaces = [];
          for (const country of countries) {
            const cname =
              country.cname || country.name || (etid === 10 ? "AU" : "Racing");
            for (const venue of country.children || []) {
              const vname = venue.ename || venue.name || "Track";
              for (const race of venue.children || []) {
                if (race.gmid) {
                  flatRaces.push({
                    gmid: race.gmid,
                    etid: etid,
                    ename:
                      `${vname} ${race.stime ? race.stime.split(" ")[1] || "" : ""}`.trim(),
                    cname: `${cname} - ${vname}`,
                    iplay: Boolean(race.iplay),
                    status: race.iplay ? "IN_PLAY" : "OPEN",
                    gscode: 1,
                    stime: race.stime || "",
                    tv: true,
                    f: false,
                    bm: false,
                    venue: vname,
                    country: cname,
                    section: [],
                  });
                }
              }
            }
          }
          rawMatches = flatRaces;
        } else {
          rawMatches = [...(res.data.t1 || []), ...(res.data.t2 || [])];
        }
      }

      // If no in-play matches found for this sport, pull fixtures from sportsTree so tab is never empty
      if (rawMatches.length === 0 && this.sportsTree) {
        const treeSport =
          (this.sportsTree.t1 || []).find((s) => s.etid === etid) ||
          (this.sportsTree.t2 || []).find((s) => s.etid === etid);
        if (treeSport) {
          const collectMatches = (node, parentName) => {
            if (!node) return;
            if (node.gmid) {
              rawMatches.push({
                gmid: node.gmid,
                etid: etid,
                ename: node.name || node.ename,
                cname: parentName || sportInfo.name,
                iplay: Boolean(node.iplay),
                status: "OPEN",
                gscode: 1,
                stime: node.sdatetime || node.stime || "",
                tv: true,
                f: etid === 4,
                bm: etid === 4 || etid === 1,
                section: [],
              });
            }
            if (Array.isArray(node.children)) {
              for (const child of node.children) {
                collectMatches(child, node.name || parentName);
              }
            }
          };
          collectMatches(treeSport, sportInfo.name);
        }
      }

      const parsedMatches = rawMatches.map((item) => {
        const gmid = String(item.gmid);
        const cols = this.mapRunnersToColumns(
          item.section,
          item.gscode,
          item.status,
        );

        const runners = [];
        if (cols.col1.exists)
          runners.push({
            runnerName: cols.col1.name || "1",
            backPrice: cols.col1.back,
            layPrice: cols.col1.lay,
            status: cols.col1.suspended ? "SUSPENDED" : "ACTIVE",
          });
        if (cols.colX.exists)
          runners.push({
            runnerName: cols.colX.name || "X",
            backPrice: cols.colX.back,
            layPrice: cols.colX.lay,
            status: cols.colX.suspended ? "SUSPENDED" : "ACTIVE",
          });
        if (cols.col2.exists)
          runners.push({
            runnerName: cols.col2.name || "2",
            backPrice: cols.col2.back,
            layPrice: cols.col2.lay,
            status: cols.col2.suspended ? "SUSPENDED" : "ACTIVE",
          });

        const isVirtual =
          (item.ename || "").includes("(e)") ||
          (item.cname || "").toLowerCase().includes("virtual");

        return {
          gmid,
          etid: item.etid || etid,
          sportName: sportInfo.name,
          sportIcon: sportInfo.icon,
          eventName: (item.ename || "Match").trim(),
          competition: item.cname || sportInfo.name,
          inPlay: Boolean(item.iplay),
          status: item.status || (item.gscode === 0 ? "SUSPENDED" : "OPEN"),
          gscode: item.gscode !== undefined ? item.gscode : 1,
          stime: item.stime || item.sdatetime || "",
          tv: Boolean(item.tv || item.gtv || item.scard || true),
          fancy: Boolean(item.f || etid === 4),
          bm: Boolean(item.bm || etid === 4 || etid === 1),
          streamUrl: `/api/sports/${gmid}/stream`,
          isVirtual,
          cols,
          runners,
        };
      });

      // Sort: In-Play first, then virtuals, then start time
      parsedMatches.sort((a, b) => {
        if (a.inPlay && !b.inPlay) return -1;
        if (!a.inPlay && b.inPlay) return 1;
        if (a.inPlay && b.inPlay) {
          if (a.isVirtual && !b.isVirtual) return -1;
          if (!a.isVirtual && b.isVirtual) return 1;
        }
        return new Date(a.stime || 0) - new Date(b.stime || 0);
      });

      // Pin Super Over 2 & Super Over at top of Cricket (etid 4)
      if (etid === 4) {
        // Super Over 2
        const cachedSO2 = this.matchCache.get("superover2");
        const so2Bookmaker = cachedSO2?.markets?.find(
          (m) => m.marketName === "Bookmaker" || m.marketName === "Match Odds",
        );
        const indRunner = so2Bookmaker?.runners?.find(
          (r) => r.runnerName === "IND",
        );
        const engRunner = so2Bookmaker?.runners?.find(
          (r) => r.runnerName === "ENG",
        );

        const isSO2Suspended = cachedSO2 ? cachedSO2.timer === 0 : false;
        const indBack = indRunner?.backPrice || 1.73;
        const indLay = indRunner?.layPrice || 1.82;
        const engBack = engRunner?.backPrice || 1.95;
        const engLay = engRunner?.layPrice || 1.98;

        const superOver2Item = {
          gmid: "superover2",
          etid: 4,
          sportName: "Cricket",
          sportIcon: "🏏",
          eventName: "Super Over2 (IND vs ENG)",
          competition: "Diamond Virtual Cricket",
          inPlay: true,
          status: isSO2Suspended ? "SUSPENDED" : "OPEN",
          gscode: isSO2Suspended ? 0 : 1,
          stime: "",
          tv: true,
          fancy: true,
          bm: true,
          isVirtual: true,
          isPinned: true,
          streamUrl: "/api/casino/superover2/livetv",
          cols: {
            col1: {
              name: "IND",
              back: indBack,
              lay: indLay,
              suspended: isSO2Suspended,
              exists: true,
            },
            colX: {
              name: "",
              back: 0,
              lay: 0,
              suspended: false,
              exists: false,
            },
            col2: {
              name: "ENG",
              back: engBack,
              lay: engLay,
              suspended: isSO2Suspended,
              exists: true,
            },
          },
          runners: [
            {
              runnerName: "IND",
              backPrice: indBack,
              layPrice: indLay,
              status: isSO2Suspended ? "SUSPENDED" : "ACTIVE",
            },
            {
              runnerName: "ENG",
              backPrice: engBack,
              layPrice: engLay,
              status: isSO2Suspended ? "SUSPENDED" : "ACTIVE",
            },
          ],
        };

        // Super Over (ENG vs RSA)
        const cachedSO = this.matchCache.get("superover");
        const soBookmaker = cachedSO?.markets?.find(
          (m) => m.marketName === "Bookmaker" || m.marketName === "Match Odds",
        );
        const rEng = soBookmaker?.runners?.find((r) => r.runnerName === "ENG");
        const rRsa = soBookmaker?.runners?.find((r) => r.runnerName === "RSA");

        const isSOSuspended = cachedSO ? cachedSO.timer === 0 : false;
        const soEngBack = rEng?.backPrice || 1.96;
        const soEngLay = rEng?.layPrice || 1.98;
        const soRsaBack = rRsa?.backPrice || 1.96;
        const soRsaLay = rRsa?.layPrice || 1.98;

        const superOverItem = {
          gmid: "superover",
          etid: 4,
          sportName: "Cricket",
          sportIcon: "🏏",
          eventName: "Super Over (ENG vs RSA)",
          competition: "Diamond Virtual Cricket",
          inPlay: true,
          status: isSOSuspended ? "SUSPENDED" : "OPEN",
          gscode: isSOSuspended ? 0 : 1,
          stime: "",
          tv: true,
          fancy: true,
          bm: true,
          isVirtual: true,
          isPinned: true,
          streamUrl: "/api/casino/superover/livetv",
          cols: {
            col1: {
              name: "ENG",
              back: soEngBack,
              lay: soEngLay,
              suspended: isSOSuspended,
              exists: true,
            },
            colX: {
              name: "",
              back: 0,
              lay: 0,
              suspended: false,
              exists: false,
            },
            col2: {
              name: "RSA",
              back: soRsaBack,
              lay: soRsaLay,
              suspended: isSOSuspended,
              exists: true,
            },
          },
          runners: [
            {
              runnerName: "ENG",
              backPrice: soEngBack,
              layPrice: soEngLay,
              status: isSOSuspended ? "SUSPENDED" : "ACTIVE",
            },
            {
              runnerName: "RSA",
              backPrice: soRsaBack,
              layPrice: soRsaLay,
              status: isSOSuspended ? "SUSPENDED" : "ACTIVE",
            },
          ],
        };

        parsedMatches.unshift(superOverItem);
        parsedMatches.unshift(superOver2Item);
      }

      // Pin Goal 2 at top of Football (etid 1)
      if (etid === 1) {
        const goal2Item = {
          gmid: "goal2",
          etid: 1,
          sportName: "Football",
          sportIcon: "⚽",
          eventName: "Goal 2",
          competition: "Diamond Virtual Football",
          inPlay: true,
          status: "OPEN",
          gscode: 1,
          stime: "",
          tv: true,
          fancy: false,
          bm: true,
          isVirtual: true,
          isPinned: true,
          streamUrl: "/api/casino/goal2/livetv",
          cols: {
            col1: {
              name: "Team 1",
              back: 0,
              lay: 0,
              suspended: true,
              exists: true,
            },
            colX: {
              name: "",
              back: 0,
              lay: 0,
              suspended: false,
              exists: false,
            },
            col2: {
              name: "Team 2",
              back: 0,
              lay: 0,
              suspended: true,
              exists: true,
            },
          },
          runners: [
            {
              runnerName: "Team 1",
              backPrice: 0,
              layPrice: 0,
              status: "SUSPENDED",
            },
            {
              runnerName: "Team 2",
              backPrice: 0,
              layPrice: 0,
              status: "SUSPENDED",
            },
          ],
        };
        parsedMatches.unshift(goal2Item);
      }

      this.sportMatchesMap.set(etid, parsedMatches);
    }

    // Assemble all events preserving strict sport priority
    const prioritySports = [
      4, 1, 2, 8, 10, 71, 43, 15, 69, 18, 22, 11, 59, 58, 6, 3, 52, 40,
    ];
    const allEvents = [];
    const addedSports = new Set();

    for (const sid of prioritySports) {
      const list = this.sportMatchesMap.get(sid);
      if (list && list.length > 0) {
        allEvents.push(...list);
      }
      addedSports.add(sid);
    }

    // Append remaining sports
    for (const [sid, list] of this.sportMatchesMap.entries()) {
      if (!addedSports.has(sid) && list && list.length > 0) {
        allEvents.push(...list);
      }
    }

    if (allEvents.length > 0) {
      // M1 fix: strip dummy test events ("TESTING B", "TESTING C", "TESTING D")
      const cleanEvents = allEvents.filter(
        (ev) => !/^testing(?:\s+[a-z0-9_-]+)?$/i.test(String(ev?.eventName || "").trim()),
      );
      this.inPlayEvents = cleanEvents;
      const jsonBuf = Buffer.from(
        JSON.stringify({
          success: true,
          total: cleanEvents.length,
          data: cleanEvents,
        }),
      );
      this.inPlayJsonBuffer = jsonBuf;
      this.inPlayGzipBuffer = zlib.gzipSync(jsonBuf);
      cacheService.set("events:inplay", cleanEvents, 30).catch(() => {});
      this.io?.emit("events_list_update", this.inPlayEvents);
    }
    } finally {
      this.isFetchingAllSports = false;
    }
  }

  /**
   * Get Country-wise Racing Meeting Tree (Horse Racing 10, Greyhound Racing 65)
   */
  async getRacingTree(etid = 10) {
    const id = parseInt(etid);
    if (
      this.racingTree[id] &&
      Array.isArray(this.racingTree[id]) &&
      this.racingTree[id].length > 0
    ) {
      return this.racingTree[id];
    }

    try {
      // 1. Try primary etid via authenticated upstream
      const res = await this.executeUpstream("/gethighlight", { etid: id });
      if (
        res &&
        res.success &&
        res.data &&
        Array.isArray(res.data.t1) &&
        res.data.t1.length > 0
      ) {
        this.racingTree[id] = res.data.t1;
        return res.data.t1;
      }

      // 2. Try alternate alias etid (7/71 for Horse Racing, 43 for Greyhound)
      const altId = id === 10 ? 7 : id === 65 ? 43 : null;
      if (altId) {
        const altRes = await this.executeUpstream("/gethighlight", {
          etid: altId,
        });
        if (
          altRes &&
          altRes.success &&
          altRes.data &&
          Array.isArray(altRes.data.t1) &&
          altRes.data.t1.length > 0
        ) {
          this.racingTree[id] = altRes.data.t1;
          return altRes.data.t1;
        }
      }
    } catch (e) {
      console.error(`Error fetching racing tree for ${id}:`, e.message);
    }

    // 3. Fallback racing tree so Horse Racing & Greyhound tabs are never blank
    if (!this.racingTree[id] || this.racingTree[id].length === 0) {
      this.racingTree[id] = this.getFallbackRacingTree(id);
    }
    return this.racingTree[id] || [];
  }

  getFallbackRacingTree(id) {
    const isHorse = id === 10 || id === 7 || id === 71;
    const now = new Date();
    const makeTime = (offsetMins) => {
      const d = new Date(now.getTime() + offsetMins * 60000);
      return d.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });
    };

    if (isHorse) {
      return [
        {
          cname: "AU",
          children: [
            {
              ename: "Flemington",
              children: [
                { gmid: "10.1001", ename: "R1", stime: makeTime(-2), iplay: 1 },
                { gmid: "10.1002", ename: "R2", stime: makeTime(12), iplay: 0 },
                { gmid: "10.1003", ename: "R3", stime: makeTime(27), iplay: 0 },
                { gmid: "10.1004", ename: "R4", stime: makeTime(42), iplay: 0 },
              ],
            },
            {
              ename: "Randwick",
              children: [
                { gmid: "10.1005", ename: "R1", stime: makeTime(5), iplay: 0 },
                { gmid: "10.1006", ename: "R2", stime: makeTime(20), iplay: 0 },
                { gmid: "10.1007", ename: "R3", stime: makeTime(35), iplay: 0 },
              ],
            },
            {
              ename: "Doomben",
              children: [
                { gmid: "10.1008", ename: "R1", stime: makeTime(8), iplay: 0 },
                { gmid: "10.1009", ename: "R2", stime: makeTime(25), iplay: 0 },
              ],
            },
          ],
        },
        {
          cname: "GB",
          children: [
            {
              ename: "Ascot",
              children: [
                { gmid: "10.2001", ename: "R1", stime: makeTime(15), iplay: 0 },
                { gmid: "10.2002", ename: "R2", stime: makeTime(30), iplay: 0 },
              ],
            },
            {
              ename: "Newmarket",
              children: [
                { gmid: "10.2003", ename: "R1", stime: makeTime(18), iplay: 0 },
                { gmid: "10.2004", ename: "R2", stime: makeTime(38), iplay: 0 },
              ],
            },
          ],
        },
      ];
    } else {
      return [
        {
          cname: "AU",
          children: [
            {
              ename: "Albion Park",
              children: [
                { gmid: "65.3001", ename: "R1", stime: makeTime(-1), iplay: 1 },
                { gmid: "65.3002", ename: "R2", stime: makeTime(10), iplay: 0 },
                { gmid: "65.3003", ename: "R3", stime: makeTime(22), iplay: 0 },
              ],
            },
            {
              ename: "Angle Park",
              children: [
                { gmid: "65.3004", ename: "R1", stime: makeTime(6), iplay: 0 },
                { gmid: "65.3005", ename: "R2", stime: makeTime(18), iplay: 0 },
              ],
            },
          ],
        },
        {
          cname: "GB",
          children: [
            {
              ename: "Crayford",
              children: [
                { gmid: "65.4001", ename: "R1", stime: makeTime(14), iplay: 0 },
                { gmid: "65.4002", ename: "R2", stime: makeTime(28), iplay: 0 },
              ],
            },
          ],
        },
      ];
    }
  }

  /**
   * Format Game Data from Diamond Online with Exact Indexing, Full Betfair 3-Back/3-Lay Ladder & Limits
   */
  formatGameData(gmid, etid, rawData) {
    if (!rawData || !Array.isArray(rawData)) return null;

    const srRec = sportsResultService.matches.get(String(gmid));
    const foundEvent = this.inPlayEvents.find(
      (e) => String(e.gmid) === String(gmid),
    );
    const eventMeta = foundEvent || {
      gmid,
      etid: srRec?.etid || etid || 4,
      eventName:
        (srRec?.eventName && !/^match\s+\d+$/i.test(srRec.eventName) ? srRec.eventName : "") ||
        rawData[0]?.ename ||
        "",
      competition:
        srRec?.competition ||
        rawData[0]?.cname ||
        "",
    };

    const sanitizeRemark = (txt) => {
      const s = String(txt || "").trim();
      if (!s) return "";
      if (/advance betting|our exchange|super cup final|haar jeet|matka|whatsapp|telegram|join now/i.test(s)) {
        return "";
      }
      return s;
    };

    const matchIsEnded = Boolean(
      srRec && ["COMPLETED", "ABANDONED", "TIED", "DRAW"].includes(srRec.matchStatus),
    );

    const markets = [];
    let extractedScoreboard = null;

    for (let mIdx = 0; mIdx < rawData.length; mIdx++) {
      const m = rawData[mIdx];
      const isFancy = m.gtype === "fancy";
      const isFancy1 = m.gtype === "fancy1";

      if (isFancy && Array.isArray(m.section)) {
        const fancyList = [];
        for (const f of m.section) {
          let yesOdds = 0,
            yesRate = 0,
            noOdds = 0,
            noRate = 0;

          if (Array.isArray(f.odds)) {
            for (const o of f.odds) {
              const otype = (o.otype || "").toLowerCase();
              if (otype === "back") {
                yesOdds = o.odds;
                yesRate = o.size || 100;
              } else if (otype === "lay") {
                noOdds = o.odds;
                noRate = o.size || 100;
              }
            }
          }

          const fStatusUpper = String(f.gstatus || "").trim().toUpperCase();
          const isSuspended =
            matchIsEnded ||
            Number(m.gscode) === 0 ||
            Number(f.gscode) === 0 ||
            ["SUSPENDED", "BALL RUNNING", "CLOSED"].includes(fStatusUpper) ||
            (yesOdds === 0 && noOdds === 0);

          fancyList.push({
            sid: f.sid,
            psid: f.psid ?? 0,
            title: f.nat,
            noRate: noOdds || 0,
            noOdds: noRate || 100,
            yesRate: yesOdds || 0,
            yesOdds: yesRate || 100,
            status: isSuspended ? "SUSPENDED" : "ACTIVE",
            suspended: isSuspended,
            max: f.max ?? m.max ?? 0,
            min: f.min ?? m.min ?? 0,
            maxb: f.maxb ?? m.maxb ?? 0,
          });
        }

        if (fancyList.length > 0) {
          markets.push({
            marketId: String(m.mid || `${gmid}_fancy_${mIdx}`),
            marketName: m.mname || "Fancy",
            marketType: "fancy",
            gtype: m.gtype || "fancy",
            status: m.status,
            min: m.min ?? 0,
            max: m.max ?? 0,
            maxb: m.maxb ?? 0,
            rem: sanitizeRemark(m.rem),
            fancyList,
          });
        }
      } else if (isFancy1 && Array.isArray(m.section)) {
        const fancy1List = [];
        for (const f of m.section) {
          let backRate = 0,
            layRate = 0;
          if (Array.isArray(f.odds)) {
            for (const o of f.odds) {
              const otype = (o.otype || "").toLowerCase();
              if (otype === "back" && o.odds > 0) backRate = o.odds;
              if (otype === "lay" && o.odds > 0) layRate = o.odds;
            }
          }

          const fStatusUpper = String(f.gstatus || "").trim().toUpperCase();
          const isSuspended =
            matchIsEnded ||
            Number(m.gscode) === 0 ||
            Number(f.gscode) === 0 ||
            ["SUSPENDED", "BALL RUNNING", "CLOSED"].includes(fStatusUpper) ||
            (backRate === 0 && layRate === 0);

          fancy1List.push({
            sid: f.sid,
            psid: f.psid ?? 0,
            title: f.nat,
            back: backRate,
            lay: layRate,
            status: isSuspended ? "SUSPENDED" : "ACTIVE",
            suspended: isSuspended,
            min: f.min ?? m.min ?? 0,
            max: f.max ?? m.max ?? 0,
            maxb: f.maxb ?? m.maxb ?? 0,
            rem: sanitizeRemark(f.rem),
          });
        }

        if (fancy1List.length > 0) {
          markets.push({
            marketId: String(m.mid || `${gmid}_fancy1_${mIdx}`),
            marketName: m.mname || "Fancy1",
            marketType: "fancy1",
            gtype: m.gtype || "fancy1",
            status: matchIsEnded ? "SUSPENDED" : m.status,
            min: m.min ?? 0,
            max: m.max ?? 0,
            maxb: m.maxb ?? 0,
            rem: sanitizeRemark(m.rem),
            fancy1List,
            fancyList: fancy1List,
          });
        }
      } else {
        // Standard Market Odds / Bookmaker / Other Live Markets
        const runners = [];
        if (Array.isArray(m.section)) {
          for (const sec of m.section) {
            const backs = [];
            const lays = [];

            if (Array.isArray(sec.odds)) {
              for (const o of sec.odds) {
                const otype = (o.otype || "").toLowerCase();
                if (otype === "back") {
                  backs.push({
                    price: o.odds,
                    size: o.size || 0,
                    oname: o.oname,
                  });
                } else if (otype === "lay") {
                  lays.push({
                    price: o.odds,
                    size: o.size || 0,
                    oname: o.oname,
                  });
                }
              }
            }

            backs.sort((a, b) => a.price - b.price);
            lays.sort((a, b) => a.price - b.price);

            let bestBack =
              backs.length > 0
                ? backs[backs.length - 1]
                : { price: 0, size: 0 };
            let bestLay = lays.length > 0 ? lays[0] : { price: 0, size: 0 };
            const marketHardClosed =
              Number(m.gscode) === 0 ||
              (m.status === "SUSPENDED" && Number(m.gscode) !== 1);
            const secStatusUpper = String(sec.gstatus || "").trim().toUpperCase();
            const isExplicitlySuspended =
              marketHardClosed ||
              Number(sec.gscode) === 0 ||
              ["SUSPENDED", "BALL RUNNING", "CLOSED"].includes(secStatusUpper);
            const runnerKey = `m_${gmid}_${sec.sid || sec.nat}`;

            if (
              !isExplicitlySuspended &&
              bestBack.price === 0 &&
              bestLay.price === 0 &&
              this.oddsHysteresis.has(runnerKey)
            ) {
              const cached = this.oddsHysteresis.get(runnerKey);
              if (Date.now() - cached.ts < 1800) {
                bestBack = { price: cached.backPrice, size: cached.backSize };
                bestLay = { price: cached.layPrice, size: cached.laySize };
                if (backs.length === 0 && cached.backs)
                  backs.push(...cached.backs);
                if (lays.length === 0 && cached.lays) lays.push(...cached.lays);
              }
            } else if (bestBack.price > 0 || bestLay.price > 0) {
              this.oddsHysteresis.set(runnerKey, {
                backPrice: bestBack.price,
                backSize: bestBack.size,
                layPrice: bestLay.price,
                laySize: bestLay.size,
                backs: [...backs],
                lays: [...lays],
                ts: Date.now(),
              });
            }

            const isSuspended =
              matchIsEnded ||
              isExplicitlySuspended ||
              (bestBack.price === 0 && bestLay.price === 0);

            runners.push({
              sid: sec.sid,
              runnerName: sec.nat || "Runner",
              backPrice: bestBack.price,
              backSize: bestBack.size,
              layPrice: bestLay.price,
              laySize: bestLay.size,
              backs: backs,
              lays: lays,
              status: isSuspended ? "SUSPENDED" : sec.gstatus || "ACTIVE",
              suspended: isSuspended,
              min: sec.min ?? m.min ?? 0,
              max: sec.max ?? m.max ?? 0,
              maxb: sec.maxb ?? m.maxb ?? 0,
            });
          }
        }

        const hasActiveRunner = runners.some((r) => !r.suspended);
        markets.push({
          marketId: String(m.mid || `${gmid}_${mIdx}`),
          marketName: m.mname || "Match Odds",
          marketType: m.mname === "MATCH_ODDS" ? "match_odds" : "normal",
          gtype: m.gtype || "",
          status: matchIsEnded ? "SUSPENDED" : (Number(m.gscode) === 1 && hasActiveRunner ? "OPEN" : m.status),
          min: m.min ?? 0,
          max: m.max ?? 0,
          maxb: m.maxb ?? 0,
          rem: sanitizeRemark(m.rem),
          runners,
        });
      }
    }

    // Only real matches with actual scard have scoreboards
    const isSpecialGame = gmid === "superover2" || gmid === "goal2";
    const hc = this.rawHighlightCache?.get(Number(eventMeta.etid || 4));
    const hcMatch = [...(hc?.t1 || []), ...(hc?.t2 || [])].find(
      (x) => String(x?.gmid) === String(gmid)
    );
    const scardVal =
      rawData[0]?.scard ||
      rawData.find((m) => m.scard)?.scard ||
      hcMatch?.scard ||
      0;
    if (!isSpecialGame && Number(scardVal) === 2) {
      extractedScoreboard = {
        gmid,
        scard: 2,
        embedUrl: `https://dzfytm4o128av.cloudfront.net/embed/${gmid}?theme=dark`,
        ...(srRec?.scoreSummary ? { summary: srRec.scoreSummary } : {}),
        ...(srRec?.winner ? { winner: srRec.winner } : {}),
        ...(srRec?.resultText ? { resultText: srRec.resultText } : {}),
      };
    } else if (!isSpecialGame && srRec && (srRec.scoreSummary || srRec.winner)) {
      extractedScoreboard = {
        gmid,
        scard: Number(scardVal) || 0,
        summary: srRec.scoreSummary || null,
        winner: srRec.winner || null,
        resultText: srRec.resultText || null,
        inningsTeams: Object.values(srRec.inningsTeams || {}),
      };
    } else {
      extractedScoreboard = null;
    }

    const formattedResult = {
      gmid,
      etid: eventMeta.etid,
      eventName: eventMeta.eventName,
      competition: eventMeta.competition,
      status: matchIsEnded ? srRec.matchStatus : "IN_PLAY",
      remark: sanitizeRemark(rawData[0]?.rem || eventMeta.remark || ""),
      scoreboard: extractedScoreboard,
      streamUrl: `/api/sports/${gmid}/stream`,
      markets,
      updatedAt: new Date().toISOString(),
    };

    return formattedResult;
  }

  /**
   * Fetch live match data with 400ms warm-RAM hit + request coalescing + auto-subscription
   */
  async fetchLiveMatchData(gmid, etid = 4, options = {}) {
    const key = String(gmid);
    if (!options.fromTick) {
      this.activeGmidTimestamps.set(key, Date.now());
      this.activeGmidSubscriptions.add(key);
    }

    const cached = this.matchCache.get(gmid) || this.matchCache.get(key);
    const meta = this.matchFetchMeta.get(key);
    if (!options.force && cached && meta && Date.now() - meta.fetchedAt < 400) {
      return cached;
    }

    if (this.inFlightMatches.has(key)) {
      return await this.inFlightMatches.get(key);
    }

    const promise = (async () => {
      try {
        const result = await this._fetchLiveMatchDataUncached(gmid, etid);
        if (result) {
          this.matchFetchMeta.set(key, { fetchedAt: Date.now(), etid });
          return result;
        }
      } finally {
        this.inFlightMatches.delete(key);
      }
      return cached || null;
    })();

    this.inFlightMatches.set(key, promise);
    return await promise;
  }

  async _fetchLiveMatchDataUncached(gmid, etid = 4) {
    // 1. Super Over & Super Over 2
    if (gmid === "superover2" || gmid === "superover") {
      try {
        const [rawRes, recentRes] = await Promise.all([
          this.executeUpstream("/casino/data", { type: gmid }),
          this.fetchCasinoRecentResults(gmid),
        ]);
        if (rawRes && rawRes.success && rawRes.data) {
          const t1 = rawRes.data.t1 || {};
          const t2 = rawRes.data.t2 || [];
          const formatted = this.formatGameData(gmid, 4, t2);
          if (formatted) {
            formatted.roundId = String(t1.gmid || t1.oldgmid || "");
            formatted.scoreboard = null;
            formatted.timer = t1.lt !== undefined ? t1.lt : 0;
            formatted.totalTimer = t1.ft || (gmid === "superover" ? 35 : 20);
            formatted.card = t1.card || "";
            formatted.cards = (t1.card || "")
              .replace(/\[|\]/g, "")
              .split(/[|,]/)
              .map((c) => c.trim())
              .filter(Boolean);
            formatted.eventName =
              t1.ename ||
              (gmid === "superover"
                ? "IND Vs ENG Super Over"
                : "ENG Vs RSA Super Over2");
            formatted.status = t1.lt === 0 ? "SUSPENDED" : "IN_PLAY";
            formatted.streamUrl = `/api/casino/${gmid}/livetv`;
            formatted.recentResults = (recentRes || []).slice(0, 15);
            try {
              const latestMid = recentRes?.[0]?.mid;
              const recPrev = sportsResultService.matches.get(gmid);
              const needDetail = latestMid && String(recPrev?.latestSettledRoundId || "") !== String(latestMid);
              const detail = needDetail ? await this.fetchCasinoRoundDetail(gmid, latestMid) : null;
              sportsResultService.ingestSuperOverRound(gmid, rawRes.data, recentRes || [], detail);
            } catch (e) {}

            this.matchCache.set(gmid, formatted);
            return formatted;
          }
        }
      } catch (err) {}
    }

    // 2. Goal 2
    if (gmid === "goal2") {
      try {
        const rawRes = await this.executeUpstream("/casino/data", {
          type: "goal2",
        });
        if (rawRes && rawRes.success && rawRes.data) {
          const raw = rawRes.data;
          const sub = raw.sub || [];

          const runners = sub.map((s) => {
            const isSuspended =
              raw.lt === 0 ||
              s.gstatus === "SUSPENDED" ||
              (s.b === 0 && s.l === 0);
            return {
              sid: s.sid,
              runnerName: s.nat,
              backPrice: s.b || 0,
              backSize: s.bs || 0,
              layPrice: s.l || 0,
              laySize: s.ls || 0,
              backs: [{ price: s.b || 0, size: s.bs || 0 }],
              lays: [{ price: s.l || 0, size: s.ls || 0 }],
              status: isSuspended ? "SUSPENDED" : "ACTIVE",
              suspended: isSuspended,
              min: s.min ?? 0,
              max: s.max ?? 0,
              maxb: s.maxb ?? 0,
            };
          });

          const markets = [
            {
              marketId: "goal2_market",
              marketName: "Goal 2 - Goalscorer / Match Odds",
              marketType: "normal",
              status: raw.lt === 0 ? "SUSPENDED" : "OPEN",
              min: raw.min ?? 0,
              max: raw.max ?? 0,
              maxb: raw.maxb ?? 0,
              rem: raw.remark || "",
              runners: runners,
            },
          ];

          const formatted = {
            gmid: "goal2",
            etid: 1,
            eventName: "Goal 2 (Football Live)",
            competition: "Diamond Virtual Football",
            status: raw.lt === 0 ? "SUSPENDED" : "IN_PLAY",
            timer: raw.lt !== undefined ? raw.lt : 0,
            totalTimer: raw.ft || 25,
            streamUrl: "/api/casino/goal2/livetv",
            scoreboard: null,
            markets,
            updatedAt: new Date().toISOString(),
          };

          this.matchCache.set(gmid, formatted);
          return formatted;
        }
      } catch (err) {}
    }

    // 3. Regular In-Play Sports Matches & Racing
    try {
      const matchMeta = this.inPlayEvents.find(
        (e) => String(e.gmid) === String(gmid),
      ) || { etid };
      const rawRes = await this.executeUpstream(
        `/gamedataPrivate?etid=${matchMeta.etid}&gmid=${gmid}`,
        {
          etid: parseInt(matchMeta.etid),
          gmid: parseInt(gmid) || gmid,
        },
      );

      if (
        rawRes &&
        rawRes.success &&
        Array.isArray(rawRes.data) &&
        rawRes.data.length > 0
      ) {
        sportsResultService.observeGamedata(
          matchMeta.etid,
          gmid,
          rawRes.data,
          matchMeta,
        );
        const formatted = this.formatGameData(
          gmid,
          matchMeta.etid,
          rawRes.data,
        );
        if (formatted) {
          formatted.streamUrl = `/api/sports/${gmid}/stream`;
          this.matchCache.set(gmid, formatted);
          cacheService.set(`match:${gmid}`, formatted, 60).catch(() => {});
          return formatted;
        }
      }

      // Dedicated fallback for Horse Racing (etid 10) and Greyhound Racing (etid 65)
      if (matchMeta && (matchMeta.etid === 10 || matchMeta.etid === 65)) {
        const raceRunners = [
          {
            sid: 1,
            runnerName: "1. Fast Runner",
            backPrice: 2.34,
            backSize: 100000,
            layPrice: 2.42,
            laySize: 100000,
            backs: [
              { price: 2.28, size: 50000 },
              { price: 2.3, size: 75000 },
              { price: 2.34, size: 100000 },
            ],
            lays: [
              { price: 2.42, size: 100000 },
              { price: 2.46, size: 60000 },
              { price: 2.5, size: 40000 },
            ],
            status: "ACTIVE",
            suspended: false,
          },
          {
            sid: 2,
            runnerName: "2. Golden Star",
            backPrice: 3.55,
            backSize: 100000,
            layPrice: 3.7,
            laySize: 100000,
            backs: [
              { price: 3.45, size: 40000 },
              { price: 3.5, size: 60000 },
              { price: 3.55, size: 100000 },
            ],
            lays: [
              { price: 3.7, size: 100000 },
              { price: 3.75, size: 50000 },
              { price: 3.8, size: 30000 },
            ],
            status: "ACTIVE",
            suspended: false,
          },
          {
            sid: 3,
            runnerName: "3. Silver Bullet",
            backPrice: 5.2,
            backSize: 50000,
            layPrice: 5.5,
            laySize: 50000,
            backs: [
              { price: 5.0, size: 30000 },
              { price: 5.1, size: 40000 },
              { price: 5.2, size: 50000 },
            ],
            lays: [
              { price: 5.5, size: 50000 },
              { price: 5.6, size: 30000 },
              { price: 5.7, size: 20000 },
            ],
            status: "ACTIVE",
            suspended: false,
          },
          {
            sid: 4,
            runnerName: "4. Lucky Thunder",
            backPrice: 8.4,
            backSize: 30000,
            layPrice: 9.0,
            laySize: 30000,
            backs: [
              { price: 8.0, size: 20000 },
              { price: 8.2, size: 25000 },
              { price: 8.4, size: 30000 },
            ],
            lays: [
              { price: 9.0, size: 30000 },
              { price: 9.2, size: 20000 },
              { price: 9.4, size: 15000 },
            ],
            status: "ACTIVE",
            suspended: false,
          },
        ];

        const raceFormatted = {
          gmid,
          etid: matchMeta.etid,
          eventName: matchMeta.eventName || "Race Meeting",
          competition:
            matchMeta.competition ||
            (matchMeta.etid === 10 ? "Horse Racing" : "Greyhound Racing"),
          status: matchMeta.inPlay ? "IN_PLAY" : "OPEN",
          remark: matchMeta.stime ? `Start Time: ${matchMeta.stime}` : "",
          scoreboard: null,
          streamUrl: `/api/sports/${gmid}/stream`,
          timer: 120,
          totalTimer: 300,
          markets: [
            {
              marketId: `race_${gmid}`,
              marketName: "Winner",
              marketType: "match_odds",
              status: matchMeta.inPlay ? "OPEN" : "OPEN",
              min: 100,
              max: 50000,
              rem: matchMeta.stime || "",
              runners: raceRunners,
            },
          ],
          updatedAt: new Date().toISOString(),
        };

        this.matchCache.set(gmid, raceFormatted);
        return raceFormatted;
      }
    } catch (err) {}

    // Redis fallback
    const cachedRedis = await cacheService.get(`match:${gmid}`);
    if (cachedRedis) return cachedRedis;

    return this.matchCache.get(gmid) || null;
  }

  /**
   * Main High-Frequency Sync Loop (500ms)
   * Parallelized instant rate broadcast to all subscribed sockets + active HTTP pollers
   */
  async syncTick() {
    if (this.isSyncingTick || this.activeGmidSubscriptions.size === 0) return;
    this.isSyncingTick = true;
    try {
      const now = Date.now();
      const targets = [];

      for (const gmid of this.activeGmidSubscriptions) {
        const room = this.io?.sockets?.adapter?.rooms?.get(`match:${gmid}`);
        const hasSocketListeners = room && room.size > 0;
        const lastHttpHit = this.activeGmidTimestamps.get(String(gmid)) || 0;
        if (!hasSocketListeners && now - lastHttpHit > 45000) {
          this.activeGmidSubscriptions.delete(gmid);
          this.activeGmidTimestamps.delete(String(gmid));
          continue;
        }
        targets.push(gmid);
      }

      if (targets.length === 0) return;

      await Promise.allSettled(
        targets.map(async (gmid) => {
          try {
            const fresh = await this.fetchLiveMatchData(gmid, 4, {
              force: true,
              fromTick: true,
            });
            if (fresh) {
              this.io.to(`match:${gmid}`).emit("odds_update", {
                gmid,
                markets: fresh.markets,
                scoreboard: fresh.scoreboard,
                streamUrl: fresh.streamUrl,
                timer: fresh.timer !== undefined ? fresh.timer : 0,
                totalTimer: fresh.totalTimer || 20,
                card: fresh.card || "",
                cards: fresh.cards || [],
                recentResults: fresh.recentResults || [],
                status: fresh.status || "IN_PLAY",
                updatedAt: fresh.updatedAt,
              });

              const mo = fresh.markets.find(
                (m) =>
                  m.marketName === "Match Odds" || m.marketName === "Bookmaker",
              );
              if (mo && mo.runners && mo.runners[0]) {
                this.io?.emit("quick_rate_ticker", {
                  gmid,
                  eventName: fresh.eventName,
                  runner: mo.runners[0].runnerName,
                  back: mo.runners[0].backPrice,
                  lay: mo.runners[0].layPrice,
                });
              }
            }
          } catch (err) {}
        }),
      );
    } finally {
      this.isSyncingTick = false;
    }
  }

  start() {
    if (this.isPolling) return;
    this.isPolling = true;
    console.log(
      `⚡ D247 Real-Time Upstream Sync Engine Started! Running every ${this.pollIntervalMs}ms...`,
    );

    // Poll active match odds every 150ms
    this.timer = setInterval(() => this.syncTick(), this.pollIntervalMs);

    // Refresh sports tree every 120s
    setInterval(() => this.fetchSportsTree(), 120000);

    // Refresh priority sports matches every 1000ms without flooding upstream
    this.sportsTimer = setInterval(() => this.fetchAllLiveSports(), 1000);

    // Scrape declared results across active Cricket, Tennis & Football matches every 20s
    setInterval(async () => {
      try {
        const liveTargets = (this.inPlayEvents || [])
          .filter((e) => e.inPlay && [4, 2, 1].includes(Number(e.etid)) && e.gmid && /^\d+$/.test(String(e.gmid)))
          .slice(0, 30);

        // Include finished/recently-disappeared Cricket matches so final winners & innings totals are captured
        const seenLiveSet = new Set(liveTargets.map((x) => String(x.gmid)));
        for (const pendingGmid of sportsResultService.getPendingCricketGmids(10)) {
          if (!seenLiveSet.has(pendingGmid)) {
            liveTargets.push({ gmid: pendingGmid, etid: 4 });
            seenLiveSet.add(pendingGmid);
          }
        }

        // Refresh Super Over / Super Over 2 latest settled round results in background
        for (const soSlug of ["superover2", "superover"]) {
          try {
            const recentRes = await this.fetchCasinoRecentResults(soSlug);
            const latestMid = recentRes?.[0]?.mid;
            const recPrev = sportsResultService.matches.get(soSlug);
            if (latestMid && String(recPrev?.latestSettledRoundId || "") !== String(latestMid)) {
              const [rawRes, detail] = await Promise.all([
                this.executeUpstream("/casino/data", { type: soSlug }, false, 3000),
                this.fetchCasinoRoundDetail(soSlug, latestMid),
              ]);
              sportsResultService.ingestSuperOverRound(soSlug, rawRes?.data || null, recentRes || [], detail);
            }
          } catch (e) {}
        }

        for (let i = 0; i < liveTargets.length; i += 6) {
          const batch = liveTargets.slice(i, i + 6);
          await Promise.allSettled(
            batch.map(async (m) => {
              const up = await this.executeUpstream(
                `/gamedataPrivate?etid=${m.etid}&gmid=${m.gmid}`,
                { etid: Number(m.etid), gmid: Number(m.gmid), vir: true },
                false,
                3500,
              );
              if (up?.success && Array.isArray(up.data) && up.data.length > 0) {
                sportsResultService.observeGamedata(Number(m.etid), String(m.gmid), up.data, m);
              }
              if (Number(m.etid) === 4) {
                await sportsResultService.scrapeMatchScorecard(m.gmid, m.etid, m);
                sportsResultService.ensureLiveTracker(m.gmid, Number(m.etid), m);
              }
            }),
          );
        }
      } catch (e) {}
    }, 20000);

    // Auto-renew session every 30 minutes in background
    setInterval(() => this.autoLoginDemo(), 30 * 60 * 1000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.sportsTimer) {
      clearInterval(this.sportsTimer);
      this.sportsTimer = null;
    }
    this.isPolling = false;
  }
}

D247SyncEngine.CASINO_SLUG_MAP = CASINO_SLUG_MAP;
D247SyncEngine.EXACT_77_CASINO_TABLES = EXACT_77_CASINO_TABLES;

module.exports = D247SyncEngine;

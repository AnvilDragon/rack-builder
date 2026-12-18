"use strict";
// Rack Builder + HRT Log in one server. Zero dependencies: node:http + node:sqlite + node:crypto + node:zlib.
// One login (scrypt, cookie session) protects everything. Layout:
//   /login.html           shared sign-in / first-time setup
//   /rack/                Rack Builder (state in DATA_DIR/state.json, live NAS stats, weekly prices)
//   /hrt/                 HRT Log (SQLite in DATA_DIR/hrt.db)
//   /pet/                 Pet's Routine Tracker (key/value table pet_kv in hrt.db; AI chat via LiteLLM)
//   /api/auth/*           login, logout, setup, status, password
//   /rack/api/*, /hrt/api/*, /pet/api/*   app APIs (all require a session)
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const dns = require("node:dns/promises");
const { DatabaseSync } = require("node:sqlite");

const PORT = +process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SECURE_COOKIE = process.env.COOKIE_SECURE === "1"; // also auto-on behind X-Forwarded-Proto: https
const SESSION_DAYS = 30;
const MAX_BODY = 5 * 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "hrt.db"));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS user(id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, pw TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS session(h TEXT PRIMARY KEY, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS entries(date TEXT PRIMARY KEY, time TEXT, note TEXT,
  len REAL, flac REAL, half REAL, erect REAL, tL REAL, tR REAL, bust REAL, under REAL, weight REAL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS shots(id INTEGER PRIMARY KEY, date TEXT NOT NULL, ml REAL NOT NULL, site TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS labs(id INTEGER PRIMARY KEY, date TEXT NOT NULL, e2 REAL, t REAL, done INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS push_sub(endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS shots_date ON shots(date);
CREATE INDEX IF NOT EXISTS labs_date ON labs(date);
CREATE TABLE IF NOT EXISTS pet_kv(k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
`);

// =====================================================================================
// HRT Log: validation, data access
// =====================================================================================
const FIELDS = ["len", "flac", "half", "erect", "girth", "base", "ring", "tL", "tR", "bust", "under", "weight", "waist", "hips", "sleep"];
// Whole-number daily checks, each [low, high] inclusive. Booleans are stored as 0/1.
const CHECKS = {
  mood: [1, 5], sting: [0, 99], rand: [0, 99], arou: [0, 99], orgasm: [0, 99], symptom: [0, 99],
  libido: [1, 5], energy: [1, 5], dysphoria: [1, 5], skin: [1, 5], hair: [1, 5], sleepq: [1, 5],
  dht: [0, 1], anchor: [0, 1], skincare: [0, 1],
};
const TENDER = ["None", "Left", "Right", "Both"];
const COMFORT = ["Fine", "Uncomfortable", "Painful"];
const ENUMS = { tender: TENDER, comfort: COMFORT };
const COLS = [...FIELDS, ...Object.keys(CHECKS), ...Object.keys(ENUMS)];
// Add any columns an older database is missing.
{ const have = new Set(db.prepare("PRAGMA table_info(entries)").all().map(c => c.name));
  for (const c of COLS) if (!have.has(c)) db.exec(`ALTER TABLE entries ADD COLUMN ${c} ${c in CHECKS ? "INTEGER" : c in ENUMS ? "TEXT" : "REAL"}`); }
const SITES = ["Thigh L", "Thigh R", "Thigh", "Belly", "Glute", "Arm"];
const DRE = /^\d{4}-\d{2}-\d{2}$/, TRE = /^\d{2}:\d{2}$/;
// Date.parse rolls an impossible day/month over into the next one instead of rejecting it
// (2024-02-30 silently becomes 2024-03-01) and still returns a finite timestamp either way, so
// isFinite() alone can't tell a real date from one that just got corrected underneath it - the
// original string (what's actually stored as the key) is what has to come back out unchanged.
const okDate = s => typeof s === "string" && DRE.test(s) && isFinite(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;
const pos = v => { const n = typeof v === "number" ? v : parseFloat(v); return isFinite(n) && n >= 0 && n < 100000 ? n : null; };
function clean(s) {
  s = s && typeof s === "object" ? s : {};
  const tp = Array.isArray(s.targetPeak) && pos(s.targetPeak[0]) != null && pos(s.targetPeak[1]) != null ? [pos(s.targetPeak[0]), pos(s.targetPeak[1])] : [380, 440];
  const o = { start: okDate(s.start) ? s.start : "", conc: pos(s.conc) || 40, shotEvery: pos(s.shotEvery) || 7, targetPeak: tp, targets: {}, entries: [], shots: [], labs: [] };
  // Per-metric target lines on Trends charts, e.g. { whr: 0.8 }. Keys aren't restricted to
  // known metrics, so renaming or dropping a metric just leaves its target unused, not invalid.
  const targetsRaw = s.targets && typeof s.targets === "object" && !Array.isArray(s.targets) ? s.targets : {};
  for (const k of Object.keys(targetsRaw)) { const n = pos(targetsRaw[k]); if (n != null && k.length <= 32) o.targets[k] = n; }
  const seen = new Set();
  for (const e of Array.isArray(s.entries) ? s.entries : []) {
    if (!e || !okDate(e.date) || seen.has(e.date)) continue;
    seen.add(e.date);
    const x = { date: e.date };
    for (const f of FIELDS) { const n = pos(e[f]); if (n != null) x[f] = n; }
    for (const [f, [lo, hi]] of Object.entries(CHECKS)) { const n = pos(e[f]); if (n != null && Number.isInteger(n) && n >= lo && n <= hi) x[f] = n; }
    for (const [f, vals] of Object.entries(ENUMS)) { if (typeof e[f] === "string" && vals.includes(e[f])) x[f] = e[f]; }
    if (typeof e.time === "string" && TRE.test(e.time)) x.time = e.time;
    if (typeof e.note === "string" && e.note) x.note = e.note.slice(0, 2000);
    o.entries.push(x);
  }
  for (const e of Array.isArray(s.shots) ? s.shots : []) if (e && okDate(e.date) && pos(e.ml) != null) o.shots.push({ date: e.date, ml: pos(e.ml), site: SITES.includes(e.site) ? e.site : "Thigh" });
  for (const e of Array.isArray(s.labs) ? s.labs : []) {
    if (!e || !okDate(e.date)) continue;
    const x = { date: e.date };
    if (pos(e.e2) != null) x.e2 = pos(e.e2);
    if (pos(e.t) != null) x.t = pos(e.t);
    x.done = x.e2 != null || x.t != null;
    o.labs.push(x);
  }
  for (const k of ["entries", "shots", "labs"]) o[k].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return o;
}

const getSetting = k => { const r = db.prepare("SELECT v FROM settings WHERE k=?").get(k); return r ? JSON.parse(r.v) : null; };
const setSetting = (k, v) => db.prepare("INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, JSON.stringify(v));
const getRev = () => getSetting("rev") || 0;

function readState() {
  const entries = db.prepare("SELECT * FROM entries ORDER BY date").all().map(r => {
    const x = {}; for (const k in r) if (r[k] != null) x[k] = r[k]; return x;
  });
  const shots = db.prepare("SELECT date,ml,site FROM shots ORDER BY date,id").all();
  const labs = db.prepare("SELECT date,e2,t,done FROM labs ORDER BY date,id").all().map(r => {
    const x = { date: r.date }; if (r.e2 != null) x.e2 = r.e2; if (r.t != null) x.t = r.t; x.done = !!r.done; return x;
  });
  const m = getSetting("meta") || {};
  return clean({ start: m.start, conc: m.conc, shotEvery: m.shotEvery, targetPeak: m.targetPeak, targets: m.targets, entries, shots, labs });
}
function writeState(raw) {
  const s = clean(raw);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM entries; DELETE FROM shots; DELETE FROM labs");
    const ie = db.prepare(`INSERT INTO entries(date,time,note,${COLS.join(",")}) VALUES(?,?,?,${COLS.map(() => "?").join(",")})`);
    for (const e of s.entries) ie.run(e.date, e.time ?? null, e.note ?? null, ...COLS.map(f => e[f] ?? null));
    const is = db.prepare("INSERT INTO shots(date,ml,site) VALUES(?,?,?)");
    for (const x of s.shots) is.run(x.date, x.ml, x.site);
    const il = db.prepare("INSERT INTO labs(date,e2,t,done) VALUES(?,?,?,?)");
    for (const x of s.labs) il.run(x.date, x.e2 ?? null, x.t ?? null, x.done ? 1 : 0);
    setSetting("meta", { start: s.start, conc: s.conc, shotEvery: s.shotEvery, targetPeak: s.targetPeak, targets: s.targets });
    const rev = getRev() + 1; setSetting("rev", rev);
    db.exec("COMMIT");
    return rev;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

// =====================================================================================
// Rack Builder: documents in state.json (kept compatible with the old Python server)
// =====================================================================================
const RB_STATE = path.join(DATA_DIR, "state.json");
const RB_PATH_RE = /^[A-Za-z0-9_\-.]{1,64}\/[A-Za-z0-9_\-.:@+~]{1,200}$/;
const KEY_RE = /^[A-Za-z0-9_\-.]{1,64}$/;
let RB = { ver: 0, docs: {}, docVers: {} };
try {
  const d = JSON.parse(fs.readFileSync(RB_STATE, "utf8"));
  if (d && typeof d.docs === "object" && d.docs && !Array.isArray(d.docs)) RB = d;
} catch {}
if (!RB.docVers || typeof RB.docVers !== "object" || Array.isArray(RB.docVers)) RB.docVers = {}; // older state.json files predate per-doc versions
function saveRb() {
  const tmp = RB_STATE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(RB));
  fs.renameSync(tmp, RB_STATE);
}

// ---------- live NAS stats ----------
const DOCKER = process.env.DOCKER_HOST_PROXY || ""; // e.g. socket-proxy:2375
const INTERVAL = Math.max(1, parseInt(process.env.LIVE_INTERVAL || "1", 10) || 1);
const HIST_LEN = 120; // samples kept per app (2 minutes at 1 s)
const LIVE = { ts: 0, docker: false, host: {}, containers: [], apps: [], interval: INTERVAL };
let prevCpu = null;
const prevCtr = new Map(), prevIo = new Map(), inspected = new Map(), HIST = new Map();

function hostStats() {
  const out = {};
  try {
    const p = fs.readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
    const idle = p[3] + (p.length > 4 ? p[4] : 0), total = p.reduce((a, b) => a + b, 0);
    if (prevCpu) {
      const dt = total - prevCpu[1], di = idle - prevCpu[0];
      out.cpu = dt > 0 ? Math.round(1000 * (dt - di) / dt) / 10 : 0;
    }
    prevCpu = [idle, total];
  } catch {}
  try {
    const m = {};
    for (const line of fs.readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const i = line.indexOf(":"); if (i < 0) continue;
      m[line.slice(0, i)] = parseInt(line.slice(i + 1).trim().split(/\s+/)[0], 10) * 1024;
    }
    let arc = null;
    try {
      for (const line of fs.readFileSync("/proc/spl/kstat/zfs/arcstats", "utf8").split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 3 && parts[0] === "size") arc = parseInt(parts[2], 10);
      }
    } catch {}
    out.memTotal = m.MemTotal;
    let used = (m.MemTotal || 0) - (m.MemAvailable || 0);
    if (arc != null) { out.arc = arc; if (used > arc) used = Math.max(0, used - arc); } // ZFS cache counts as used by Linux; show apps+system separately
    out.memUsed = used;
  } catch {}
  return out;
}

function dockerGet(p) {
  const [host, port] = DOCKER.split(":");
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port: +port || 2375, path: p, method: "GET", timeout: 10000 }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error("docker api " + res.statusCode));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("docker timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function oneContainer(ct) {
  const cid = ct.Id;
  let st;
  try { st = await dockerGet(`/containers/${cid}/stats?stream=false&one-shot=true`); } catch { return null; }
  if (!inspected.has(cid)) {
    try { const hc = (await dockerGet(`/containers/${cid}/json`)).HostConfig || {}; inspected.set(cid, (hc.NanoCpus || 0) / 1e9); }
    catch { inspected.set(cid, 0); }
  }
  const ms = st.memory_stats || {};
  const mem = (ms.usage || 0) - ((ms.stats || {}).inactive_file || 0);
  const cs = st.cpu_stats || {};
  const cpuT = (cs.cpu_usage || {}).total_usage || 0, sysT = cs.system_cpu_usage || 0, ncpu = cs.online_cpus || 1;
  let cpu = 0;
  const prev = prevCtr.get(cid);
  if (prev && sysT > prev[1]) cpu = Math.round(10000 * (cpuT - prev[0]) / (sysT - prev[1]) * ncpu) / 100;
  prevCtr.set(cid, [cpuT, sysT]);
  let rx = 0, tx = 0, rd = 0, wr = 0;
  for (const n of Object.values(st.networks || {})) { rx += (n || {}).rx_bytes || 0; tx += (n || {}).tx_bytes || 0; }
  for (const e of (st.blkio_stats || {}).io_service_bytes_recursive || []) {
    const op = String(e.op || "").toLowerCase();
    if (op === "read") rd += e.value || 0; else if (op === "write") wr += e.value || 0;
  }
  const now = Date.now() / 1000;
  let rates = [0, 0, 0, 0];
  const pv = prevIo.get(cid);
  if (pv && now > pv[0]) { const dt = now - pv[0]; rates = [rx, tx, rd, wr].map((v, i) => Math.max(0, (v - pv[i + 1]) / dt)); }
  prevIo.set(cid, [now, rx, tx, rd, wr]);
  const labels = ct.Labels || {};
  const ports = new Set(); let ip = "";
  for (const pt of ct.Ports || []) if (pt.PublicPort) { ports.add(String(pt.PublicPort)); if (pt.IP && pt.IP !== "0.0.0.0" && pt.IP !== "::") ip = pt.IP; }
  return { id: cid.slice(0, 12), name: ((ct.Names || ["?"])[0] || "?").replace(/^\//, ""), project: labels["com.docker.compose.project"] || "",
    cpu: Math.max(cpu, 0), mem: Math.max(mem, 0), limit: ms.limit || 0, cpus: inspected.get(cid) || 0, rx: rates[0], tx: rates[1], rd: rates[2], wr: rates[3],
    state: ct.State || "", health: ct.Status || "", ports: [...ports].sort((a, b) => a - b), ip };
}

async function containerStats() {
  const cts = await dockerGet("/containers/json");
  const live = new Set(cts.map(c => c.Id));
  for (const m of [inspected, prevCtr, prevIo]) for (const k of [...m.keys()]) if (!live.has(k)) m.delete(k);
  const out = [];
  for (let i = 0; i < cts.length; i += 8) out.push(...(await Promise.all(cts.slice(i, i + 8).map(oneContainer))).filter(Boolean));
  return out;
}

async function collect() {
  const h = hostStats();
  let ctrs = [], ok = false;
  if (DOCKER) { try { ctrs = await containerStats(); ok = true; } catch { ok = false; } }
  const apps = new Map();
  for (const c of ctrs) {
    const key = c.project || c.name;
    let a = apps.get(key);
    if (!a) apps.set(key, a = { project: key, cpu: 0, mem: 0, limit: 0, cpus: 0, rx: 0, tx: 0, rd: 0, wr: 0, n: 0, health: "" });
    for (const f of ["cpu", "mem", "limit", "cpus", "rx", "tx", "rd", "wr"]) a[f] += c[f] || 0;
    a.n++;
    if ((c.health || "").includes("unhealthy") || !a.health) a.health = c.health || "";
  }
  const ts = Math.floor(Date.now() / 1000);
  for (const [key, a] of apps) {
    let hq = HIST.get(key); if (!hq) HIST.set(key, hq = []);
    hq.push([ts, Math.round(a.cpu * 100) / 100, a.mem, Math.round(a.rx), Math.round(a.tx), Math.round(a.rd), Math.round(a.wr)]);
    if (hq.length > HIST_LEN) hq.shift();
    // Not attached to `a` here on purpose: every poll used to resend the FULL up-to-120-sample
    // history for every app, every second — a per-poll payload that grew without bound as apps
    // ran longer, dwarfing everything else /rack/api/live sends. The client keeps its own
    // rolling buffer and appends just the one new point each poll; /rack/api/live/history below
    // is the one-shot catch-up fetch for a client that doesn't have a buffer yet.
  }
  // Only prune history for apps confirmed gone — `apps` comes from a failed containerStats()
  // call too (it's just left empty), and pruning unconditionally against that would wipe every
  // app's 2-minute history on any single transient Docker API hiccup, not just the ones that
  // actually stopped.
  if (ok) for (const key of [...HIST.keys()]) if (!apps.has(key)) HIST.delete(key);
  Object.assign(LIVE, { ts, docker: ok, host: h, containers: ctrs, apps: [...apps.values()], interval: INTERVAL });
}
(async function loop() {
  for (;;) {
    const t0 = Date.now();
    try { await collect(); } catch {}
    await new Promise(r => setTimeout(r, Math.max(50, INTERVAL * 1000 - (Date.now() - t0))));
  }
})();

// ---------- weekly prices from the GitHub repo ----------
const PRICES_REPO = process.env.PRICES_REPO || "AnvilDragon/rack-builder";
const PRICES_TOKEN = process.env.PRICES_TOKEN || "";
const PRICES_EVERY = Math.max(1, parseInt(process.env.PRICES_EVERY_HOURS || "6", 10) || 6) * 3600e3;
const PRICES = { last: 0, ok: false, count: 0 };

async function fetchPrices() {
  const r = await fetch(`https://api.github.com/repos/${PRICES_REPO}/contents/prices.json`, {
    headers: { Accept: "application/vnd.github.raw+json", Authorization: "Bearer " + PRICES_TOKEN, "User-Agent": "rack-builder", "X-GitHub-Api-Version": "2022-11-28" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error("github " + r.status);
  const data = await r.json();
  // A malformed/reformatted prices.json could parse as an array or anything else non-object -
  // Object.entries() on an array yields numeric-string keys ("0","1",...) that KEY_RE happily
  // accepts, which would silently create bogus prices/0, prices/1 ... docs instead of failing
  // loudly the way any other malformed response here does.
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("github: not an object");
  let changed = 0;
  for (const [k, v] of Object.entries(data)) {
    if (KEY_RE.test(k) && v && typeof v === "object" && !Array.isArray(v) && typeof v.price === "number") {
      const key = "prices/" + k;
      // Bump docVers alongside docs here too — this is the only other writer of RB.docs besides
      // the /rack/api/doc/ PUT handler, and the version-conflict check that handler enforces
      // relies on docVers tracking every write to docs, not just ones that went through it.
      if (JSON.stringify(RB.docs[key]) !== JSON.stringify(v)) { RB.docs[key] = v; RB.docVers[key] = (RB.docVers[key] || 0) + 1; changed++; }
    }
  }
  if (changed) { RB.ver = (RB.ver || 0) + 1; saveRb(); }
  Object.assign(PRICES, { last: Math.floor(Date.now() / 1000), ok: true, count: Object.keys(data).length });
}
(async function priceLoop() {
  for (;;) {
    if (PRICES_TOKEN && !PRICES_TOKEN.startsWith("paste-")) {
      try { await fetchPrices(); } catch { Object.assign(PRICES, { last: Math.floor(Date.now() / 1000), ok: false }); }
    }
    await new Promise(r => setTimeout(r, PRICES_EVERY));
  }
})();

// =====================================================================================
// Auth (shared by both apps)
// =====================================================================================
const hasUser = () => !!db.prepare("SELECT 1 FROM user WHERE id=1").get();
// First-time setup is protected by a one-time code printed in the container log, so whoever
// reaches the port first on the network cannot claim the login. Set SETUP_CODE to choose your own.
const SETUP_CODE = hasUser() ? "" : (process.env.SETUP_CODE || crypto.randomBytes(6).toString("hex"));
if (SETUP_CODE) console.log(`First-time setup: enter this setup code on the sign-in page: ${SETUP_CODE}`);
const FIRST_USER = (() => { try { return (fs.readFileSync(path.join(DATA_DIR, "first-user.txt"), "utf8") || process.env.FIRST_USER || "").trim().toLowerCase(); } catch { return (process.env.FIRST_USER || "").trim().toLowerCase(); } })();
// Forgot-password uses the same "code goes to the container log" trust model as first-time
// setup: whoever can read the log (the account owner) can reset the password, nobody else.
// One pending reset at a time, in memory only — a restart simply invalidates it.
let RESET = null; // { code, exp }
const sameSecret =(a, b) => { const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
const SCRYPT = { N: 16384, r: 8, p: 1 };
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, SCRYPT);
  return `scrypt$${salt.toString("base64")}$${h.toString("base64")}`;
}
function checkPw(pw, stored) {
  const [, s, h] = stored.split("$");
  const want = Buffer.from(h, "base64");
  const got = crypto.scryptSync(pw, Buffer.from(s, "base64"), want.length, SCRYPT);
  return crypto.timingSafeEqual(got, want);
}
const sha = t => crypto.createHash("sha256").update(t).digest("hex");
const DUMMY_PW = hashPw(crypto.randomBytes(16).toString("hex"));
function newSession() {
  const t = crypto.randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO session(h,exp) VALUES(?,?)").run(sha(t), Date.now() + SESSION_DAYS * 864e5);
  return t;
}
// The cookie keeps the name "hrt" so sessions of an existing HRT Log database stay valid.
const COOKIE = "hrt";
function parseCookies(req) {
  const o = {}; for (const p of (req.headers.cookie || "").split(";")) { const i = p.indexOf("="); if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim(); } return o;
}
function sessionHash(req) {
  const t = parseCookies(req)[COOKIE]; if (!t) return null;
  const h = sha(t), r = db.prepare("SELECT exp FROM session WHERE h=?").get(h);
  return r && r.exp > Date.now() ? h : null;
}
const isHttps = req => SECURE_COOKIE || req.headers["x-forwarded-proto"] === "https";
const cookie = (req, v, maxAge) => `${COOKIE}=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isHttps(req) ? "; Secure" : ""}`;
const authed = req => hasUser() && !!sessionHash(req);

// Brute-force protection: 5 failed attempts from one IP locks that IP out for 15 minutes.
// Per-IP only, never shared across clients — an earlier version also locked out everyone once
// 20 TOTAL failures accumulated from any mix of source addresses, which an attacker with a
// handful of LAN/VPN addresses could trivially trigger to lock out the legitimate owner too.
//
// reserve() is called BEFORE the expensive/async work (reading the body, hashing the password),
// not after it fails — otherwise a burst of concurrent requests all pass the locked() check
// before any of them finishes hashing and gets counted, letting far more than 5 real guesses
// through per burst. Because Node runs each request's synchronous code up to its first `await`
// before starting the next one, reserve() being synchronous and ahead of every `await` here
// means the Nth concurrent request really does see the first N-1 reservations already counted.
const fails = new Map();
// Caddy's https-proxy terminates every HTTPS client's own connection and opens its own to this
// server, so req.socket.remoteAddress alone is Caddy's address for ALL proxied traffic —
// collapsing every real client onto one IP and letting anyone trigger a lockout that hits every
// other HTTPS user too. X-Forwarded-For is only trusted when it arrives with the shared secret
// Caddy injects (see compose.yaml's https-proxy command), which a request hitting the direct
// :30251 port can't forge without reading that file out of the container.
const PROXY_SECRET_FILE = path.join(DATA_DIR, "caddy", "proxy-secret.txt");
let proxySecretCache = null;
function proxySecret() {
  if (proxySecretCache) return proxySecretCache;
  try { return (proxySecretCache = fs.readFileSync(PROXY_SECRET_FILE, "utf8").trim()); } catch { return ""; }
}
const ipOf = req => {
  const hdr = req.headers["x-proxy-secret"], secret = proxySecret();
  if (hdr && secret && sameSecret(hdr, secret)) {
    const xff = req.headers["x-forwarded-for"];
    if (xff) return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "?";
};
function locked(ip) { const f = fails.get(ip); return !!f && f.until > Date.now(); }
function reserve(ip) {
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (++f.n >= 5) { f.until = Date.now() + 15 * 60e3; f.n = 0; }
  f.seen = Date.now();
  fails.set(ip, f);
  // Prune by last-activity age, not just "already locked and the lockout expired" — an entry
  // sitting at 1-4 failures (until stays 0, so the old check here never touched it) is still
  // stale an hour after its last attempt and should go too, or the map only ever grows for
  // every distinct source address that's ever failed once.
  if (fails.size > 1000) for (const [k, v] of fails) if (v.seen < Date.now() - 3600e3) fails.delete(k);
}
const cleared = ip => fails.delete(ip);

// =====================================================================================
// HTTP helpers
// =====================================================================================
const SEC = {
  // Everything is same-origin: no third-party fonts, scripts, images or trackers.
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "Cross-Origin-Opener-Policy": "same-origin",
};
function send(res, code, body, headers = {}) {
  res.writeHead(code, { ...SEC, "Cache-Control": "no-store", ...headers });
  res.end(body);
}
const json = (res, code, obj, h) => send(res, code, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8", ...h });
const redirect = (res, to) => send(res, 302, "", { Location: to });
function readBody(req, max = MAX_BODY) {
  // A moderately oversized body is drained (not buffered) and gets a clean 413.
  // Only a wildly oversized one — someone actually trying to flood us — cuts the
  // connection outright, so a normal client never sees a dropped connection instead
  // of an error it can understand.
  const HARD_CAP = Math.max(max * 4, 2 * 1024 * 1024);
  return new Promise((resolve, reject) => {
    let n = 0, tooLarge = false; const chunks = [];
    req.on("data", c => {
      n += c.length;
      if (n > HARD_CAP) { reject(Object.assign(new Error("too large"), { code: 413 })); req.destroy(); return; }
      if (n > max) { tooLarge = true; return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return reject(Object.assign(new Error("too large"), { code: 413 }));
      try {
        const v = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (!v || typeof v !== "object" || Array.isArray(v)) throw 0; // every handler expects a plain object
        resolve(v);
      } catch { reject(Object.assign(new Error("bad json"), { code: 400 })); }
    });
    req.on("error", reject);
  });
}

// ---------- static files (loaded once, pre-gzipped, ETag revalidation) ----------
const TYPES = { ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const statics = new Map();
function addStatic(url, buf) {
  const type = TYPES[path.extname(url)];
  if (!type) return false;
  const text = /^(text|image\/svg|application\/(manifest|json))|javascript/.test(type);
  statics.set(url, { type, buf, gz: text ? zlib.gzipSync(buf, { level: 9 }) : null, etag: '"' + sha(buf.toString("base64")).slice(0, 20) + '"' });
  return true;
}
function loadStatics(dir, base = "") {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name), url = base + "/" + f.name;
    if (f.isDirectory()) { loadStatics(p, url); continue; }
    if (f.isFile()) addStatic(url, fs.readFileSync(p));
  }
}
loadStatics(path.join(__dirname, "public"));
// Pet's Routine Tracker is private, so its files are not in this (public) repo or image:
// they live in DATA_DIR/pet on the NAS dataset and are installed with POST /pet/api/files.
const PET_DIR = path.join(DATA_DIR, "pet");
if (fs.existsSync(PET_DIR)) loadStatics(PET_DIR, "/pet");
function serveStatic(req, res, url) {
  const f = statics.get(url);
  if (!f) return send(res, 404, "Not found", { "Content-Type": "text/plain" });
  const h = { "Content-Type": f.type, ETag: f.etag, "Cache-Control": "private, no-cache", Vary: "Accept-Encoding" };
  // Pet's Routine Tracker builds its markup with inline onclick handlers, which a strict
  // script-src blocks. Only its own pages get 'unsafe-inline'; everything else, and every
  // other policy directive (connect-src 'self' included), stays exactly as strict.
  if (url.startsWith("/pet/") && f.type.startsWith("text/html")) h["Content-Security-Policy"] = PET_CSP;
  // Pet Routine's HRT tab shows HRT Log in a frame. Only HRT Log's pages may be framed, and
  // only by this same site.
  if (url.startsWith("/hrt/") && f.type.startsWith("text/html")) {
    h["Content-Security-Policy"] = HRT_CSP;
    h["X-Frame-Options"] = "SAMEORIGIN";
  }
  if (req.headers["if-none-match"] === f.etag) return send(res, 304, "", h);
  if (f.gz && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) return send(res, 200, f.gz, { ...h, "Content-Encoding": "gzip", "Content-Length": f.gz.length });
  send(res, 200, f.buf, { ...h, "Content-Length": f.buf.length });
}
// Files anyone may fetch before signing in. Everything else under /rack/ and /hrt/ needs a session.
const PET_CSP = SEC["Content-Security-Policy"].replace("script-src 'self'", "script-src 'self' 'unsafe-inline'");
const HRT_CSP = SEC["Content-Security-Policy"].replace("frame-ancestors 'none'", "frame-ancestors 'self'");
const PUBLIC_FILES = new Set(["/login.html", "/login.js", "/login.css", "/manifest.webmanifest"]);
const isPublic = p => PUBLIC_FILES.has(p) || p.startsWith("/icons/");

// ---------- HRT export ----------
const CSV_COLS = ["type", "date", "time", ...COLS, "note", "ml", "site", "e2", "t"];
const csvCell = v => { if (v == null) return ""; const s = String(v).replace(/^([=+\-@\t\r])/, "'$1"); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
function toCsv(s) {
  const rows = [CSV_COLS.join(",")];
  for (const [type, list] of [["entry", s.entries], ["shot", s.shots], ["lab", s.labs]]) for (const x of list) rows.push(CSV_COLS.map(c => (c === "type" ? type : csvCell(x[c]))).join(","));
  return "﻿" + rows.join("\r\n") + "\r\n";
}
const stamp = () => new Date().toISOString().slice(0, 10);

// =====================================================================================
// Web Push (shot-day reminders): hand-rolled VAPID + RFC 8291/8188 aes128gcm, no dependency.
// =====================================================================================
const b64u = buf => buf.toString("base64url");
const unb64u = s => Buffer.from(s, "base64url");
const pad32 = buf => (buf.length >= 32 ? buf : Buffer.concat([Buffer.alloc(32 - buf.length), buf]));
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));

// One VAPID keypair identifies this server to push services; generated once, kept in DATA_DIR.
const VAPID_FILE = path.join(DATA_DIR, "vapid.json");
let VAPID;
try {
  const saved = JSON.parse(fs.readFileSync(VAPID_FILE, "utf8"));
  VAPID = { pub: unb64u(saved.pub), priv: unb64u(saved.priv) };
} catch {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  VAPID = { pub: ecdh.getPublicKey(), priv: ecdh.getPrivateKey() };
  fs.writeFileSync(VAPID_FILE, JSON.stringify({ pub: b64u(VAPID.pub), priv: b64u(VAPID.priv) }));
}
function vapidPrivateKey() {
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x: b64u(VAPID.pub.subarray(1, 33)), y: b64u(VAPID.pub.subarray(33, 65)), d: b64u(pad32(VAPID.priv)) },
    format: "jwk",
  });
}
// Apple's web push service checks this is a real, reachable contact and rejects a
// placeholder like "mailto:push@localhost" outright (403 BadJwtToken) — confirmed against
// Apple's own documented rejection causes and matching real-world reports. Mozilla's service
// doesn't validate this at all, which is why only Safari/iOS subscriptions were failing.
// Set VAPID_CONTACT to your own mailto: or https: contact; never hardcode a real one here.
const VAPID_SUB = /^(mailto:|https:\/\/)\S+$/.test(process.env.VAPID_CONTACT || "") ? process.env.VAPID_CONTACT : "mailto:admin@example.com";
function vapidJWT(audience) {
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64u(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUB })));
  const signingInput = header + "." + payload;
  const sig = crypto.sign("sha256", Buffer.from(signingInput), { key: vapidPrivateKey(), dsaEncoding: "ieee-p1363" });
  return signingInput + "." + b64u(sig);
}
// RFC 8291 payload encryption: derive a content-encryption key and nonce from an ephemeral
// ECDH exchange with the subscriber's p256dh key plus their auth secret, then a single
// RFC 8188 aes128gcm record (payloads here are a short JSON object, always one record).
function encryptPush(payloadBuf, sub) {
  const clientPub = unb64u(sub.p256dh), authSecret = unb64u(sub.auth);
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const serverPub = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(clientPub);
  const ikm = hkdf(sharedSecret, authSecret, Buffer.concat([Buffer.from("WebPush: info\0"), clientPub, serverPub]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([payloadBuf, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1 + serverPub.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(serverPub.length, 20);
  serverPub.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}
async function sendPush(sub, payloadObj) {
  const body = encryptPush(Buffer.from(JSON.stringify(payloadObj)), sub);
  const jwt = vapidJWT(new URL(sub.endpoint).origin);
  return fetch(sub.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "Content-Encoding": "aes128gcm", TTL: "86400", Authorization: `vapid t=${jwt}, k=${b64u(VAPID.pub)}` },
    body,
    signal: AbortSignal.timeout(15000),
  });
}
async function pushAll(payloadObj) {
  const subs = db.prepare("SELECT endpoint,p256dh,auth FROM push_sub").all();
  let sent = 0;
  for (const sub of subs) {
    // Log the push service's origin (fcm.googleapis.com, Mozilla's autopush, etc.), never
    // the full endpoint — that includes a per-device subscription token.
    const origin = new URL(sub.endpoint).origin;
    try {
      const r = await sendPush(sub, payloadObj);
      if (r.status === 404 || r.status === 410) {
        db.prepare("DELETE FROM push_sub WHERE endpoint=?").run(sub.endpoint);
        console.log(`push: ${origin} returned ${r.status}, removed stale subscription`);
      } else if (r.ok) {
        sent++;
        console.log(`push: ${origin} accepted, status ${r.status}`);
      } else {
        const text = await r.text().catch(() => "");
        console.log(`push: ${origin} rejected, status ${r.status}: ${text.slice(0, 300)}`);
      }
    } catch (e) {
      console.log(`push: ${origin} failed: ${e.message}`);
    }
  }
  return { sent, total: subs.length };
}
// Shot-day reminder: same "due today / due tomorrow" window as the in-app alert banner.
function shotReminderText() {
  const last = db.prepare("SELECT date FROM shots ORDER BY date DESC LIMIT 1").get();
  if (!last) return null;
  const every = (getSetting("meta") || {}).shotEvery || 7;
  const due = Date.parse(last.date + "T00:00:00Z") / 864e5 + every;
  const today0 = Math.floor(Date.now() / 864e5);
  const left = due - today0;
  if (left === 0) return "Shot day today.";
  if (left === 1) return "Shot day tomorrow.";
  if (left < 0) return `Your shot was due ${-left} day${left === -1 ? "" : "s"} ago.`;
  return null;
}
(async function pushLoop() {
  for (;;) {
    try {
      const msg = shotReminderText(), todayStr = stamp();
      if (msg && getSetting("pushLastSent") !== todayStr) {
        await pushAll({ title: "HRT Log", body: msg, url: "/hrt/" });
        setSetting("pushLastSent", todayStr);
      }
    } catch {}
    await new Promise(r => setTimeout(r, 3600e3));
  }
})();

// =====================================================================================
// Routes
// =====================================================================================
async function authApi(req, res, url) {
  const m = req.method;
  if (url === "/api/auth/status" && m === "GET") return json(res, 200, { setup: hasUser(), authed: authed(req) });

  if (url === "/api/auth/setup" && m === "POST") {
    if (hasUser()) return json(res, 409, { error: "already set up" });
    const ip = ipOf(req);
    if (locked(ip)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
    reserve(ip); // before any async work — see the comment on reserve() above
    const b = await readBody(req), u = String(b.username || "").trim(), p = String(b.password || "");
    const codeOk = !!SETUP_CODE && sameSecret(String(b.code || "").trim().toLowerCase(), SETUP_CODE.toLowerCase());
    const nameOk = !FIRST_USER || u.toLowerCase() === FIRST_USER;
    if (!codeOk || !nameOk) return json(res, 403, { error: "Couldn't create the account. Check the setup code." });
    if (u.length < 1 || u.length > 64) return json(res, 400, { error: "Enter a username." });
    if (p.length < 10 || p.length > 256) return json(res, 400, { error: "Password must be at least 10 characters." });
    db.prepare("INSERT INTO user(id,username,pw) VALUES(1,?,?)").run(u, hashPw(p));
    cleared(ip);
    if (!db.prepare("SELECT 1 FROM entries LIMIT 1").get() && !db.prepare("SELECT 1 FROM shots LIMIT 1").get()) {
      try { writeState(JSON.parse(fs.readFileSync(path.join(DATA_DIR, "hrt-seed.json"), "utf8"))); } catch {}
    }
    return json(res, 200, { ok: true }, { "Set-Cookie": cookie(req, newSession(), SESSION_DAYS * 86400) });
  }

  if (url === "/api/auth/login" && m === "POST") {
    const ip = ipOf(req);
    if (locked(ip)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
    reserve(ip); // before any async work — see the comment on reserve() above
    const b = await readBody(req), u = db.prepare("SELECT username,pw FROM user WHERE id=1").get();
    // Always run the password hash so a wrong username takes as long as a wrong password.
    const nameOk = !!u && String(b.username || "").trim().toLowerCase() === u.username.toLowerCase();
    const pwOk = checkPw(String(b.password || ""), u ? u.pw : DUMMY_PW);
    const ok = nameOk && pwOk;
    if (!ok) return json(res, 401, { error: "Wrong username or password." });
    cleared(ip);
    db.prepare("DELETE FROM session WHERE exp<?").run(Date.now());
    return json(res, 200, { ok: true }, { "Set-Cookie": cookie(req, newSession(), SESSION_DAYS * 86400) });
  }

  if (url === "/api/auth/reset/request" && m === "POST") {
    if (!hasUser()) return json(res, 404, { error: "not set up" });
    const ip = ipOf(req);
    if (locked(ip)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
    reserve(ip); // before any async work — see the comment on reserve() above
    await readBody(req);
    const code = crypto.randomBytes(4).toString("hex");
    RESET = { code, exp: Date.now() + 15 * 60e3 };
    console.log(`Password reset requested. Enter this code on the sign-in page: ${code} (valid 15 minutes)`);
    return json(res, 200, { ok: true });
  }
  if (url === "/api/auth/reset/confirm" && m === "POST") {
    if (!hasUser()) return json(res, 404, { error: "not set up" });
    const ip = ipOf(req);
    if (locked(ip)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
    reserve(ip); // before any async work — see the comment on reserve() above
    const b = await readBody(req), p = String(b.password || "");
    const codeOk = !!RESET && RESET.exp > Date.now() && sameSecret(String(b.code || "").trim().toLowerCase(), RESET.code.toLowerCase());
    if (!codeOk) return json(res, 403, { error: "Wrong or expired reset code." });
    if (p.length < 10 || p.length > 256) return json(res, 400, { error: "New password must be at least 10 characters." });
    db.prepare("UPDATE user SET pw=? WHERE id=1").run(hashPw(p));
    db.prepare("DELETE FROM session").run(); // sign out everywhere, including whoever still holds the old password
    RESET = null;
    cleared(ip);
    return json(res, 200, { ok: true });
  }

  const sh = hasUser() ? sessionHash(req) : null;
  if (!sh) return json(res, 401, { error: "auth" });

  if (url === "/api/auth/logout" && m === "POST") {
    db.prepare("DELETE FROM session WHERE h=?").run(sh);
    return json(res, 200, { ok: true }, { "Set-Cookie": cookie(req, "", 0) });
  }
  if (url === "/api/auth/password" && m === "POST") {
    const ip = ipOf(req);
    if (locked(ip)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
    reserve(ip); // before any async work — see the comment on reserve() above
    const b = await readBody(req), u = db.prepare("SELECT pw FROM user WHERE id=1").get(), p = String(b.next || "");
    if (!checkPw(String(b.current || ""), u.pw)) return json(res, 401, { error: "Current password is wrong." });
    if (p.length < 10 || p.length > 256) return json(res, 400, { error: "New password must be at least 10 characters." });
    db.prepare("UPDATE user SET pw=? WHERE id=1").run(hashPw(p));
    cleared(ip);
    db.prepare("DELETE FROM session WHERE h<>?").run(sh); // sign out other devices
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: "not found" });
}

// Reject private/loopback/link-local hosts so an authenticated subscribe can't be used to make
// this server fetch internal addresses once a day (SSRF-adjacent) — single-user and auth-only
// already, but there's no reason to accept it either.
function isPrivateHost(h) {
  h = h.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1); // IPv6 literal from a URL's host
  if (h === "localhost" || h === "0.0.0.0" || h === "::" || h === "::1") return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true; // 100.64.0.0/10, CGNAT (Tailscale's default range)
  if (/^192\.0\.0\./.test(h)) return true; // 192.0.0.0/24, IETF protocol assignments
  if (/^198\.(1[89])\./.test(h)) return true; // 198.18.0.0/15, benchmarking
  if (/^fe80:/.test(h)) return true; // IPv6 link-local
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true; // IPv6 unique-local, fc00::/7
  // IPv4-mapped IPv6, dotted-decimal form (::ffff:a.b.c.d) — what a caller might type directly.
  const dotted = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return isPrivateHost(dotted[1]);
  // IPv4-mapped IPv6, hex-group form (::ffff:HHHH:HHHH) — what the WHATWG URL parser actually
  // produces for a mapped literal (confirmed: new URL("https://[::ffff:127.0.0.1]/").hostname
  // is "[::ffff:7f00:1]", never the dotted form) — so the check above alone never fires for a
  // URL-derived hostname; only dns.lookup's own, separate re-normalization happened to catch it.
  const hexMapped = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16);
    return isPrivateHost([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join("."));
  }
  return false;
}
async function endpointOk(u) {
  let x; try { x = new URL(u); } catch { return false; }
  if (x.protocol !== "https:") return false;
  if (isPrivateHost(x.hostname)) return false;
  // A plain hostname-string check can't catch a domain that simply resolves to an internal
  // address (DNS rebinding's starting case, not even the sneaky after-the-fact kind) — resolve
  // it now and reject if any A/AAAA record is private. This doesn't close the narrower race
  // where the record changes between this check and the actual push later, which would need
  // pinning the resolved IP through to the real fetch() in sendPush(); not worth the complexity
  // this zero-dependency codebase would need for a single-user, auth-only endpoint — the
  // realistic case (an ordinary name quietly pointing somewhere it shouldn't) is what this closes.
  try {
    // dns.lookup's own "timeout" option is a documented no-op (confirmed: a 1ms timeout still
    // resolves normally) and it has no AbortSignal support, so a non-responding resolver would
    // hang this request's HTTP response forever with nothing else in the request path bounding
    // it. Racing it against a plain timer frees the response either way; it can't reclaim the
    // libuv thread the real lookup still occupies until the OS resolver itself gives up, but
    // this is a single authenticated-only endpoint with no realistic way to stack enough
    // concurrent hangs through it to matter.
    const addrs = await Promise.race([
      dns.lookup(x.hostname, { all: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), 5000)),
    ]);
    if (addrs.some(a => isPrivateHost(a.address))) return false;
  } catch { return false; } // can't resolve it, so can't confirm it's safe — reject
  return true;
}

async function hrtApi(req, res, url, q) {
  const m = req.method;
  if (url === "/hrt/api/state" && m === "GET") return json(res, 200, { rev: getRev(), state: readState() });
  if (url === "/hrt/api/state" && m === "PUT") {
    const b = await readBody(req);
    if (!b.state || typeof b.state !== "object" || Array.isArray(b.state)) return json(res, 400, { error: "bad state" }); // never wipe the log on a malformed save
    if (b.rev !== getRev()) return json(res, 409, { error: "stale", rev: getRev() });
    return json(res, 200, { rev: writeState(b.state) });
  }
  if (url === "/hrt/api/import" && m === "POST") {
    const b = await readBody(req), s = b.state || b;
    if (!s || !Array.isArray(s.entries) || !Array.isArray(s.shots) || !Array.isArray(s.labs)) return json(res, 400, { error: "That file isn't an HRT Log export." });
    // A missing rev means 0, not "skip the check" — the same bug class fixed for rack docs:
    // the real client always sends its current rev, so this only matters for a caller that
    // doesn't, and silently overwriting real data because a conflict check got skipped is
    // worse than a 409 a true first-ever import (rev really is 0) still passes cleanly.
    if ((b.rev === undefined ? 0 : b.rev) !== getRev()) return json(res, 409, { error: "stale", rev: getRev() });
    return json(res, 200, { rev: writeState(s) });
  }
  if (url === "/hrt/api/export" && m === "GET") {
    const f = q.get("format") || "json";
    if (f === "csv") return send(res, 200, toCsv(readState()), { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="hrt-log-${stamp()}.csv"` });
    if (f === "sqlite") {
      // Backup contains the login hash and sessions too: strip them from the copy.
      const tmp = path.join(DATA_DIR, `backup-${crypto.randomBytes(8).toString("hex")}.tmp`); // unique, so two exports cannot collide
      try {
        fs.rmSync(tmp, { force: true }); db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
        const bk = new DatabaseSync(tmp); bk.exec("DELETE FROM session; DELETE FROM user; DELETE FROM push_sub; VACUUM"); bk.close();
        return send(res, 200, fs.readFileSync(tmp), { "Content-Type": "application/vnd.sqlite3", "Content-Disposition": `attachment; filename="hrt-log-${stamp()}.db"` });
      } finally { fs.rmSync(tmp, { force: true }); }
    }
    return send(res, 200, JSON.stringify({ app: "hrt-log", version: 1, exported: new Date().toISOString(), state: readState() }, null, 2), { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="hrt-log-${stamp()}.json"` });
  }
  if (url === "/hrt/api/push/vapid-key" && m === "GET") return json(res, 200, { key: b64u(VAPID.pub) });
  if (url === "/hrt/api/push/subscribe" && m === "POST") {
    const b = await readBody(req);
    const endpoint = typeof b.endpoint === "string" ? b.endpoint : "";
    const p256dh = b.keys && typeof b.keys.p256dh === "string" ? b.keys.p256dh : "";
    const auth = b.keys && typeof b.keys.auth === "string" ? b.keys.auth : "";
    if (endpoint.length > 2000 || !p256dh || !auth || !(await endpointOk(endpoint))) return json(res, 400, { error: "bad subscription" });
    db.prepare("INSERT INTO push_sub(endpoint,p256dh,auth,created) VALUES(?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth").run(endpoint, p256dh, auth, Date.now());
    return json(res, 200, { ok: true });
  }
  if (url === "/hrt/api/push/unsubscribe" && m === "POST") {
    const b = await readBody(req);
    db.prepare("DELETE FROM push_sub WHERE endpoint=?").run(String(b.endpoint || ""));
    return json(res, 200, { ok: true });
  }
  if (url === "/hrt/api/push/test" && m === "POST") return json(res, 200, { ok: true, ...(await pushAll({ title: "HRT Log test", body: "Push notifications are working.", url: "/hrt/" })) });
  return json(res, 404, { error: "not found" });
}

// Rack docs are stored verbatim and re-serialized (JSON.stringify) on every future save AND
// every GET /rack/api/state. V8's JSON.stringify is recursive, so a tiny but deeply-nested
// body (trivial to fit under the 1MB cap — "[[[[...]]]]" is 2 bytes per level) can blow its
// call stack and 500 on every read from then on, not just the one request that stored it.
// Reject anything too deep before it's ever stored. The walk itself uses an explicit stack,
// not recursion, so it can't be turned into the same problem it's checking for.
function tooDeep(v, limit = 64) {
  const stack = [[v, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (depth > limit) return true;
    if (node && typeof node === "object") for (const k in node) stack.push([node[k], depth + 1]);
  }
  return false;
}

async function rackApi(req, res, url) {
  const m = req.method;
  if (url === "/rack/api/ping" && m === "GET") return json(res, 200, { app: "rack-builder", docker: !!DOCKER, prices: PRICES });
  if (url === "/rack/api/state" && m === "GET") return json(res, 200, RB);
  if (url === "/rack/api/live" && m === "GET") return json(res, 200, LIVE);
  // One-shot catch-up fetch: the full per-app history, for a client that just opened the NAS
  // apps view and has no rolling buffer of its own yet. Not polled every second like /live.
  if (url === "/rack/api/live/history" && m === "GET") return json(res, 200, { ts: LIVE.ts, history: Object.fromEntries(HIST) });
  if (url.startsWith("/rack/api/doc/") && m === "PUT") {
    const key = url.slice("/rack/api/doc/".length);
    if (!RB_PATH_RE.test(key)) return json(res, 404, { error: "not found" });
    // Accepts either { doc, ver } — ver is the doc-level version the client last saw, with a
    // missing ver meaning "I've never seen a version for this key", which must mean 0, not
    // "skip the check": the first write after this feature shipped (or the first write to a
    // brand-new key) is exactly when two devices are most likely to both be ver-less at once,
    // so treating that as unconditional-overwrite would silently defeat the whole feature on
    // every doc's first post-upgrade save. A caller sending the raw doc as the whole body (no
    // wrapper) still gets the prior unconditional-overwrite behavior, matching callers from
    // before this.
    //
    // Detecting the shape: the X-Doc-Format header is the primary, unambiguous signal the
    // current client sets. But a browser tab can be running an OLDER client for a while after
    // this server redeploys (nothing forces a page reload) — specifically the version that sent
    // { doc, ver } without this header, which every rack-builder release before this one did.
    // Treating that as "unwrapped" (as a header-only check would) stores the literal wrapper
    // object as the document, corrupting it on that tab's very next save. So without the
    // header, still recognize the wrapper by its exact shape: an object whose ONLY two keys are
    // "doc" and "ver" — exactly what every real { doc, ver } caller, old or new, actually sends,
    // and narrow enough that a genuine raw document would have to coincidentally consist of
    // nothing but those two fields and nothing else to collide with it (unlike just checking
    // for a "doc" key, which any raw document with an unrelated field by that name would hit).
    const b = await readBody(req, 1_000_000);
    const looksWrapped = b && typeof b === "object" && !Array.isArray(b) && Object.keys(b).length === 2 && "doc" in b && "ver" in b;
    const wrapped = (req.headers["x-doc-format"] === "wrapped" || looksWrapped) && b && typeof b === "object" && !Array.isArray(b);
    const doc = wrapped ? b.doc : b;
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || tooDeep(doc)) return json(res, 400, { error: "bad json" });
    const curVer = RB.docVers[key] || 0;
    if (wrapped && (b.ver === undefined ? 0 : b.ver) !== curVer) return json(res, 409, { error: "stale", ver: curVer, doc: RB.docs[key] });
    RB.docs[key] = doc; RB.docVers[key] = curVer + 1; RB.ver = (RB.ver || 0) + 1; saveRb();
    return json(res, 200, { ver: RB.ver, docVer: RB.docVers[key] });
  }
  return json(res, 404, { error: "not found" });
}

// =====================================================================================
// Pet's Routine Tracker: key/value storage, app file installs, AI chat proxy
// =====================================================================================
// The app was written for a platform with an async key/value store; public/pet/platform.js
// maps that onto these endpoints. Keys are the app's own fixed names (pet_tasks, pet_hrt...).
const PET_KEY = /^pet_[a-z0-9_]{1,48}$/;
// App file installs: text files only, plain relative paths, no "..", no hidden names.
const PET_FILE = /^(?:[a-z0-9][a-z0-9_-]{0,40}\/){0,3}[a-z0-9][a-z0-9_.-]{0,80}\.(html|js|css|json)$/i;
const PET_MAX_VALUE = 4 * 1024 * 1024;
// AI replies go browser -> this server -> LiteLLM (ai-router) -> Strata, so the browser
// never needs the LiteLLM key or a direct route to the PC. Unset AI_BASE_URL turns it off.
const AI_BASE_URL = (process.env.AI_BASE_URL || "").replace(/\/+$/, "");
const AI_API_KEY = process.env.AI_API_KEY || "";
const AI_MODELS = (process.env.AI_MODELS || "").split(",").map(s => s.trim()).filter(Boolean);
const AI_MAX_TOKENS = Math.min(Math.max(+process.env.AI_MAX_TOKENS || 500, 50), 4000);
const AI_TEMPERATURE = Number.isFinite(+process.env.AI_TEMPERATURE) && process.env.AI_TEMPERATURE !== "" ? +process.env.AI_TEMPERATURE : 0.9;
const AI_TIMEOUT_MS = 170e3;
const aiHeaders = () => ({ "Content-Type": "application/json", ...(AI_API_KEY ? { Authorization: "Bearer " + AI_API_KEY } : {}) });
// Qwen3-family models can open with a <think>...</think> block; the chat only wants the reply.
const stripThinking = t => String(t || "").replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim();
let aiBusy = false;

async function petApi(req, res, url) {
  const m = req.method;
  if (url === "/pet/api/kv" && m === "GET") {
    const items = {};
    for (const r of db.prepare("SELECT k, v FROM pet_kv").all()) items[r.k] = r.v;
    return json(res, 200, { items });
  }
  if (url === "/pet/api/kv" && m === "POST") {
    const b = await readBody(req, PET_MAX_VALUE + 4096);
    if (typeof b.key !== "string" || !PET_KEY.test(b.key) || typeof b.value !== "string" || b.value.length > PET_MAX_VALUE) return json(res, 400, { error: "bad item" });
    db.prepare("INSERT INTO pet_kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(b.key, b.value);
    return json(res, 200, { ok: true });
  }
  if (url === "/pet/api/kv/delete" && m === "POST") {
    const b = await readBody(req, 4096);
    if (typeof b.key !== "string" || !PET_KEY.test(b.key)) return json(res, 400, { error: "bad key" });
    db.prepare("DELETE FROM pet_kv WHERE k = ?").run(b.key);
    return json(res, 200, { ok: true });
  }
  if (url === "/pet/api/files" && m === "POST") {
    const b = await readBody(req, 4 * 1024 * 1024);
    if (typeof b.path !== "string" || !PET_FILE.test(b.path) || b.path.split("/").some(x => x.startsWith(".")) || typeof b.content !== "string") return json(res, 400, { error: "bad file" });
    const buf = Buffer.from(b.content, "utf8");
    const target = path.join(PET_DIR, b.path);
    if (!target.startsWith(PET_DIR + path.sep)) return json(res, 400, { error: "bad file" });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target + ".tmp", buf); fs.renameSync(target + ".tmp", target);
    addStatic("/pet/" + b.path, buf);
    return json(res, 200, { ok: true, bytes: buf.length });
  }
  if (url === "/pet/api/files" && m === "GET") {
    return json(res, 200, { files: [...statics.keys()].filter(k => k.startsWith("/pet/")).sort() });
  }
  if (url === "/pet/api/ai/models" && m === "GET") {
    if (!AI_BASE_URL) return json(res, 200, { models: [] });
    try {
      const r = await fetch(AI_BASE_URL + "/models", { headers: aiHeaders(), signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      const ids = (Array.isArray(j.data) ? j.data : []).map(x => x && x.id).filter(id => typeof id === "string" && id.length <= 200);
      const allowed = AI_MODELS.length ? ids.filter(id => AI_MODELS.includes(id)) : ids;
      return json(res, 200, { models: allowed.map(id => ({ id, title: id === "roleplay" ? "Strata roleplay" : id, capabilitySummary: "local" })) });
    } catch { return json(res, 200, { models: [] }); }
  }
  if (url === "/pet/api/ai/chat" && m === "POST") {
    if (!AI_BASE_URL) return json(res, 503, { error: "AI_UNAVAILABLE" });
    const b = await readBody(req, 200_000);
    const msgs = b.messages;
    const okMsg = x => x && ["system", "user", "assistant"].includes(x.role) && typeof x.content === "string" && x.content.length <= 12000;
    if (typeof b.model !== "string" || !b.model || b.model.length > 200 || (AI_MODELS.length && !AI_MODELS.includes(b.model))
      || !Array.isArray(msgs) || !msgs.length || msgs.length > 40 || !msgs.every(okMsg)) return json(res, 400, { error: "bad request" });
    // One reply at a time: a second tap shouldn't queue another long generation on the GPU.
    if (aiBusy) return json(res, 429, { error: "AI_BUSY" });
    aiBusy = true;
    try {
      const r = await fetch(AI_BASE_URL + "/chat/completions", {
        method: "POST", headers: aiHeaders(), signal: AbortSignal.timeout(AI_TIMEOUT_MS),
        body: JSON.stringify({ model: b.model, messages: msgs.map(x => ({ role: x.role, content: x.content })), temperature: AI_TEMPERATURE, max_tokens: AI_MAX_TOKENS }),
      });
      if (!r.ok) { console.error("pet ai: upstream", r.status, (await r.text().catch(() => "")).slice(0, 300)); return json(res, 502, { error: "AI_UPSTREAM" }); }
      const j = await r.json();
      const text = stripThinking(j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
      return json(res, 200, { text });
    } catch (e) {
      return json(res, e && e.name === "TimeoutError" ? 504 : 502, { error: e && e.name === "TimeoutError" ? "AI_TIMEOUT" : "AI_UNREACHABLE" });
    } finally { aiBusy = false; }
  }
  return json(res, 404, { error: "not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x"), p = u.pathname, m = req.method;
    if (p === "/healthz") return send(res, 200, "ok", { "Content-Type": "text/plain" });

    if (p.startsWith("/api/") || p.startsWith("/rack/api/") || p.startsWith("/hrt/api/") || p.startsWith("/pet/api/")) {
      if (m !== "GET" && m !== "HEAD") {
        // CSRF: same-origin only when Origin is sent (plus SameSite=Strict cookie, the actual
        // primary defense — a cross-site request never carries the cookie regardless of Origin).
        // Requiring Origin outright was tried and reverted: plenty of legitimate same-origin
        // requests (curl, this repo's own CI smoke/attack suite, some fetch configurations)
        // don't send it, and SameSite=Strict already makes its absence harmless here.
        const o = req.headers.origin;
        // A real browser can send a non-empty, non-URL Origin ("null", from a sandboxed iframe
        // or other opaque-origin context) — new URL() throws on that, so this can't assume o is
        // parseable just because it's truthy. Anything unparseable is cross-site by definition.
        let originOk = true;
        if (o) { try { originOk = new URL(o).host === req.headers.host; } catch { originOk = false; } }
        if (!originOk) return json(res, 403, { error: "bad origin" });
        if (!(req.headers["content-type"] || "").startsWith("application/json")) return json(res, 415, { error: "json only" });
      }
      if (p.startsWith("/api/auth/")) return await authApi(req, res, p);
      if (!authed(req)) return json(res, 401, { error: "auth" });
      if (p.startsWith("/rack/api/")) return await rackApi(req, res, p);
      if (p.startsWith("/hrt/api/")) return await hrtApi(req, res, p, u.searchParams);
      if (p.startsWith("/pet/api/")) return await petApi(req, res, p);
      return json(res, 404, { error: "not found" });
    }

    if (m !== "GET" && m !== "HEAD") return send(res, 405, "Method not allowed");
    if (isPublic(p)) return serveStatic(req, res, p);
    if (!authed(req)) {
      // Not signed in (or not set up yet): send the browser to the shared login page.
      const next = p === "/" ? "" : "?next=" + encodeURIComponent(p + u.search);
      return redirect(res, "/login.html" + next);
    }
    if (p === "/") return redirect(res, "/rack/");
    if (p === "/rack" || p === "/hrt" || p === "/pet") return redirect(res, p + "/");
    return serveStatic(req, res, p.endsWith("/") ? p + "index.html" : p);
  } catch (e) {
    if (e.code === 413 || e.code === 400) return json(res, e.code, { error: e.message });
    console.error(e); if (!res.headersSent) json(res, 500, { error: "server error" });
  }
});
server.keepAliveTimeout = 65e3; server.headersTimeout = 20e3; server.requestTimeout = 30e3;
server.listen(PORT, "0.0.0.0", () => console.log(`Rack Builder + HRT Log + Pet listening on :${PORT}, data in ${DATA_DIR}`));
const stop = () => { server.close(() => { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); } catch {} process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);

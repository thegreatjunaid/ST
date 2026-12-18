"use strict";
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { monitorEventLoopDelay } = require("perf_hooks");
const express = require("express");
const helmet = require("helmet");
const { Server } = require("socket.io");

const cfg = require("./config");
const { BanStore, appendReport } = require("./lib/store");
const { cleanMessage, loadBadWords } = require("./lib/filter");

if (cfg.production && cfg.hashSalt === "dev-salt-change-me") {
  console.error("Set HASH_SALT in .env before running in production.");
  process.exit(1);
}

const log = (event, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...extra }));
const hash = (v) => crypto.createHash("sha256").update(cfg.hashSalt + v).digest("hex").slice(0, 16);

const bans = new BanStore(cfg.dataDir, cfg.banDurationsMs);
const badCount = loadBadWords(path.join(cfg.dataDir, "badwords.txt"));
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

// ---- Request helpers ----
function ipOf(req) {
  if (cfg.trustCloudflare && req.headers["cf-connecting-ip"]) return String(req.headers["cf-connecting-ip"]);
  if (req.headers["x-real-ip"]) return String(req.headers["x-real-ip"]);
  return req.socket.remoteAddress || "unknown";
}
function outsideBangladesh(req) {
  if (!cfg.bdOnly || !cfg.trustCloudflare) return false;
  const c = req.headers["cf-ipcountry"];
  if (!c) return cfg.production; // no header in production means someone bypassed Cloudflare
  return String(c).toUpperCase() !== "BD";
}

// ---- HTTP ----
const app = express();
app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'", "https://fonts.googleapis.com"],
      "font-src": ["https://fonts.gstatic.com"],
      "connect-src": ["'self'", "ws:", "wss:"],
      "media-src": ["'self'", "blob:"],
      "img-src": ["'self'", "data:"],
      "object-src": ["'none'"],
      "frame-ancestors": ["'none'"],
      "upgrade-insecure-requests": cfg.production ? [] : null,
    },
  },
  referrerPolicy: { policy: "no-referrer" },
}));

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const adminOnly = (req, res, next) =>
  cfg.adminToken && safeEqual(req.headers["x-admin-token"] || "", cfg.adminToken) ? next() : res.sendStatus(404);

function stats() {
  const mem = process.memoryUsage();
  return {
    online: io.engine.clientsCount,
    waiting: waiting.length,
    waitingGroup: groupWaiting.length,
    chats: [...rooms].filter((r) => !isGroup(r)).length,
    groups: [...rooms].filter(isGroup).length,
    activeBans: bans.activeCount(),
    uptimeSec: Math.round(process.uptime()),
    rssMB: Math.round(mem.rss / 1048576),
    heapMB: Math.round(mem.heapUsed / 1048576),
    loopLagP99ms: Math.round(loop.percentile(99) / 1e6),
  };
}

app.get("/healthz", (_req, res) => res.json({ ok: true, online: io.engine.clientsCount }));
app.get("/admin/stats", adminOnly, (_req, res) => res.json(stats()));
app.post("/admin/unban/:key", adminOnly, (req, res) => res.json({ unbanned: bans.unban(req.params.key) }));

app.use((req, res, next) => {
  if (outsideBangladesh(req)) {
    return res.status(403).sendFile(path.join(__dirname, "public", "unavailable.html"));
  }
  next();
});
app.use(express.static(path.join(__dirname, "public"), {
  extensions: ["html"],
  maxAge: cfg.production ? "1h" : 0,
  setHeaders: (res, file) => { if (file.endsWith(".html")) res.setHeader("Cache-Control", "no-cache"); },
}));

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: cfg.maxVoiceBytes + 8 * 1024, // room for one voice message; text is capped separately
  pingInterval: 25000,
  pingTimeout: 20000,
  perMessageDeflate: false, // saves CPU and memory at thousands of sockets
  allowRequest: (req, cb) => {
    if (cfg.allowedOrigins.length && req.headers.origin && !cfg.allowedOrigins.includes(req.headers.origin)) {
      return cb("origin", false);
    }
    cb(null, true);
  },
});

// ---- State (single process, in memory) ----
const waiting = [];            // 1-on-1 queue
const groupWaiting = [];       // group queue
const rooms = new Set();       // active rooms: { kind: "pair" | "group", members, pool, log, seq, lastActivity, nextIdx }
const reports = new Map();      // reportedKey -> { reporters:Set, first }
const connsPerIp = new Map();   // ip -> open sockets
const connRate = new Map();     // ip -> { n, start }
const REACTIONS = new Set(["👍", "❤️", "😂", "😮", "😢", "🙏"]);
const VOICE_MIMES = new Set(["audio/webm", "audio/ogg", "audio/mp4"]);
// Campus ids come from public/campuses.json (the same file the page uses for its drop-down).
const CAMPUS_IDS = new Set(require("./public/campuses.json").map((c) => c.id));
// Cheap check that the bytes really are a webm / ogg / mp4 container, not arbitrary data.
function looksLikeAudio(b) {
  if (b.length < 12) return false;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true;       // webm / matroska
  if (b.toString("latin1", 0, 4) === "OggS") return true;                                   // ogg
  if (b.toString("latin1", 4, 8) === "ftyp") return true;                                   // mp4 / m4a
  return false;
}
const REASONS = new Set(["harassment", "sexual", "scam", "spam", "minor", "other"]);

io.use((socket, next) => {
  const req = socket.request;
  const auth = socket.handshake.auth || {};
  const ip = ipOf(req);
  if (outsideBangladesh(req)) return next(new Error("country"));
  if (auth.adult !== true) return next(new Error("adult"));
  if (typeof auth.deviceId !== "string" || !/^[a-zA-Z0-9-]{16,64}$/.test(auth.deviceId)) return next(new Error("bad-auth"));
  const deviceKey = hash("d:" + auth.deviceId);
  if (bans.isBanned(deviceKey)) return next(new Error("banned"));
  if (io.engine.clientsCount > cfg.maxOnline) return next(new Error("full"));

  const now = Date.now();
  const r = connRate.get(ip);
  if (!r || now - r.start > 60000) connRate.set(ip, { n: 1, start: now });
  else if (++r.n > cfg.connRatePerMin) return next(new Error("too-many"));
  if ((connsPerIp.get(ip) || 0) >= cfg.maxConnPerIp) return next(new Error("too-many"));

  socket.data = {
    ip, deviceKey, room: null, idx: 0, last: null, campus: null, sameCampus: false,
    times: [], voiceTimes: [], lightTimes: [], findTimes: [], lastText: "", dups: 0, reportsMade: 0,
  };
  connsPerIp.set(ip, (connsPerIp.get(ip) || 0) + 1);
  next();
});

// ---- Rooms: 1-on-1 chats and 3-4 person groups ----
const peersOf = (s) => (s.data.room ? s.data.room.members.filter((m) => m !== s) : []);
const isGroup = (room) => room.kind === "group";
const memberInfo = (m) => ({ idx: m.data.idx, campus: m.data.campus });
const poolOf = (s) => (s.data.sameCampus ? "c:" + s.data.campus : "any");
const sameDeviceOk = (a, b) => cfg.allowSameDevice || a.data.deviceKey !== b.data.deviceKey;
// Both sides must agree: someone who chose "my campus only" is never matched with another campus.
const campusOk = (a, b) =>
  !((a.data.sameCampus || b.data.sameCampus) && a.data.campus !== b.data.campus);

function removeFromQueues(s) {
  const i = waiting.indexOf(s);
  if (i > -1) waiting.splice(i, 1);
  const j = groupWaiting.indexOf(s);
  if (j > -1) { groupWaiting.splice(j, 1); announceWaiting(poolOf(s)); }
}

// Tell everyone waiting in a group pool how many are there (e.g. "2 of 3").
function announceWaiting(pool) {
  const mates = groupWaiting.filter((w) => poolOf(w) === pool);
  for (const w of mates) w.emit("waiting", { mode: "group", have: mates.length, need: cfg.groupMin });
}

function newRoom(kind, pool) {
  const room = { kind, pool, members: [], log: [], seq: 0, lastActivity: Date.now(), nextIdx: 0 };
  rooms.add(room);
  return room;
}

function dissolve(room, event) {
  rooms.delete(room);
  for (const m of room.members) {
    m.data.room = null;
    if (event) m.emit(event);
  }
  room.members = [];
}

function leave(s) {
  removeFromQueues(s);
  const room = s.data.room;
  if (!room) return;
  s.data.room = null;
  room.members = room.members.filter((m) => m !== s);
  if (!isGroup(room)) return dissolve(room, "partner-left");
  for (const m of room.members) m.emit("member-left", s.data.idx);
  if (room.members.length < 2) return dissolve(room, "group-ended"); // one person alone is not a group
  fillOpenSeats(room);
}

function pair(a, b) {
  const room = newRoom("pair", null);
  for (const [s, i] of [[a, 0], [b, 1]]) { s.data.room = room; s.data.idx = i; room.members.push(s); }
  room.nextIdx = 2;
  a.data.last = b.id; b.data.last = a.id;
  a.emit("matched", { mode: "pair", campus: b.data.campus });
  b.emit("matched", { mode: "pair", campus: a.data.campus });
}

function findPartner(s) {
  leave(s);
  const i = waiting.findIndex((w) => w !== s && w.id !== s.data.last && sameDeviceOk(s, w) && campusOk(s, w));
  if (i > -1) pair(s, waiting.splice(i, 1)[0]);
  else { waiting.push(s); s.emit("waiting", { mode: "pair" }); }
}

function joinGroup(room, s) {
  s.data.room = room;
  s.data.idx = ++room.nextIdx; // "Stranger 1", "Stranger 2", ... never reused inside one room
  for (const m of room.members) m.emit("member-joined", memberInfo(s));
  room.members.push(s);
  room.lastActivity = Date.now();
  s.emit("matched", { mode: "group", you: s.data.idx, members: room.members.map(memberInfo) });
}

// Seats free up when someone leaves: pull waiting people of the same pool into the group.
function fillOpenSeats(room) {
  for (const w of [...groupWaiting]) {
    if (room.members.length >= cfg.groupMax) break;
    if (poolOf(w) !== room.pool || !room.members.every((m) => sameDeviceOk(w, m))) continue;
    removeFromQueues(w);
    joinGroup(room, w);
  }
}

function findGroup(s) {
  leave(s);
  const pool = poolOf(s);
  // 1) A group that still has a free seat (groups of 2 or 3 stay open until they have 4).
  for (const room of rooms) {
    if (isGroup(room) && room.pool === pool && room.members.length < cfg.groupMax && room.members.every((m) => sameDeviceOk(s, m))) {
      return joinGroup(room, s);
    }
  }
  // 2) Otherwise wait. As soon as enough people are waiting, start a new group.
  groupWaiting.push(s);
  const chosen = [];
  for (const w of groupWaiting) {
    if (poolOf(w) !== pool || chosen.length >= cfg.groupMax) continue;
    if (chosen.every((c) => sameDeviceOk(w, c))) chosen.push(w);
  }
  if (chosen.length >= cfg.groupMin) {
    for (const w of chosen) groupWaiting.splice(groupWaiting.indexOf(w), 1);
    const room = newRoom("group", pool);
    const everyone = [];
    for (const w of chosen) {
      w.data.room = room;
      w.data.idx = ++room.nextIdx;
      room.members.push(w);
      everyone.push(memberInfo(w));
    }
    for (const w of chosen) w.emit("matched", { mode: "group", you: w.data.idx, members: everyone });
    announceWaiting(pool);
  } else announceWaiting(pool);
}

function rateLimited(s) {
  const now = Date.now();
  s.data.times = s.data.times.filter((t) => now - t < cfg.rateWindowMs);
  if (s.data.times.length >= cfg.rateMax) return true;
  s.data.times.push(now);
  return false;
}

// Cheap events (seen, react): generous, but not unlimited.
function lightLimited(s) {
  const now = Date.now();
  s.data.lightTimes = s.data.lightTimes.filter((t) => now - t < 5000);
  if (s.data.lightTimes.length >= 30) return true;
  s.data.lightTimes.push(now);
  return false;
}
function voiceLimited(s) {
  const now = Date.now();
  s.data.voiceTimes = s.data.voiceTimes.filter((t) => now - t < 60000);
  if (s.data.voiceTimes.length >= cfg.voicePerMin) return true;
  s.data.voiceTimes.push(now);
  return false;
}
// Joining and leaving over and over would spam a group, so "find" is limited too.
function findLimited(s) {
  const now = Date.now();
  s.data.findTimes = s.data.findTimes.filter((t) => now - t < 30000);
  if (s.data.findTimes.length >= 20) return true;
  s.data.findTimes.push(now);
  return false;
}
const pushLog = (room, socket, text) => {
  room.log.push({ w: socket.data.idx, text });
  if (room.log.length > (isGroup(room) ? 20 : 12)) room.log.shift();
};

io.on("connection", (socket) => {
  // opts (all optional): { mode: "pair" | "group", campus: "<id>", sameCampus: true | false }
  socket.on("find", (opts) => {
    if (findLimited(socket)) return socket.emit("slow-down");
    const o = opts && typeof opts === "object" ? opts : {};
    const campus = typeof o.campus === "string" && CAMPUS_IDS.has(o.campus) ? o.campus : null;
    socket.data.campus = campus;
    socket.data.sameCampus = !!campus && campus !== "other" && o.sameCampus === true;
    if (o.mode === "group") findGroup(socket); else findPartner(socket);
  });
  socket.on("leave", () => leave(socket));

  socket.on("message", (text, ack) => {
    const room = socket.data.room;
    const nack = () => { if (typeof ack === "function") ack(null); }; // tells the sender it was not delivered
    if (!room || typeof text !== "string") return nack();
    if (rateLimited(socket)) { socket.emit("slow-down"); return nack(); }
    const clean = cleanMessage(text.slice(0, 2000), cfg.maxLen);
    if (!clean) return nack();
    if (clean.text === socket.data.lastText) {
      if (++socket.data.dups >= 3) { socket.emit("slow-down"); return nack(); }
    } else { socket.data.lastText = clean.text; socket.data.dups = 0; }

    room.lastActivity = Date.now();
    pushLog(room, socket, clean.text);
    const id = ++room.seq;
    const payload = isGroup(room) ? { id, text: clean.text, from: socket.data.idx } : { id, text: clean.text };
    for (const m of peersOf(socket)) m.emit("message", payload);
    if (typeof ack === "function") ack({ ...clean, id });
  });

  // Voice message: relayed live, never stored. Reports only keep a "[voice message]" marker.
  socket.on("voice", (d, ack) => {
    const room = socket.data.room;
    const reply = (r) => { if (typeof ack === "function") ack(r); };
    if (!room || !d || typeof d !== "object") return reply({ error: "bad" });
    const audio = d.audio, dur = Number(d.dur);
    const mime = typeof d.mime === "string" ? d.mime.split(";")[0].trim().toLowerCase() : "";
    if (!Buffer.isBuffer(audio) || audio.length > cfg.maxVoiceBytes || !VOICE_MIMES.has(mime) ||
        !(dur >= 0.3 && dur <= cfg.maxVoiceSec + 1) || !looksLikeAudio(audio)) return reply({ error: "bad" });
    if (voiceLimited(socket)) return reply({ error: "slow" });

    room.lastActivity = Date.now();
    pushLog(room, socket, `[voice message ${Math.round(dur)}s]`);
    const id = ++room.seq;
    const payload = { id, audio, mime, dur: Math.min(dur, cfg.maxVoiceSec) };
    if (isGroup(room)) payload.from = socket.data.idx;
    for (const m of peersOf(socket)) m.emit("voice", payload);
    reply({ id });
  });

  // "I have seen everything up to message id N" (1-on-1 only; groups have no read receipts)
  socket.on("seen", (id) => {
    const room = socket.data.room;
    if (!room || isGroup(room) || !Number.isInteger(id) || id < 1 || id > room.seq || lightLimited(socket)) return;
    for (const m of peersOf(socket)) m.emit("seen", id);
  });

  // Reaction to one message; emoji null removes it.
  socket.on("react", (id, emoji) => {
    const room = socket.data.room;
    if (!room || !Number.isInteger(id) || id < 1 || id > room.seq || lightLimited(socket)) return;
    if (emoji !== null && !REACTIONS.has(emoji)) return;
    room.lastActivity = Date.now();
    const args = isGroup(room) ? ["react", id, emoji, socket.data.idx] : ["react", id, emoji];
    for (const m of peersOf(socket)) m.emit(...args);
  });

  socket.on("typing", (on) => {
    const room = socket.data.room;
    if (!room) return;
    room.lastActivity = Date.now();
    const args = isGroup(room) ? ["typing", !!on, socket.data.idx] : ["typing", !!on];
    for (const m of peersOf(socket)) m.emit(...args);
  });

  // In a group the reporter names who they are reporting (target = that stranger's number).
  socket.on("report", (reason, targetIdx) => {
    const room = socket.data.room;
    if (!room || socket.data.reportsMade >= 5) return;
    const target = isGroup(room)
      ? room.members.find((m) => m !== socket && m.data.idx === targetIdx)
      : peersOf(socket)[0];
    if (!target) return;
    socket.data.reportsMade++;
    reason = REASONS.has(reason) ? reason : "other";
    const me = socket.data.idx, them = target.data.idx, key = target.data.deviceKey;

    appendReport(cfg.dataDir, {
      time: new Date().toISOString(), reason, mode: room.kind,
      reporter: socket.data.deviceKey, reported: key, reportedCampus: target.data.campus,
      messages: room.log.map((m) => ({ from: m.w === me ? "reporter" : m.w === them ? "reported" : "other", text: m.text })),
    });

    const r = reports.get(key) || { reporters: new Set(), first: Date.now() };
    if (Date.now() - r.first > cfg.reportWindowMs) { r.reporters.clear(); r.first = Date.now(); }
    r.reporters.add(socket.data.deviceKey);
    reports.set(key, r);

    leave(socket);
    socket.emit("reported");

    if (r.reporters.size >= cfg.reportsToBan) {
      const ms = bans.ban(key);
      reports.delete(key);
      log("ban", { key, minutes: Math.round(ms / 60000), reason });
      target.emit("banned", { minutes: Math.round(ms / 60000) });
      target.disconnect(true);
    }
  });

  socket.on("disconnect", () => {
    leave(socket);
    const ip = socket.data.ip;
    const n = (connsPerIp.get(ip) || 1) - 1;
    if (n <= 0) connsPerIp.delete(ip); else connsPerIp.set(ip, n);
  });
});

// ---- Background jobs ----
setInterval(() => io.emit("online", io.engine.clientsCount), 5000).unref();

setInterval(() => { // close chats and groups where nobody has typed for IDLE_MINUTES
  const now = Date.now();
  for (const room of [...rooms]) {
    if (now - room.lastActivity > cfg.idleMs) dissolve(room, "idle");
  }
}, 30000).unref();

setInterval(() => {
  bans.sweep();
  const now = Date.now();
  for (const [k, v] of reports) if (now - v.first > cfg.reportWindowMs) reports.delete(k);
  for (const [ip, v] of connRate) if (now - v.start > 60000) connRate.delete(ip);
}, 60000).unref();

setInterval(() => { log("stats", stats()); loop.reset(); }, 5 * 60 * 1000).unref();

// ---- Start / stop ----
server.listen(cfg.port, cfg.host, () =>
  log("listening", { host: cfg.host, port: cfg.port, bdOnly: cfg.bdOnly, badWords: badCount, production: cfg.production }));

function shutdown(signal) {
  log("shutdown", { signal });
  io.emit("server-restart");
  bans.saveNow();
  setTimeout(() => process.exit(0), 1500).unref();
  server.close();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => log("unhandledRejection", { error: String(e) }));

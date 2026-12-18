// Starts a real server and checks matching, filters, limits, reports and bans.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4010;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "op-"));
const srv = spawn("node", ["server.js"], { env: { ...process.env, PORT, DATA_DIR, ADMIN_TOKEN: "t0ken", HASH_SALT: "test" }, stdio: "inherit" });
const url = `http://localhost:${PORT}`;
const fail = (m) => { console.error("FAIL:", m); srv.kill(); process.exit(1); };
const check = (c, m) => { if (!c) fail(m); console.log("ok:", m); };
const once = (s, ev) => new Promise((r) => s.once(ev, r));
const id = (n) => "device-" + String(n).padStart(12, "0");
const user = async (n) => { const s = io(url, { auth: { deviceId: id(n), adult: true }, reconnection: false }); await once(s, "connect"); return s; };
const connectError = (n, auth) => new Promise((r) => { const s = io(url, { auth, reconnection: false }); s.once("connect_error", (e) => { s.close(); r(e.message); }); });
const msg = (s, t) => new Promise((r) => s.emit("message", t, r));
const match = async (x, y) => { x.emit("find"); await once(x, "waiting"); y.emit("find"); await Promise.all([once(x, "matched"), once(y, "matched")]); };

setTimeout(async () => {
  const a = await user(1), b = await user(2);
  await match(a, b);
  check(true, "two users matched");

  const got = once(b, "message");
  await msg(a, "hello from A");
  const gm = await got;
  check(gm.text === "hello from A" && Number.isInteger(gm.id), "message relayed with an id");

  // seen + reactions
  const seenP = once(a, "seen");
  b.emit("seen", gm.id);
  check((await seenP) === gm.id, "seen receipt relayed to sender");
  const reactP = new Promise((r) => a.once("react", (id, e) => r([id, e])));
  b.emit("react", gm.id, "❤️");
  const [rid, remoji] = await reactP;
  check(rid === gm.id && remoji === "❤️", "reaction relayed");
  let bogus = false; a.once("react", () => (bogus = true)); a.once("seen", () => (bogus = true));
  b.emit("react", gm.id, "💣"); b.emit("react", 9999, "👍"); b.emit("seen", 9999); b.emit("seen", "x");
  await new Promise((r) => setTimeout(r, 200));
  check(!bogus, "unknown emoji / unknown ids are ignored");

  // voice
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 1)]);
  const gotVoice = once(b, "voice");
  const vack = await new Promise((r) => a.emit("voice", { audio: webm, mime: "audio/webm;codecs=opus", dur: 3.2 }, r));
  const gv = await gotVoice;
  check(Number.isInteger(vack.id) && gv.id === vack.id && Buffer.from(gv.audio).equals(webm) && gv.mime === "audio/webm", "voice message relayed");
  const badVoice = await new Promise((r) => a.emit("voice", { audio: Buffer.alloc(3000, 7), mime: "audio/webm", dur: 2 }, r));
  check(badVoice.error === "bad", "voice with non-audio bytes rejected");
  const bigVoice = await new Promise((r) => a.emit("voice", { audio: Buffer.concat([webm, Buffer.alloc(600 * 1024)]), mime: "audio/webm", dur: 2 }, r));
  check(bigVoice.error === "bad", "oversized voice rejected");


  const ack = await msg(a, "call me 01712-345678 or visit www.scam.com or a@b.com");
  check(ack.masked && !/0171|scam|a@b/.test(ack.text), "phone, link and email hidden");
  const ack2 = await msg(a, "নম্বর ০১৭১২৩৪৫৬৭৮");
  check(ack2.masked, "Bangla-digit phone hidden");
  const ack3 = await msg(b, "Bangla text আমি ভালো আছি stays");
  check(!ack3.masked, "normal Bangla text untouched");

  await new Promise((r) => setTimeout(r, 4100));
  const long = once(a, "message");
  await msg(b, "x y ".repeat(300));
  check((await long).text.length <= 500, "length capped at 500");

  await new Promise((r) => setTimeout(r, 4100));
  let slow = false; a.once("slow-down", () => (slow = true));
  for (let i = 0; i < 8; i++) a.emit("message", "spam " + i);
  await new Promise((r) => setTimeout(r, 300));
  check(slow, "rate limit triggers");

  a.emit("leave");
  await once(b, "partner-left");
  check(true, "partner-left delivered");
  a.close(); b.close();

  check((await connectError(90, { deviceId: id(90) })) === "adult", "rejects users without 18+ confirmation");
  check((await connectError(91, { adult: true, deviceId: "x" })) === "bad-auth", "rejects bad device id");

  // 3 different reporters -> ban
  const bad = await user(100);
  let banned = false; bad.once("banned", () => (banned = true));
  for (const n of [101, 102, 103]) {
    const r = await user(n);
    bad.emit("find"); await once(bad, "waiting");
    r.emit("find"); await Promise.all([once(bad, "matched"), once(r, "matched")]);
    const left = once(bad, "partner-left"), done = once(r, "reported");
    r.emit("report", "harassment");
    await Promise.all([left, done]);
    r.close();
  }
  await new Promise((r) => setTimeout(r, 300));
  check(banned, "3 reports from different devices ban the user");
  check((await connectError(100, { deviceId: id(100), adult: true })) === "banned", "banned device cannot reconnect");
  const reports = fs.readFileSync(path.join(DATA_DIR, "reports.jsonl"), "utf8").trim().split("\n");
  check(reports.length === 3 && JSON.parse(reports[0]).reason === "harassment", "reports saved for review");

  const stats = await fetch(url + "/admin/stats", { headers: { "x-admin-token": "t0ken" } }).then((r) => r.json());
  check(stats.activeBans === 1, "admin stats work with token");
  check((await fetch(url + "/admin/stats")).status === 404, "admin stats hidden without token");
  check((await fetch(url + "/healthz").then((r) => r.json())).ok, "healthz ok");
  check((await fetch(url + "/privacy")).status === 200 && (await fetch(url + "/terms")).status === 200, "privacy and terms pages served");


  // ---- Campus matching ----
  const find = (x, opts) => x.emit("find", opts);
  const gotNothing = async (x, ev, ms = 300) => { let hit = false; x.once(ev, () => (hit = true)); await new Promise((r) => setTimeout(r, ms)); x.removeAllListeners(ev); return !hit; };
  const e1 = await user(201), d1 = await user(202), e2 = await user(203);
  find(e1, { campus: "ewu", sameCampus: true }); await once(e1, "waiting");
  find(d1, { campus: "du", sameCampus: true }); await once(d1, "waiting");
  check(await gotNothing(d1, "matched"), "campus-only users from different campuses are not matched");
  const m1 = once(e1, "matched"), m2 = once(e2, "matched");
  find(e2, { campus: "ewu", sameCampus: true });
  const [pe1, pe2] = await Promise.all([m1, m2]);
  check(pe1.mode === "pair" && pe1.campus === "ewu" && pe2.campus === "ewu", "same-campus users matched and see the campus");
  const anyE = await user(204);
  find(anyE, { campus: "ewu", sameCampus: false }); await once(anyE, "waiting");
  check(await gotNothing(anyE, "matched"), "someone open to anyone is not forced onto a campus-only user from another campus");
  d1.close(); // the DU-only user would otherwise be first in line for the next DU user
  await new Promise((r) => setTimeout(r, 100));
  const anyD = await user(205);
  const mA = once(anyD, "matched"), mB = once(anyE, "matched");
  find(anyD, { campus: "du", sameCampus: false });
  const [pd] = await Promise.all([mA, mB]);
  check(pd.campus === "ewu", "open users match each other across campuses and see the other campus");
  const bz1 = await user(206), bz2 = await user(207);
  find(bz1, { campus: "nonsense", sameCampus: true }); await once(bz1, "waiting");
  const mz = once(bz2, "matched");
  find(bz2, {});
  const pz = await mz;
  check(pz.campus === null, "unknown campus id is ignored and does not restrict matching");
  [e1, d1, e2, anyE, anyD, bz1, bz2].forEach((x) => x.close());

  // ---- Group chat (3-4 people) ----
  const G = [];
  for (const n of [301, 302, 303, 304, 305]) G.push(await user(n));
  const [g1, g2, g3, g4, g5] = G;
  find(g1, { mode: "group" });
  const w1 = await once(g1, "waiting");
  check(w1.mode === "group" && w1.have === 1 && w1.need === 3, "first group seeker waits (1 of 3)");
  find(g2, { mode: "group" }); await once(g2, "waiting");
  const gmP = [g1, g2, g3].map((x) => once(x, "matched"));
  find(g3, { mode: "group" });
  const gmatched = await Promise.all(gmP);
  check(gmatched.every((m) => m.mode === "group" && m.members.length === 3) && new Set(gmatched.map((m) => m.you)).size === 3, "3 people form a group with distinct numbers");

  const f2 = once(g2, "message"), f3 = once(g3, "message");
  let echo = false; g1.once("message", () => (echo = true));
  const gack = await msg(g1, "hello group");
  const [r2, r3] = await Promise.all([f2, f3]);
  check(r2.text === "hello group" && r2.from === gmatched[0].you && r3.from === r2.from && !echo && gack.id === r2.id, "group message reaches everyone else with the sender number");

  const typ = new Promise((r) => g3.once("typing", (o, f) => r([o, f]))); g1.emit("typing", true);
  const [on, from] = await typ;
  check(on === true && from === gmatched[0].you, "group typing carries who is typing");

  const rr = new Promise((r) => g1.once("react", (id, e, f) => r([id, e, f])));
  g2.emit("react", r2.id, "😂");
  const [rid2, re2, rf2] = await rr;
  check(rid2 === r2.id && re2 === "😂" && rf2 === gmatched[1].you, "group reaction carries who reacted");

  let seenLeak = false; g1.once("seen", () => (seenLeak = true));
  g2.emit("seen", r2.id);
  await new Promise((r) => setTimeout(r, 200));
  check(!seenLeak, "no read receipts inside groups");

  const joined = [g1, g2, g3].map((x) => once(x, "member-joined"));
  const j4 = once(g4, "matched");
  find(g4, { mode: "group" });
  const j4m = await j4; await Promise.all(joined);
  check(j4m.members.length === 4 && j4m.you === 4, "a 4th person joins the open group");

  find(g5, { mode: "group" });
  const w5 = await once(g5, "waiting");
  check(w5.have === 1, "a 5th person waits because the group is full");

  const left = [g1, g2, g3].map((x) => once(x, "member-left"));
  const filled = once(g5, "matched");
  g4.emit("leave");
  const lft = await Promise.all(left);
  const f5 = await filled;
  check(lft.every((i) => i === 4) && f5.members.length === 4, "when someone leaves, the waiting person takes the free seat");

  const grp = await user(310), grp2 = await user(311), grp3 = await user(312);
  find(grp, { mode: "group", campus: "ewu", sameCampus: true }); await once(grp, "waiting");
  find(grp2, { mode: "group", campus: "du", sameCampus: true }); await once(grp2, "waiting");
  find(grp3, { mode: "group", campus: "ewu", sameCampus: true }); await once(grp3, "waiting");
  check(await gotNothing(grp, "matched"), "campus-only group does not start with a mixed campus");
  [grp, grp2, grp3].forEach((x) => x.close());

  // report one person inside a group
  const before = fs.readFileSync(path.join(DATA_DIR, "reports.jsonl"), "utf8").trim().split("\n").length;
  const bad1 = gmatched[0].you;
  const repDone = once(g2, "reported");
  g2.emit("report", "spam", bad1);
  await repDone;
  await new Promise((r) => setTimeout(r, 200)); // the report file is written asynchronously
  const rl = fs.readFileSync(path.join(DATA_DIR, "reports.jsonl"), "utf8").trim().split("\n");
  const last = JSON.parse(rl[rl.length - 1]);
  check(rl.length === before + 1 && last.mode === "group" && last.messages.some((m) => m.from === "reported" && m.text === "hello group"), "report in a group names the reported person");
  g2.emit("report", "spam", 99);
  await new Promise((r) => setTimeout(r, 150));
  check(fs.readFileSync(path.join(DATA_DIR, "reports.jsonl"), "utf8").trim().split("\n").length === rl.length, "report with an unknown stranger number is ignored");

  // group falls apart when only one person is left
  const ended = once(g5, "group-ended");
  g1.emit("leave"); g3.emit("leave");
  await ended;
  check(true, "last person is told the group has ended");
  G.forEach((x) => x.close());

  console.log("ALL PASSED");
  srv.kill();
  process.exit(0);
}, 800);

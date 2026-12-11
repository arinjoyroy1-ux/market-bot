// MARKET BOT – Netlify app core: login page, dashboard, broker logins, snapshots, emails and notifications.
// Used by netlify/functions/app.mjs (the website) and netlify/functions/tick.mjs (the schedule).
import {getStore} from "@netlify/blobs";
import {APP_HTML, LOGIN_HTML, ICON_B64} from "./html.mjs";


function makeEnv() {
  const st = getStore({name: "market-bot", consistency: "strong"});
  const MB = {get: (k, t) => t === "json" ? st.get(k, {type: "json"}) : st.get(k), put: (k, v) => st.set(k, v), delete: k => st.delete(k)};
  return {...process.env, MB, APP_URL: process.env.URL ? process.env.URL + "/" : ""};
}

const ZCOLS = ["source", "date", "time", "index", "expiry", "spot", "chg_pct", "max_ce_strike", "max_ce_oi_lakh",
  "max_pe_strike", "max_pe_oi_lakh", "atm", "atm_ce", "atm_pe", "atm_total", "call_oi_lakh", "put_oi_lakh", "pcr",
  "fut", "fut_vwap", "atm_ce_vwap", "atm_pe_vwap", "options_signal", "vwap_view", "comment"];
const ICOLS = [...ZCOLS.slice(0, 18), "comment"];
const COLS = {INDmoney: ICOLS, Zerodha: ZCOLS};
const IDX = [{label: "NIFTY 50", step: 50, kspot: "NSE:NIFTY 50"}, {label: "SENSEX", step: 100, kspot: "BSE:SENSEX"}];
const EACH_SIDE = 40, CHART_SIDE = 15;

/* ---------------- small helpers ---------------- */
const ist = (d = new Date()) => {
  const t = new Date(d.getTime() + 330 * 60000), iso = t.toISOString();
  return {date: iso.slice(0, 10), hm: iso.slice(11, 16), min: t.getUTCHours() * 60 + t.getUTCMinutes(), wd: t.getUTCDay(), iso: d.toISOString()};
};
const f2 = x => x == null || !Number.isFinite(x) ? "n/a" : x.toFixed(2);
const fs = x => x == null || !Number.isFinite(x) ? "n/a" : String(+x);
const num = (q, ...keys) => { for (const k of keys) { const v = q?.[k]; if (v !== undefined && v !== null && v !== "" && Number.isFinite(+v)) return +v; } return null; };
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), {status, headers: {"content-type": "application/json", "cache-control": "no-store", ...h}});
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const short = e => String(e?.message || e).replace(/\s+/g, " ").slice(0, 140);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const enc = new TextEncoder();
async function hmac(key, msg, hash = "SHA-256") {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, {name: "HMAC", hash}, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, typeof msg === "string" ? enc.encode(msg) : msg);
}
const kvGet = (env, k) => env.MB.get(k, "json");
const kvPut = (env, k, v, ttl) => env.MB.put(k, JSON.stringify(v), ttl ? {expirationTtl: ttl} : undefined);

async function addLog(env, text) {
  const log = (await kvGet(env, "log")) || [];
  log.unshift({at: new Date(Date.now() + 330 * 60000).toISOString().slice(5, 16).replace("T", " ").replace(/^(\d\d)-(\d\d)/, (m, mo, d) => `${d}/${mo}`), text: String(text).slice(0, 200)});
  await kvPut(env, "log", log.slice(0, 40));
}

/* ---------------- app password (cookie) ---------------- */
async function makeCookie(env) {
  const exp = String(Date.now() + 30 * 86400000);
  return `mb=${exp}.${hex(await hmac(env.APP_PASSWORD, exp))}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`;
}
async function authed(req, env) {
  if (!env.APP_PASSWORD) return false;
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)mb=(\d+)\.([0-9a-f]{64})/);
  if (!m || +m[1] < Date.now()) return false;
  return hex(await hmac(env.APP_PASSWORD, m[1])) === m[2];
}

/* ---------------- brokers ---------------- */
class ApiError extends Error { constructor(m, status = 0, kind = "") { super(m); this.status = status; this.kind = kind; } }

const kite = (env, token) => ({
  async req(method, path, body) {
    const h = {"X-Kite-Version": "3"};
    if (token) h.Authorization = `token ${env.KITE_API_KEY}:${token}`;
    if (body) h["Content-Type"] = "application/x-www-form-urlencoded";
    const r = await fetch("https://api.kite.trade" + path, {method, headers: h, body});
    let j = {};
    try { j = await r.json(); } catch (e) { throw new ApiError(`Kite HTTP ${r.status}`, r.status); }
    if (!r.ok || j.status === "error") throw new ApiError(j.message || `Kite HTTP ${r.status}`, r.status, j.error_type || "");
    return j.data;
  },
  profile() { return this.req("GET", "/user/profile"); },
  async quote(ids) {
    const out = {};
    for (let i = 0; i < ids.length; i += 250) Object.assign(out, await this.req("GET", "/quote?" + ids.slice(i, i + 250).map(x => "i=" + encodeURIComponent(x)).join("&")));
    return out;
  },
  async session(requestToken) {
    const checksum = hex(await crypto.subtle.digest("SHA-256", enc.encode(env.KITE_API_KEY + requestToken + env.KITE_API_SECRET)));
    return this.req("POST", "/session/token", new URLSearchParams({api_key: env.KITE_API_KEY, request_token: requestToken, checksum}).toString());
  },
});

const ind = token => ({
  async get(path) {
    if (!token) throw new ApiError("not logged in", 401);
    const r = await fetch("https://api.indstocks.com" + path, {headers: {Authorization: token, Accept: "application/json"}});
    const text = await r.text();
    if (!r.ok) throw new ApiError(`INDmoney HTTP ${r.status}: ${text.slice(0, 120)}`, r.status);
    return JSON.parse(text);
  },
  profile() { return this.get("/user/profile"); },
  async quotes(codes) {
    const out = {};
    for (let i = 0; i < codes.length; i += 500) Object.assign(out, await this.tolerant(codes.slice(i, i + 500)));
    return out;
  },
  async tolerant(codes) {  // one unquotable code fails the whole batch with "Invalid scrip": split and retry
    if (!codes.length) return {};
    try { return (await this.get("/market/quotes/full?scrip-codes=" + codes.join(","))).data || {}; }
    catch (e) {
      if (!/Invalid scrip/.test(e.message)) throw e;
      if (codes.length === 1) return {};
      const m = codes.length >> 1;
      return {...(await this.tolerant(codes.slice(0, m))), ...(await this.tolerant(codes.slice(m)))};
    }
  },
});

async function indToken(clientId, mpin, code) {
  const r = await fetch("https://api.indmoney.com/generate/token", {method: "POST",
    headers: {"x-api-key": clientId.trim(), "Content-Type": "application/json", Accept: "application/json"},
    body: JSON.stringify({mpin: String(mpin).trim(), totp: String(code).trim()})});
  let j = {}; try { j = await r.json(); } catch (e) {}
  if (r.status !== 200 && r.status !== 201) throw new ApiError(j.message || `INDmoney HTTP ${r.status}`, r.status);
  const d = j.data && typeof j.data === "object" ? j.data : j;
  if (!(d.token || d.access_token)) throw new ApiError("no token in INDmoney's reply");
  return d.token || d.access_token;
}

async function totp(secret) {
  const al = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/[\s=]/g, "").toUpperCase()) { const v = al.indexOf(ch); if (v < 0) throw new Error("IND_TOTP_SECRET is not a valid key"); bits += v.toString(2).padStart(5, "0"); }
  const key = new Uint8Array(Math.floor(bits.length / 8)).map((_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2));
  const ctr = Math.floor(Date.now() / 30000), buf = new ArrayBuffer(8), dv = new DataView(buf);
  dv.setUint32(0, Math.floor(ctr / 2 ** 32)); dv.setUint32(4, ctr >>> 0);
  const h = new Uint8Array(await hmac(key, buf, "SHA-1")), o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0");
}

/* ---------------- logins ---------------- */
const zEnabled = env => !!(env.KITE_API_KEY && env.KITE_API_SECRET);
const iEnabled = env => String(env.USE_INDMONEY || "yes").toLowerCase() !== "no";
async function indClientId(env) { return (env.IND_CLIENT_ID || "").trim() || (await kvGet(env, "ind_client")) || ""; }
async function indAuto(env) { return !!(env.IND_MPIN && env.IND_TOTP_SECRET && (await indClientId(env))); }

async function kiteLogin(env, now) {
  if (!zEnabled(env)) return {client: null, ok: false, detail: "Not set up"};
  const t = await kvGet(env, "tok:kite");
  if (!t || t.date !== now.date) return {client: null, ok: false, detail: "Not logged in today"};
  const c = kite(env, t.token);
  try { await c.profile(); return {client: c, ok: true, detail: "Logged in"}; }
  catch (e) { return {client: null, ok: false, detail: e.kind === "TokenException" ? "Session expired – log in again" : `Couldn't confirm login (${short(e)})`}; }
}

async function indLogin(env, now, tryAuto = true) {
  if (!iEnabled(env)) return {client: null, ok: false, detail: "Turned off"};
  const t = await kvGet(env, "tok:ind");
  if (t && t.date === now.date) {
    const c = ind(t.token);
    try { await c.profile(); return {client: c, ok: true, detail: t.auto ? "Logged in automatically" : "Logged in"}; }
    catch (e) { if (!(e.status === 401 || e.status === 403)) return {client: null, ok: false, detail: `Couldn't confirm login (${short(e)})`}; }
  }
  if (tryAuto && await indAuto(env)) {
    try {
      if (Date.now() % 30000 > 27000) await new Promise(r => setTimeout(r, 3500));  // don't send a code about to change
      const tok = await indToken(await indClientId(env), env.IND_MPIN, await totp(env.IND_TOTP_SECRET));
      const c = ind(tok); await c.profile();
      await kvPut(env, "tok:ind", {token: tok, date: now.date, auto: true});
      await addLog(env, "INDmoney logged in automatically");
      return {client: c, ok: true, detail: "Logged in automatically"};
    } catch (e) { return {client: null, ok: false, detail: `Automatic login failed: ${short(e)}`}; }
  }
  return {client: null, ok: false, detail: t ? "Login expired – logins last one day" : "Not logged in"};
}


/* ---------------- today's option list, prepared on the server ---------------- */
const MONS = {JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12};
function isoDate(v) {
  v = String(v || "").trim(); let m;
  if ((m = v.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = v.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3})[A-Za-z]*[-\/ ](\d{2,4})/))) { const mo = MONS[m[2].toUpperCase()], y = m[3].length === 2 ? "20" + m[3] : m[3]; return mo ? `${y}-${String(mo).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null; }
  if ((m = v.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/))) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  if ((m = v.match(/^(\d{4})(\d{2})(\d{2})$/))) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}
function parseCSV(text) {
  const lines = text.split(/\r?\n/), split = l => {
    if (!l.includes('"')) return l.split(",");
    const out = []; let f = "", q = false;
    for (let i = 0; i < l.length; i++) { const c = l[i];
      if (q) { if (c === '"') { if (l[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true; else if (c === ",") { out.push(f); f = ""; } else f += c; }
    out.push(f); return out;
  };
  const h = split(lines.shift() || "").map(x => x.trim());
  return {h, rows: lines, split};
}
async function prepKiteList(env, token, today) {
  const out = {};
  for (const [label, exch, name] of [["NIFTY 50", "NFO", "NIFTY"], ["SENSEX", "BFO", "SENSEX"]]) {
    const r = await fetch("https://api.kite.trade/instruments/" + exch, {headers: {"X-Kite-Version": "3", Authorization: `token ${env.KITE_API_KEY}:${token}`}});
    if (!r.ok) throw new Error(`Kite instrument list ${r.status}`);
    const {h, rows, split} = parseCSV(await r.text()), ix = k => h.indexOf(k);
    const [iN, iT, iE, iS, iY] = [ix("name"), ix("tradingsymbol"), ix("expiry"), ix("strike"), ix("instrument_type")];
    const opts = [], futs = [];
    for (const line of rows) {
      if (!line.includes(name)) continue;
      const c = split(line);
      if ((c[iN] || "").replace(/"/g, "") !== name || !(c[iE] >= today)) continue;
      if (c[iY] === "CE" || c[iY] === "PE") opts.push([c[iE], +c[iS], c[iY], exch + ":" + c[iT]]);
      else if (c[iY] === "FUT") futs.push([c[iE], exch + ":" + c[iT]]);
    }
    const exps = [...new Set(opts.map(o => o[0]))].sort().slice(0, 2);
    out[label] = {expiries: exps.map(e => ({e, legs: opts.filter(o => o[0] === e).map(o => [o[1], o[2], o[3]])})), futs: futs.sort((a, b) => a[0].localeCompare(b[0])).slice(0, 2)};
  }
  return out;
}
async function prepIndList(token, today) {
  const get = async src => { const r = await fetch("https://api.indstocks.com/market/instruments?source=" + src, {headers: {Authorization: token}}); if (!r.ok) throw new Error(`INDmoney instrument list ${r.status}`); return parseCSV(await r.text()); };
  const fno = await get("fno"), idx = await get("index");
  const out = {};
  for (const ix of [{label: "NIFTY 50", key: "NIFTY", exch: "NSE", seg: "NFO", idx: "NIDX", names: ["NIFTY 50", "NIFTY"]},
                    {label: "SENSEX", key: "SENSEX", exch: "BSE", seg: "BFO", idx: "BIDX", names: ["SENSEX", "S&P BSE SENSEX", "BSE SENSEX"]}]) {
    const H = idx.h, sid = H.indexOf("SECURITY_ID"), ex = H.indexOf("EXCH");
    const irow = idx.rows.map(idx.split).find(c => (c[ex] || "").trim().toUpperCase() === ix.exch && c.some(v => ix.names.includes(String(v).trim().toUpperCase())));
    const F = fno.h, [fE, fT, fO, fD, fS, fI] = ["EXCH", "TRADING_SYMBOL", "OPTION_TYPE", "EXPIRY_DATE", "STRIKE_PRICE", "SECURITY_ID"].map(k => F.indexOf(k));
    const legs = [];
    for (const line of fno.rows) {
      if (!line.includes(ix.key)) continue;
      const c = fno.split(line), ts = (c[fT] || "").trim(), root = (ts.includes("-") ? ts.split("-")[0] : ts).trim().toUpperCase(), t = (c[fO] || "").trim().toUpperCase();
      if ((c[fE] || "").trim().toUpperCase() !== ix.exch || root !== ix.key || (t !== "CE" && t !== "PE")) continue;
      const e = isoDate(c[fD]), s = +c[fS];
      if (e && e >= today && Number.isFinite(s)) legs.push([e, s, t, ix.seg + "_" + (c[fI] || "").trim()]);
    }
    const exps = [...new Set(legs.map(l => l[0]))].sort().slice(0, 2);
    out[ix.label] = {spot: irow ? ix.idx + "_" + irow[sid].trim() : null, expiries: exps.map(e => ({e, legs: legs.filter(l => l[0] === e).map(l => [l[1], l[2], l[3]])}))};
  }
  return out;
}
async function ensureList(env, source, now, force = false) {
  const list = await kvGet(env, "contracts:" + source);
  if (list && list.date === now.date && !force) return list;
  try {
    const t = await kvGet(env, source === "Zerodha" ? "tok:kite" : "tok:ind");
    if (!t || t.date !== now.date) return list;
    const idx = source === "Zerodha" ? await prepKiteList(env, t.token, now.date) : await prepIndList(t.token, now.date);
    const fresh = {date: now.date, idx};
    await kvPut(env, "contracts:" + source, fresh);
    return fresh;
  } catch (e) { await addLog(env, `${source} option list not updated (${short(e)})`); return list; }
}

/* ---------------- calculations ---------------- */
function chainFigures(by, spot) {
  const strikes = Object.keys(by).map(Number).sort((a, b) => a - b);
  const both = strikes.filter(s => by[s].CE && by[s].PE);
  const atm = (both.length ? both : strikes).reduce((a, b) => Math.abs(b - spot) < Math.abs(a - spot) ? b : a);
  const ce = by[atm].CE?.ltp ?? null, pe = by[atm].PE?.ltp ?? null;
  let mce = null, mpe = null, ct = 0, pt = 0;
  for (const s of strikes) {
    if (by[s].CE) { ct += by[s].CE.oi; if (mce === null || by[s].CE.oi > by[mce].CE.oi) mce = s; }
    if (by[s].PE) { pt += by[s].PE.oi; if (mpe === null || by[s].PE.oi > by[mpe].PE.oi) mpe = s; }
  }
  const i = strikes.indexOf(atm);
  const chain = {atm, spot, strikes: strikes.slice(Math.max(0, i - CHART_SIDE), i + CHART_SIDE + 1).map(s => [s, +((by[s].CE?.oi || 0) / 1e5).toFixed(2), +((by[s].PE?.oi || 0) / 1e5).toFixed(2)])};
  const row = {atm: fs(atm), atm_ce: f2(ce), atm_pe: f2(pe), atm_total: ce != null && pe != null ? f2(ce + pe) : "n/a",
    max_ce_strike: fs(mce), max_ce_oi_lakh: mce !== null ? f2(by[mce].CE.oi / 1e5) : "n/a",
    max_pe_strike: fs(mpe), max_pe_oi_lakh: mpe !== null ? f2(by[mpe].PE.oi / 1e5) : "n/a",
    call_oi_lakh: f2(ct / 1e5), put_oi_lakh: f2(pt / 1e5), pcr: f2(ct ? pt / ct : null)};
  return {row, atm, chain};
}

function vwapView(fut, fv, ce, cv, pe, pv) {
  if ([fut, fv, ce, cv, pe, pv].some(x => x == null)) return ["n/a", "n/a", "VWAP view: n/a – VWAP not available yet for the future or ATM options."];
  const g = (p, v) => (p - v) / v * 100, fg = g(fut, fv), cg = g(ce, cv), pg = g(pe, pv);
  const fsig = fg > 0.05 ? "Up" : fg < -0.05 ? "Down" : "Flat";
  const opt = ce === cv || pe === pv || (cg < 0 && pg < 0) ? "Sideways" : cg > 0 && pg < 0 ? "Bullish" : pg > 0 && cg < 0 ? "Bearish" : "Big move";
  const view = opt === "Bullish" ? {Up: "Bullish", Flat: "Mildly bullish", Down: "Sideways (mixed signals)"}[fsig]
    : opt === "Bearish" ? {Down: "Bearish", Flat: "Mildly bearish", Up: "Sideways (mixed signals)"}[fsig]
    : opt === "Sideways" ? "Sideways" : "Big move / rising volatility, " + {Up: "leaning bullish", Down: "leaning bearish", Flat: "direction unclear"}[fsig];
  const side = x => `${Math.abs(x).toFixed(1)}% ${x >= 0 ? "above" : "below"}`;
  const why = opt === "Sideways" ? (cg < 0 && pg < 0 ? "both premiums below VWAP, decaying" : "a premium sits exactly at VWAP")
    : opt === "Big move" ? "both premiums above VWAP" : `CE ${side(cg)} VWAP, PE ${side(pg)}`;
  return [opt, view, `VWAP view: ${view} – ATM options ${opt} (${why}); futures ${fsig} (${Math.abs(fg).toFixed(2)}% ${fg >= 0 ? "above" : "below"}).`];
}

function emptyRow(source, label, now, note) {
  const r = Object.fromEntries(COLS[source].map(c => [c, "n/a"]));
  return Object.assign(r, {source, date: now.date, time: now.hm, index: label, comment: note});
}

function pickLegs(list, spot, step, today) {
  const ex = (list?.expiries || []).find(x => x.e >= today);
  if (!ex) return null;
  const strikes = [...new Set(ex.legs.map(l => l[0]))];
  const atm = strikes.reduce((a, b) => Math.abs(b - spot) < Math.abs(a - spot) ? b : a);
  return {expiry: ex.e, legs: ex.legs.filter(l => Math.abs(l[0] - atm) <= EACH_SIDE * step + 1e-6)};
}
const dmy = e => { const [y, m, d] = e.split("-"); return `${d}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+m - 1]}`; };
const dateOf = v => (String(v || "").match(/^\d{4}-\d{2}-\d{2}/) || [null])[0];

async function zFetch(client, list, now) {
  const spots = await client.quote(IDX.map(x => x.kspot));
  const nd = dateOf(spots["NSE:NIFTY 50"]?.timestamp || spots["NSE:NIFTY 50"]?.last_trade_time);
  if (nd && nd !== now.date) throw new Error("CLOSED");
  const rows = [], chains = {};
  for (const ix of IDX) {
    try {
      const sq = spots[ix.kspot]; if (!sq) throw new Error("spot quote unavailable");
      const spot = +sq.last_price, L = list?.idx?.[ix.label];
      const pick = pickLegs(L, spot, ix.step, now.date); if (!pick) throw new Error("today's option list is missing – open the app once");
      const futs = (L.futs || []).filter(f => f[0] >= now.date);
      const q = await client.quote([...pick.legs.map(l => l[2]), ...futs.map(f => f[1])]);
      const vw = x => x && x.average_price && x.volume && dateOf(x.last_trade_time) === now.date ? +x.average_price : null;
      const by = {}, raw = {};
      for (const [s, t, id] of pick.legs) if (q[id]) { (by[s] ||= {})[t] = {ltp: num(q[id], "last_price"), oi: num(q[id], "oi") || 0}; (raw[s] ||= {})[t] = q[id]; }
      if (!Object.keys(by).length) throw new Error("no option prices returned");
      const {row, atm, chain} = chainFigures(by, spot);
      let fut = null, fv = null;
      for (const [, id] of futs) if (vw(q[id])) { fut = +q[id].last_price; fv = vw(q[id]); break; }
      if (fut == null && futs[0] && q[futs[0][1]]) fut = +q[futs[0][1]].last_price;
      const ce = num(raw[atm].CE, "last_price"), pe = num(raw[atm].PE, "last_price"), cv = vw(raw[atm].CE), pv = vw(raw[atm].PE);
      let [sig, view, comment] = vwapView(fut, fv, ce, cv, pe, pv);
      const m = +now.hm.slice(0, 2) * 60 + +now.hm.slice(3);
      comment += m < 585 ? " (early reading, less reliable)" : m > 930 ? " (closing reading)" : "";
      const close = num(sq.ohlc, "close");
      rows.push({source: "Zerodha", date: now.date, time: now.hm, index: ix.label, expiry: dmy(pick.expiry), spot: f2(spot),
        chg_pct: close ? ((spot - close) / close * 100 >= 0 ? "+" : "") + ((spot - close) / close * 100).toFixed(2) : "n/a", ...row,
        fut: f2(fut), fut_vwap: f2(fv), atm_ce_vwap: f2(cv), atm_pe_vwap: f2(pv), options_signal: sig, vwap_view: view, comment});
      chains[ix.label] = chain;
    } catch (e) { rows.push(emptyRow("Zerodha", ix.label, now, short(e))); }
  }
  return {rows, chains};
}

async function iFetch(client, list, now, env) {
  const rows = [], chains = {};
  for (const [n, ix] of IDX.entries()) {
    try {
      const L = list?.idx?.[ix.label];
      const code = (n === 0 ? env.IND_NIFTY_CODE : env.IND_SENSEX_CODE) || L?.spot;
      if (!code) throw new Error("today's option list is missing – open the app once");
      const sq = (await client.quotes([code]))[code] || {};
      const spot = num(sq, "live_price", "ltp"); if (spot == null) throw new Error("spot price unavailable");
      const pick = pickLegs(L, spot, ix.step, now.date); if (!pick) throw new Error("today's option list is missing – open the app once");
      const q = await client.quotes(pick.legs.map(l => l[2]));
      if (n === 0 && Object.keys(q).length && !Object.values(q).some(x => num(x, "volume"))) throw new Error("CLOSED");
      const by = {};
      for (const [s, t, id] of pick.legs) if (q[id]) (by[s] ||= {})[t] = {ltp: num(q[id], "live_price", "ltp"), oi: num(q[id], "oi", "open_interest") || 0};
      if (!Object.keys(by).length) throw new Error("no option prices returned");
      const {row, chain} = chainFigures(by, spot);
      const prev = num(sq, "prev_close", "close");
      rows.push({source: "INDmoney", date: now.date, time: now.hm, index: ix.label, expiry: dmy(pick.expiry), spot: f2(spot),
        chg_pct: prev ? ((spot - prev) / prev * 100 >= 0 ? "+" : "") + ((spot - prev) / prev * 100).toFixed(2) : "n/a", ...row, comment: ""});
      chains[ix.label] = chain;
    } catch (e) { if (e.message === "CLOSED") throw e; rows.push(emptyRow("INDmoney", ix.label, now, short(e))); }
  }
  return {rows, chains};
}

/* ---------------- email + notifications ---------------- */
const MAIN = [["Time", "time"], ["Spot", "spot"], ["Chg%", "chg_pct"], ["Max CE OI", "max_ce"], ["Max PE OI", "max_pe"], ["ATM", "atm"], ["ATM CE", "atm_ce"], ["ATM PE", "atm_pe"], ["CE+PE", "atm_total"], ["Call OI (L)", "call_oi_lakh"], ["Put OI (L)", "put_oi_lakh"], ["PCR", "pcr"]];
const VW = [["Time", "time"], ["Futures", "fut"], ["Fut VWAP", "fut_vwap"], ["ATM", "atm"], ["ATM CE", "atm_ce"], ["CE VWAP", "atm_ce_vwap"], ["ATM PE", "atm_pe"], ["PE VWAP", "atm_pe_vwap"], ["ATM options", "options_signal"], ["VWAP view", "vwap_view"]];
const cell = (r, k) => k === "max_ce" ? `${r.max_ce_strike} (${r.max_ce_oi_lakh}L)` : k === "max_pe" ? `${r.max_pe_strike} (${r.max_pe_oi_lakh}L)` : r[k];
const viewColour = v => { v = (v || "").toLowerCase(); return v.startsWith("big") ? "#d97706" : v.includes("mixed") ? "#6b7280" : v.includes("bullish") ? "#15803d" : v.includes("bearish") ? "#b91c1c" : "#6b7280"; };
const FOOT = {INDmoney: "Source: INDmoney (INDstocks API) option chain (nearest expiry, ±40 strikes around ATM).",
  Zerodha: "Source: Zerodha Kite option chain (nearest expiry, ±40 strikes around ATM). VWAP is Kite's session average price for the nearest-month future and the ATM options; the view describes current prices and is not a prediction or trade advice."};

function buildEmail(source, dayRows, latest, stamp, warn) {
  const F = "font-family:Arial,sans-serif", z = source === "Zerodha";
  const tbl = (rows, cols) => `<table border="1" cellpadding="5" cellspacing="0" style="border-collapse:collapse;text-align:right;${F};font-size:13px"><tr>${cols.map(c => `<th style="background:#e5e7eb">${c[0]}</th>`).join("")}</tr>${rows.map(r => `<tr>${cols.map(c => `<td>${esc(cell(r, c[1]))}</td>`).join("")}</tr>`).join("")}</table>`;
  let html = `<h2 style="${F}">As per ${source}</h2>`, text = [`As per ${source}`, ""];
  if (warn) { html += `<p><b>${esc(warn)}</b></p>`; text.push(warn, ""); }
  for (const cur of latest) {
    const rows = dayRows.filter(r => r.index === cur.index);
    html += `<h3 style="${F}">${esc(cur.index)} – as per ${source} (expiry ${esc(cur.expiry)})</h3>`;
    let c = esc(cur.comment || ""); const v = esc(cur.vwap_view || "");
    if (z && v && v !== "n/a" && c.includes(v)) c = c.replace(v, `<b style="color:${viewColour(v)}">${v}</b>`);
    if (c) html += `<p style="${F}">${c}</p>`;
    html += tbl(rows, MAIN) + (z ? `<p style="${F};margin-top:14px"><b>VWAP</b></p>` + tbl(rows, VW) : "");
    text.push(`${cur.index} (expiry ${cur.expiry})`); if (cur.comment) text.push(cur.comment);
    for (const r of rows) text.push(`${r.time}  spot ${r.spot} (${r.chg_pct}%)  ATM ${r.atm} CE ${r.atm_ce} PE ${r.atm_pe}  PCR ${r.pcr}` + (z ? `  view ${r.vwap_view}` : ""));
    text.push("");
  }
  html += `<p style="color:#6b7280;font-size:12px;${F}">${FOOT[source]}</p>`;
  return {subject: `[As per ${source}] Options snapshot – ${stamp}`, html, text: [...text, FOOT[source]].join("\n")};
}
const toCSV = (rows, cols) => [cols.join(","), ...rows.map(r => cols.map(c => String(r[c] ?? "").replace(/,/g, " ")).join(","))].join("\n");

async function sendEmail(env, subject, html, text, attach) {
  if (!env.RESEND_API_KEY || !env.EMAIL_TO) throw new Error("add RESEND_API_KEY and EMAIL_TO in Netlify environment variables");
  const body = {from: env.EMAIL_FROM || "Market bot <onboarding@resend.dev>", to: env.EMAIL_TO.split(",").map(s => s.trim()), subject, text};
  if (html) body.html = html;
  if (attach) body.attachments = [{filename: attach.name, content: btoa(unescape(encodeURIComponent(attach.text)))}];
  const r = await fetch("https://api.resend.com/emails", {method: "POST", headers: {Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json"}, body: JSON.stringify(body)});
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 120)}`);
}
async function push(env, title, message, url) {
  if (!env.NTFY_TOPIC) return false;
  const h = {Title: title, Priority: "high", Tags: "chart_with_upwards_trend"};
  if (url) h.Click = url;
  const r = await fetch("https://ntfy.sh/" + encodeURIComponent(env.NTFY_TOPIC), {method: "POST", headers: h, body: message});
  if (!r.ok) throw new Error("ntfy " + r.status);
  return true;
}

/* ---------------- jobs ---------------- */
async function snapshot(env, now, appUrl) {
  const done = [];
  for (const source of ["INDmoney", "Zerodha"]) {
    if (source === "Zerodha" ? !zEnabled(env) : !iEnabled(env)) continue;
    const login = source === "Zerodha" ? await kiteLogin(env, now) : await indLogin(env, now);
    const list = login.ok ? await ensureList(env, source, now) : await kvGet(env, "contracts:" + source);
    let rows, chains = {}, warn = "";
    if (login.ok) {
      try { ({rows, chains} = source === "Zerodha" ? await zFetch(login.client, list, now) : await iFetch(login.client, list, now, env)); }
      catch (e) {
        if (e.message === "CLOSED") { await addLog(env, `${source}: market closed today – nothing sent`); continue; }
        rows = IDX.map(ix => emptyRow(source, ix.label, now, `fetch failed: ${short(e)}`));
      }
    } else {
      warn = `${source} login needed – open Market bot and log in to resume these snapshots.`;
      rows = IDX.map(ix => emptyRow(source, ix.label, now, "login needed"));
    }
    const key = `rows:${source}:${now.date}`, day = (await kvGet(env, key)) || [];
    const keyed = new Map(day.map(r => [r.time + "|" + r.index, r]));
    for (const r of rows) keyed.set(r.time + "|" + r.index, r);
    const all = [...keyed.values()].sort((a, b) => (a.time + a.index).localeCompare(b.time + b.index));
    await kvPut(env, key, all, 40 * 86400);
    if (Object.keys(chains).length) {
      const ck = `chains:${source}:${now.date}`, old = (await kvGet(env, ck)) || {};
      for (const [k, v] of Object.entries(chains)) old[k] = {...v, time: now.hm};
      await kvPut(env, ck, old, 3 * 86400);
    }
    const m = buildEmail(source, all, rows, `${dmy(now.date)}-${now.date.slice(0, 4)}, updated ${now.hm} IST`, warn);
    try {
      await sendEmail(env, m.subject, m.html, m.text, {name: `${source.toLowerCase()}_${now.date}.csv`, text: toCSV(all, COLS[source])});
      done.push(`${source} ${now.hm} snapshot emailed`);
    } catch (e) { done.push(`${source} ${now.hm} saved; email not sent (${short(e)})`); }
  }
  for (const d of done) await addLog(env, d);
  await kvPut(env, "updated", new Date().toISOString());
  return done.join(" · ") || "Nothing to do";
}

async function remind(env, now, appUrl) {
  const need = [];
  if (iEnabled(env) && !(await indLogin(env, now)).ok) need.push("INDmoney");
  if (zEnabled(env) && !(await kiteLogin(env, now)).ok) need.push("Zerodha Kite");
  for (const s of ["INDmoney", "Zerodha"]) if (!need.includes(s === "Zerodha" ? "Zerodha Kite" : s) && (s === "Zerodha" ? zEnabled(env) : iEnabled(env))) await ensureList(env, s, now);
  if (!need.length) return;
  const who = need.join(" and "), msg = `${who} login needed. Open Market bot and log in – the option snapshots need it before 9:20.`;
  const sent = [];
  try { if (await push(env, `${who} login needed`, msg, appUrl)) sent.push("notification"); } catch (e) {}
  if (!sent.length) { try { await sendEmail(env, `⏰ ${who} login needed`, "", msg + (appUrl ? "\n" + appUrl : "")); sent.push("email"); } catch (e) {} }
  await addLog(env, `${who} login reminder (${sent.join(", ") || "not sent"})`);
}

function nextSnapshot(d = new Date()) {
  for (let k = 0; k < 8; k++) {
    const day = new Date(d.getTime() + k * 86400000), n = ist(day);
    if (n.wd === 0 || n.wd === 6) continue;
    for (let m = 560; m <= 950; m += 30) {
      const t = new Date(`${n.date}T${String(m / 60 | 0).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00+05:30`);
      if (t > d) return t.toISOString();
    }
  }
  return null;
}

/* ---------------- web ---------------- */
const page = (html, status = 200, h = {}) => new Response(html, {status, headers: {"content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...h}});
const loginPage = (err = "") => page(LOGIN_HTML.replace("<!--ERR-->", err ? `<div class="err">${esc(err)}</div>` : ""), err ? 401 : 200);

async function handle(req, env) {
  const url = new URL(req.url), p = url.pathname, now = ist(), appUrl = url.origin + "/";
  if (p === "/icon-180.png") return new Response(Uint8Array.from(atob(ICON_B64), c => c.charCodeAt(0)), {headers: {"content-type": "image/png", "cache-control": "max-age=604800"}});
    if (!env.APP_PASSWORD) return page("<h2 style='font-family:sans-serif'>Almost there: add an environment variable named APP_PASSWORD in Netlify (Site configuration → Environment variables), then redeploy.</h2>", 500);
  if (p === "/unlock" && req.method === "POST") {
    const f = await req.formData();
    const a = hex(await hmac("cmp", String(f.get("password") || ""))), b = hex(await hmac("cmp", env.APP_PASSWORD));
    if (a !== b) { await new Promise(r => setTimeout(r, 1200)); return loginPage("Wrong password"); }
    return new Response(null, {status: 303, headers: {Location: "/", "Set-Cookie": await makeCookie(env)}});
  }
  if (p === "/lock") return new Response(null, {status: 303, headers: {Location: "/", "Set-Cookie": "mb=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"}});
  if (!(await authed(req, env))) return p.startsWith("/api/") ? json({error: "locked"}, 401) : loginPage();

  if (p === "/") return page(APP_HTML);
  if (p === "/kite/login") return zEnabled(env) ? Response.redirect(`https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(env.KITE_API_KEY)}`, 302) : Response.redirect(url.origin + "/?msg=Zerodha+is+not+set+up", 302);
  if (p === "/callback") {
    const rt = url.searchParams.get("request_token");
    if (url.searchParams.get("status") !== "success" || !rt) return Response.redirect(url.origin + "/?msg=Kite+login+cancelled", 302);
    try {
      const d = await kite(env).session(rt);
      await kvPut(env, "tok:kite", {token: d.access_token, date: now.date});
      await addLog(env, "Logged in to Zerodha Kite");
      await ensureList(env, "Zerodha", now);
      return Response.redirect(url.origin + "/?msg=Logged+in+to+Zerodha+Kite", 302);
    } catch (e) { return Response.redirect(url.origin + "/?msg=" + encodeURIComponent("Kite login failed: " + short(e)), 302); }
  }

  if (p === "/api/data") {
    const [il, zl] = await Promise.all([indLogin(env, now, false), kiteLogin(env, now)]);
    const sources = {}, contracts = {};
    for (const s of ["INDmoney", "Zerodha"]) {
      const enabled = s === "Zerodha" ? zEnabled(env) : iEnabled(env);
      const [rows, chains, list] = await Promise.all([kvGet(env, `rows:${s}:${now.date}`), kvGet(env, `chains:${s}:${now.date}`), kvGet(env, "contracts:" + s)]);
      sources[s] = {enabled, rows: rows || [], chains: chains || {}};
      contracts[s] = {needed: enabled && (s === "Zerodha" ? zl.ok : il.ok) && !(list?.idx && Object.values(list.idx).some(x => (x.expiries || []).some(e => e.e >= now.date)))};
    }
    return json({demo: false, today: now.date, updated: await kvGet(env, "updated"), next_snapshot: nextSnapshot(),
      logins: {INDmoney: {enabled: iEnabled(env), ok: il.ok, detail: il.detail, auto: await indAuto(env), need_client: !(await indClientId(env))},
               Zerodha: {enabled: zEnabled(env), ok: zl.ok, detail: zl.detail}},
      contracts, sources, log: (await kvGet(env, "log")) || []});
  }
  if (p === "/api/instruments") {
    const src = url.searchParams.get("src");
    if (src === "kite") {
      const exch = url.searchParams.get("exch"); if (!["NFO", "BFO"].includes(exch)) return json({error: "bad exchange"}, 400);
      const t = await kvGet(env, "tok:kite"), h = {"X-Kite-Version": "3"};
      if (t) h.Authorization = `token ${env.KITE_API_KEY}:${t.token}`;
      const r = await fetch("https://api.kite.trade/instruments/" + exch, {headers: h});
      return new Response(r.body, {status: r.status, headers: {"content-type": "text/csv", "cache-control": "no-store"}});
    }
    if (src === "ind") {
      const source = url.searchParams.get("source"); if (!["fno", "index"].includes(source)) return json({error: "bad source"}, 400);
      const t = await kvGet(env, "tok:ind"); if (!t) return json({error: "log in to INDmoney first"}, 400);
      const r = await fetch("https://api.indstocks.com/market/instruments?source=" + source, {headers: {Authorization: t.token}});
      return new Response(r.body, {status: r.status, headers: {"content-type": "text/csv", "cache-control": "no-store"}});
    }
    return json({error: "bad source"}, 400);
  }
  if (req.method !== "POST") return json({error: "not found"}, 404);
  const body = await req.json().catch(() => ({}));
  if (p === "/api/contracts") {
    if (!["INDmoney", "Zerodha"].includes(body.source) || typeof body.data !== "object") return json({error: "bad list"}, 400);
    await kvPut(env, "contracts:" + body.source, {date: now.date, idx: body.data});
    return json({ok: true});
  }
  if (p === "/api/ind-login") {
    try {
      let client = await indClientId(env);
      if (!client && body.client) { client = String(body.client).trim(); await kvPut(env, "ind_client", client); }
      if (!client) return json({error: "Enter your INDmoney Client ID"}, 400);
      const tok = await indToken(client, body.mpin || "", body.totp || "");
      await ind(tok).profile();
      await kvPut(env, "tok:ind", {token: tok, date: now.date});
      await addLog(env, "Logged in to INDmoney");
      await ensureList(env, "INDmoney", now);
      return json({message: "Logged in to INDmoney"});
    } catch (e) { return json({error: `INDmoney login failed: ${short(e)}. Wait a minute before trying again.`}, 400); }
  }
  if (p === "/api/logout") {
    if (body.name === "kite") await env.MB.delete("tok:kite");
    if (body.name === "ind") await env.MB.delete("tok:ind");
    return json({ok: true});
  }
  if (p === "/api/run") {
    try {
      if (body.action === "snapshot") return json({message: await snapshot(env, now, appUrl)});
      if (body.action === "ind-auto") { const r = await indLogin(env, now, true); return r.ok ? json({message: "Logged in to INDmoney"}) : json({error: r.detail}, 400); }
      if (body.action === "test-email") { await sendEmail(env, "Market bot test", "<p>Your market bot can send email.</p>", "Your market bot can send email."); return json({message: "Test email sent"}); }
      if (body.action === "test-push") return json({message: (await push(env, "Market bot", "Notifications work.", appUrl)) ? "Test notification sent" : "Add NTFY_TOPIC in Netlify environment variables first"});
    } catch (e) { return json({error: short(e)}, 400); }
    return json({error: "unknown action"}, 400);
  }
  if (p === "/api/csv") return json({error: "use GET"}, 405);
  return json({error: "not found"}, 404);
}

export async function handleRequest(req) {
  const env = makeEnv(), u = new URL(req.url);
  if (u.pathname === "/api/csv" && req.method === "GET") {
    if (!(await authed(req, env))) return json({error: "locked"}, 401);
    const s = u.searchParams.get("source"), now = ist();
    if (!COLS[s]) return json({error: "bad source"}, 400);
    const rows = (await kvGet(env, `rows:${s}:${now.date}`)) || [];
    return new Response(toCSV(rows, COLS[s]), {headers: {"content-type": "text/csv", "content-disposition": `attachment; filename="${s.toLowerCase()}_${now.date}.csv"`}});
  }
  try { return await handle(req, env); }
  catch (e) { return json({error: short(e)}, 500); }
}

export async function tick(at = new Date()) {
  const env = makeEnv(), now = ist(at);
  if (now.wd === 0 || now.wd === 6) return "weekend";
  const m = Math.round(now.min / 10) * 10, slot = {...now, hm: `${String(m / 60 | 0).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`};
  if (m % 30 === 20 && m >= 560 && m <= 950) return snapshot(env, slot, env.APP_URL);
  if (m % 30 === 0 && m >= 420 && m <= 930) { await remind(env, slot, env.APP_URL); return "reminder"; }
  return "nothing due";
}

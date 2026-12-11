"""Market bot core: broker API clients, snapshot calculations, storage, email and notifications.

Runs inside GitHub Actions (see .github/workflows/bot.yml); nothing to install on the phone.
"""
import csv
import datetime as dt
import hashlib
import html as htmlmod
import io
import json
import os
import smtplib
import ssl
from email.message import EmailMessage
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("DATA_DIR", HERE.parent / "docs" / "data"))
SNAPS = DATA / "snapshots"
STATE = Path(os.environ.get("STATE_DIR", HERE.parent / "state"))
IST = ZoneInfo("Asia/Kolkata")
STRIKES_EACH_SIDE = 40
CHART_STRIKES = 15  # strikes each side of ATM kept for the "OI by strike" chart


class MarketClosed(Exception):
    pass


def now_ist():
    return dt.datetime.now(IST)


def to_date(v):
    if v is None or v == "":
        return None
    if isinstance(v, dt.datetime):
        return v.date()
    if isinstance(v, dt.date):
        return v
    s = str(v).strip()
    for f in ("%Y-%m-%d", "%d-%b-%Y", "%d-%b-%y", "%d-%m-%Y", "%d/%m/%Y", "%d %b %Y", "%Y%m%d"):
        try:
            return dt.datetime.strptime(s, f).date()
        except ValueError:
            pass
    try:
        return dt.datetime.fromisoformat(s).date()
    except ValueError:
        return None


def num(q, *keys):
    for k in keys:
        v = (q or {}).get(k)
        if v not in (None, ""):
            try:
                return float(v)
            except (TypeError, ValueError):
                pass
    return None


f2 = lambda x: "n/a" if x is None else f"{x:.2f}"
fs = lambda s: "n/a" if s is None else f"{s:g}"


# =====================================================================  API clients

class ApiError(Exception):
    def __init__(self, msg, status=0, kind=""):
        super().__init__(msg)
        self.status, self.kind = status, kind


class Kite:
    """Zerodha Kite Connect over plain HTTPS."""
    ROOT = "https://api.kite.trade"

    def __init__(self, api_key, access_token=None):
        self.api_key, self.access_token, self.s = api_key, access_token, requests.Session()

    def login_url(self):
        return f"https://kite.zerodha.com/connect/login?v=3&api_key={self.api_key}"

    def _req(self, method, path, **kw):
        h = {"X-Kite-Version": "3"}
        if self.access_token:
            h["Authorization"] = f"token {self.api_key}:{self.access_token}"
        r = self.s.request(method, self.ROOT + path, headers=h, timeout=30, **kw)
        if path.startswith("/instruments"):
            if r.status_code != 200:
                raise ApiError(f"instruments HTTP {r.status_code}", r.status_code)
            return r.text
        try:
            body = r.json()
        except ValueError:
            raise ApiError(f"HTTP {r.status_code}: {r.text[:200]}", r.status_code)
        if r.status_code != 200 or body.get("status") == "error":
            raise ApiError(body.get("message") or f"HTTP {r.status_code}", r.status_code, body.get("error_type", ""))
        return body["data"]

    def generate_session(self, request_token, api_secret):
        checksum = hashlib.sha256((self.api_key + request_token + api_secret).encode()).hexdigest()
        return self._req("POST", "/session/token",
                         data={"api_key": self.api_key, "request_token": request_token, "checksum": checksum})

    def profile(self):
        return self._req("GET", "/user/profile")

    def quote(self, ids):
        out = {}
        for i in range(0, len(ids), 500):
            out.update(self._req("GET", "/quote", params=[("i", x) for x in ids[i:i + 500]]))
        return out

    def instruments(self, exchange):
        rows = list(csv.DictReader(io.StringIO(self._req("GET", f"/instruments/{exchange}"))))
        for r in rows:
            try:
                r["strike"] = float(r.get("strike") or 0)
            except ValueError:
                r["strike"] = 0.0
        return rows


class IndMoney:
    """INDmoney INDstocks API over plain HTTPS (endpoints as used by the open-source OpenAlgo project)."""
    ROOT = "https://api.indstocks.com"
    TOKEN_URL = "https://api.indmoney.com/generate/token"

    def __init__(self, token=None):
        self.token, self.s = token, requests.Session()

    def _get(self, path, params=None, raw=False):
        if not self.token:
            raise ApiError("not logged in", 401)
        r = self.s.get(self.ROOT + path, params=params, timeout=60,
                       headers={"Authorization": self.token, "Accept": "application/json"})
        if r.status_code != 200:
            raise ApiError(f"HTTP {r.status_code}: {r.text[:200]}", r.status_code)
        return r.text if raw else r.json()

    @classmethod
    def generate_token(cls, client_id, mpin, totp):
        """Allowed once a minute; 5 wrong codes lock it for 15 minutes, so it is never retried automatically."""
        r = requests.post(cls.TOKEN_URL, json={"mpin": str(mpin).strip(), "totp": str(totp).strip()}, timeout=30,
                          headers={"x-api-key": client_id.strip(), "Accept": "application/json"})
        try:
            body = r.json()
        except ValueError:
            body = {}
        if r.status_code not in (200, 201):
            raise ApiError(body.get("message") or f"HTTP {r.status_code}", r.status_code)
        data = body.get("data") if isinstance(body.get("data"), dict) else body
        tok = data.get("token") or data.get("access_token")
        if not tok:
            raise ApiError("no token in response")
        return tok

    def profile(self):
        return self._get("/user/profile")

    def instruments(self, source):
        text = self._get("/market/instruments", {"source": source}, raw=True)
        return [{(k or "").strip(): (v or "").strip() for k, v in row.items()}
                for row in csv.DictReader(io.StringIO(text))]

    def quotes(self, codes):
        out = {}
        for i in range(0, len(codes), 500):
            out.update(self._tolerant(codes[i:i + 500]))
        return out

    def _tolerant(self, codes):
        # One unquotable code fails the whole batch with "Invalid scrip": split and retry the halves
        if not codes:
            return {}
        try:
            return self._get("/market/quotes/full", {"scrip-codes": ",".join(codes)}).get("data") or {}
        except ApiError as e:
            if "Invalid scrip" not in str(e):
                raise
            if len(codes) == 1:
                return {}
            mid = len(codes) // 2
            out = self._tolerant(codes[:mid])
            out.update(self._tolerant(codes[mid:]))
            return out


# =====================================================================  shared calculations

ZCOLS = ["source", "date", "time", "index", "expiry", "spot", "chg_pct", "max_ce_strike", "max_ce_oi_lakh",
         "max_pe_strike", "max_pe_oi_lakh", "atm", "atm_ce", "atm_pe", "atm_total", "call_oi_lakh", "put_oi_lakh",
         "pcr", "fut", "fut_vwap", "atm_ce_vwap", "atm_pe_vwap", "options_signal", "vwap_view", "comment"]
ICOLS = ZCOLS[:18] + ["comment"]


def empty_row(source, label, now, note, cols):
    r = {c: "n/a" for c in cols}
    r.update(source=source, date=now.strftime("%Y-%m-%d"), time=now.strftime("%H:%M"), index=label, comment=note)
    return r


def chain_figures(by_strike, spot):
    """by_strike: {strike: {"CE": {...}, "PE": {...}}} with ltp/oi already numeric. Returns common figures."""
    both = [s for s, v in by_strike.items() if "CE" in v and "PE" in v] or list(by_strike)
    atm = min(both, key=lambda s: abs(s - spot))
    ce = (by_strike[atm].get("CE") or {}).get("ltp")
    pe = (by_strike[atm].get("PE") or {}).get("ltp")
    ce_oi = {s: v["CE"]["oi"] for s, v in by_strike.items() if "CE" in v}
    pe_oi = {s: v["PE"]["oi"] for s, v in by_strike.items() if "PE" in v}
    mce = max(ce_oi, key=ce_oi.get) if ce_oi else None
    mpe = max(pe_oi, key=pe_oi.get) if pe_oi else None
    ct, pt = sum(ce_oi.values()), sum(pe_oi.values())
    strikes = sorted(by_strike)
    i = strikes.index(atm)
    near = strikes[max(0, i - CHART_STRIKES): i + CHART_STRIKES + 1]
    chain = {"atm": atm, "spot": spot,
             "strikes": [[s, round(ce_oi.get(s, 0) / 1e5, 2), round(pe_oi.get(s, 0) / 1e5, 2)] for s in near]}
    row = {"atm": fs(atm), "atm_ce": f2(ce), "atm_pe": f2(pe),
           "atm_total": f2(ce + pe) if ce is not None and pe is not None else "n/a",
           "max_ce_strike": fs(mce), "max_ce_oi_lakh": f2(ce_oi[mce] / 1e5) if mce else "n/a",
           "max_pe_strike": fs(mpe), "max_pe_oi_lakh": f2(pe_oi[mpe] / 1e5) if mpe else "n/a",
           "call_oi_lakh": f2(ct / 1e5), "put_oi_lakh": f2(pt / 1e5), "pcr": f2(pt / ct if ct else None)}
    return row, atm, chain


def vwap_view(fut, fut_vwap, ce, ce_vwap, pe, pe_vwap):
    """(options_signal, view, comment). Describes where prices stand; not advice."""
    if None in (fut, fut_vwap, ce, ce_vwap, pe, pe_vwap):
        return "n/a", "n/a", "VWAP view: n/a – VWAP not available yet for the future or ATM options."
    g = lambda p, v: (p - v) / v * 100
    fg, cg, pg = g(fut, fut_vwap), g(ce, ce_vwap), g(pe, pe_vwap)
    fsig = "Up" if fg > 0.05 else "Down" if fg < -0.05 else "Flat"
    if ce == ce_vwap or pe == pe_vwap or (cg < 0 and pg < 0):
        opt = "Sideways"
    elif cg > 0 > pg:
        opt = "Bullish"
    elif pg > 0 > cg:
        opt = "Bearish"
    else:
        opt = "Big move"
    if opt == "Bullish":
        view = {"Up": "Bullish", "Flat": "Mildly bullish", "Down": "Sideways (mixed signals)"}[fsig]
    elif opt == "Bearish":
        view = {"Down": "Bearish", "Flat": "Mildly bearish", "Up": "Sideways (mixed signals)"}[fsig]
    elif opt == "Sideways":
        view = "Sideways"
    else:
        view = "Big move / rising volatility, " + {"Up": "leaning bullish", "Down": "leaning bearish",
                                                   "Flat": "direction unclear"}[fsig]
    side = lambda x: f"{abs(x):.1f}% {'above' if x >= 0 else 'below'}"
    if opt == "Sideways":
        why = "both premiums below VWAP, decaying" if cg < 0 and pg < 0 else "a premium sits exactly at VWAP"
    elif opt == "Big move":
        why = "both premiums above VWAP"
    else:
        why = f"CE {side(cg)} VWAP, PE {side(pg)}"
    return opt, view, (f"VWAP view: {view} – ATM options {opt} ({why}); "
                       f"futures {fsig} ({abs(fg):.2f}% {'above' if fg >= 0 else 'below'}).")


# =====================================================================  Zerodha snapshot

ZIDX = [{"key": "NIFTY", "label": "NIFTY 50", "spot": "NSE:NIFTY 50", "exch": "NFO", "step": 50},
        {"key": "SENSEX", "label": "SENSEX", "spot": "BSE:SENSEX", "exch": "BFO", "step": 100}]
_zcache = {}


def z_fetch(kite, now):
    today = now.date()
    spots = kite.quote([ix["spot"] for ix in ZIDX])
    nq = spots.get(ZIDX[0]["spot"]) or {}
    if to_date(nq.get("timestamp") or nq.get("last_trade_time")) not in (today, None):
        raise MarketClosed()
    rows, chains = [], {}
    for ix in ZIDX:
        try:
            sq = spots.get(ix["spot"])
            if not sq:
                raise ValueError("spot quote unavailable")
            key = (ix["exch"], today)
            if key not in _zcache:
                _zcache.clear() if any(k[1] != today for k in _zcache) else None
                _zcache[key] = kite.instruments(ix["exch"])
            insts = _zcache[key]
            spot = float(sq["last_price"])
            opts = [i for i in insts if i["name"] == ix["key"] and i["instrument_type"] in ("CE", "PE")
                    and to_date(i["expiry"]) and to_date(i["expiry"]) >= today]
            expiry = min(to_date(i["expiry"]) for i in opts)
            ex = [i for i in opts if to_date(i["expiry"]) == expiry]
            atm0 = min({i["strike"] for i in ex}, key=lambda s: abs(s - spot))
            keep = [i for i in ex if abs(i["strike"] - atm0) <= STRIKES_EACH_SIDE * ix["step"] + 1e-6]
            futs = sorted([i for i in insts if i["name"] == ix["key"] and i["instrument_type"] == "FUT"
                           and to_date(i["expiry"]) and to_date(i["expiry"]) >= today],
                          key=lambda i: to_date(i["expiry"]))[:2]
            ids = [f'{ix["exch"]}:{i["tradingsymbol"]}' for i in keep + futs]
            try:
                quotes = kite.quote(ids)
            except Exception:
                keep = [i for i in keep if abs(i["strike"] - spot) <= 20 * ix["step"]]
                quotes = kite.quote([f'{ix["exch"]}:{i["tradingsymbol"]}' for i in keep + futs])
            row, chain = z_compute(ix, sq, expiry, keep, futs, quotes, now)
            rows.append(row)
            chains[ix["label"]] = chain
        except Exception as e:
            rows.append(empty_row("Zerodha", ix["label"], now, f"fetch failed: {e}", ZCOLS))
    return rows, chains


def z_compute(ix, sq, expiry, keep, futs, quotes, now):
    today = now.date()
    vw = lambda q: (float(q["average_price"]) if q and q.get("average_price") and q.get("volume")
                    and to_date(q.get("last_trade_time")) == today else None)
    spot = float(sq["last_price"])
    close = num(sq.get("ohlc"), "close")
    by, raw = {}, {}
    for i in keep:
        q = quotes.get(f'{ix["exch"]}:{i["tradingsymbol"]}')
        if q:
            by.setdefault(i["strike"], {})[i["instrument_type"]] = {"ltp": num(q, "last_price"), "oi": num(q, "oi") or 0}
            raw.setdefault(i["strike"], {})[i["instrument_type"]] = q
    if not by:
        return empty_row("Zerodha", ix["label"], now, "no option quotes returned", ZCOLS), None
    fig, atm, chain = chain_figures(by, spot)
    fut = fut_vwap = None
    for f in futs:
        q = quotes.get(f'{ix["exch"]}:{f["tradingsymbol"]}')
        if vw(q):
            fut, fut_vwap = float(q["last_price"]), vw(q)
            break
    if fut is None and futs and quotes.get(f'{ix["exch"]}:{futs[0]["tradingsymbol"]}'):
        fut = float(quotes[f'{ix["exch"]}:{futs[0]["tradingsymbol"]}']["last_price"])
    ce_q, pe_q = raw[atm].get("CE"), raw[atm].get("PE")
    ce, pe = num(ce_q, "last_price"), num(pe_q, "last_price")
    ce_v, pe_v = vw(ce_q), vw(pe_q)
    sig, view, comment = vwap_view(fut, fut_vwap, ce, ce_v, pe, pe_v)
    t = now.hour * 60 + now.minute
    comment += " (early reading, less reliable)" if t < 585 else " (closing reading)" if t > 930 else ""
    row = {"source": "Zerodha", "date": now.strftime("%Y-%m-%d"), "time": now.strftime("%H:%M"),
           "index": ix["label"], "expiry": expiry.strftime("%d-%b"), "spot": f2(spot),
           "chg_pct": f"{(spot - close) / close * 100:+.2f}" if close else "n/a", **fig,
           "fut": f2(fut), "fut_vwap": f2(fut_vwap), "atm_ce_vwap": f2(ce_v), "atm_pe_vwap": f2(pe_v),
           "options_signal": sig, "vwap_view": view, "comment": comment}
    return row, chain


# =====================================================================  INDmoney snapshot

IIDX = [{"key": "NIFTY", "label": "NIFTY 50", "exch": "NSE", "seg": "NFO", "idx": "NIDX", "step": 50,
         "names": {"NIFTY 50", "NIFTY"}, "env": "IND_NIFTY_CODE"},
        {"key": "SENSEX", "label": "SENSEX", "exch": "BSE", "seg": "BFO", "idx": "BIDX", "step": 100,
         "names": {"SENSEX", "S&P BSE SENSEX", "BSE SENSEX"}, "env": "IND_SENSEX_CODE"}]
_icache = {}


def _root(row):
    ts = row.get("TRADING_SYMBOL", "")
    return (ts.split("-")[0] if "-" in ts else ts).strip().upper()


def i_index_code(index_rows, ix):
    if os.environ.get(ix["env"]):
        return os.environ[ix["env"]].strip()
    for r in index_rows:
        if r.get("EXCH", "").upper() == ix["exch"] and {str(v).strip().upper() for v in r.values()} & ix["names"]:
            return f'{ix["idx"]}_{r["SECURITY_ID"]}'
    raise ValueError(f'{ix["label"]} not found in INDmoney index list; set {ix["env"]} in settings.env')


def i_fetch(ind, now):
    today = now.date()
    if _icache.get("day") != today:
        _icache.clear()
        _icache.update(day=today, fno=ind.instruments("fno"), index=ind.instruments("index"))
    rows, chains = [], {}
    for n, ix in enumerate(IIDX):
        try:
            code = i_index_code(_icache["index"], ix)
            sq = ind.quotes([code]).get(code) or {}
            spot = num(sq, "live_price", "ltp")
            if spot is None:
                raise ValueError("spot price unavailable")
            legs = []
            for r in _icache["fno"]:
                t = r.get("OPTION_TYPE", "").upper()
                if r.get("EXCH", "").upper() != ix["exch"] or _root(r) != ix["key"] or t not in ("CE", "PE"):
                    continue
                exp = to_date(r.get("EXPIRY_DATE"))
                try:
                    strike = float(r.get("STRIKE_PRICE") or 0)
                except ValueError:
                    continue
                if exp and exp >= today:
                    legs.append({"code": f'{ix["seg"]}_{r["SECURITY_ID"]}', "type": t, "strike": strike, "exp": exp})
            if not legs:
                raise ValueError("no option contracts")
            expiry = min(l["exp"] for l in legs)
            legs = [l for l in legs if l["exp"] == expiry]
            atm0 = min({l["strike"] for l in legs}, key=lambda s: abs(s - spot))
            legs = [l for l in legs if abs(l["strike"] - atm0) <= STRIKES_EACH_SIDE * ix["step"] + 1e-6]
            quotes = ind.quotes([l["code"] for l in legs])
            if n == 0 and quotes and not any(num(q, "volume") for q in quotes.values()):
                raise MarketClosed()
            by = {}
            for l in legs:
                q = quotes.get(l["code"])
                if q:
                    by.setdefault(l["strike"], {})[l["type"]] = {"ltp": num(q, "live_price", "ltp"),
                                                                 "oi": num(q, "oi", "open_interest") or 0}
            if not by:
                raise ValueError("no option quotes returned")
            fig, _, chain = chain_figures(by, spot)
            prev = num(sq, "prev_close", "close")
            rows.append({"source": "INDmoney", "date": now.strftime("%Y-%m-%d"), "time": now.strftime("%H:%M"),
                         "index": ix["label"], "expiry": expiry.strftime("%d-%b"), "spot": f2(spot),
                         "chg_pct": f"{(spot - prev) / prev * 100:+.2f}" if prev else "n/a", **fig, "comment": ""})
            chains[ix["label"]] = chain
        except MarketClosed:
            raise
        except Exception as e:
            rows.append(empty_row("INDmoney", ix["label"], now, f"fetch failed: {e}", ICOLS))
    return rows, chains


# =====================================================================  storage

SOURCES = {"INDmoney": {"prefix": "indmoney", "cols": ICOLS}, "Zerodha": {"prefix": "zerodha", "cols": ZCOLS}}


def day_file(prefix, date):
    return SNAPS / f"{prefix}_{date}.csv"


def load_day(prefix, cols, date):
    p = day_file(prefix, date)
    if not p.exists():
        return []
    with p.open(newline="", encoding="utf-8") as f:
        return [{c: (r.get(c) or "–") for c in cols} for r in csv.DictReader(f)]


def save_rows(prefix, cols, rows):
    SNAPS.mkdir(parents=True, exist_ok=True)
    date = rows[0]["date"]
    keyed = {(r["time"], r["index"]): r for r in load_day(prefix, cols, date)}
    keyed.update({(r["time"], r["index"]): r for r in rows})
    allrows = sorted(keyed.values(), key=lambda r: (r["time"], r["index"]))
    p = day_file(prefix, date)
    tmp = p.with_suffix(".tmp")
    with tmp.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        w.writerows([{c: r.get(c, "–") for c in cols} for r in allrows])
    tmp.replace(p)
    return allrows


def save_chains(prefix, date, time, chains):
    p = DATA / f"chains_{prefix}.json"
    try:
        cur = json.loads(p.read_text())
    except (OSError, ValueError):
        cur = {}
    if cur.get("date") != date:
        cur = {"date": date, "index": {}}
    for k, v in chains.items():
        if v:
            cur["index"][k] = {**v, "time": time}
    p.write_text(json.dumps(cur))


def load_chains(prefix, date):
    try:
        cur = json.loads((DATA / f"chains_{prefix}.json").read_text())
        return cur["index"] if cur.get("date") == date else {}
    except (OSError, ValueError, KeyError):
        return {}


# =====================================================================  email + notifications

MAIN_COLS = [("Time", "time"), ("Spot", "spot"), ("Chg%", "chg_pct"), ("Max CE OI", "max_ce"), ("Max PE OI", "max_pe"),
             ("ATM", "atm"), ("ATM CE", "atm_ce"), ("ATM PE", "atm_pe"), ("CE+PE", "atm_total"),
             ("Call OI (L)", "call_oi_lakh"), ("Put OI (L)", "put_oi_lakh"), ("PCR", "pcr")]
VWAP_COLS = [("Time", "time"), ("Futures", "fut"), ("Fut VWAP", "fut_vwap"), ("ATM", "atm"), ("ATM CE", "atm_ce"),
             ("CE VWAP", "atm_ce_vwap"), ("ATM PE", "atm_pe"), ("PE VWAP", "atm_pe_vwap"),
             ("ATM options", "options_signal"), ("VWAP view", "vwap_view")]
FOOTERS = {
    "INDmoney": "Source: INDmoney (INDstocks API) option chain (nearest expiry, ±40 strikes around ATM).",
    "Zerodha": "Source: Zerodha Kite option chain (nearest expiry, ±40 strikes around ATM). VWAP is Kite's session "
               "average price for the nearest-month future and the ATM options; the view describes current prices "
               "and is not a prediction or trade advice."}


def view_colour(v):
    v = (v or "").lower()
    if v.startswith("big move"):
        return "#d97706"
    if "mixed" in v:
        return "#6b7280"
    return "#15803d" if "bullish" in v else "#b91c1c" if "bearish" in v else "#6b7280"


def cell(r, k):
    if k == "max_ce":
        return f'{r["max_ce_strike"]} ({r["max_ce_oi_lakh"]}L)'
    if k == "max_pe":
        return f'{r["max_pe_strike"]} ({r["max_pe_oi_lakh"]}L)'
    return r.get(k, "–")


def build_email(source, day_rows, latest, stamp, warn=""):
    vwap = source == "Zerodha"
    font = "font-family:Arial,sans-serif"
    tbl = lambda rows, cols: (
        '<table border="1" cellpadding="5" cellspacing="0" style="border-collapse:collapse;text-align:right;'
        f'{font};font-size:13px"><tr>' + "".join(f'<th style="background:#e5e7eb">{h}</th>' for h, _ in cols) + "</tr>"
        + "".join("<tr>" + "".join(f"<td>{htmlmod.escape(str(cell(r, k)))}</td>" for _, k in cols) + "</tr>"
                  for r in rows) + "</table>")
    parts = [f'<h2 style="{font}">As per {source}</h2>']
    text = [f"As per {source}", ""]
    if warn:
        parts.append(f"<p><b>{htmlmod.escape(warn)}</b></p>")
        text += [warn, ""]
    for cur in latest:
        rows = [r for r in day_rows if r["index"] == cur["index"]]
        parts.append(f'<h3 style="{font}">{cur["index"]} – as per {source} (expiry {htmlmod.escape(cur["expiry"])})</h3>')
        c, v = htmlmod.escape(cur.get("comment", "")), htmlmod.escape(cur.get("vwap_view", ""))
        if vwap and v not in ("", "n/a") and v in c:
            c = c.replace(v, f'<b style="color:{view_colour(v)}">{v}</b>', 1)
        if c:
            parts.append(f'<p style="{font}">{c}</p>')
        parts.append(tbl(rows, MAIN_COLS))
        if vwap:
            parts.append(f'<p style="{font};margin-top:14px"><b>VWAP</b></p>' + tbl(rows, VWAP_COLS))
        text.append(f"{cur['index']} (expiry {cur['expiry']})")
        if cur.get("comment"):
            text.append(cur["comment"])
        text += [f"{r['time']}  spot {r['spot']} ({r['chg_pct']}%)  ATM {r['atm']} CE {r['atm_ce']} PE {r['atm_pe']}"
                 f"  PCR {r['pcr']}" + (f"  view {r['vwap_view']}" if vwap else "") for r in rows] + [""]
    parts.append(f'<p style="color:#6b7280;font-size:12px;{font}">{FOOTERS[source]}</p>')
    return f"[As per {source}] Options snapshot – {stamp}", "".join(parts), "\n".join(text + [FOOTERS[source]])


def send_email(subject, html_body, text_body, attachment=None):
    user, pw = os.environ.get("GMAIL_USER", "").strip(), os.environ.get("GMAIL_APP_PASSWORD", "").replace(" ", "")
    if not user or not pw:
        raise RuntimeError("GMAIL_USER and GMAIL_APP_PASSWORD are not set in settings.env")
    msg = EmailMessage()
    msg["Subject"], msg["From"], msg["To"] = subject, user, os.environ.get("EMAIL_TO") or user
    msg.set_content(text_body)
    if html_body:
        msg.add_alternative(html_body, subtype="html")
    if attachment and attachment.exists():
        msg.add_attachment(attachment.read_bytes(), maintype="text", subtype="csv", filename=attachment.name)
    err = None
    for _ in range(4):
        try:
            with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=ssl.create_default_context(), timeout=30) as s:
                s.login(user, pw)
                s.send_message(msg)
            return
        except Exception as e:
            err = e
    raise err


def push(title, message, url=None):
    topic = os.environ.get("NTFY_TOPIC", "").strip()
    if not topic:
        return False
    h = {"Title": title.encode(), "Priority": "high", "Tags": "chart_with_upwards_trend"}
    if url:
        h["Click"] = url
    requests.post(f"https://ntfy.sh/{topic}", data=message.encode(), headers=h, timeout=15).raise_for_status()
    return True



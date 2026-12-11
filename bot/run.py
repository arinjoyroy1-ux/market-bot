"""Entry point for the GitHub Actions workflow.

Decides what to do from the schedule that fired (or the button pressed in the app), does it, and writes
docs/data/latest.json, which the phone app reads.
"""
import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import struct
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import core  # noqa: E402
from core import IST, ApiError, IndMoney, Kite, MarketClosed  # noqa: E402

env = lambda k: os.environ.get(k, "").strip()
PAGES_URL = env("PAGES_URL")
SNAPSHOT_CRONS = {"50 3-9 * * 1-5", "20 4-10 * * 1-5"}   # 09:20–15:50 IST at :20 and :50
REMIND_CRONS = {"30 1-9 * * 1-5", "0 2-10 * * 1-5"}      # 07:00–15:30 IST every 30 min
USE_IND = bool(env("IND_CLIENT_ID") and env("IND_MPIN") and env("IND_TOTP_SECRET"))
USE_Z = bool(env("KITE_API_KEY") and env("KITE_API_SECRET"))
LATEST = core.DATA / "latest.json"
log_entries = []


def note(text):
    log_entries.append({"at": core.now_ist().strftime("%d %b %H:%M"), "text": text[:200]})
    print(text, flush=True)


# ---------- small encrypted store for the day's login tokens (key comes from your GitHub secrets) ----------

def _key():
    seed = "market-bot|" + env("IND_TOTP_SECRET") + "|" + env("KITE_API_SECRET") + "|" + env("IND_MPIN")
    return hashlib.sha256(seed.encode()).digest()


def _crypt(data: bytes, nonce: bytes) -> bytes:
    out, key, i = bytearray(), _key(), 0
    while len(out) < len(data):
        out += hashlib.sha256(key + nonce + struct.pack(">I", i)).digest()
        i += 1
    return bytes(a ^ b for a, b in zip(data, out))


def save_secret(name, token):
    core.STATE.mkdir(parents=True, exist_ok=True)
    nonce = os.urandom(16)
    plain = json.dumps({"token": token, "date": core.now_ist().strftime("%Y-%m-%d")}).encode()
    body = _crypt(plain, nonce)
    tag = hmac.new(_key(), nonce + body, hashlib.sha256).digest()
    (core.STATE / f"{name}.enc").write_text(base64.b64encode(nonce + tag + body).decode())


def load_secret(name):
    try:
        raw = base64.b64decode((core.STATE / f"{name}.enc").read_text())
        nonce, tag, body = raw[:16], raw[16:48], raw[48:]
        if not hmac.compare_digest(tag, hmac.new(_key(), nonce + body, hashlib.sha256).digest()):
            return None
        return json.loads(_crypt(body, nonce))
    except (OSError, ValueError):
        return None


def totp(secret):
    s = secret.replace(" ", "").upper()
    key = base64.b32decode(s + "=" * (-len(s) % 8))
    h = hmac.new(key, struct.pack(">Q", int(time.time()) // 30), hashlib.sha1).digest()
    o = h[-1] & 15
    return f"{(struct.unpack('>I', h[o:o + 4])[0] & 0x7fffffff) % 1000000:06d}"


# ---------- logins ----------

_ind = {}


def ind_login():
    """INDmoney logs in by itself with MPIN + TOTP; the token is reused for the day."""
    if _ind:
        return _ind["client"], _ind["status"]
    if not USE_IND:
        st = (False, "Not set up – add IND_CLIENT_ID, IND_MPIN and IND_TOTP_SECRET secrets")
        _ind.update(client=None, status=st)
        return None, st
    today = core.now_ist().strftime("%Y-%m-%d")
    saved = load_secret("indmoney")
    if saved and saved.get("date") == today:
        c = IndMoney(saved["token"])
        try:
            c.profile()
            _ind.update(client=c, status=(True, "Logged in automatically"))
            return _ind["client"], _ind["status"]
        except Exception:
            pass
    try:
        if int(time.time()) % 30 > 26:  # avoid sending a code that is about to change
            time.sleep(5)
        tok = IndMoney.generate_token(env("IND_CLIENT_ID"), env("IND_MPIN"), totp(env("IND_TOTP_SECRET")))
        c = IndMoney(tok)
        c.profile()
        save_secret("indmoney", tok)
        note("INDmoney logged in automatically")
        _ind.update(client=c, status=(True, "Logged in automatically"))
    except Exception as e:
        _ind.update(client=None, status=(False, f"Automatic login failed: {str(e)[:120]}"))
    return _ind["client"], _ind["status"]


def kite_login_status():
    if not USE_Z:
        return None, (False, "Not set up – add KITE_API_KEY variable and KITE_API_SECRET secret")
    saved = load_secret("kite")
    if not saved or saved.get("date") != core.now_ist().strftime("%Y-%m-%d"):
        return None, (False, "Not logged in today – tap Log in to Kite")
    c = Kite(env("KITE_API_KEY"), saved["token"])
    try:
        c.profile()
        return c, (True, "Logged in")
    except ApiError as e:
        return None, (False, "Session expired – log in again" if e.kind == "TokenException"
                      else f"Couldn't confirm login ({str(e)[:100]})")
    except Exception as e:
        return None, (False, f"Couldn't confirm login ({str(e)[:100]})")


# ---------- actions ----------

def slot_time(now):
    """The scheduled :20/:50 slot this run belongs to (GitHub may start runs a few minutes late)."""
    m = now.hour * 60 + now.minute
    s = max([t for t in range(560, 951, 30) if t <= m] or [m])
    if m - s > 29:
        s = m
    return now.replace(hour=s // 60, minute=s % 60, second=0, microsecond=0)


def snapshot(manual=False):
    now = core.now_ist()
    t = now if manual else slot_time(now)
    jobs = []
    if USE_IND:
        jobs.append(("INDmoney", ind_login))
    if USE_Z:
        jobs.append(("Zerodha", kite_login_status))
    for source, login in jobs:
        cfg = core.SOURCES[source]
        z = source == "Zerodha"
        client, (ok, _) = login()
        labels = [ix["label"] for ix in (core.ZIDX if z else core.IIDX)]
        warn, chains = "", {}
        if ok:
            try:
                rows, chains = core.z_fetch(client, t) if z else core.i_fetch(client, t)
            except MarketClosed:
                note(f"{source}: market closed today – nothing sent")
                continue
            except Exception as e:
                rows = [core.empty_row(source, l, t, f"fetch failed: {str(e)[:120]}", cfg["cols"]) for l in labels]
        else:
            warn = f"{source} login needed – open Market bot and log in to resume these snapshots."
            rows = [core.empty_row(source, l, t, "login needed", cfg["cols"]) for l in labels]
        day = t.strftime("%Y-%m-%d")
        day_rows = core.save_rows(cfg["prefix"], cfg["cols"], rows)
        core.save_chains(cfg["prefix"], day, t.strftime("%H:%M"), chains)
        subject, hb, tb = core.build_email(source, day_rows, rows, f"{t:%d-%b-%Y}, updated {t:%H:%M} IST", warn)
        try:
            core.send_email(subject, hb, tb, core.day_file(cfg["prefix"], day))
            note(f"{source} {t:%H:%M} snapshot emailed")
        except Exception as e:
            note(f"{source} {t:%H:%M} saved; email not sent ({str(e)[:100]})")


def remind():
    need = []
    if USE_IND and not ind_login()[1][0]:
        need.append("INDmoney")
    if USE_Z and not kite_login_status()[1][0]:
        need.append("Zerodha Kite")
    if not need:
        return
    who = " and ".join(need)
    msg = f"{who} login needed. Open Market bot and tap Log in – the option snapshots need it before 9:20."
    sent = []
    try:
        if core.push(f"{who} login needed", msg, PAGES_URL or None):
            sent.append("notification")
    except Exception as e:
        note(f"notification failed ({str(e)[:80]})")
    if not sent or env("REMIND_BY_EMAIL").lower() in ("1", "yes", "true"):
        try:
            core.send_email(f"⏰ {who} login needed", "", msg + (f"\n{PAGES_URL}" if PAGES_URL else ""))
            sent.append("email")
        except Exception as e:
            note(f"reminder email failed ({str(e)[:80]})")
    note(f"{who} login reminder ({', '.join(sent) or 'not sent'})")


def kite_login(request_token):
    if not USE_Z:
        return note("Kite login: Zerodha is not set up")
    try:
        data = Kite(env("KITE_API_KEY")).generate_session(request_token, env("KITE_API_SECRET"))
        save_secret("kite", data["access_token"])
        note("Logged in to Zerodha Kite")
    except Exception as e:
        note(f"Kite login failed ({str(e)[:120]}) – try again")


def next_snapshot(now):
    for d in range(8):
        day = now.date() + dt.timedelta(days=d)
        if day.weekday() > 4:
            continue
        for m in range(560, 951, 30):
            t = dt.datetime.combine(day, dt.time(m // 60, m % 60), IST)
            if t > now:
                return t.isoformat()
    return None


def write_latest():
    now = core.now_ist()
    day = now.strftime("%Y-%m-%d")
    try:
        old = json.loads(LATEST.read_text())
    except (OSError, ValueError):
        old = {}
    _, ist = ind_login() if USE_IND else (None, (False, "Not set up"))
    _, kst = kite_login_status()
    latest = {
        "demo": False, "updated": now.isoformat(), "next_snapshot": next_snapshot(now),
        "kite_login_url": Kite(env("KITE_API_KEY")).login_url() if USE_Z else None,
        "logins": {"INDmoney": {"enabled": USE_IND, "ok": ist[0], "detail": ist[1], "auto": True},
                   "Zerodha": {"enabled": USE_Z, "ok": kst[0], "detail": kst[1]}},
        "sources": {s: {"enabled": USE_IND if s == "INDmoney" else USE_Z,
                        "rows": core.load_day(c["prefix"], c["cols"], day),
                        "chains": core.load_chains(c["prefix"], day),
                        "csv": f"data/snapshots/{c['prefix']}_{day}.csv"}
                    for s, c in core.SOURCES.items()},
        "log": (list(reversed(log_entries)) + old.get("log", []))[:40],
    }
    core.DATA.mkdir(parents=True, exist_ok=True)
    LATEST.write_text(json.dumps(latest, separators=(",", ":")))


def main():
    action = env("ACTION")
    sched = env("SCHEDULE")
    if not action:
        action = "snapshot" if sched in SNAPSHOT_CRONS else "remind" if sched in REMIND_CRONS else "refresh"
    print(f"action={action} schedule={sched or '-'} at {core.now_ist():%Y-%m-%d %H:%M} IST")
    if action == "snapshot":
        snapshot(manual=not sched)
    elif action == "remind":
        remind()
    elif action == "kite-login":
        kite_login(env("REQUEST_TOKEN"))
    elif action == "test-email":
        try:
            core.send_email("Market bot test", "<p>Your market bot can send email.</p>", "Your market bot can send email.")
            note("Test email sent")
        except Exception as e:
            note(f"Test email failed ({str(e)[:120]})")
    elif action == "test-push":
        try:
            note("Test notification sent" if core.push("Market bot", "Notifications work.", PAGES_URL or None)
                 else "Test notification: add the NTFY_TOPIC secret first")
        except Exception as e:
            note(f"Test notification failed ({str(e)[:100]})")
    write_latest()


if __name__ == "__main__":
    main()

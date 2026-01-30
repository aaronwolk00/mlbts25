#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
MLB The Show 25 — Development + Career Tracking + Hall of Fame Engine (Pro+)

Run:
  pip install fastapi uvicorn pydantic
  python mlbts25_engine_pro.py

Open:
  http://127.0.0.1:5055

Data:
  SQLite file created locally: mlbts25_engine.sqlite

Frontend:
  Place app.js in the same folder. Served at:
    http://127.0.0.1:5055/app.js

Notes:
  - Adds a pro “Players” table endpoint: /api/players/table
  - Stores per-player “latest snapshot” rows in player_snapshots on /api/snapshot/save
  - Adds CSV export: /api/players/export.csv
  - Fixes duplicate /app.js route
"""

from __future__ import annotations

import json
import math
import random
import sqlite3
import time
import hashlib
import os
from datetime import datetime, date
from typing import Any, Dict, List, Optional, Tuple

from fastapi import FastAPI, Request, Query
from fastapi.responses import JSONResponse, Response, FileResponse
from pydantic import BaseModel, Field

APP_HOST = "127.0.0.1"
APP_PORT = 5055
DB_PATH = "mlbts25_engine.sqlite"

APP_DIR = os.path.dirname(os.path.abspath(__file__))
APP_JS_PATH = os.path.join(APP_DIR, "app.js")
INDEX_HTML_PATH = os.path.join(APP_DIR, "index.html")
STYLES_CSS_PATH = os.path.join(APP_DIR, "styles.css")

app = FastAPI()

# -----------------------------------
# Fast in-memory cache (per process)
# -----------------------------------
_CACHE: Dict[str, Tuple[float, Any]] = {}
_CACHE_MAX = 1800
_CACHE_TTL_S = 3600

def _cache_key(prefix: str, payload: Any) -> str:
    s = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return prefix + ":" + hashlib.sha1(s.encode("utf-8")).hexdigest()

def cache_get(prefix: str, payload: Any):
    k = _cache_key(prefix, payload)
    hit = _CACHE.get(k)
    if not hit:
        return None
    ts, val = hit
    if (time.time() - ts) > _CACHE_TTL_S:
        _CACHE.pop(k, None)
        return None
    return val

def cache_put(prefix: str, payload: Any, value: Any):
    k = _cache_key(prefix, payload)
    if len(_CACHE) >= _CACHE_MAX:
        _CACHE.pop(next(iter(_CACHE)))
    _CACHE[k] = (time.time(), value)

def cache_bust():
    _CACHE.clear()

# -----------------------------
# Utilities
# -----------------------------
def now_ts() -> str:
    return datetime.utcnow().strftime("%Y-%m-%d %H:%M:%S")

def clamp(x: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, x))

def safe_float(v: Any, default: Optional[float] = None) -> Optional[float]:
    if v is None or v == "":
        return default
    try:
        return float(v)
    except Exception:
        return default

def safe_int(v: Any, default: Optional[int] = None) -> Optional[int]:
    if v is None or v == "":
        return default
    try:
        return int(v)
    except Exception:
        return default

def softplus(x: float) -> float:
    if x > 50:
        return x
    return math.log1p(math.exp(x))

def sigmoid(x: float) -> float:
    if x >= 0:
        z = math.exp(-x)
        return 1.0 / (1.0 + z)
    z = math.exp(x)
    return z / (1.0 + z)

def logit(p: float) -> float:
    p = clamp(p, 1e-6, 1 - 1e-6)
    return math.log(p / (1 - p))

def stable_seed(*parts: Any) -> int:
    s = "|".join(str(p) for p in parts)
    h = 2166136261
    for ch in s:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return int(h)

def parse_game_date_yyyy_mm_dd(gd: str, fallback: str = "2030-08-31") -> date:
    try:
        return datetime.strptime(gd, "%Y-%m-%d").date()
    except Exception:
        return datetime.strptime(fallback, "%Y-%m-%d").date()

def season_progress_from_game_date(game_date_yyyy_mm_dd: str) -> float:
    """
    Returns 0..1 season progress based on Apr 1 -> Oct 1.
    Floors to 0.08 so early season isn't zeroed out.
    """
    dt = parse_game_date_yyyy_mm_dd(game_date_yyyy_mm_dd, "2030-08-31")
    start = date(dt.year, 4, 1)
    end = date(dt.year, 10, 1)
    total = max(1, (end - start).days)
    prog = (dt - start).days / total
    return clamp(prog, 0.08, 1.0)

# -----------------------------
# DB
# -----------------------------
_HAS_JSON1 = True

def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row

    # Pragmas (good defaults for local single-user + decent concurrency)
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA cache_size=-20000")  # ~20MB
    return conn

def init_db() -> None:
    global _HAS_JSON1
    conn = db()
    cur = conn.cursor()

    cur.execute("""
    CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS players (
        player_id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        draft_year INTEGER NOT NULL,
        team TEXT DEFAULT '',
        role TEXT NOT NULL,              -- H, SP, RP, CP
        pos_code TEXT DEFAULT '',
        age INTEGER DEFAULT NULL,
        curr_pot REAL DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(name, draft_year)
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS seasons (
        season_id INTEGER PRIMARY KEY AUTOINCREMENT,
        player_id INTEGER NOT NULL,
        season_year INTEGER NOT NULL,
        level INTEGER DEFAULT NULL,       -- 2 AA, 3 AAA, 4 MLB (optional)
        games INTEGER DEFAULT NULL,
        pa INTEGER DEFAULT NULL,
        ip REAL DEFAULT NULL,
        war REAL DEFAULT NULL,
        stats_json TEXT NOT NULL,
        awards_json TEXT NOT NULL,
        milestones_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(player_id, season_year),
        FOREIGN KEY(player_id) REFERENCES players(player_id)
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS attributes (
        player_id INTEGER PRIMARY KEY,
        attrs_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(player_id) REFERENCES players(player_id)
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS career_totals (
        player_id INTEGER PRIMARY KEY,
        totals_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(player_id) REFERENCES players(player_id)
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS dev_history (
        dev_id INTEGER PRIMARY KEY AUTOINCREMENT,
        player_id INTEGER NOT NULL,
        run_game_date TEXT NOT NULL,
        old_pot REAL NOT NULL,
        new_pot REAL NOT NULL,
        delta REAL NOT NULL,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(player_id) REFERENCES players(player_id)
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS hof_results (
        hof_id INTEGER PRIMARY KEY AUTOINCREMENT,
        player_id INTEGER NOT NULL,
        run_game_date TEXT NOT NULL,
        retired INTEGER NOT NULL,               -- 0/1
        odds_now REAL NOT NULL,
        odds_eventual REAL NOT NULL,
        odds_first_ballot REAL NOT NULL,
        expected_years_to_induct REAL NOT NULL, -- conditional
        ballot_path_json TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(player_id) REFERENCES players(player_id)
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS hof_inductees (
        inductee_id INTEGER PRIMARY KEY AUTOINCREMENT,
        inducted_game_date TEXT NOT NULL,
        inducted_year INTEGER NOT NULL,
        name TEXT NOT NULL,
        draft_year INTEGER NOT NULL,
        team_history TEXT NOT NULL,
        years_played INTEGER NOT NULL,
        role TEXT NOT NULL,
        pos_code TEXT NOT NULL,
        career_json TEXT NOT NULL,
        ballot_json TEXT NOT NULL
    )""")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS snapshots (
        snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_date TEXT NOT NULL,
        name TEXT DEFAULT '',
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL
    )""")

    # NEW: per-player snapshot rows for “latest snapshot version”
    cur.execute("""
    CREATE TABLE IF NOT EXISTS player_snapshots (
        ps_id INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id INTEGER NOT NULL,
        player_id INTEGER NOT NULL,
        game_date TEXT NOT NULL,
        name TEXT NOT NULL,
        draft_year INTEGER NOT NULL,

        team TEXT NOT NULL,
        role TEXT NOT NULL,
        pos_code TEXT NOT NULL,
        age INTEGER DEFAULT NULL,
        curr_pot REAL DEFAULT NULL,

        career_war REAL DEFAULT NULL,
        peak7_war REAL DEFAULT NULL,
        last_season_year INTEGER DEFAULT NULL,
        last_war REAL DEFAULT NULL,

        totals_hits REAL DEFAULT NULL,
        totals_hr REAL DEFAULT NULL,
        totals_rbi REAL DEFAULT NULL,
        totals_bb REAL DEFAULT NULL,
        totals_sb REAL DEFAULT NULL,
        totals_so REAL DEFAULT NULL,
        totals_wins REAL DEFAULT NULL,
        totals_saves REAL DEFAULT NULL,
        totals_ip REAL DEFAULT NULL,
        totals_era REAL DEFAULT NULL,

        player_json TEXT NOT NULL,
        created_at TEXT NOT NULL,

        UNIQUE(snapshot_id, player_id),
        FOREIGN KEY(snapshot_id) REFERENCES snapshots(snapshot_id),
        FOREIGN KEY(player_id) REFERENCES players(player_id)
    )""")

    # Indices (big QoL)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_players_updated ON players(updated_at)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_seasons_pid_year ON seasons(player_id, season_year)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_dev_pid_dev ON dev_history(player_id, dev_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_hof_pid_hof ON hof_results(player_id, hof_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_ps_pid_snap ON player_snapshots(player_id, snapshot_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_snapshots_created ON snapshots(created_at)")

    cur.execute("SELECT v FROM meta WHERE k='game_date'")
    row = cur.fetchone()
    if not row:
        cur.execute("INSERT INTO meta(k,v) VALUES('game_date', ?)", ("2030-08-31",))

    # Detect JSON1 availability
    try:
        cur.execute("SELECT json_extract('{\"a\":1}', '$.a') AS a")
        _ = cur.fetchone()["a"]
        _HAS_JSON1 = True
    except Exception:
        _HAS_JSON1 = False

    conn.commit()
    conn.close()

init_db()

def meta_get(k: str, default: str = "") -> str:
    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT v FROM meta WHERE k=?", (k,))
    row = cur.fetchone()
    conn.close()
    return row["v"] if row else default

def meta_set(k: str, v: str) -> None:
    conn = db()
    cur = conn.cursor()
    cur.execute("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))
    conn.commit()
    conn.close()

# ----------------------------------
# Development Engine (unchanged math)
# ----------------------------------
def age_curve(age: int) -> float:
    if age <= 19: return 0.45
    if age == 20: return 0.40
    if age == 21: return 0.34
    if age == 22: return 0.28
    if age == 23: return 0.18
    if age == 24: return 0.10
    if age == 25: return 0.03
    if age == 26: return -0.05
    if age == 27: return -0.12
    if age == 28: return -0.20
    if age == 29: return -0.28
    if age == 30: return -0.36
    if age == 31: return -0.42
    if age == 32: return -0.47
    if age == 33: return -0.52
    return -0.58

def playing_time_conf(role: str, pa: Optional[int], ip: Optional[float]) -> float:
    if role == "H":
        x = (pa or 0) / 250.0
    else:
        x = (ip or 0.0) / 60.0
    return clamp(1.0 - math.exp(-x), 0.0, 1.0)

def heavy_tail_noise(rng: random.Random, df: float = 3.5) -> float:
    g = rng.gammavariate(df / 2.0, 2.0)
    z = rng.gauss(0.0, 1.0)
    return z / math.sqrt(g / df)

def class_quality_factor(rng: random.Random) -> float:
    base = 1.0 + 0.12 * heavy_tail_noise(rng, df=6.0)
    return clamp(base, 0.75, 1.35)

def latent_from_potential(pot: float) -> float:
    p = (pot + 1.0) / 102.0
    return logit(p)

def potential_from_latent(lat: float) -> float:
    p = sigmoid(lat)
    pot = p * 102.0 - 1.0
    return clamp(pot, 0.0, 99.0)

def perf_signal(role: str, stats: Dict[str, Any], pa: Optional[int], ip: Optional[float], season_prog: float) -> float:
    """
    Within-player performance signal (NOT league-relative).
    Midseason fairness: shrink performance impact early in season.
    """
    conf = playing_time_conf(role, pa, ip)
    shrink = 0.35 + 0.65 * math.sqrt(clamp(season_prog, 0.0, 1.0))

    def norm(x, mu, sd):
        if x is None: return 0.0
        return (x - mu) / sd

    if role == "H":
        obp = safe_float(stats.get("obp"), None)
        slg = safe_float(stats.get("slg"), None)
        ops = safe_float(stats.get("ops"), None)
        ba  = safe_float(stats.get("ba"), None)
        hr  = safe_float(stats.get("hr"), 0.0) or 0.0
        bb  = safe_float(stats.get("bb"), 0.0) or 0.0
        so  = safe_float(stats.get("so"), 0.0) or 0.0

        s = 0.0
        if ops is not None:
            s += 0.55 * norm(ops, 0.720, 0.080)
        else:
            s += 0.35 * norm(obp, 0.320, 0.030)
            s += 0.35 * norm(slg, 0.400, 0.060)
            s += 0.15 * norm(ba,  0.250, 0.025)

        PA = max(1.0, float(pa or 0))
        s += 0.10 * ((hr / PA) - (0.035)) / 0.015
        s += 0.08 * ((bb / PA) - (0.080)) / 0.030
        s -= 0.06 * ((so / PA) - (0.220)) / 0.070

        return (s * conf) * shrink

    era  = safe_float(stats.get("era"), None)
    whip = safe_float(stats.get("whip"), None)
    kbb  = safe_float(stats.get("kbb"), None)
    hr9  = safe_float(stats.get("hr9"), None)
    bb9  = safe_float(stats.get("bb9"), None)
    h9   = safe_float(stats.get("h9"), None)

    s = 0.0
    if era is not None:
        s += 0.50 * (-norm(era, 4.10, 0.70))
    if whip is not None:
        s += 0.22 * (-norm(whip, 1.30, 0.18))
    if kbb is not None:
        s += 0.25 * (norm(kbb, 2.60, 0.55))
    if hr9 is not None:
        s += 0.10 * (-norm(hr9, 1.10, 0.35))
    if bb9 is not None:
        s += 0.08 * (-norm(bb9, 3.30, 0.90))
    if h9 is not None:
        s += 0.06 * (-norm(h9, 8.60, 1.50))

    sv = safe_float(stats.get("sv"), 0.0) or 0.0
    bs = safe_float(stats.get("bs"), 0.0) or 0.0
    hld = safe_float(stats.get("hld"), 0.0) or 0.0
    IP = max(1.0, float(ip or 0.0))
    if role in ("RP", "CP"):
        s += 0.05 * ((sv + 0.7*hld) / IP - 0.35) / 0.25
        s -= 0.05 * ((bs / max(1.0, (sv+bs))) - 0.15) / 0.15

    return (s * conf) * shrink

def prospect_risk_bias(pot: float, age: int, role: str) -> Tuple[float, float]:
    pot_n = pot / 99.0
    youth = clamp((26 - age) / 10.0, -0.5, 1.0)

    base_break = 0.06 + 0.10 * pot_n + 0.08 * max(0.0, youth)
    base_bust  = 0.05 + 0.08 * pot_n + 0.10 * max(0.0, -youth)

    if role in ("SP", "RP", "CP"):
        base_bust += 0.03

    if role in ("RP", "CP"):
        base_break -= 0.018 + 0.010 * max(0.0, youth)
        base_bust  += 0.018 + 0.008 * max(0.0, youth)

    return (clamp(base_break, 0.015, 0.20), clamp(base_bust, 0.03, 0.28))

def development_delta_latent(
    rng: random.Random,
    role: str,
    pot: float,
    age: int,
    perf: float,
    conf: float,
    class_q: float
) -> Dict[str, float]:
    age_tilt = age_curve(age)
    high_pot_regress = -0.12 * ((pot - 70.0) / 30.0) if pot > 70 else 0.03 * ((70.0 - pot) / 40.0)

    vol = 0.55
    if role != "H": vol += 0.10
    vol += 0.08 * clamp((24 - age) / 8.0, -0.5, 1.0)
    vol *= (0.60 + 0.40 * (1.0 - conf))
    vol *= class_q

    skew = 0.12 * clamp(perf, -2.0, 2.0)

    p_break, p_bust = prospect_risk_bias(pot, age, role)
    u = rng.random()

    noise = heavy_tail_noise(rng, df=3.2)
    base_shock = (noise + skew) * vol

    regime = "normal"
    regime_boost = 0.0
    if u < p_break:
        regime = "breakout"
        regime_boost = abs(heavy_tail_noise(rng, df=2.5)) * (0.55 + 0.35*conf) * class_q
    elif u < p_break + p_bust:
        regime = "bust"
        regime_boost = -abs(heavy_tail_noise(rng, df=2.3)) * (0.65 + 0.25*(1-conf)) * class_q

    perf_term = 0.35 * clamp(perf, -2.5, 2.5)

    delta_lat = (
        0.30 * age_tilt +
        perf_term +
        high_pot_regress +
        base_shock +
        regime_boost
    )

    return {
        "delta_lat": delta_lat,
        "age_tilt": age_tilt,
        "perf": perf,
        "conf": conf,
        "high_pot_regress": high_pot_regress,
        "vol": vol,
        "skew": skew,
        "class_q": class_q,
        "regime_break_p": p_break,
        "regime_bust_p": p_bust,
        "regime": 1.0 if regime == "breakout" else (-1.0 if regime == "bust" else 0.0),
        "base_shock": base_shock,
        "regime_boost": regime_boost,
    }

ATTR_FIELDS_HITTER = ["con_l", "con_r", "pow_l", "pow_r", "vis"]
ATTR_FIELDS_PITCHER = ["vel", "ctl", "brk"]

def compute_new_potential(payload: Dict[str, Any]) -> Dict[str, Any]:
    game_date = (payload.get("game_date") or meta_get("game_date", "2030-08-31")).strip()
    name = (payload.get("name") or "").strip()
    draft_year = int(payload.get("draft_year"))
    role = (payload.get("role") or "H").strip().upper()
    age = int(payload.get("age"))
    pot = float(payload.get("curr_pot"))
    pa = safe_int(payload.get("pa"), None)
    ip = safe_float(payload.get("ip"), None)
    stats = payload.get("stats", {}) or {}

    season_prog = season_progress_from_game_date(game_date)

    seed = payload.get("seed")
    if seed is None or str(seed).strip() == "":
        seed = stable_seed(game_date, name, draft_year, role, age, round(pot, 2), json.dumps(stats, sort_keys=True), pa or 0, ip or 0.0)
    seed = int(seed)
    rng = random.Random(seed)

    conf = playing_time_conf(role, pa, ip)
    perf = perf_signal(role, stats, pa, ip, season_prog)
    class_q = class_quality_factor(rng)

    old_lat = latent_from_potential(pot)
    detail = development_delta_latent(rng, role, pot, age, perf, conf, class_q)
    new_lat = old_lat + detail["delta_lat"]
    new_pot = potential_from_latent(new_lat)

    if pot >= 92:
        new_pot = pot + (new_pot - pot) * 0.75

    if (role == "H" and (pa or 0) < 120 and season_prog < 0.55) or (role != "H" and (ip or 0.0) < 25.0 and season_prog < 0.55):
        new_pot = max(new_pot, pot - 2.0)

    new_pot = clamp(new_pot, 0.0, 99.0)

    return {
        "game_date": game_date,
        "season_progress": round(season_prog, 4),
        "seed": seed,
        "old_pot": round(pot, 3),
        "new_pot": round(new_pot, 3),
        "delta": round(new_pot - pot, 3),
        "detail": {k: (round(v, 4) if isinstance(v, float) else v) for k, v in detail.items()},
    }

def compute_attribute_updates(role: str, attrs: Dict[str, Any], pot_delta: float, age: int) -> Dict[str, Any]:
    if not attrs:
        return {"updated": False, "attrs_new": {}, "detail": {}}

    fields = ATTR_FIELDS_HITTER if role == "H" else ATTR_FIELDS_PITCHER
    present = {f: safe_float(attrs.get(f), None) for f in fields}
    present = {k: v for k, v in present.items() if v is not None}
    if not present:
        return {"updated": False, "attrs_new": {}, "detail": {}}

    age_t = age_curve(age)
    base = 0.55 * pot_delta + 0.25 * age_t

    out = {}
    for k, v in present.items():
        damp = 1.0 - ((v - 50.0) / 100.0) ** 2
        out[k] = clamp(v + base * 6.0 * damp, 0.0, 99.0)

    return {
        "updated": True,
        "attrs_new": {k: round(v, 2) for k, v in out.items()},
        "detail": {"base": round(base, 4), "age_tilt": round(age_t, 4)}
    }

# -----------------------------
# HOF Engine (same as before)
# -----------------------------
AWARD_KEYS = [
    ("all_star", "All-Star"),
    ("mvp", "MVP"),
    ("cy_young", "Cy Young"),
    ("roty", "ROTY"),
    ("reliever_oty", "Reliever OTY"),
    ("hank_aaron", "Hank Aaron"),
    ("gold_glove", "Gold Glove"),
    ("silver_slugger", "Silver Slugger"),
    ("batting_title", "Batting Title"),
    ("ws_mvp", "WS MVP"),
    ("playoff_mvp", "Playoff MVP"),
    ("world_series", "WS Rings"),
]

MILESTONE_KEYS = [
    ("hits_2000", "2000 Hits"),
    ("hits_2500", "2500 Hits"),
    ("hits_3000", "3000 Hits"),
    ("hr_300", "300 HR"),
    ("hr_400", "400 HR"),
    ("hr_500", "500 HR"),
    ("sb_300", "300 SB"),
    ("bb_1000", "1000 BB"),
    ("k_3000", "3000 K"),
    ("sv_300", "300 SV"),
    ("sv_400", "400 SV"),
    ("sv_500", "500 SV"),
]

def diminishing(x: float, k: float) -> float:
    return 1.0 - math.exp(-x / k)

def awards_points(aw: Dict[str, Any], role: str) -> float:
    def cnt(key: str) -> float:
        v = aw.get(key, 0)
        if v is True: return 1.0
        if v is False or v is None or v == "": return 0.0
        try: return float(v)
        except: return 0.0

    all_star = cnt("all_star")
    gg = cnt("gold_glove")
    ss = cnt("silver_slugger")

    mvp = cnt("mvp")
    cy = cnt("cy_young")
    roty = cnt("roty")
    rel = cnt("reliever_oty")
    hank = cnt("hank_aaron")
    bt = cnt("batting_title")
    ws_mvp = cnt("ws_mvp")
    po_mvp = cnt("playoff_mvp")
    rings = cnt("world_series")

    pts = 0.0
    pts += 1.6 * diminishing(all_star, 6.0)
    pts += 1.4 * diminishing(gg, 4.0)
    pts += 1.2 * diminishing(ss, 5.0)

    if role == "H":
        pts += 3.4 * diminishing(mvp, 1.2)
        pts += 1.8 * diminishing(hank, 1.5)
        pts += 1.5 * diminishing(bt, 1.5)
        pts += 1.0 * diminishing(roty, 1.0)
    else:
        pts += 3.6 * diminishing(cy, 1.2)
        pts += 1.4 * diminishing(rel, 1.2)
        pts += 0.8 * diminishing(roty, 1.0)

    pts += 1.1 * diminishing(ws_mvp, 1.0)
    pts += 0.9 * diminishing(po_mvp, 1.0)
    pts += 0.8 * diminishing(rings, 3.0)
    return pts

def milestones_points(ms: Dict[str, Any], role: str) -> float:
    def on(key: str) -> float:
        v = ms.get(key, 0)
        if v is True: return 1.0
        if v is False or v is None or v == "": return 0.0
        try:
            return 1.0 if float(v) >= 1 else 0.0
        except:
            return 0.0

    pts = 0.0
    pts += 1.0 * on("hits_2000")
    pts += 1.3 * on("hits_2500")
    pts += 2.0 * on("hits_3000")
    pts += 0.9 * on("hr_300")
    pts += 1.3 * on("hr_400")
    pts += 1.9 * on("hr_500")
    pts += 0.8 * on("sb_300")
    pts += 0.7 * on("bb_1000")
    pts += 1.8 * on("k_3000")
    pts += 1.0 * on("sv_300")
    pts += 1.4 * on("sv_400")
    pts += 1.9 * on("sv_500")

    if role in ("RP", "CP"):
        pts += 0.8 * on("sv_300") + 0.8 * on("sv_400") + 0.8 * on("sv_500")
    if role == "SP":
        pts += 0.7 * on("k_3000")
    return pts

def position_def_value(role: str, pos_code: str) -> float:
    if role != "H":
        return 0.25
    pos = (pos_code or "").upper().strip()
    if pos in ("C", "SS", "CF", "3B"):
        return 0.55
    if pos in ("2B", "RF"):
        return 0.40
    if pos in ("1B", "LF"):
        return 0.28
    if pos in ("DH",):
        return 0.10
    return 0.30

def career_totals_points(tot: Dict[str, Any], role: str) -> float:
    def f(k, default=0.0):
        v = tot.get(k, None)
        if v is None or v == "": return default
        try: return float(v)
        except: return default

    pts = 0.0
    if role == "H":
        hits = f("hits", 0.0)
        hr = f("hr", 0.0)
        bb = f("bb", 0.0)
        sb = f("sb", 0.0)
        rbi = f("rbi", 0.0)
        pts += 0.9 * diminishing(max(0.0, hits - 1200), 1200)
        pts += 0.9 * diminishing(max(0.0, hr - 180), 240)
        pts += 0.5 * diminishing(max(0.0, bb - 450), 650)
        pts += 0.3 * diminishing(max(0.0, sb - 120), 200)
        pts += 0.4 * diminishing(max(0.0, rbi - 600), 650)
    else:
        so = f("so", 0.0)
        wins = f("wins", 0.0)
        saves = f("saves", 0.0)
        ip = f("ip", 0.0)
        pts += 0.9 * diminishing(max(0.0, so - 1200), 1400)
        pts += 0.6 * diminishing(max(0.0, wins - 90), 140)
        pts += 1.0 * diminishing(max(0.0, saves - 180), 220)
        pts += 0.5 * diminishing(max(0.0, ip - 1200), 1600)
        if role in ("RP", "CP"):
            pts *= 1.10
        if role == "SP":
            pts *= 1.05
    return pts

def hof_strength_from_profile(profile: Dict[str, Any]) -> Dict[str, Any]:
    role = profile["role"]
    war = float(profile.get("career_war") or 0.0)
    peak7 = float(profile.get("peak7_war") or 0.0)
    age = int(profile.get("age") or 27)
    pos_code = profile.get("pos_code") or ""

    aw = profile.get("awards") or {}
    ms = profile.get("milestones") or {}
    totals = profile.get("career_totals") or {}

    aw_pts = awards_points(aw, role)
    ms_pts = milestones_points(ms, role)
    tot_pts = career_totals_points(totals, role)
    pos_def = position_def_value(role, pos_code)

    war_term = 6.5 * diminishing(max(0.0, war - 10.0), 28.0)
    peak_term = 5.8 * diminishing(max(0.0, peak7 - 10.0), 18.0)
    age_term = 0.20 * clamp((age - 28) / 10.0, -0.6, 0.6)

    strength = war_term + peak_term + 1.8*aw_pts + 1.2*ms_pts + 0.9*tot_pts + 1.3*pos_def + age_term

    return {
        "strength": strength,
        "components": {
            "war_term": war_term,
            "peak_term": peak_term,
            "aw_pts": aw_pts,
            "ms_pts": ms_pts,
            "tot_pts": tot_pts,
            "pos_def": pos_def,
            "age_term": age_term,
            "role": role,
            "pos_code": pos_code,
            "war": war,
            "peak7": peak7,
        }
    }

def ballot_vote_share(rng: random.Random, strength: float, voters: int = 380) -> float:
    base_mu = 8.60
    base_sd = 0.55
    votes = 0
    for _ in range(voters):
        thr = rng.gauss(base_mu, base_sd)
        if rng.random() < 0.07:
            thr += abs(rng.gauss(0.6, 0.25))
        if rng.random() < 0.10:
            thr -= abs(rng.gauss(0.5, 0.20))
        if strength >= thr:
            votes += 1
    return votes / voters

def simulate_ballot_path(game_date: str, name: str, draft_year: int, strength: float, sims: int = 1200) -> Dict[str, Any]:
    payload_key = {"gd": game_date, "n": name, "dy": draft_year, "s": round(strength, 6), "sims": sims}
    cached = cache_get("ballot_sim", payload_key)
    if cached is not None:
        return cached

    official_seed = stable_seed("OFFICIAL_BALLOT", game_date, name, draft_year, round(strength, 6))
    rng_off = random.Random(official_seed)

    official_path = []
    status = {"inducted": False, "fell_off": False, "year": None, "final_pct": None}
    strength_drift = strength

    for yr in range(1, 11):
        pct = ballot_vote_share(rng_off, strength_drift)
        official_path.append(pct)
        if pct >= 0.75:
            status = {"inducted": True, "fell_off": False, "year": yr, "final_pct": pct}
            break
        if pct < 0.05:
            status = {"inducted": False, "fell_off": True, "year": yr, "final_pct": pct}
            break
        strength_drift += rng_off.gauss(0.02, 0.03)

    inducted = 0
    first_ballot = 0
    years_to = []

    for i in range(sims):
        rng = random.Random(stable_seed("MC", game_date, name, draft_year, i, round(strength, 6)))
        s = strength + rng.gauss(0.0, 0.10)
        for yr in range(1, 11):
            pct = ballot_vote_share(rng, s)
            if yr == 1 and pct >= 0.75:
                first_ballot += 1
            if pct >= 0.75:
                inducted += 1
                years_to.append(yr)
                break
            if pct < 0.05:
                break
            s += rng.gauss(0.02, 0.03)

    odds_eventual = inducted / sims
    odds_first = first_ballot / sims
    exp_years = (sum(years_to) / len(years_to)) if years_to else 0.0

    out = {
        "odds_eventual": odds_eventual,
        "odds_first_ballot": odds_first,
        "expected_years_to_induct": exp_years,
        "official_path": official_path,
        "official_outcome": status,
        "sims": sims,
    }
    cache_put("ballot_sim", payload_key, out)
    return out

def project_future_war(profile: Dict[str, Any]) -> Dict[str, Any]:
    role = profile["role"]
    age = int(profile.get("age") or 27)
    seasons = profile.get("seasons") or []

    wars = []
    for s in seasons:
        w = safe_float(s.get("war"), None)
        if w is not None:
            wars.append(w)

    recent = wars[-3:] if len(wars) >= 3 else wars
    recent_avg = sum(recent)/len(recent) if recent else 2.0

    base_left = 6.5 if role == "H" else 5.5
    age_pen = max(0.0, (age - 31) * (0.75 if role == "H" else 0.95))
    expected_left = clamp(base_left - 0.25*age_pen, 0.8, 9.0)

    decline = 0.72 if role == "H" else 0.66
    if age <= 27:
        decline = min(0.85, decline + 0.06)

    sims = 1200
    add_samples = []
    rng0 = random.Random(stable_seed("PROJ_WAR", profile.get("game_date",""), profile.get("name",""), profile.get("draft_year",0), age))
    for i in range(sims):
        rng = random.Random(stable_seed("PROJ_WAR_MC", i, rng0.random()))
        seasons_left = max(0, int(round(rng.gauss(expected_left, 1.1))))
        seasons_left = int(clamp(seasons_left, 0, 12))
        w = 0.0
        pace = max(0.0, rng.gauss(recent_avg, 1.0))
        for _ in range(seasons_left):
            season_w = max(0.0, rng.gauss(pace, 1.15))
            if rng.random() < (0.06 if role=="H" else 0.10) + 0.01*max(0,(age-30)):
                season_w *= rng.random()*0.35
            w += season_w
            pace *= rng.gauss(decline, 0.08)
        add_samples.append(w)

    add_samples.sort()
    mean_add = sum(add_samples) / len(add_samples)
    p10 = add_samples[int(0.10*len(add_samples))]
    p50 = add_samples[int(0.50*len(add_samples))]
    p90 = add_samples[int(0.90*len(add_samples))]

    return {
        "expected_seasons_left": expected_left,
        "recent_avg_war": recent_avg,
        "decline_factor": decline,
        "proj_add_war_mean": mean_add,
        "proj_add_war_p10": p10,
        "proj_add_war_p50": p50,
        "proj_add_war_p90": p90,
        "samples": add_samples[::60],
    }

def hof_odds(profile: Dict[str, Any], sims_now: int = 1200, sims_proj_each: int = 450) -> Dict[str, Any]:
    game_date = (profile.get("game_date") or meta_get("game_date","2030-08-31")).strip()
    name = profile["name"]
    draft_year = int(profile["draft_year"])

    base = hof_strength_from_profile(profile)
    strength_now = base["strength"]

    sim_now = simulate_ballot_path(game_date, name, draft_year, strength_now, sims=sims_now)
    proj = project_future_war({**profile, "game_date": game_date})
    samples = proj["samples"]

    odds_mc = []
    for w_add in samples:
        prof2 = dict(profile)
        prof2["career_war"] = float(profile.get("career_war") or 0.0) + float(w_add)
        prof2["peak7_war"] = float(profile.get("peak7_war") or 0.0) + 0.45*float(w_add)
        st2 = hof_strength_from_profile(prof2)["strength"]
        odds_mc.append(simulate_ballot_path(game_date, name, draft_year, st2, sims=sims_proj_each)["odds_eventual"])

    odds_proj = sum(odds_mc)/len(odds_mc) if odds_mc else sim_now["odds_eventual"]

    def fmt(p: float) -> float:
        return round(clamp(p, 0.0, 0.999999), 6)

    return {
        "game_date": game_date,
        "strength_now": round(strength_now, 6),
        "now_components": base["components"],
        "odds_now_eventual": fmt(sim_now["odds_eventual"]),
        "odds_now_first_ballot": fmt(sim_now["odds_first_ballot"]),
        "now_expected_years_to_induct": round(sim_now["expected_years_to_induct"], 4),
        "proj_meta": proj,
        "odds_proj_eventual": fmt(odds_proj),
        "official_path_now": sim_now["official_path"],
        "official_outcome_now": sim_now["official_outcome"],
        "sim_meta": {"sims_now": sims_now, "sims_proj_each": sims_proj_each},
    }

# -----------------------------
# API helpers
# -----------------------------
def ok(data: Dict[str, Any]) -> JSONResponse:
    return JSONResponse(content={"ok": True, **data})

def err(msg: str, code: int = 400) -> JSONResponse:
    return JSONResponse(content={"ok": False, "error": msg}, status_code=code)

async def read_json(request: Request) -> Dict[str, Any]:
    try:
        return await request.json()
    except Exception:
        return {}

# -----------------------------
# Pydantic request models
# -----------------------------
class NameDraft(BaseModel):
    name: str = Field(..., min_length=1)
    draft_year: int = Field(..., ge=1900, le=3000)

class MetaSetReq(BaseModel):
    game_date: str = Field(..., min_length=8)

class DevComputeReq(BaseModel):
    game_date: Optional[str] = None
    name: str
    draft_year: int
    role: str
    age: int
    curr_pot: float
    pa: Optional[Any] = None
    ip: Optional[Any] = None
    stats: Dict[str, Any] = {}
    attrs: Dict[str, Any] = {}
    seed: Optional[Any] = None

class DevApplyReq(BaseModel):
    name: str
    draft_year: int
    game_date: str
    old_pot: float
    new_pot: float
    detail: Dict[str, Any] = {}
    attrs_new: Dict[str, Any] = {}
    pa_since: Optional[Any] = None
    ip_since: Optional[Any] = None

class CareerSaveReq(BaseModel):
    name: str
    draft_year: int
    team: str = ""
    role: str = "H"
    pos_code: str = ""
    age: Optional[Any] = None
    curr_pot: Optional[Any] = None
    seasons: List[Dict[str, Any]] = []
    attrs: Dict[str, Any] = {}
    career_totals: Dict[str, Any] = {}
    career_war: Optional[Any] = None
    peak7_war: Optional[Any] = None

class SnapshotLoadReq(BaseModel):
    snapshot_id: int

class SnapshotSaveReq(BaseModel):
    game_date: Optional[str] = None
    name: str = ""

# -----------------------------
# Static files
# -----------------------------
@app.get("/", include_in_schema=False)
def serve_index():
    if not os.path.exists(INDEX_HTML_PATH):
        return Response(content="index.html not found. Place index.html next to mlbts25_engine_pro.py\n", media_type="text/plain", status_code=404)
    return FileResponse(INDEX_HTML_PATH, media_type="text/html")

@app.get("/styles.css", include_in_schema=False)
def serve_styles_css():
    if not os.path.exists(STYLES_CSS_PATH):
        return Response(content="/* styles.css not found. Place styles.css next to mlbts25_engine_pro.py */\n", media_type="text/css", status_code=404)
    return FileResponse(STYLES_CSS_PATH, media_type="text/css")

@app.get("/app.js", include_in_schema=False)
def serve_app_js():
    if not os.path.exists(APP_JS_PATH):
        return Response(content="// app.js not found. Place app.js next to mlbts25_engine_pro.py\n", media_type="application/javascript", status_code=404)
    return FileResponse(APP_JS_PATH, media_type="application/javascript")

# -----------------------------
# Meta endpoints
# -----------------------------
@app.get("/api/meta")
def api_meta():
    return ok({"game_date": meta_get("game_date", "2030-08-31")})

@app.post("/api/meta")
async def api_meta_set(request: Request):
    data = await read_json(request)
    try:
        req = MetaSetReq(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)
    gd = req.game_date.strip()
    if not gd:
        return err("game_date required", 400)
    meta_set("game_date", gd)
    cache_bust()
    return ok({"game_date": gd})

# -----------------------------
# Player helpers for derived columns
# -----------------------------
def _json_num_expr(path: str) -> str:
    # JSON1 path extraction (if available)
    # yields REAL or NULL
    return f"CAST(NULLIF(json_extract(ct.totals_json, '{path}'), '') AS REAL)"

def _player_table_sql(where_sql: str, sort_sql: str, limit_sql: str) -> str:
    # Uses window functions available on modern SQLite (3.25+)
    # Works best with JSON1 enabled; if JSON1 missing we still return core fields + WAR from seasons.
    base = f"""
    WITH
    ranked_war AS (
      SELECT player_id,
             COALESCE(war, 0.0) AS war,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY COALESCE(war, 0.0) DESC) AS rn
      FROM seasons
    ),
    war_agg AS (
      SELECT player_id,
             SUM(war) AS career_war_raw,
             SUM(CASE WHEN rn <= 7 THEN war ELSE 0 END) AS peak7_war_raw
      FROM ranked_war
      GROUP BY player_id
    ),
    last_season AS (
      SELECT player_id, season_year, war, pa, ip,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY season_year DESC) AS rn
      FROM seasons
    ),
    last_dev AS (
      SELECT player_id, run_game_date, delta,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY dev_id DESC) AS rn
      FROM dev_history
    ),
    last_hof AS (
      SELECT player_id, odds_now, odds_eventual, odds_first_ballot,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY hof_id DESC) AS rn
      FROM hof_results
    ),
    last_ps AS (
      SELECT player_id, game_date AS ps_game_date, curr_pot AS ps_pot, career_war AS ps_cwar, peak7_war AS ps_p7,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY snapshot_id DESC) AS rn
      FROM player_snapshots
    )
    SELECT
      p.player_id,
      p.name,
      p.draft_year,
      p.team,
      p.role,
      p.pos_code,
      p.age,
      p.curr_pot,
      p.updated_at,

      COALESCE(wa.career_war_raw, 0.0) AS career_war_raw,
      COALESCE(wa.peak7_war_raw, 0.0) AS peak7_war_raw,

      ls.season_year AS last_season_year,
      ls.war AS last_war,
      ls.pa AS last_pa,
      ls.ip AS last_ip,

      ld.run_game_date AS last_dev_date,
      ld.delta AS last_dev_delta,

      lh.odds_now AS hof_odds_now,
      lh.odds_eventual AS hof_odds_proj,
      lh.odds_first_ballot AS hof_odds_first,

      ps.ps_game_date AS snapshot_game_date,
      ps.ps_pot AS snapshot_pot,
      ps.ps_cwar AS snapshot_career_war,
      ps.ps_p7 AS snapshot_peak7_war,

      ct.totals_json AS totals_json
    FROM players p
    LEFT JOIN war_agg wa ON wa.player_id = p.player_id
    LEFT JOIN last_season ls ON ls.player_id = p.player_id AND ls.rn = 1
    LEFT JOIN last_dev ld ON ld.player_id = p.player_id AND ld.rn = 1
    LEFT JOIN last_hof lh ON lh.player_id = p.player_id AND lh.rn = 1
    LEFT JOIN last_ps ps ON ps.player_id = p.player_id AND ps.rn = 1
    LEFT JOIN career_totals ct ON ct.player_id = p.player_id
    {where_sql}
    {sort_sql}
    {limit_sql}
    """
    return base

def _apply_overrides_and_totals(row: Dict[str, Any]) -> Dict[str, Any]:
    # Parse totals_json and apply overrides for career/peak if present
    totals = {}
    try:
        totals = json.loads(row.get("totals_json") or "{}")
    except Exception:
        totals = {}

    ocw = safe_float(totals.get("_override_career_war"), None)
    op7 = safe_float(totals.get("_override_peak7_war"), None)

    career_war = float(row.get("career_war_raw") or 0.0)
    peak7_war = float(row.get("peak7_war_raw") or 0.0)

    if ocw is not None:
        career_war = float(ocw)
    if op7 is not None:
        peak7_war = float(op7)

    # Pull common totals so Players tab can sort/filter on them
    def f(k):
        v = totals.get(k, None)
        if v in ("", None, False): return None
        try: return float(v)
        except: return None

    out = dict(row)
    out["career_war"] = career_war
    out["peak7_war"] = peak7_war

    out["tot_hits"] = f("hits")
    out["tot_hr"] = f("hr")
    out["tot_rbi"] = f("rbi")
    out["tot_bb"] = f("bb")
    out["tot_sb"] = f("sb")

    out["tot_so"] = f("so")
    out["tot_wins"] = f("wins")
    out["tot_saves"] = f("saves")
    out["tot_ip"] = f("ip")
    out["tot_era"] = f("era")

    # Cleanup
    out.pop("career_war_raw", None)
    out.pop("peak7_war_raw", None)
    out.pop("totals_json", None)
    return out

# -----------------------------
# Players list endpoints
# -----------------------------
@app.get("/api/players")
def api_players():
    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT player_id, name, draft_year, team, role, pos_code, age, curr_pot, updated_at FROM players ORDER BY updated_at DESC")
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return ok({"players": rows})

@app.get("/api/players/search")
def api_players_search(
    q: str = Query(default=""),
    role: str = Query(default=""),
    pos: str = Query(default=""),
    age_min: Optional[int] = Query(default=None),
    age_max: Optional[int] = Query(default=None),
    sort: str = Query(default="updated", description="updated|name|draft"),
    limit: int = Query(default=50, ge=1, le=200),
):
    q = (q or "").strip().lower()
    role = (role or "").strip().upper()
    pos = (pos or "").strip().upper()

    where = []
    params: List[Any] = []

    if q:
        where.append("LOWER(name) LIKE ?")
        params.append(f"%{q}%")
    if role:
        where.append("role=?")
        params.append(role)
    if pos:
        where.append("UPPER(pos_code)=?")
        params.append(pos)
    if age_min is not None:
        where.append("(age IS NOT NULL AND age>=?)")
        params.append(age_min)
    if age_max is not None:
        where.append("(age IS NOT NULL AND age<=?)")
        params.append(age_max)

    order_sql = "ORDER BY updated_at DESC"
    if sort == "name":
        order_sql = "ORDER BY name ASC"
    elif sort == "draft":
        order_sql = "ORDER BY draft_year DESC, name ASC"

    sql = "SELECT player_id, name, draft_year, team, role, pos_code, age, curr_pot, updated_at FROM players"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += f" {order_sql} LIMIT ?"
    params.append(int(limit))

    conn = db()
    cur = conn.cursor()
    cur.execute(sql, tuple(params))
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return ok({"players": rows})

# NEW: Pro table for Players tab (filter/sort/paginate on derived stats)
@app.get("/api/players/table")
def api_players_table(
    q: str = Query(default=""),
    role: str = Query(default=""),
    pos: str = Query(default=""),

    age_min: Optional[int] = Query(default=None),
    age_max: Optional[int] = Query(default=None),

    pot_min: Optional[float] = Query(default=None),
    pot_max: Optional[float] = Query(default=None),

    career_war_min: Optional[float] = Query(default=None),
    career_war_max: Optional[float] = Query(default=None),
    peak7_war_min: Optional[float] = Query(default=None),
    peak7_war_max: Optional[float] = Query(default=None),

    last_war_min: Optional[float] = Query(default=None),
    last_war_max: Optional[float] = Query(default=None),

    hits_min: Optional[float] = Query(default=None),
    hr_min: Optional[float] = Query(default=None),
    rbi_min: Optional[float] = Query(default=None),
    so_min: Optional[float] = Query(default=None),
    saves_min: Optional[float] = Query(default=None),

    sort_by: str = Query(default="updated_at"),
    sort_dir: str = Query(default="desc"),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=60, ge=1, le=300),
):
    payload = {
        "q": q, "role": role, "pos": pos,
        "age_min": age_min, "age_max": age_max,
        "pot_min": pot_min, "pot_max": pot_max,
        "career_war_min": career_war_min, "career_war_max": career_war_max,
        "peak7_war_min": peak7_war_min, "peak7_war_max": peak7_war_max,
        "last_war_min": last_war_min, "last_war_max": last_war_max,
        "hits_min": hits_min, "hr_min": hr_min, "rbi_min": rbi_min, "so_min": so_min, "saves_min": saves_min,
        "sort_by": sort_by, "sort_dir": sort_dir,
        "offset": offset, "limit": limit,
    }
    cached = cache_get("players_table", payload)
    if cached is not None:
        return JSONResponse(content=cached)

    ql = (q or "").strip().lower()
    role_u = (role or "").strip().upper()
    pos_u = (pos or "").strip().upper()

    where = []
    params: List[Any] = []

    if ql:
        where.append("LOWER(p.name) LIKE ?")
        params.append(f"%{ql}%")
    if role_u:
        where.append("p.role=?")
        params.append(role_u)
    if pos_u:
        where.append("UPPER(p.pos_code)=?")
        params.append(pos_u)

    if age_min is not None:
        where.append("(p.age IS NOT NULL AND p.age>=?)")
        params.append(age_min)
    if age_max is not None:
        where.append("(p.age IS NOT NULL AND p.age<=?)")
        params.append(age_max)

    if pot_min is not None:
        where.append("(p.curr_pot IS NOT NULL AND p.curr_pot>=?)")
        params.append(pot_min)
    if pot_max is not None:
        where.append("(p.curr_pot IS NOT NULL AND p.curr_pot<=?)")
        params.append(pot_max)

    # For WAR filters we’ll apply AFTER overrides in Python, but we can prefilter raw WAR to reduce scan:
    if career_war_min is not None:
        where.append("(COALESCE(wa.career_war_raw,0.0) >= ?)")
        params.append(career_war_min)
    if career_war_max is not None:
        where.append("(COALESCE(wa.career_war_raw,0.0) <= ?)")
        params.append(career_war_max)
    if peak7_war_min is not None:
        where.append("(COALESCE(wa.peak7_war_raw,0.0) >= ?)")
        params.append(peak7_war_min)
    if peak7_war_max is not None:
        where.append("(COALESCE(wa.peak7_war_raw,0.0) <= ?)")
        params.append(peak7_war_max)

    if last_war_min is not None:
        where.append("(COALESCE(ls.war,0.0) >= ?)")
        params.append(last_war_min)
    if last_war_max is not None:
        where.append("(COALESCE(ls.war,0.0) <= ?)")
        params.append(last_war_max)

    where_sql = ""
    if where:
        where_sql = "WHERE " + " AND ".join(where)

    # Safe sort map (only allow known columns)
    allowed = {
        "updated_at": "p.updated_at",
        "name": "p.name",
        "draft_year": "p.draft_year",
        "age": "p.age",
        "pot": "p.curr_pot",
        "career_war_raw": "career_war_raw",
        "peak7_war_raw": "peak7_war_raw",
        "last_season_year": "last_season_year",
        "last_war": "last_war",
        "hof_odds_now": "hof_odds_now",
        "hof_odds_proj": "hof_odds_proj",
        "snapshot_game_date": "snapshot_game_date",
        "snapshot_pot": "snapshot_pot",
        "team": "p.team",
        "role": "p.role",
        "pos_code": "p.pos_code",
    }
    sby = allowed.get(sort_by, "p.updated_at")
    sdir = "ASC" if str(sort_dir).lower() == "asc" else "DESC"
    sort_sql = f"ORDER BY {sby} {sdir}, p.player_id DESC"

    limit_sql = "LIMIT ? OFFSET ?"
    params2 = list(params) + [int(limit), int(offset)]

    conn = db()
    cur = conn.cursor()

    # Count
    count_sql = f"""
    WITH ranked_war AS (
      SELECT player_id, COALESCE(war,0.0) war,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY COALESCE(war,0.0) DESC) rn
      FROM seasons
    ),
    war_agg AS (
      SELECT player_id, SUM(war) AS career_war_raw, SUM(CASE WHEN rn<=7 THEN war ELSE 0 END) AS peak7_war_raw
      FROM ranked_war GROUP BY player_id
    ),
    last_season AS (
      SELECT player_id, season_year, war, pa, ip,
             ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY season_year DESC) rn
      FROM seasons
    )
    SELECT COUNT(1) AS n
    FROM players p
    LEFT JOIN war_agg wa ON wa.player_id=p.player_id
    LEFT JOIN last_season ls ON ls.player_id=p.player_id AND ls.rn=1
    {where_sql}
    """
    cur.execute(count_sql, tuple(params))
    total = int(cur.fetchone()["n"])

    sql = _player_table_sql(where_sql, sort_sql, limit_sql)
    cur.execute(sql, tuple(params2))
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()

    # Apply overrides + expose totals fields
    out_rows = [_apply_overrides_and_totals(r) for r in rows]

    # Post-filter on totals minimums (and override-aware WAR)
    def pass_min(v, mn):
        if mn is None:
            return True
        if v is None:
            return False
        return float(v) >= float(mn)

    def pass_war(v, mn, mx):
        if mn is not None and float(v) < float(mn): return False
        if mx is not None and float(v) > float(mx): return False
        return True

    filtered = []
    for r in out_rows:
        if not pass_war(r.get("career_war", 0.0), career_war_min, career_war_max): continue
        if not pass_war(r.get("peak7_war", 0.0), peak7_war_min, peak7_war_max): continue
        if not pass_min(r.get("tot_hits"), hits_min): continue
        if not pass_min(r.get("tot_hr"), hr_min): continue
        if not pass_min(r.get("tot_rbi"), rbi_min): continue
        if not pass_min(r.get("tot_so"), so_min): continue
        if not pass_min(r.get("tot_saves"), saves_min): continue
        filtered.append(r)

    # If we filtered, total is approximate (raw count). Keep both.
    resp = {
        "ok": True,
        "total_raw": total,
        "rows": filtered,
        "meta": {
            "json1": _HAS_JSON1,
            "limit": limit,
            "offset": offset,
        }
    }
    cache_put("players_table", payload, resp)
    return JSONResponse(content=resp)

@app.get("/api/players/export.csv")
def api_players_export_csv(
    q: str = Query(default=""),
    role: str = Query(default=""),
    pos: str = Query(default=""),
    sort_by: str = Query(default="updated_at"),
    sort_dir: str = Query(default="desc"),
):
    # Export a big-ish slice (client can filter smaller, but this is convenient)
    res = api_players_table(
        q=q, role=role, pos=pos,
        age_min=None, age_max=None,
        pot_min=None, pot_max=None,
        career_war_min=None, career_war_max=None,
        peak7_war_min=None, peak7_war_max=None,
        last_war_min=None, last_war_max=None,
        hits_min=None, hr_min=None, rbi_min=None, so_min=None, saves_min=None,
        sort_by=sort_by, sort_dir=sort_dir,
        offset=0, limit=300
    )
    data = json.loads(res.body.decode("utf-8"))
    rows = data.get("rows", [])

    # Basic CSV
    cols = [
        "name","draft_year","team","role","pos_code","age","curr_pot",
        "career_war","peak7_war","last_season_year","last_war",
        "tot_hits","tot_hr","tot_rbi","tot_bb","tot_sb",
        "tot_so","tot_wins","tot_saves","tot_ip","tot_era",
        "hof_odds_now","hof_odds_proj","hof_odds_first",
        "snapshot_game_date","snapshot_pot","snapshot_career_war","snapshot_peak7_war",
        "updated_at","last_dev_date","last_dev_delta"
    ]

    def csv_cell(v):
        if v is None:
            return ""
        s = str(v)
        if any(c in s for c in [",", "\"", "\n", "\r"]):
            s = s.replace("\"", "\"\"")
            return f"\"{s}\""
        return s

    lines = []
    lines.append(",".join(cols))
    for r in rows:
        lines.append(",".join(csv_cell(r.get(c)) for c in cols))

    csv = "\n".join(lines)
    return Response(content=csv, media_type="text/csv")

# -----------------------------
# Player get / save / delete
# -----------------------------
@app.post("/api/player/get")
async def api_player_get(request: Request):
    data = await read_json(request)
    try:
        req = NameDraft(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    name = req.name.strip()
    draft_year = int(req.draft_year)

    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT * FROM players WHERE name=? AND draft_year=?", (name, draft_year))
    p = cur.fetchone()
    if not p:
        conn.close()
        return ok({"found": False})

    player = dict(p)

    cur.execute("SELECT season_year, level, games, pa, ip, war, stats_json, awards_json, milestones_json FROM seasons WHERE player_id=? ORDER BY season_year DESC", (p["player_id"],))
    seasons = []
    for r in cur.fetchall():
        seasons.append({
            "season_year": r["season_year"],
            "level": r["level"],
            "games": r["games"],
            "pa": r["pa"],
            "ip": r["ip"],
            "war": r["war"],
            "stats": json.loads(r["stats_json"] or "{}"),
            "awards": json.loads(r["awards_json"] or "{}"),
            "milestones": json.loads(r["milestones_json"] or "{}"),
        })

    cur.execute("SELECT attrs_json FROM attributes WHERE player_id=?", (p["player_id"],))
    ar = cur.fetchone()
    attrs = json.loads(ar["attrs_json"]) if ar else {}

    cur.execute("SELECT totals_json FROM career_totals WHERE player_id=?", (p["player_id"],))
    tr = cur.fetchone()
    totals = json.loads(tr["totals_json"]) if tr else {}

    conn.close()
    return ok({"found": True, "player": player, "seasons": seasons, "attrs": attrs, "career_totals": totals})

@app.post("/api/career/save")
async def api_career_save(request: Request):
    data = await read_json(request)
    try:
        req = CareerSaveReq(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    name = req.name.strip()
    draft_year = int(req.draft_year)
    team = (req.team or "").strip()
    role = (req.role or "H").strip().upper()
    pos_code = (req.pos_code or "").strip().upper()

    age = safe_int(req.age, None)
    curr_pot = safe_float(req.curr_pot, None)

    seasons_in = req.seasons or []
    attrs = req.attrs or {}
    career_totals_in = req.career_totals or {}
    override_career_war = safe_float(req.career_war, None)
    override_peak7_war = safe_float(req.peak7_war, None)

    conn = db()
    cur = conn.cursor()

    cur.execute("""
      INSERT INTO players(name,draft_year,team,role,pos_code,age,curr_pot,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(name,draft_year) DO UPDATE SET
        team=excluded.team, role=excluded.role, pos_code=excluded.pos_code,
        age=excluded.age, curr_pot=excluded.curr_pot, updated_at=excluded.updated_at
    """, (name, draft_year, team, role, pos_code, age, curr_pot, now_ts(), now_ts()))

    cur.execute("SELECT player_id FROM players WHERE name=? AND draft_year=?", (name, draft_year))
    pid = cur.fetchone()["player_id"]

    cur.execute("""
      INSERT INTO attributes(player_id,attrs_json,updated_at)
      VALUES(?,?,?)
      ON CONFLICT(player_id) DO UPDATE SET attrs_json=excluded.attrs_json, updated_at=excluded.updated_at
    """, (pid, json.dumps(attrs), now_ts()))

    cur.execute("""
      INSERT INTO career_totals(player_id,totals_json,updated_at)
      VALUES(?,?,?)
      ON CONFLICT(player_id) DO UPDATE SET totals_json=excluded.totals_json, updated_at=excluded.updated_at
    """, (pid, json.dumps({
        **career_totals_in,
        "_override_career_war": override_career_war,
        "_override_peak7_war": override_peak7_war,
    }), now_ts()))

    for s in seasons_in:
        yr = safe_int(s.get("season_year"))
        if yr is None:
            continue
        level = safe_int(s.get("level"))
        games = safe_int(s.get("games"))
        pa = safe_int(s.get("pa"))
        ip = safe_float(s.get("ip"))
        war = safe_float(s.get("war"))
        stats = s.get("stats") or {}
        awards = s.get("awards") or {}
        milestones = s.get("milestones") or {}
        cur.execute("""
          INSERT INTO seasons(player_id,season_year,level,games,pa,ip,war,stats_json,awards_json,milestones_json,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(player_id,season_year) DO UPDATE SET
            level=excluded.level, games=excluded.games, pa=excluded.pa, ip=excluded.ip, war=excluded.war,
            stats_json=excluded.stats_json, awards_json=excluded.awards_json, milestones_json=excluded.milestones_json,
            updated_at=excluded.updated_at
        """, (pid, yr, level, games, pa, ip, war, json.dumps(stats), json.dumps(awards), json.dumps(milestones), now_ts(), now_ts()))

    conn.commit()
    conn.close()
    cache_bust()
    return ok({"player_id": pid})

@app.post("/api/player/delete")
async def api_player_delete(request: Request):
    data = await read_json(request)
    try:
        req = NameDraft(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    name = req.name.strip()
    draft_year = int(req.draft_year)

    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT player_id FROM players WHERE name=? AND draft_year=?", (name, draft_year))
    r = cur.fetchone()
    if not r:
        conn.close()
        return ok({"deleted": False})

    pid = r["player_id"]
    cur.execute("DELETE FROM seasons WHERE player_id=?", (pid,))
    cur.execute("DELETE FROM attributes WHERE player_id=?", (pid,))
    cur.execute("DELETE FROM career_totals WHERE player_id=?", (pid,))
    cur.execute("DELETE FROM dev_history WHERE player_id=?", (pid,))
    cur.execute("DELETE FROM hof_results WHERE player_id=?", (pid,))
    cur.execute("DELETE FROM player_snapshots WHERE player_id=?", (pid,))
    cur.execute("DELETE FROM players WHERE player_id=?", (pid,))
    conn.commit()
    conn.close()
    cache_bust()
    return ok({"deleted": True})

# -----------------------------
# Development endpoints
# -----------------------------
@app.post("/api/dev/compute")
async def api_dev_compute(request: Request):
    data = await read_json(request)
    try:
        req = DevComputeReq(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    cached = cache_get("dev_compute", data)
    if cached is not None:
        return JSONResponse(content=cached)

    payload = req.model_dump()
    res = compute_new_potential(payload)

    attrs = payload.get("attrs") or {}
    role = (payload.get("role") or "H").strip().upper()
    age = int(payload.get("age") or 0)
    pot_delta = float(res["delta"])
    attr_res = compute_attribute_updates(role, attrs, pot_delta, age)

    out = {"ok": True, "dev": res, "attr": attr_res}
    cache_put("dev_compute", data, out)
    return JSONResponse(content=out)

@app.post("/api/dev/apply")
async def api_dev_apply(request: Request):
    data = await read_json(request)
    try:
        req = DevApplyReq(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    name = req.name.strip()
    draft_year = int(req.draft_year)
    game_date = (req.game_date or meta_get("game_date","2030-08-31")).strip()

    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT player_id FROM players WHERE name=? AND draft_year=?", (name, draft_year))
    r = cur.fetchone()
    if not r:
        conn.close()
        return err("player not found, save career first", 400)
    pid = r["player_id"]

    cur.execute("UPDATE players SET curr_pot=?, updated_at=? WHERE player_id=?", (float(req.new_pot), now_ts(), pid))

    detail2 = dict(req.detail or {})
    detail2["since_last_dev_pa"] = safe_int(req.pa_since, None)
    detail2["since_last_dev_ip"] = safe_float(req.ip_since, None)

    cur.execute("""
      INSERT INTO dev_history(player_id,run_game_date,old_pot,new_pot,delta,detail_json,created_at)
      VALUES(?,?,?,?,?,?,?)
    """, (pid, game_date, float(req.old_pot), float(req.new_pot), float(req.new_pot)-float(req.old_pot), json.dumps(detail2), now_ts()))

    attrs_new = req.attrs_new or {}
    if attrs_new:
        cur.execute("SELECT attrs_json FROM attributes WHERE player_id=?", (pid,))
        ar = cur.fetchone()
        base = json.loads(ar["attrs_json"]) if ar else {}
        base.update(attrs_new)
        cur.execute("""
          INSERT INTO attributes(player_id,attrs_json,updated_at)
          VALUES(?,?,?)
          ON CONFLICT(player_id) DO UPDATE SET attrs_json=excluded.attrs_json, updated_at=excluded.updated_at
        """, (pid, json.dumps(base), now_ts()))

    conn.commit()
    conn.close()
    cache_bust()
    return ok({})

@app.post("/api/dev/last")
async def api_dev_last(request: Request):
    data = await read_json(request)
    try:
        req = NameDraft(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT player_id FROM players WHERE name=? AND draft_year=?", (req.name.strip(), int(req.draft_year)))
    r = cur.fetchone()
    if not r:
        conn.close()
        return ok({"found": False})

    pid = r["player_id"]
    cur.execute("""
        SELECT run_game_date, old_pot, new_pot, delta, detail_json, created_at
        FROM dev_history
        WHERE player_id=?
        ORDER BY dev_id DESC
        LIMIT 1
    """, (pid,))
    row = cur.fetchone()
    conn.close()

    if not row:
        return ok({"found": True, "has_last": False})

    return ok({
        "found": True,
        "has_last": True,
        "last": {
            "run_game_date": row["run_game_date"],
            "old_pot": row["old_pot"],
            "new_pot": row["new_pot"],
            "delta": row["delta"],
            "detail": json.loads(row["detail_json"] or "{}"),
            "created_at": row["created_at"],
        }
    })

# -----------------------------
# Peers summary endpoint
# -----------------------------
@app.post("/api/peers/summary")
async def api_peers_summary(request: Request):
    data = await read_json(request)
    role_f = (data.get("role") or "").strip().upper()
    pos_f = (data.get("pos_code") or "").strip().upper()
    age_min = safe_int(data.get("age_min"), None)
    age_max = safe_int(data.get("age_max"), None)

    payload = {"role": role_f, "pos": pos_f, "age_min": age_min, "age_max": age_max}
    cached = cache_get("peers_summary", payload)
    if cached is not None:
        return JSONResponse(content=cached)

    conn = db()
    cur = conn.cursor()

    where = []
    params: List[Any] = []
    if role_f:
        where.append("role=?")
        params.append(role_f)
    if pos_f:
        where.append("UPPER(pos_code)=?")
        params.append(pos_f)
    if age_min is not None:
        where.append("(age IS NOT NULL AND age>=?)")
        params.append(age_min)
    if age_max is not None:
        where.append("(age IS NOT NULL AND age<=?)")
        params.append(age_max)

    q = "SELECT player_id, name, draft_year, role, pos_code, age FROM players"
    if where:
        q += " WHERE " + " AND ".join(where)
    q += " ORDER BY updated_at DESC"
    cur.execute(q, tuple(params))
    players = [dict(r) for r in cur.fetchall()]

    out = []
    for p in players:
        pid = p["player_id"]
        cur.execute("SELECT war FROM seasons WHERE player_id=? ORDER BY season_year ASC", (pid,))
        wars = [float(r["war"]) for r in cur.fetchall() if r["war"] is not None]
        career = float(sum(wars)) if wars else 0.0
        peak7 = float(sum(sorted(wars, reverse=True)[:7])) if wars else 0.0

        cur.execute("SELECT totals_json FROM career_totals WHERE player_id=?", (pid,))
        tr = cur.fetchone()
        totals = json.loads(tr["totals_json"]) if tr else {}
        ocw = safe_float(totals.get("_override_career_war"), None)
        op7 = safe_float(totals.get("_override_peak7_war"), None)
        if ocw is not None:
            career = float(ocw)
        if op7 is not None:
            peak7 = float(op7)

        out.append({
            "name": p["name"],
            "draft_year": p["draft_year"],
            "role": p["role"],
            "pos_code": p["pos_code"] or "",
            "age": p["age"] if p["age"] is not None else "",
            "career_war": career,
            "peak7_war": peak7,
        })

    conn.close()
    resp = {"ok": True, "peers": out}
    cache_put("peers_summary", payload, resp)
    return JSONResponse(content=resp)

# -----------------------------
# HOF endpoints (same logic)
# -----------------------------
@app.post("/api/hof/odds")
async def api_hof_odds(request: Request):
    data = await read_json(request)
    try:
        req = NameDraft(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    name = req.name.strip()
    draft_year = int(req.draft_year)

    gd = (meta_get("game_date","2030-08-31")).strip()
    cache_payload = {"name": name, "draft_year": draft_year, "gd": gd, "over": data.get("overrides") or {}}
    cached = cache_get("hof_odds", cache_payload)
    if cached is not None:
        return JSONResponse(content=cached)

    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT * FROM players WHERE name=? AND draft_year=?", (name, draft_year))
    p = cur.fetchone()
    if not p:
        conn.close()
        return err("player not found", 404)

    pid = p["player_id"]
    role = p["role"]
    pos_code = p["pos_code"]
    age = p["age"] or 27

    cur.execute("SELECT season_year, war, awards_json, milestones_json FROM seasons WHERE player_id=? ORDER BY season_year ASC", (pid,))
    rows = cur.fetchall()
    wars = [float(r["war"]) for r in rows if r["war"] is not None]
    wars_sorted = sorted(wars, reverse=True)
    peak7 = sum(wars_sorted[:7]) if wars_sorted else 0.0
    career_war = float(sum(wars)) if wars else 0.0

    awards_agg: Dict[str, Any] = {}
    milestones_agg: Dict[str, Any] = {}
    for r in rows:
        a = json.loads(r["awards_json"] or "{}")
        m = json.loads(r["milestones_json"] or "{}")
        for k, v in a.items():
            if v in ("", None, False): continue
            awards_agg[k] = (awards_agg.get(k, 0) + (1 if v is True else float(v)))
        for k, v in m.items():
            if v in ("", None, False): continue
            milestones_agg[k] = True if (v is True or float(v) >= 1) else milestones_agg.get(k, False)

    cur.execute("SELECT totals_json FROM career_totals WHERE player_id=?", (pid,))
    tr = cur.fetchone()
    totals = json.loads(tr["totals_json"]) if tr else {}

    overrides = data.get("overrides") or {}
    ocw = safe_float(overrides.get("career_war"), None)
    op7 = safe_float(overrides.get("peak7_war"), None)
    if ocw is None:
        ocw = safe_float(totals.get("_override_career_war"), None)
    if op7 is None:
        op7 = safe_float(totals.get("_override_peak7_war"), None)

    if ocw is not None:
        career_war = float(ocw)
    if op7 is not None:
        peak7 = float(op7)

    profile = {
        "game_date": gd,
        "name": name,
        "draft_year": draft_year,
        "role": role,
        "pos_code": pos_code or "",
        "age": int(age),
        "career_war": float(career_war),
        "peak7_war": float(peak7),
        "awards": awards_agg,
        "milestones": milestones_agg,
        "career_totals": {k: v for k, v in totals.items() if not str(k).startswith("_")},
        "seasons": [{"season_year": r["season_year"], "war": r["war"]} for r in rows],
    }

    res = hof_odds(profile)

    cur.execute("""
      INSERT INTO hof_results(player_id,run_game_date,retired,odds_now,odds_eventual,odds_first_ballot,expected_years_to_induct,ballot_path_json,outcome_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    """, (pid, res["game_date"], 0, res["odds_now_eventual"], res["odds_proj_eventual"], res["odds_now_first_ballot"],
          res["now_expected_years_to_induct"], json.dumps(res["official_path_now"]), json.dumps(res["official_outcome_now"]), now_ts()))

    conn.commit()
    conn.close()

    out = {"ok": True, "hof": res}
    cache_put("hof_odds", cache_payload, out)
    return JSONResponse(content=out)

@app.post("/api/hof/retire_and_run")
async def api_hof_retire_and_run(request: Request):
    data = await read_json(request)
    try:
        req = NameDraft(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    inducted_year = safe_int(data.get("inducted_year"), None)

    name = req.name.strip()
    draft_year = int(req.draft_year)

    gd = meta_get("game_date","2030-08-31")
    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT * FROM players WHERE name=? AND draft_year=?", (name, draft_year))
    p = cur.fetchone()
    if not p:
        conn.close()
        return err("player not found", 404)

    pid = p["player_id"]
    role = p["role"]
    pos_code = p["pos_code"]
    team = p["team"]
    age = p["age"] or 27

    cur.execute("SELECT season_year, war, awards_json, milestones_json FROM seasons WHERE player_id=? ORDER BY season_year ASC", (pid,))
    rows = cur.fetchall()
    years_played = len({r["season_year"] for r in rows})
    wars = [float(r["war"]) for r in rows if r["war"] is not None]
    career_war = float(sum(wars)) if wars else 0.0
    peak7 = float(sum(sorted(wars, reverse=True)[:7])) if wars else 0.0

    awards_agg: Dict[str, Any] = {}
    milestones_agg: Dict[str, Any] = {}
    for r in rows:
        a = json.loads(r["awards_json"] or "{}")
        m = json.loads(r["milestones_json"] or "{}")
        for k, v in a.items():
            if v in ("", None, False): continue
            awards_agg[k] = (awards_agg.get(k, 0) + (1 if v is True else float(v)))
        for k, v in m.items():
            if v in ("", None, False): continue
            milestones_agg[k] = True if (v is True or float(v) >= 1) else milestones_agg.get(k, False)

    cur.execute("SELECT totals_json FROM career_totals WHERE player_id=?", (pid,))
    tr = cur.fetchone()
    totals = json.loads(tr["totals_json"]) if tr else {}

    ocw = safe_float(totals.get("_override_career_war"), None)
    op7 = safe_float(totals.get("_override_peak7_war"), None)
    if ocw is not None:
        career_war = float(ocw)
    if op7 is not None:
        peak7 = float(op7)

    profile = {
        "game_date": gd,
        "name": name,
        "draft_year": draft_year,
        "role": role,
        "pos_code": pos_code or "",
        "age": int(age),
        "career_war": float(career_war),
        "peak7_war": float(peak7),
        "awards": awards_agg,
        "milestones": milestones_agg,
        "career_totals": {k: v for k, v in totals.items() if not str(k).startswith("_")},
        "seasons": [{"season_year": r["season_year"], "war": r["war"]} for r in rows],
    }

    hof = hof_odds(profile)
    outcome = hof["official_outcome_now"]
    path = hof["official_path_now"]

    inducted = bool(outcome.get("inducted"))
    team_history = team or ""

    if inducted:
        yr = int(outcome.get("year") or 1)
        vote_pct = float(outcome.get("final_pct") or 0.75)
        game_year = safe_int(gd.split("-")[0], 2030)
        final_year = inducted_year if inducted_year is not None else (game_year + yr)

        cur.execute("""
          INSERT INTO hof_inductees(inducted_game_date,inducted_year,name,draft_year,team_history,years_played,role,pos_code,career_json,ballot_json)
          VALUES(?,?,?,?,?,?,?,?,?,?)
        """, (gd, final_year, name, draft_year, team_history, years_played, role, pos_code or "",
              json.dumps({
                  "career_war": career_war,
                  "peak7_war": peak7,
                  "awards": awards_agg,
                  "milestones": milestones_agg,
                  "career_totals": {k: v for k, v in totals.items() if not str(k).startswith("_")},
                  "age_retired": int(age),
              }),
              json.dumps({
                  "vote_path": path,
                  "final_pct": vote_pct,
                  "years_on_ballot": yr
              })
        ))

    cur.execute("""
      INSERT INTO hof_results(player_id,run_game_date,retired,odds_now,odds_eventual,odds_first_ballot,expected_years_to_induct,ballot_path_json,outcome_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    """, (pid, gd, 1, hof["odds_now_eventual"], hof["odds_proj_eventual"], hof["odds_now_first_ballot"], hof["now_expected_years_to_induct"],
          json.dumps(path), json.dumps(outcome), now_ts()))

    conn.commit()
    conn.close()
    cache_bust()

    return ok({"inducted": inducted, "outcome": outcome, "path": path})

@app.get("/api/hof/inductees")
def api_hof_inductees():
    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT inducted_year, name, draft_year, team_history, years_played, role, pos_code, career_json, ballot_json FROM hof_inductees ORDER BY inducted_year DESC, name ASC")
    out = []
    for r in cur.fetchall():
        out.append({
            "inducted_year": r["inducted_year"],
            "name": r["name"],
            "draft_year": r["draft_year"],
            "team_history": r["team_history"],
            "years_played": r["years_played"],
            "role": r["role"],
            "pos_code": r["pos_code"],
            "career": json.loads(r["career_json"] or "{}"),
            "ballot": json.loads(r["ballot_json"] or "{}"),
        })
    conn.close()
    return ok({"inductees": out})

@app.post("/api/hof/active")
async def api_hof_active(request: Request):
    data = await read_json(request)
    role_f = (data.get("role") or "").strip().upper()
    pos_f = (data.get("pos_code") or "").strip().upper()
    age_min = safe_int(data.get("age_min"), None)
    age_max = safe_int(data.get("age_max"), None)

    payload = {"role": role_f, "pos": pos_f, "age_min": age_min, "age_max": age_max, "gd": meta_get("game_date","2030-08-31")}
    cached = cache_get("active_list", payload)
    if cached is not None:
        return JSONResponse(content=cached)

    conn = db()
    cur = conn.cursor()

    where = []
    params: List[Any] = []
    if role_f:
        where.append("role=?")
        params.append(role_f)
    if pos_f:
        where.append("UPPER(pos_code)=?")
        params.append(pos_f)
    if age_min is not None:
        where.append("(age IS NOT NULL AND age>=?)")
        params.append(age_min)
    if age_max is not None:
        where.append("(age IS NOT NULL AND age<=?)")
        params.append(age_max)

    q = "SELECT player_id, name, draft_year, team, role, pos_code, age FROM players"
    if where:
        q += " WHERE " + " AND ".join(where)
    q += " ORDER BY updated_at DESC"
    cur.execute(q, tuple(params))
    players = [dict(r) for r in cur.fetchall()]

    out = []
    gd = meta_get("game_date","2030-08-31")
    for p in players:
        pid = p["player_id"]
        cur.execute("SELECT war FROM seasons WHERE player_id=? ORDER BY season_year ASC", (pid,))
        wars = [float(r["war"]) for r in cur.fetchall() if r["war"] is not None]
        career_war = float(sum(wars)) if wars else 0.0
        peak7 = float(sum(sorted(wars, reverse=True)[:7])) if wars else 0.0

        cur.execute("SELECT totals_json FROM career_totals WHERE player_id=?", (pid,))
        tr = cur.fetchone()
        totals = json.loads(tr["totals_json"]) if tr else {}
        ocw = safe_float(totals.get("_override_career_war"), None)
        op7 = safe_float(totals.get("_override_peak7_war"), None)
        if ocw is not None:
            career_war = float(ocw)
        if op7 is not None:
            peak7 = float(op7)

        cur.execute("SELECT awards_json, milestones_json FROM seasons WHERE player_id=?", (pid,))
        awards_agg: Dict[str, Any] = {}
        milestones_agg: Dict[str, Any] = {}
        for r in cur.fetchall():
            a = json.loads(r["awards_json"] or "{}")
            m = json.loads(r["milestones_json"] or "{}")
            for k, v in a.items():
                if v in ("", None, False): continue
                awards_agg[k] = awards_agg.get(k, 0) + (1 if v is True else float(v))
            for k, v in m.items():
                if v in ("", None, False): continue
                milestones_agg[k] = True if (v is True or float(v) >= 1) else milestones_agg.get(k, False)

        prof = {
            "game_date": gd,
            "name": p["name"],
            "draft_year": p["draft_year"],
            "role": p["role"],
            "pos_code": p["pos_code"] or "",
            "age": int(p["age"] or 27),
            "career_war": float(career_war),
            "peak7_war": float(peak7),
            "awards": awards_agg,
            "milestones": milestones_agg,
            "career_totals": {k: v for k, v in totals.items() if not str(k).startswith("_")},
            "seasons": [],
        }
        h = hof_odds(prof, sims_now=380, sims_proj_each=220)
        out.append({
            "name": p["name"],
            "draft_year": p["draft_year"],
            "team": p["team"] or "",
            "age": p["age"] or "",
            "role": p["role"],
            "pos_code": p["pos_code"] or "",
            "odds_now": round(h["odds_now_eventual"], 6),
            "odds_proj": round(h["odds_proj_eventual"], 6),
        })

    out.sort(key=lambda x: (x["odds_now"], x["odds_proj"]), reverse=True)
    conn.close()

    resp = {"ok": True, "active": out}
    cache_put("active_list", payload, resp)
    return JSONResponse(content=resp)

# -----------------------------
# Snapshots (upgraded: writes player_snapshots)
# -----------------------------
def _compute_player_snapshot_row(cur: sqlite3.Cursor, pid: int) -> Dict[str, Any]:
    cur.execute("SELECT * FROM players WHERE player_id=?", (pid,))
    p = cur.fetchone()
    if not p:
        return {}

    player = dict(p)

    cur.execute("SELECT season_year, war, games, pa, ip, awards_json, milestones_json FROM seasons WHERE player_id=? ORDER BY season_year ASC", (pid,))
    seasons = [dict(r) for r in cur.fetchall()]
    wars = [float(r["war"]) for r in seasons if r.get("war") is not None]
    career_war = float(sum(wars)) if wars else 0.0
    peak7_war = float(sum(sorted(wars, reverse=True)[:7])) if wars else 0.0

    last_season_year = None
    last_war = None
    if seasons:
        last = sorted(seasons, key=lambda x: x.get("season_year") or 0)[-1]
        last_season_year = last.get("season_year")
        last_war = last.get("war")

    cur.execute("SELECT totals_json FROM career_totals WHERE player_id=?", (pid,))
    tr = cur.fetchone()
    totals = json.loads(tr["totals_json"]) if tr else {}

    ocw = safe_float(totals.get("_override_career_war"), None)
    op7 = safe_float(totals.get("_override_peak7_war"), None)
    if ocw is not None:
        career_war = float(ocw)
    if op7 is not None:
        peak7_war = float(op7)

    def f(k):
        v = totals.get(k, None)
        if v in ("", None, False): return None
        try: return float(v)
        except: return None

    return {
        "player": player,
        "career_war": career_war,
        "peak7_war": peak7_war,
        "last_season_year": last_season_year,
        "last_war": last_war,
        "tot_hits": f("hits"),
        "tot_hr": f("hr"),
        "tot_rbi": f("rbi"),
        "tot_bb": f("bb"),
        "tot_sb": f("sb"),
        "tot_so": f("so"),
        "tot_wins": f("wins"),
        "tot_saves": f("saves"),
        "tot_ip": f("ip"),
        "tot_era": f("era"),
        "totals": totals,
        "seasons": seasons,
    }

@app.post("/api/snapshot/save")
async def api_snapshot_save(request: Request):
    data = await read_json(request)
    try:
        req = SnapshotSaveReq(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    game_date = (req.game_date or meta_get("game_date","2030-08-31")).strip()
    name = (req.name or "").strip()

    conn = db()
    cur = conn.cursor()

    dump = {}
    tables = ["meta","players","seasons","attributes","career_totals","dev_history","hof_results","hof_inductees","player_snapshots"]
    for table in tables:
        cur.execute(f"SELECT * FROM {table}")
        dump[table] = [dict(r) for r in cur.fetchall()]

    cur.execute("INSERT INTO snapshots(game_date,name,data_json,created_at) VALUES(?,?,?,?)",
                (game_date, name, json.dumps(dump), now_ts()))
    snapshot_id = cur.lastrowid

    # Write per-player snapshot rows (latest snapshot version for Players tab)
    cur.execute("SELECT player_id FROM players")
    pids = [int(r["player_id"]) for r in cur.fetchall()]

    for pid in pids:
        srow = _compute_player_snapshot_row(cur, pid)
        if not srow:
            continue
        p = srow["player"]

        cur.execute("""
          INSERT INTO player_snapshots(
            snapshot_id, player_id, game_date, name, draft_year,
            team, role, pos_code, age, curr_pot,
            career_war, peak7_war, last_season_year, last_war,
            totals_hits, totals_hr, totals_rbi, totals_bb, totals_sb,
            totals_so, totals_wins, totals_saves, totals_ip, totals_era,
            player_json, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, (
            snapshot_id, pid, game_date, p["name"], p["draft_year"],
            p.get("team") or "", p.get("role") or "", p.get("pos_code") or "",
            p.get("age"), p.get("curr_pot"),
            srow["career_war"], srow["peak7_war"], srow["last_season_year"], srow["last_war"],
            srow["tot_hits"], srow["tot_hr"], srow["tot_rbi"], srow["tot_bb"], srow["tot_sb"],
            srow["tot_so"], srow["tot_wins"], srow["tot_saves"], srow["tot_ip"], srow["tot_era"],
            json.dumps(srow, default=str), now_ts()
        ))

    conn.commit()
    conn.close()
    cache_bust()
    return ok({"snapshot_id": snapshot_id})

@app.get("/api/snapshot/list")
def api_snapshot_list():
    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT snapshot_id, game_date, name, created_at FROM snapshots ORDER BY snapshot_id DESC")
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()
    return ok({"snapshots": rows})

@app.post("/api/snapshot/load")
async def api_snapshot_load(request: Request):
    data = await read_json(request)
    try:
        req = SnapshotLoadReq(**data)
    except Exception as e:
        return err(f"invalid request: {e}", 400)

    sid = int(req.snapshot_id)

    conn = db()
    cur = conn.cursor()
    cur.execute("SELECT data_json FROM snapshots WHERE snapshot_id=?", (sid,))
    r = cur.fetchone()
    if not r:
        conn.close()
        return err("not found", 404)
    dump = json.loads(r["data_json"])

    cur.execute("PRAGMA foreign_keys=OFF")
    for table in ["meta","players","seasons","attributes","career_totals","dev_history","hof_results","hof_inductees","player_snapshots"]:
        cur.execute(f"DELETE FROM {table}")

    for row in dump.get("meta", []):
        cur.execute("INSERT INTO meta(k,v) VALUES(?,?)", (row["k"], row["v"]))

    for row in dump.get("players", []):
        cur.execute("""INSERT INTO players(player_id,name,draft_year,team,role,pos_code,age,curr_pot,created_at,updated_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?)""",
                    (row["player_id"], row["name"], row["draft_year"], row["team"], row["role"], row["pos_code"],
                     row["age"], row["curr_pot"], row["created_at"], row["updated_at"]))

    for row in dump.get("seasons", []):
        cur.execute("""INSERT INTO seasons(season_id,player_id,season_year,level,games,pa,ip,war,stats_json,awards_json,milestones_json,created_at,updated_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (row["season_id"], row["player_id"], row["season_year"], row["level"], row["games"], row["pa"],
                     row["ip"], row["war"], row["stats_json"], row["awards_json"], row["milestones_json"],
                     row["created_at"], row["updated_at"]))

    for row in dump.get("attributes", []):
        cur.execute("""INSERT INTO attributes(player_id,attrs_json,updated_at) VALUES(?,?,?)""",
                    (row["player_id"], row["attrs_json"], row["updated_at"]))

    for row in dump.get("career_totals", []):
        cur.execute("""INSERT INTO career_totals(player_id,totals_json,updated_at) VALUES(?,?,?)""",
                    (row["player_id"], row["totals_json"], row["updated_at"]))

    for row in dump.get("dev_history", []):
        cur.execute("""INSERT INTO dev_history(dev_id,player_id,run_game_date,old_pot,new_pot,delta,detail_json,created_at)
                       VALUES(?,?,?,?,?,?,?,?)""",
                    (row["dev_id"], row["player_id"], row["run_game_date"], row["old_pot"], row["new_pot"],
                     row["delta"], row["detail_json"], row["created_at"]))

    for row in dump.get("hof_results", []):
        cur.execute("""INSERT INTO hof_results(hof_id,player_id,run_game_date,retired,odds_now,odds_eventual,odds_first_ballot,expected_years_to_induct,ballot_path_json,outcome_json,created_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                    (row["hof_id"], row["player_id"], row["run_game_date"], row["retired"], row["odds_now"],
                     row["odds_eventual"], row["odds_first_ballot"], row["expected_years_to_induct"],
                     row["ballot_path_json"], row["outcome_json"], row["created_at"]))

    for row in dump.get("hof_inductees", []):
        cur.execute("""INSERT INTO hof_inductees(inductee_id,inducted_game_date,inducted_year,name,draft_year,team_history,years_played,role,pos_code,career_json,ballot_json)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                    (row["inductee_id"], row["inducted_game_date"], row["inducted_year"], row["name"],
                     row["draft_year"], row["team_history"], row["years_played"], row["role"], row["pos_code"],
                     row["career_json"], row["ballot_json"]))

    for row in dump.get("player_snapshots", []):
        # backward compatible if older snapshot didn't have this table
        cur.execute("""INSERT INTO player_snapshots(ps_id,snapshot_id,player_id,game_date,name,draft_year,team,role,pos_code,age,curr_pot,career_war,peak7_war,last_season_year,last_war,
                       totals_hits,totals_hr,totals_rbi,totals_bb,totals_sb,totals_so,totals_wins,totals_saves,totals_ip,totals_era,player_json,created_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        row.get("ps_id"), row.get("snapshot_id"), row.get("player_id"), row.get("game_date"), row.get("name"), row.get("draft_year"),
                        row.get("team",""), row.get("role",""), row.get("pos_code",""), row.get("age"), row.get("curr_pot"),
                        row.get("career_war"), row.get("peak7_war"), row.get("last_season_year"), row.get("last_war"),
                        row.get("totals_hits"), row.get("totals_hr"), row.get("totals_rbi"), row.get("totals_bb"), row.get("totals_sb"),
                        row.get("totals_so"), row.get("totals_wins"), row.get("totals_saves"), row.get("totals_ip"), row.get("totals_era"),
                        row.get("player_json","{}"), row.get("created_at", now_ts())
                    )
        )

    cur.execute("PRAGMA foreign_keys=ON")
    conn.commit()
    conn.close()
    cache_bust()
    return ok({})

@app.get("/api/export/json")
def api_export_json():
    conn = db()
    cur = conn.cursor()
    dump = {}
    for table in ["meta","players","seasons","attributes","career_totals","dev_history","hof_results","hof_inductees","snapshots","player_snapshots"]:
        cur.execute(f"SELECT * FROM {table}")
        dump[table] = [dict(r) for r in cur.fetchall()]
    conn.close()
    return Response(content=json.dumps(dump, indent=2), media_type="application/json")

# -----------------------------
# Main
# -----------------------------
if __name__ == "__main__":
    import uvicorn
    print(f"MLBTS25 Engine (Pro+) running: http://{APP_HOST}:{APP_PORT}")
    uvicorn.run(app, host=APP_HOST, port=APP_PORT, log_level="warning")

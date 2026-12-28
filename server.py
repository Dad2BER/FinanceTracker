import datetime
import json
import os
import sqlite3
import sys
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# Accept --db <path> so the preview server (which runs from the worktree
# directory) can be pointed at the main repo's database:
#   python server.py --db /absolute/path/to/finance-tracker.db
def _get_arg(flag, default):
    try:
        return sys.argv[sys.argv.index(flag) + 1]
    except (ValueError, IndexError):
        return default

DB_PATH = _get_arg("--db", "finance-tracker.db")

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js":   "application/javascript; charset=utf-8",
    ".css":  "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".ico":  "image/x-icon",
    ".svg":  "image/svg+xml",
    ".png":  "image/png",
}


# ── Database ───────────────────────────────────────────────────────────────────

def init_db():
    con = sqlite3.connect(DB_PATH)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.executescript("""
        CREATE TABLE IF NOT EXISTS profiles (
            id         TEXT PRIMARY KEY,
            name       TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS accounts (
            id              TEXT PRIMARY KEY,
            name            TEXT NOT NULL,
            tax_type        TEXT NOT NULL,
            account_type    TEXT NOT NULL DEFAULT 'asset',
            opening_balance REAL NOT NULL DEFAULT 0,
            created_at      TEXT NOT NULL,
            hidden          INTEGER NOT NULL DEFAULT 0,
            institution     TEXT
        );
        CREATE TABLE IF NOT EXISTS holdings (
            id                   TEXT PRIMARY KEY,
            account_id           TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            symbol               TEXT NOT NULL,
            shares               REAL NOT NULL,
            origin               TEXT,
            asset_type           TEXT,
            sort_order           INTEGER NOT NULL DEFAULT 0,
            dividend_rate        REAL,
            dividend_per_share   REAL,
            dividend_reinvested  INTEGER NOT NULL DEFAULT 0,
            focus                TEXT
        );
        CREATE TABLE IF NOT EXISTS categories (
            id   TEXT PRIMARY KEY,
            name TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS subcategories (
            id          TEXT PRIMARY KEY,
            category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
            name        TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS payees (
            id             TEXT PRIMARY KEY,
            name           TEXT NOT NULL,
            subcategory_id TEXT REFERENCES subcategories(id) ON DELETE SET NULL
        );
        CREATE TABLE IF NOT EXISTS tags (
            id         TEXT PRIMARY KEY,
            name       TEXT NOT NULL,
            protected  INTEGER NOT NULL DEFAULT 0,
            profile_id TEXT REFERENCES profiles(id)
        );
        CREATE TABLE IF NOT EXISTS transactions (
            id             TEXT PRIMARY KEY,
            account_id     TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            date           TEXT NOT NULL,
            payee_name     TEXT NOT NULL,
            subcategory_id TEXT REFERENCES subcategories(id) ON DELETE SET NULL,
            tag            TEXT,
            amount         REAL NOT NULL,
            excluded       INTEGER NOT NULL DEFAULT 0,
            check_id       TEXT
        );
        CREATE TABLE IF NOT EXISTS account_value_history (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            date       TEXT NOT NULL,
            value      REAL NOT NULL,
            UNIQUE(account_id, date)
        );
        CREATE TABLE IF NOT EXISTS profile_settings (
            profile_id    TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
            settings_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS dividend_income (
            id               TEXT PRIMARY KEY,
            profile_id       TEXT REFERENCES profiles(id) ON DELETE CASCADE,
            account_id       TEXT,
            date             TEXT NOT NULL,
            description      TEXT,
            symbol           TEXT,
            amount           REAL NOT NULL DEFAULT 0,
            per_share_total  REAL NOT NULL DEFAULT 0,
            per_share_roc    REAL NOT NULL DEFAULT 0,
            per_share_income REAL NOT NULL DEFAULT 0,
            institution      TEXT
        );
        CREATE TABLE IF NOT EXISTS check_register (
            id           TEXT PRIMARY KEY,
            profile_id   TEXT REFERENCES profiles(id) ON DELETE CASCADE,
            account_id   TEXT,
            check_number TEXT NOT NULL,
            merchant     TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS roc_rates (
            id         TEXT PRIMARY KEY,
            profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
            year       TEXT NOT NULL,
            symbol     TEXT NOT NULL,
            pct        REAL NOT NULL DEFAULT 0
        );
    """)
    con.commit()

    # ── Column migrations ──────────────────────────────────────────────────────
    # Add opening_balance to existing databases that predate this column
    try:
        con.execute("ALTER TABLE accounts ADD COLUMN opening_balance REAL NOT NULL DEFAULT 0")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add profile_id to accounts
    try:
        con.execute("ALTER TABLE accounts ADD COLUMN profile_id TEXT REFERENCES profiles(id)")
        con.commit()
    except sqlite3.OperationalError:
        pass

    # Add profile_id to categories
    try:
        con.execute("ALTER TABLE categories ADD COLUMN profile_id TEXT REFERENCES profiles(id)")
        con.commit()
    except sqlite3.OperationalError:
        pass

    # Add profile_id to payees
    try:
        con.execute("ALTER TABLE payees ADD COLUMN profile_id TEXT REFERENCES profiles(id)")
        con.commit()
    except sqlite3.OperationalError:
        pass

    # Add excluded column to transactions (persists the exclude-from-budget flag)
    try:
        con.execute("ALTER TABLE transactions ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add check_id to transactions (links a checking-account transaction to a
    # check_register row so its merchant can be shown instead of the check #)
    try:
        con.execute("ALTER TABLE transactions ADD COLUMN check_id TEXT")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add dividend_rate to holdings (legacy — superseded by dividend_per_share)
    try:
        con.execute("ALTER TABLE holdings ADD COLUMN dividend_rate REAL")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add dividend_per_share and dividend_reinvested to holdings
    try:
        con.execute("ALTER TABLE holdings ADD COLUMN dividend_per_share REAL")
        con.commit()
    except sqlite3.OperationalError:
        pass
    try:
        con.execute("ALTER TABLE holdings ADD COLUMN dividend_reinvested INTEGER NOT NULL DEFAULT 0")
        con.commit()
    except sqlite3.OperationalError:
        pass

    # Add instrument_type to holdings (separates ETF/fund/stock from asset class)
    try:
        con.execute("ALTER TABLE holdings ADD COLUMN instrument_type TEXT")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add focus to holdings (free-text theme, e.g. "Technology", "AI")
    try:
        con.execute("ALTER TABLE holdings ADD COLUMN focus TEXT")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add hidden to accounts (excludes closed accounts from the Portfolio page
    # while keeping their historical data intact everywhere else)
    try:
        con.execute("ALTER TABLE accounts ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add institution to accounts (e.g. "etrade"/"schwab" — narrows the account
    # dropdown on the Div. Income importer once the user picks an institution)
    try:
        con.execute("ALTER TABLE accounts ADD COLUMN institution TEXT")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Add per-share distribution columns to dividend_income.
    # Earlier versions stored dollar roc/cap_gains/income directly; the per-share
    # columns supersede them (RoC + Income = Total, distributed by Amount).
    for col in ("per_share_total", "per_share_roc", "per_share_income"):
        try:
            con.execute(f"ALTER TABLE dividend_income ADD COLUMN {col} REAL NOT NULL DEFAULT 0")
            con.commit()
        except sqlite3.OperationalError:
            pass  # Column already exists

    # Add institution to dividend_income (set by the CSV importer; used to
    # detect already-imported rows alongside date/symbol/amount)
    try:
        con.execute("ALTER TABLE dividend_income ADD COLUMN institution TEXT")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # Per-tag flag: leave transactions with this tag out of the Tracking report.
    # The first time the column is added, carry over the tag that used to be
    # hard-coded in the report ("Business") so its totals don't change.
    try:
        con.execute("ALTER TABLE tags ADD COLUMN exclude_from_tracking INTEGER NOT NULL DEFAULT 0")
        con.execute("UPDATE tags SET exclude_from_tracking = 1 WHERE name = 'Business'")
        con.commit()
    except sqlite3.OperationalError:
        pass  # Column already exists

    # ── Data migrations ────────────────────────────────────────────────────────
    # Rename account_type 'liability' → 'ledger'
    con.execute("UPDATE accounts SET account_type = 'ledger' WHERE account_type = 'liability'")

    # Migrate old combined assetType values → separate assetType (class) + instrumentType.
    # Run instrument_type UPDATE before asset_type UPDATE so WHERE clauses still match.
    con.execute("UPDATE holdings SET instrument_type = 'etf'   WHERE asset_type = 'stock-fund'")
    con.execute("UPDATE holdings SET asset_type      = 'equity' WHERE asset_type = 'stock-fund'")
    con.execute("UPDATE holdings SET instrument_type = 'stock'  WHERE asset_type = 'company'")
    con.execute("UPDATE holdings SET asset_type      = 'equity' WHERE asset_type = 'company'")
    con.execute("UPDATE holdings SET instrument_type = 'etf'    WHERE asset_type = 'bonds'       AND instrument_type IS NULL")
    con.execute("UPDATE holdings SET instrument_type = 'stock'  WHERE asset_type = 'real-estate' AND instrument_type IS NULL")
    con.execute("UPDATE holdings SET instrument_type = 'etf'    WHERE asset_type = 'crypto'      AND instrument_type IS NULL")
    con.execute("UPDATE holdings SET instrument_type = 'cash'   WHERE asset_type = 'cash'        AND instrument_type IS NULL")
    con.commit()

    # If no profiles exist, create a default "My Accounts" profile and assign
    # all existing data (accounts, categories, payees) to it.
    count = con.execute("SELECT COUNT(*) FROM profiles").fetchone()[0]
    if count == 0:
        default_id = str(uuid.uuid4())
        now = datetime.datetime.utcnow().isoformat()
        con.execute(
            "INSERT INTO profiles (id, name, created_at) VALUES (?, ?, ?)",
            (default_id, "My Accounts", now)
        )
        con.execute("UPDATE accounts   SET profile_id = ? WHERE profile_id IS NULL", (default_id,))
        con.execute("UPDATE categories SET profile_id = ? WHERE profile_id IS NULL", (default_id,))
        con.execute("UPDATE payees     SET profile_id = ? WHERE profile_id IS NULL", (default_id,))
        con.commit()

    # Every profile must have a protected "Cap. Ex." tag (seeded once; users
    # can't rename or delete it, so this only needs to run when it's missing).
    profile_ids = [row[0] for row in con.execute("SELECT id FROM profiles").fetchall()]
    for pid in profile_ids:
        has_capex = con.execute(
            "SELECT 1 FROM tags WHERE profile_id = ? AND name = 'Cap. Ex.'", (pid,)
        ).fetchone()
        if not has_capex:
            con.execute(
                "INSERT INTO tags (id, name, protected, profile_id) VALUES (?, ?, 1, ?)",
                (str(uuid.uuid4()), "Cap. Ex.", pid)
            )
    con.commit()

    con.close()


def load_state(profile_id):
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row

    # ── Accounts + Holdings + Transactions ────────────────────────────────────
    accounts_rows = con.execute(
        "SELECT * FROM accounts WHERE profile_id = ? ORDER BY created_at",
        (profile_id,)
    ).fetchall()

    accounts = []
    for a in accounts_rows:
        holdings_rows = con.execute(
            "SELECT * FROM holdings WHERE account_id = ? ORDER BY sort_order",
            (a["id"],)
        ).fetchall()

        holdings = []
        for h in holdings_rows:
            holding = {
                "id":     h["id"],
                "symbol": h["symbol"],
                "shares": h["shares"],
            }
            if h["origin"]:
                holding["origin"] = h["origin"]
            if h["asset_type"]:
                holding["assetType"] = h["asset_type"]
            if h["instrument_type"]:
                holding["instrumentType"] = h["instrument_type"]
            if h["focus"]:
                holding["focus"] = h["focus"]
            if h["dividend_per_share"] is not None:
                holding["dividendPerShare"] = h["dividend_per_share"]
            if h["dividend_reinvested"]:
                holding["dividendReinvested"] = True
            holdings.append(holding)

        tx_rows = con.execute(
            "SELECT t.*, s.category_id "
            "FROM transactions t "
            "LEFT JOIN subcategories s ON s.id = t.subcategory_id "
            "WHERE t.account_id = ? ORDER BY t.date",
            (a["id"],)
        ).fetchall()

        transactions = []
        for t in tx_rows:
            tx = {
                "id":        t["id"],
                "date":      t["date"],
                "payeeName": t["payee_name"],
                "amount":    t["amount"],
            }
            if t["subcategory_id"]:
                tx["subcategoryId"] = t["subcategory_id"]
            if t["category_id"]:
                tx["categoryId"] = t["category_id"]
            if t["tag"]:
                tx["tag"] = t["tag"]
            if t["excluded"]:
                tx["excluded"] = True
            if t["check_id"]:
                tx["checkId"] = t["check_id"]
            transactions.append(tx)

        history_rows = con.execute(
            "SELECT date, value FROM account_value_history WHERE account_id = ? ORDER BY date",
            (a["id"],)
        ).fetchall()
        value_history = [{"date": r["date"], "value": r["value"]} for r in history_rows]

        account = {
            "id":             a["id"],
            "name":           a["name"],
            "taxType":        a["tax_type"],
            "accountType":    a["account_type"],
            "openingBalance": a["opening_balance"],
            "createdAt":      a["created_at"],
            "holdings":       holdings,
            "transactions":   transactions,
            "valueHistory":   value_history,
        }
        if a["hidden"]:
            account["hidden"] = True
        if a["institution"]:
            account["institution"] = a["institution"]
        accounts.append(account)

    # ── Categories + Subcategories ────────────────────────────────────────────
    cat_rows = con.execute(
        "SELECT * FROM categories WHERE profile_id = ? ORDER BY name",
        (profile_id,)
    ).fetchall()
    categories = []
    for c in cat_rows:
        sub_rows = con.execute(
            "SELECT * FROM subcategories WHERE category_id = ? ORDER BY name",
            (c["id"],)
        ).fetchall()
        categories.append({
            "id":            c["id"],
            "name":          c["name"],
            "subcategories": [{"id": s["id"], "name": s["name"]} for s in sub_rows],
        })

    # ── Payees ────────────────────────────────────────────────────────────────
    payee_rows = con.execute(
        "SELECT p.*, s.category_id "
        "FROM payees p "
        "LEFT JOIN subcategories s ON s.id = p.subcategory_id "
        "WHERE p.profile_id = ? "
        "ORDER BY p.name",
        (profile_id,)
    ).fetchall()
    payees = []
    for p in payee_rows:
        payee = {"id": p["id"], "name": p["name"]}
        if p["subcategory_id"]:
            payee["subcategoryId"] = p["subcategory_id"]
        if p["category_id"]:
            payee["categoryId"] = p["category_id"]
        payees.append(payee)

    # ── Tags ──────────────────────────────────────────────────────────────────
    tag_rows = con.execute(
        "SELECT * FROM tags WHERE profile_id = ? ORDER BY protected DESC, name",
        (profile_id,)
    ).fetchall()
    tags = [
        {
            "id": t["id"],
            "name": t["name"],
            "protected": bool(t["protected"]),
            "excludeFromTracking": bool(t["exclude_from_tracking"]),
        }
        for t in tag_rows
    ]

    # ── Dividend Income ───────────────────────────────────────────────────────
    div_rows = con.execute(
        "SELECT * FROM dividend_income WHERE profile_id = ? ORDER BY date",
        (profile_id,)
    ).fetchall()
    dividend_income = []
    for d in div_rows:
        dividend_income.append({
            "id":             d["id"],
            "accountId":      d["account_id"],
            "date":           d["date"],
            "description":    d["description"] or "",
            "symbol":         d["symbol"] or "",
            "amount":         d["amount"],
            "perShareTotal":  d["per_share_total"],
            "perShareRoc":    d["per_share_roc"],
            "perShareIncome": d["per_share_income"],
            "institution":    d["institution"] or "",
        })

    # ── Return of Capital Rates ───────────────────────────────────────────────
    roc_rows = con.execute(
        "SELECT * FROM roc_rates WHERE profile_id = ? ORDER BY year DESC, symbol",
        (profile_id,)
    ).fetchall()
    roc_rates = [
        {"id": r["id"], "year": r["year"], "symbol": r["symbol"], "pct": r["pct"]}
        for r in roc_rows
    ]

    # ── Check Register ────────────────────────────────────────────────────────
    check_rows = con.execute(
        "SELECT * FROM check_register WHERE profile_id = ? ORDER BY account_id, check_number",
        (profile_id,)
    ).fetchall()
    checks = []
    for c in check_rows:
        checks.append({
            "id":          c["id"],
            "accountId":   c["account_id"],
            "checkNumber": c["check_number"],
            "merchant":    c["merchant"],
        })

    # ── Profile Settings (retirement inputs, etc.) ────────────────────────────
    settings_row = con.execute(
        "SELECT settings_json FROM profile_settings WHERE profile_id = ?",
        (profile_id,)
    ).fetchone()
    ret_inputs = None
    if settings_row:
        try:
            ret_inputs = json.loads(settings_row["settings_json"]).get("retirementInputs")
        except Exception:
            pass

    con.close()
    return {
        "accounts":         accounts,
        "categories":       categories,
        "payees":           payees,
        "tags":             tags,
        "dividendIncome":   dividend_income,
        "rocRates":         roc_rates,
        "checks":           checks,
        "retirementInputs": ret_inputs,
    }


def save_state(data, profile_id):
    accounts        = data.get("accounts",        [])
    categories      = data.get("categories",      [])
    payees          = data.get("payees",          [])
    tags            = data.get("tags",            [])
    dividend_income = data.get("dividendIncome",  [])
    roc_rates       = data.get("rocRates",        [])
    checks          = data.get("checks",          [])

    con = sqlite3.connect(DB_PATH)
    con.execute("PRAGMA foreign_keys=ON")
    try:
        with con:
            # ── Delete this profile's data in FK-safe order ────────────────────
            account_ids = [
                row[0] for row in
                con.execute("SELECT id FROM accounts WHERE profile_id = ?", (profile_id,)).fetchall()
            ]
            if account_ids:
                ph = ",".join("?" * len(account_ids))
                con.execute(f"DELETE FROM transactions WHERE account_id IN ({ph})", account_ids)
                con.execute(f"DELETE FROM holdings    WHERE account_id IN ({ph})", account_ids)

            con.execute("DELETE FROM payees WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM tags   WHERE profile_id = ?", (profile_id,))

            cat_ids = [
                row[0] for row in
                con.execute("SELECT id FROM categories WHERE profile_id = ?", (profile_id,)).fetchall()
            ]
            if cat_ids:
                ph = ",".join("?" * len(cat_ids))
                con.execute(f"DELETE FROM subcategories WHERE category_id IN ({ph})", cat_ids)

            con.execute("DELETE FROM categories      WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM dividend_income WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM roc_rates       WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM check_register  WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM accounts        WHERE profile_id = ?", (profile_id,))

            # ── Categories + Subcategories ─────────────────────────────────────
            for cat in categories:
                con.execute(
                    "INSERT INTO categories (id, name, profile_id) VALUES (?, ?, ?)",
                    (cat["id"], cat["name"], profile_id)
                )
                for sub in cat.get("subcategories", []):
                    con.execute(
                        "INSERT INTO subcategories (id, category_id, name) VALUES (?, ?, ?)",
                        (sub["id"], cat["id"], sub["name"])
                    )

            # ── Payees ─────────────────────────────────────────────────────────
            for p in payees:
                con.execute(
                    "INSERT INTO payees (id, name, subcategory_id, profile_id) VALUES (?, ?, ?, ?)",
                    (p["id"], p["name"], p.get("subcategoryId"), profile_id)
                )

            # ── Tags ───────────────────────────────────────────────────────────
            for t in tags:
                con.execute(
                    "INSERT INTO tags (id, name, protected, exclude_from_tracking, profile_id) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (t["id"], t["name"], 1 if t.get("protected") else 0,
                     1 if t.get("excludeFromTracking") else 0, profile_id)
                )

            # ── Accounts + Holdings + Transactions ─────────────────────────────
            for acc in accounts:
                con.execute(
                    "INSERT INTO accounts "
                    "(id, name, tax_type, account_type, opening_balance, created_at, profile_id, hidden, institution) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        acc["id"],
                        acc["name"],
                        acc["taxType"],
                        acc.get("accountType", "asset"),
                        acc.get("openingBalance", 0),
                        acc["createdAt"],
                        profile_id,
                        1 if acc.get("hidden") else 0,
                        acc.get("institution") or None,
                    )
                )
                for idx, h in enumerate(acc.get("holdings", [])):
                    con.execute(
                        "INSERT INTO holdings "
                        "(id, account_id, symbol, shares, origin, asset_type, instrument_type, sort_order, dividend_per_share, dividend_reinvested, focus) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            h["id"],
                            acc["id"],
                            h["symbol"],
                            h["shares"],
                            h.get("origin"),
                            h.get("assetType"),
                            h.get("instrumentType"),
                            idx,
                            h.get("dividendPerShare"),
                            1 if h.get("dividendReinvested") else 0,
                            h.get("focus") or None,
                        )
                    )
                for t in acc.get("transactions", []):
                    con.execute(
                        "INSERT INTO transactions "
                        "(id, account_id, date, payee_name, subcategory_id, tag, amount, excluded, check_id) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            t["id"],
                            acc["id"],
                            t["date"],
                            t["payeeName"],
                            t.get("subcategoryId"),
                            t.get("tag") or None,
                            t["amount"],
                            1 if t.get("excluded") else 0,
                            t.get("checkId") or None,
                        )
                    )
                for vh in acc.get("valueHistory", []):
                    con.execute(
                        "INSERT OR REPLACE INTO account_value_history (account_id, date, value) "
                        "VALUES (?, ?, ?)",
                        (acc["id"], vh["date"], vh["value"])
                    )

            # ── Dividend Income ──────────────────────────────────────────────────
            for d in dividend_income:
                con.execute(
                    "INSERT INTO dividend_income "
                    "(id, profile_id, account_id, date, description, symbol, amount, per_share_total, per_share_roc, per_share_income, institution) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        d["id"],
                        profile_id,
                        d.get("accountId"),
                        d["date"],
                        d.get("description") or None,
                        d.get("symbol") or None,
                        d.get("amount", 0) or 0,
                        d.get("perShareTotal", 0) or 0,
                        d.get("perShareRoc", 0) or 0,
                        d.get("perShareIncome", 0) or 0,
                        d.get("institution") or None,
                    )
                )

            # ── Return of Capital Rates ─────────────────────────────────────────
            for r in roc_rates:
                con.execute(
                    "INSERT INTO roc_rates (id, profile_id, year, symbol, pct) VALUES (?, ?, ?, ?, ?)",
                    (r["id"], profile_id, r["year"], r["symbol"], r.get("pct", 0) or 0)
                )

            # ── Check Register ──────────────────────────────────────────────────
            for c in checks:
                con.execute(
                    "INSERT INTO check_register (id, profile_id, account_id, check_number, merchant) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (
                        c["id"],
                        profile_id,
                        c.get("accountId"),
                        str(c["checkNumber"]),
                        c["merchant"],
                    )
                )

            # ── Profile Settings ────────────────────────────────────────────────
            retirement_inputs = data.get("retirementInputs")
            if retirement_inputs is not None:
                con.execute(
                    "INSERT OR REPLACE INTO profile_settings (profile_id, settings_json) "
                    "VALUES (?, ?)",
                    (profile_id, json.dumps({"retirementInputs": retirement_inputs}))
                )
    finally:
        con.close()


# ── Profile Management ─────────────────────────────────────────────────────────

def get_profiles():
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    rows = con.execute("SELECT * FROM profiles ORDER BY created_at").fetchall()
    con.close()
    return [{"id": r["id"], "name": r["name"], "createdAt": r["created_at"]} for r in rows]


def create_profile(name):
    profile_id = str(uuid.uuid4())
    now = datetime.datetime.utcnow().isoformat()
    con = sqlite3.connect(DB_PATH)
    try:
        with con:
            con.execute(
                "INSERT INTO profiles (id, name, created_at) VALUES (?, ?, ?)",
                (profile_id, name.strip(), now)
            )
            con.execute(
                "INSERT INTO tags (id, name, protected, profile_id) VALUES (?, ?, 1, ?)",
                (str(uuid.uuid4()), "Cap. Ex.", profile_id)
            )
    finally:
        con.close()
    return {"id": profile_id, "name": name.strip(), "createdAt": now}


def rename_profile(profile_id, name):
    con = sqlite3.connect(DB_PATH)
    try:
        with con:
            con.execute("UPDATE profiles SET name = ? WHERE id = ?", (name.strip(), profile_id))
    finally:
        con.close()
    return {"id": profile_id, "name": name.strip()}


def delete_profile(profile_id):
    con = sqlite3.connect(DB_PATH)
    con.execute("PRAGMA foreign_keys=ON")
    try:
        with con:
            account_ids = [
                row[0] for row in
                con.execute("SELECT id FROM accounts WHERE profile_id = ?", (profile_id,)).fetchall()
            ]
            if account_ids:
                ph = ",".join("?" * len(account_ids))
                con.execute(f"DELETE FROM transactions WHERE account_id IN ({ph})", account_ids)
                con.execute(f"DELETE FROM holdings    WHERE account_id IN ({ph})", account_ids)

            con.execute("DELETE FROM payees WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM tags   WHERE profile_id = ?", (profile_id,))

            cat_ids = [
                row[0] for row in
                con.execute("SELECT id FROM categories WHERE profile_id = ?", (profile_id,)).fetchall()
            ]
            if cat_ids:
                ph = ",".join("?" * len(cat_ids))
                con.execute(f"DELETE FROM subcategories WHERE category_id IN ({ph})", cat_ids)

            con.execute("DELETE FROM categories     WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM check_register WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM accounts       WHERE profile_id = ?", (profile_id,))
            con.execute("DELETE FROM profiles       WHERE id = ?", (profile_id,))
    finally:
        con.close()


# ── HTTP Handler ───────────────────────────────────────────────────────────────

class FinanceHandler(BaseHTTPRequestHandler):

    def _parse_path(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        return parsed.path, {k: v[0] for k, v in qs.items()}

    def do_GET(self):
        path, params = self._parse_path()
        if path == "/api/data":
            self._handle_get_data(params.get("profile"))
        elif path == "/api/profiles":
            self._handle_get_profiles()
        elif path == "/api/backup":
            self._handle_get_backup()
        else:
            self._serve_static(path)

    def do_POST(self):
        path, params = self._parse_path()
        if path == "/api/data":
            self._handle_post_data(params.get("profile"))
        elif path == "/api/profiles":
            self._handle_post_profiles()
        elif path == "/api/restore":
            self._handle_post_restore()
        else:
            self._respond(404, "application/json", b'{"error":"not found"}')

    def do_PUT(self):
        path, _ = self._parse_path()
        parts = [p for p in path.split("/") if p]  # ["api", "profiles", "<id>"]
        if len(parts) == 3 and parts[0] == "api" and parts[1] == "profiles":
            self._handle_put_profile(parts[2])
        else:
            self._respond(404, "application/json", b'{"error":"not found"}')

    def do_DELETE(self):
        path, _ = self._parse_path()
        parts = [p for p in path.split("/") if p]
        if len(parts) == 3 and parts[0] == "api" and parts[1] == "profiles":
            self._handle_delete_profile(parts[2])
        else:
            self._respond(404, "application/json", b'{"error":"not found"}')

    def _handle_get_data(self, profile_id):
        if not profile_id:
            body = json.dumps({"error": "profile parameter required"}).encode("utf-8")
            self._respond(400, "application/json; charset=utf-8", body)
            return
        try:
            state = load_state(profile_id)
            body = json.dumps(state).encode("utf-8")
            self._respond(200, "application/json; charset=utf-8", body)
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_post_data(self, profile_id):
        if not profile_id:
            body = json.dumps({"error": "profile parameter required"}).encode("utf-8")
            self._respond(400, "application/json; charset=utf-8", body)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length)
            data = json.loads(raw)
            save_state(data, profile_id)
            self._respond(200, "application/json; charset=utf-8", b'{"ok":true}')
        except (json.JSONDecodeError, KeyError, ValueError) as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(400, "application/json; charset=utf-8", body)
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_get_profiles(self):
        try:
            body = json.dumps(get_profiles()).encode("utf-8")
            self._respond(200, "application/json; charset=utf-8", body)
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_post_profiles(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length)
            data = json.loads(raw)
            name = data.get("name", "").strip()
            if not name:
                self._respond(400, "application/json; charset=utf-8",
                              b'{"error":"name is required"}')
                return
            profile = create_profile(name)
            body = json.dumps(profile).encode("utf-8")
            self._respond(200, "application/json; charset=utf-8", body)
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_put_profile(self, profile_id):
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length)
            data = json.loads(raw)
            name = data.get("name", "").strip()
            if not name:
                self._respond(400, "application/json; charset=utf-8",
                              b'{"error":"name is required"}')
                return
            profile = rename_profile(profile_id, name)
            body = json.dumps(profile).encode("utf-8")
            self._respond(200, "application/json; charset=utf-8", body)
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_delete_profile(self, profile_id):
        try:
            all_profiles = get_profiles()
            if len(all_profiles) <= 1:
                body = json.dumps({"error": "Cannot delete the last profile."}).encode("utf-8")
                self._respond(400, "application/json; charset=utf-8", body)
                return
            delete_profile(profile_id)
            self._respond(200, "application/json; charset=utf-8", b'{"ok":true}')
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_get_backup(self):
        try:
            # Checkpoint WAL so all committed data is flushed to the main DB file
            con = sqlite3.connect(DB_PATH)
            con.execute("PRAGMA wal_checkpoint(FULL)")
            con.close()

            with open(DB_PATH, "rb") as f:
                data = f.read()

            today = datetime.date.today().strftime("%Y-%m-%d")
            filename = f"finance-tracker-backup-{today}.db"

            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _handle_post_restore(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            data = self.rfile.read(length)

            # Validate SQLite magic bytes
            if not data.startswith(b"SQLite format 3\x00"):
                body = json.dumps({"error": "Not a valid SQLite database file."}).encode("utf-8")
                self._respond(400, "application/json; charset=utf-8", body)
                return

            # Write to a temp file and verify it opens cleanly before touching the live DB
            tmp_path = DB_PATH + ".restore_tmp"
            with open(tmp_path, "wb") as f:
                f.write(data)

            try:
                test_con = sqlite3.connect(tmp_path)
                test_con.execute("SELECT count(*) FROM sqlite_master").fetchone()
                test_con.close()
            except Exception as e:
                os.remove(tmp_path)
                body = json.dumps({"error": f"Database validation failed: {e}"}).encode("utf-8")
                self._respond(400, "application/json; charset=utf-8", body)
                return

            # Atomically replace the live DB
            os.replace(tmp_path, DB_PATH)

            # Remove stale WAL/SHM files that belong to the old database
            for suffix in ["-wal", "-shm"]:
                stale = DB_PATH + suffix
                if os.path.exists(stale):
                    os.remove(stale)

            # Apply any schema migrations to the restored database
            init_db()

            self._respond(200, "application/json; charset=utf-8", b'{"ok":true}')
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode("utf-8")
            self._respond(500, "application/json; charset=utf-8", body)

    def _serve_static(self, path):
        if path == "/":
            path = "/index.html"
        local = os.path.normpath(os.path.join(os.getcwd(), path.lstrip("/")))
        # Prevent path traversal
        if not local.startswith(os.getcwd()):
            self._respond(403, "text/plain", b"Forbidden")
            return
        if not os.path.isfile(local):
            self._respond(404, "text/plain", b"Not Found")
            return
        ext = os.path.splitext(local)[1].lower()
        mime = MIME_TYPES.get(ext, "application/octet-stream")
        with open(local, "rb") as f:
            body = f.read()
        self._respond(200, mime, body)

    def _respond(self, code, content_type, body: bytes):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass  # suppress per-request stdout noise


# ── Entry Point ────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    port = int(_get_arg("--port", 3000))
    init_db()
    server = ThreadingHTTPServer(("", port), FinanceHandler)
    print(f"Finance Tracker running at http://localhost:{port}")
    print(f"Database: {os.path.abspath(DB_PATH)}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.server_close()

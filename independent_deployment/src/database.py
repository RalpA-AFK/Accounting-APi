import sqlite3
from contextlib import contextmanager
from config import DB_PATH


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


@contextmanager
def get_db():
    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db():
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_name TEXT NOT NULL UNIQUE,
                plaid_access_token TEXT NOT NULL,
                sync_cursor TEXT,
                live_balance REAL DEFAULT 0.0,
                status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'EXPIRED')),
                last_synced TEXT
            );

            CREATE TABLE IF NOT EXISTS transactions (
                id TEXT PRIMARY KEY,
                account_name TEXT NOT NULL,
                date TEXT NOT NULL,
                merchant_name TEXT NOT NULL,
                amount REAL NOT NULL,
                transaction_type TEXT NOT NULL,
                is_manual_override INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS merchant_rules (
                cleaned_merchant TEXT PRIMARY KEY,
                assigned_category TEXT NOT NULL,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS expected_expenses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                item_name TEXT NOT NULL,
                category TEXT NOT NULL,
                frequency TEXT NOT NULL CHECK (frequency IN ('WEEKLY', 'MONTHLY', 'YEARLY')),
                expected_amount REAL NOT NULL,
                is_fixed INTEGER NOT NULL DEFAULT 1,
                price_ceiling REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS budget_snapshots (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                pay_cycle_interval TEXT NOT NULL DEFAULT 'Weekly',
                active_cycle_income REAL NOT NULL DEFAULT 0.0,
                is_off_cycle INTEGER NOT NULL DEFAULT 0,
                fixed_bills_alloc REAL NOT NULL DEFAULT 0.0,
                var_baseline_alloc REAL NOT NULL DEFAULT 0.0,
                var_ceiling_alloc REAL NOT NULL DEFAULT 0.0,
                savings_target_10 REAL NOT NULL DEFAULT 0.0,
                savings_target_20 REAL NOT NULL DEFAULT 0.0,
                free_to_spend_lower REAL NOT NULL DEFAULT 0.0,
                free_to_spend_upper REAL NOT NULL DEFAULT 0.0,
                hard_limiter_floor REAL NOT NULL DEFAULT 0.0,
                system_status TEXT NOT NULL DEFAULT 'NORMAL_CYCLE',
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            );

            INSERT OR IGNORE INTO budget_snapshots (id) VALUES (1);
            """
        )
import os
from contextlib import asynccontextmanager
from apscheduler.schedulers.background import BackgroundScheduler
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
import requests

from budget_engine import recalculate_budget
from config import ALLOWED_CATEGORIES, PLAID_CLIENT_ID, PLAID_SECRET, PLAID_URL, SYNC_CRON_HOUR, SYNC_CRON_MINUTE
from database import get_db, init_db
from sync_service import sync_all_accounts

scheduler = BackgroundScheduler()


def scheduled_pipeline():
    print("[Scheduler] Running automated Plaid sync & budget recalculation...")
    sync_all_accounts()
    recalculate_budget()


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    recalculate_budget()
    scheduler.add_job(scheduled_pipeline, "cron", hour=SYNC_CRON_HOUR, minute=SYNC_CRON_MINUTE)
    scheduler.start()
    yield
    scheduler.shutdown()


app = FastAPI(title="LedgerOS Self-Hosted API", lifespan=lifespan)

static_dir = os.path.join(os.path.dirname(__file__), "static")
app.mount("/static", StaticFiles(directory=static_dir), name="static")


# ==========================================
# PYDANTIC SCHEMAS
# ==========================================
class ExpenseCreate(BaseModel):
    item_name: str
    category: str
    frequency: str
    expected_amount: float
    is_fixed: bool
    price_ceiling: float


class CategoryOverride(BaseModel):
    transaction_type: str


class TokenExchangeRequest(BaseModel):
    public_token: str
    bank_name: str


# ==========================================
# FRONTEND ENTRYPOINT
# ==========================================
@app.get("/")
def serve_frontend():
    return FileResponse(os.path.join(static_dir, "index.html"))


# ==========================================
# BUDGET & LEDGER ENDPOINTS
# ==========================================
@app.get("/api/budget")
def get_budget():
    data = recalculate_budget()
    with get_db() as conn:
        accounts = conn.execute("SELECT account_name, status, last_synced FROM accounts").fetchall()
    data["linked_accounts"] = [dict(a) for a in accounts]
    return data


@app.get("/api/transactions")
def get_transactions():
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM transactions ORDER BY date DESC, created_at DESC LIMIT 250"
        ).fetchall()
    return [dict(r) for r in rows]


@app.patch("/api/transactions/{tx_id}/category")
def override_category(tx_id: str, payload: CategoryOverride):
    if payload.transaction_type not in ALLOWED_CATEGORIES:
        raise HTTPException(status_code=400, detail="Invalid category")

    with get_db() as conn:
        tx = conn.execute("SELECT merchant_name FROM transactions WHERE id = ?", (tx_id,)).fetchone()
        if not tx:
            raise HTTPException(status_code=404, detail="Transaction not found")

        conn.execute(
            """
            UPDATE transactions
            SET transaction_type = ?, is_manual_override = 1
            WHERE id = ?
            """,
            (payload.transaction_type, tx_id),
        )
        # Update merchant rule cache so future syncs learn this override
        conn.execute(
            """
            INSERT INTO merchant_rules (cleaned_merchant, assigned_category, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(cleaned_merchant) DO UPDATE SET
                assigned_category = excluded.assigned_category,
                updated_at = CURRENT_TIMESTAMP
            """,
            (tx["merchant_name"].upper(), payload.transaction_type),
        )

    recalculate_budget()
    return {"status": "updated"}


# ==========================================
# EXPECTED EXPENSES CRUD
# ==========================================
@app.get("/api/expenses")
def get_expenses():
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM expected_expenses ORDER BY id ASC").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/expenses")
def create_expense(payload: ExpenseCreate):
    freq = payload.frequency.upper()
    if freq not in ("WEEKLY", "MONTHLY", "YEARLY"):
        raise HTTPException(status_code=400, detail="Frequency must be WEEKLY, MONTHLY, or YEARLY")

    ceiling = payload.expected_amount if payload.is_fixed else max(payload.expected_amount, payload.price_ceiling)

    with get_db() as conn:
        cur = conn.execute(
            """
            INSERT INTO expected_expenses (item_name, category, frequency, expected_amount, is_fixed, price_ceiling)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (payload.item_name, payload.category, freq, payload.expected_amount, 1 if payload.is_fixed else 0, ceiling),
        )
        new_id = cur.lastrowid

    recalculate_budget()
    return {"id": new_id, "status": "created"}


@app.delete("/api/expenses/{expense_id}")
def delete_expense(expense_id: int):
    with get_db() as conn:
        conn.execute("DELETE FROM expected_expenses WHERE id = ?", (expense_id,))
    recalculate_budget()
    return {"status": "deleted"}


# ==========================================
# PLAID LINK & MANUAL SYNC
# ==========================================
@app.post("/api/sync")
def manual_sync():
    sync_res = sync_all_accounts()
    budget_res = recalculate_budget()
    return {"sync": sync_res, "budget": budget_res}


@app.get("/api/plaid/link-token")
def create_link_token():
    payload = {
        "client_id": PLAID_CLIENT_ID,
        "secret": PLAID_SECRET,
        "client_name": "LedgerOS Self-Hosted",
        "user": {"client_user_id": "self-hosted-owner"},
        "products": ["transactions"],
        "country_codes": ["US"],
        "language": "en",
    }
    resp = requests.post(f"{PLAID_URL}/link/token/create", json=payload, timeout=15)
    if resp.status_code != 200:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)
    return resp.json()


@app.post("/api/plaid/exchange-token")
def exchange_public_token(payload: TokenExchangeRequest):
    req_body = {
        "client_id": PLAID_CLIENT_ID,
        "secret": PLAID_SECRET,
        "public_token": payload.public_token,
    }
    resp = requests.post(f"{PLAID_URL}/item/public_token/exchange", json=req_body, timeout=15)
    if resp.status_code != 200:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)

    access_token = resp.json().get("access_token")
    if not access_token:
        raise HTTPException(status_code=400, detail="No access_token returned by Plaid")

    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO accounts (account_name, plaid_access_token, status)
            VALUES (?, ?, 'ACTIVE')
            ON CONFLICT(account_name) DO UPDATE SET
                plaid_access_token = excluded.plaid_access_token,
                status = 'ACTIVE'
            """,
            (payload.bank_name, access_token),
        )

    sync_all_accounts()
    recalculate_budget()
    return {"status": "linked", "bank_name": payload.bank_name}
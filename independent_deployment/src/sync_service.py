from datetime import datetime, timezone
import requests
from classifier import classify_transaction, clean_merchant_name
from config import PLAID_CLIENT_ID, PLAID_SECRET, PLAID_URL
from database import get_db


def sync_all_accounts() -> dict:
    """
    Pulls posted transactions via Plaid /transactions/sync for all ACTIVE accounts.
    Pauses accounts that return ITEM_LOGIN_REQUIRED and updates status to EXPIRED.
    """
    with get_db() as conn:
        accounts = conn.execute("SELECT * FROM accounts").fetchall()

    if not accounts:
        return {"status": "no_accounts", "added": 0}

    linked_bank_names = [acc["account_name"] for acc in accounts]
    total_added = 0

    for acc in accounts:
        if acc["status"] == "EXPIRED":
            print(f"[Sync] Skipping {acc['account_name']} (token EXPIRED).")
            continue

        cursor = acc["sync_cursor"]
        has_more = True
        all_added = []
        removed_ids = []
        latest_balance = acc["live_balance"]

        while has_more:
            payload = {
                "client_id": PLAID_CLIENT_ID,
                "secret": PLAID_SECRET,
                "access_token": acc["plaid_access_token"],
                "count": 100,
            }
            if cursor:
                payload["cursor"] = cursor

            try:
                resp = requests.post(f"{PLAID_URL}/transactions/sync", json=payload, timeout=20)
                data = resp.json()

                if resp.status_code != 200:
                    error_code = data.get("error_code", "")
                    print(f"[Sync] Plaid error for {acc['account_name']}: {error_code}")
                    if error_code == "ITEM_LOGIN_REQUIRED":
                        with get_db() as conn:
                            conn.execute(
                                "UPDATE accounts SET status = 'EXPIRED' WHERE id = ?",
                                (acc["id"],),
                            )
                    has_more = False
                    break

                # Extract free balance included in sync payload
                if data.get("accounts"):
                    bal_obj = data["accounts"][0].get("balances", {})
                    avail = bal_obj.get("available")
                    curr = bal_obj.get("current")
                    if avail is not None:
                        latest_balance = float(avail)
                    elif curr is not None:
                        latest_balance = float(curr)

                all_added.extend(data.get("added", []))
                all_added.extend(data.get("modified", []))
                removed_ids.extend([r["transaction_id"] for r in data.get("removed", [])])

                cursor = data.get("next_cursor")
                has_more = bool(data.get("has_more", False))

            except Exception as exc:
                print(f"[Sync] Network error for {acc['account_name']}: {exc}")
                has_more = False

        # Sort chronologically Oldest -> Newest (ported from main.js)
        all_added.sort(key=lambda x: x.get("date", ""))

        with get_db() as conn:
            # Remove any deleted/replaced pending IDs
            for rem_id in removed_ids:
                conn.execute("DELETE FROM transactions WHERE id = ?", (rem_id,))

            for tx in all_added:
                # Skip pending transactions until they settle
                if tx.get("pending", False):
                    continue

                tx_id = tx["transaction_id"]
                existing = conn.execute(
                    "SELECT is_manual_override FROM transactions WHERE id = ?", (tx_id,)
                ).fetchone()

                # Never overwrite a category the user manually fixed on the UI
                if existing and existing["is_manual_override"] == 1:
                    conn.execute(
                        """
                        UPDATE transactions
                        SET date = ?, merchant_name = ?, amount = ?
                        WHERE id = ?
                        """,
                        (tx["date"], clean_merchant_name(tx.get("name", "")), float(tx["amount"]), tx_id),
                    )
                    continue

                cleaned_name = clean_merchant_name(tx.get("name", ""))
                raw_amount = float(tx["amount"])
                category = classify_transaction(cleaned_name, raw_amount, linked_bank_names)

                conn.execute(
                    """
                    INSERT INTO transactions (id, account_name, date, merchant_name, amount, transaction_type)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        date = excluded.date,
                        merchant_name = excluded.merchant_name,
                        amount = excluded.amount,
                        transaction_type = excluded.transaction_type
                    """,
                    (tx_id, acc["account_name"], tx["date"], cleaned_name, raw_amount, category),
                )
                total_added += 1

            # Update account cursor, balance, and sync timestamp
            now_iso = datetime.now(timezone.utc).isoformat()
            conn.execute(
                """
                UPDATE accounts
                SET sync_cursor = ?, live_balance = ?, last_synced = ?
                WHERE id = ?
                """,
                (cursor, latest_balance, now_iso, acc["id"]),
            )

    return {"status": "ok", "added": total_added}
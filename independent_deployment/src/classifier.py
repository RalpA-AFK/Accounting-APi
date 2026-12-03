import json
import re
import requests
from config import ALLOWED_CATEGORIES, OLLAMA_BASE_URL, OLLAMA_MODEL
from database import get_db


def clean_merchant_name(raw_name: str) -> str:
    """Ported from main.js cleanMerchantName(): strips special chars and collapses spaces."""
    if not raw_name:
        return "Uncategorized Merchant"
    cleaned = re.sub(r"[^a-zA-Z0-9\s]", "", raw_name)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or "Uncategorized Merchant"


def is_internal_transfer(cleaned_merchant: str, linked_bank_names: list[str]) -> bool:
    """Tier 1 Guard: Catches bank-to-bank transfers before LLM sees them."""
    upper = cleaned_merchant.upper()
    transfer_keywords = ["ONLINE TRANSFER", "ACH TRANSFER", "INTERNAL TRANSFER", "XFER"]
    if any(kw in upper for kw in transfer_keywords):
        return True
    for bank in linked_bank_names:
        base_bank = bank.upper().replace(" BANK", "").strip()
        if base_bank and base_bank in upper and ("TRANSFER" in upper or "PAYMENT" in upper):
            return True
    return False


def classify_transaction(raw_merchant: str, amount: float, linked_bank_names: list[str]) -> str:
    """
    3-Tier Classification Pipeline:
    1. Internal Transfer Guard
    2. SQLite Merchant Rule Cache
    3. Local Ollama LLM (OpenAI-compatible endpoint)
    """
    cleaned = clean_merchant_name(raw_merchant)

    # Tier 1: Internal Transfer Guard
    if is_internal_transfer(cleaned, linked_bank_names):
        return "Transfer:Internal"

    # Tier 2: Rule Cache Lookup
    with get_db() as conn:
        row = conn.execute(
            "SELECT assigned_category FROM merchant_rules WHERE cleaned_merchant = ?",
            (cleaned.upper(),),
        ).fetchone()
        if row and row["assigned_category"] in ALLOWED_CATEGORIES:
            return row["assigned_category"]

    # Tier 3: Local Ollama Inference
    chosen_category = _query_ollama(cleaned, amount)

    # Save learned mapping to cache (unless uncategorized)
    if chosen_category != "Expense:Uncategorized_Pending":
        with get_db() as conn:
            conn.execute(
                """
                INSERT INTO merchant_rules (cleaned_merchant, assigned_category, updated_at)
                VALUES (?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(cleaned_merchant) DO UPDATE SET
                    assigned_category = excluded.assigned_category,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (cleaned.upper(), chosen_category),
            )

    return chosen_category


def _query_ollama(merchant: str, amount: float) -> str:
    url = f"{OLLAMA_BASE_URL}/v1/chat/completions"
    system_prompt = (
        "You are a strict financial ledger matching engine. Categorize this bank transaction "
        f"into ONE exact string chosen from this array: {json.dumps(ALLOWED_CATEGORIES)}.\n"
        "Rules:\n"
        "1. In Plaid convention, a NEGATIVE amount is an inflow/deposit. Match paychecks to "
        "'Revenue:Five_Guys_Paycheck' or other deposits to 'Revenue:Uncategorized'.\n"
        "2. A POSITIVE amount is an outflow/expense.\n"
        "3. The user is a Computer Science student; vendors like GitHub, AWS, SparkFun, and Adafruit "
        "map to 'Expense:Monthly_Subscriptions'.\n"
        '4. Respond ONLY with valid JSON: {"reasoning": "short reason", "category": "Exact Category String"}.'
    )
    user_prompt = f'Merchant: "{merchant}", Amount: ${amount}'

    payload = {
        "model": OLLAMA_MODEL,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0.0,
    }

    try:
        resp = requests.post(url, json=payload, timeout=30)
        resp.raise_for_status()
        content = resp.json()["choices"][0]["message"]["content"]
        parsed = json.loads(content)
        category = parsed.get("category", "")
        if category in ALLOWED_CATEGORIES:
            return category
    except Exception as exc:
        print(f"[Classifier] Ollama fallback triggered for '{merchant}': {exc}")

    return "Revenue:Uncategorized" if amount < 0 else "Expense:Uncategorized_Pending"
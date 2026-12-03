import os
from dotenv import load_dotenv

load_dotenv()

PLAID_CLIENT_ID = os.getenv("PLAID_CLIENT_ID", "")
PLAID_SECRET = os.getenv("PLAID_SECRET", "")
PLAID_ENV = os.getenv("PLAID_ENV", "sandbox").lower()

PLAID_BASE_URLS = {
    "sandbox": "https://sandbox.plaid.com",
    "development": "https://development.plaid.com",
    "production": "https://production.plaid.com",
}
PLAID_URL = PLAID_BASE_URLS.get(PLAID_ENV, "https://sandbox.plaid.com")

OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://host.docker.internal:11434")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "llama3.2:3b")

SYNC_CRON_HOUR = int(os.getenv("SYNC_CRON_HOUR", "4"))
SYNC_CRON_MINUTE = int(os.getenv("SYNC_CRON_MINUTE", "0"))

DB_PATH = os.getenv("DB_PATH", "/app/data/ledger.db")
if not os.path.exists(os.path.dirname(DB_PATH)):
    # Fallback for local non-Docker runs
    local_data_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "data"))
    os.makedirs(local_data_dir, exist_ok=True)
    DB_PATH = os.path.join(local_data_dir, "ledger.db")

ALLOWED_CATEGORIES = [
    "Revenue:Five_Guys_Paycheck",
    "Revenue:Uncategorized",
    "Expense:Food",
    "Expense:Gas",
    "Expense:Tickets",
    "Expense:Monthly_Subscriptions",
    "Expense:Car_Maintenance",
    "Expense:Transportation",
    "Expense:Uncategorized_Pending",
    "Transfer:Internal",
]
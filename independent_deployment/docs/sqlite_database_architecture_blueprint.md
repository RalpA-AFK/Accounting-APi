# Personal Ledger & Predictive Budget Engine — SQLite Database Blueprint

## 1. Architecture Overview & Design Principles
This schema replaces the legacy Google Sheets multi-tab structure (`Transactions`, `General Journal`, `Expected Expense`, `Calculated Budget`, and `PropertiesService`) with a single, self-contained **SQLite** database (`ledger.db`) running in **WAL (Write-Ahead Logging)** mode (`PRAGMA journal_mode=WAL;`) to prevent read/write lock contention between background sync jobs and the web dashboard.

### Core Upgrades & Safeguards Built Into This Schema
1. **Single-Table Flat Ledger (No Double-Entry Overhead):** Eliminates redundant `Asset:Bank_Checking` offset rows. Each posted bank transaction is stored once with an explicit `transaction_type` classification.
2. **Posted-Only Ingestion (`pending == False`):** Pending holds are filtered out prior to insertion to prevent duplicate pending/posted rows and tip/tax amount drift.
3. **Internal Transfer & Refund Isolation:** Explicit `Transfer:Internal` and `Transfer:Refund` categories prevent bank-to-bank transfers (e.g., Chase $\leftrightarrow$ USAA) and merchant refunds from polluting pay-cycle detection or inflating income math.
4. **Local LLM Merchant Cache (`merchant_rules`):** Caches confirmed merchant-to-category mappings so repeat vendors resolve in $<1\text{ms}$ without waking up Ollama, while supporting 1-click manual overrides from the frontend UI.
5. **Token Health & Sync Suspension (`accounts`):** Tracks per-bank OAuth token validity (`ACTIVE` vs. `NEEDS_REAUTH`) so an expired token pauses syncs for that institution and freezes the last valid budget snapshot rather than triggering false `DEFICIT_RISK_OFF_CYCLE` alarms.

---

## 2. Entity-Relationship (ER) Diagram

```text
+-----------------------+       1:N       +---------------------------+
|       accounts        |---------------->|       transactions        |
+-----------------------+                 +---------------------------+
| PK id                 |                 | PK id (Plaid tx_id)       |
|    institution_name   |                 | FK account_id             |
|    access_token       |                 |    date                   |
|    sync_cursor        |                 |    merchant_clean         |
|    live_balance       |                 |    amount                 |
|    token_status       |                 |    transaction_type       |
|    last_synced_at     |                 |    classification_source  |
+-----------------------+                 |    created_at             |
                                          +---------------------------+

+-----------------------+                 +---------------------------+
|    merchant_rules     |                 |     expected_expenses     |
+-----------------------+                 +---------------------------+
| PK id                 |                 | PK id                     |
| UQ merchant_pattern   |                 |    item_name              |
|    transaction_type   |                 |    category               |
|    is_user_override   |                 |    frequency              |
|    updated_at         |                 |    expected_amount        |
+-----------------------+                 |    is_fixed               |
                                          |    worst_case_ceiling     |
                                          +---------------------------+

+---------------------------+
|     budget_snapshots      |
+---------------------------+
| PK id                     |
|    calculated_at          |
|    pay_cycle_interval     |
|    active_cycle_income    |
|    is_off_cycle           |
|    fixed_bills_alloc      |
|    variable_baseline      |
|    variable_worst_case    |
|    savings_min_10         |
|    savings_max_20         |
|    free_to_spend_lower    |
|    free_to_spend_upper    |
|    hard_limiter_floor     |
|    system_status_flag     |
+---------------------------+
```

---

## 3. Table Specifications & DDL

### Table 1: `accounts`
*Replaces `PropertiesService` keys (`CHASE_ACCESS_TOKEN`, `CURSOR_CHASE`, `CHASE_LIVE_BALANCE`, etc.) and manages sync suspension states.*

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | Internal slug (e.g., `'chase_checking'`, `'usaa_checking'`). |
| `institution_name` | `TEXT` | `NOT NULL` | Display name (e.g., `'Chase Bank'`, `'USAA Bank'`). |
| `access_token` | `TEXT` | `NOT NULL` | Permanent Plaid OAuth `access_token`. |
| `sync_cursor` | `TEXT` | `NULLABLE` | Latest `next_cursor` from `/transactions/sync`. `NULL` on initial pull. |
| `live_balance` | `REAL` | `NOT NULL DEFAULT 0.0` | Latest available balance used as the Hard-Limiter safety buffer. |
| `token_status` | `TEXT` | `NOT NULL DEFAULT 'ACTIVE'` | `'ACTIVE'` or `'NEEDS_REAUTH'`. If `'NEEDS_REAUTH'`, sync and budget recalculation pause until re-linked via `index.html`. |
| `last_synced_at` | `TEXT` | `NULLABLE` | ISO-8601 UTC timestamp of the last successful sync. |

```sql
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    institution_name TEXT NOT NULL,
    access_token TEXT NOT NULL,
    sync_cursor TEXT,
    live_balance REAL NOT NULL DEFAULT 0.00,
    token_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (token_status IN ('ACTIVE', 'NEEDS_REAUTH')),
    last_synced_at TEXT
);
```

---

### Table 2: `transactions`
*Replaces both the raw `Transactions` sheet and the `General Journal` sheet with a single flat ledger.*

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | Plaid's unique `transaction_id` (prevents duplicate inserts). |
| `account_id` | `TEXT` | `NOT NULL, FOREIGN KEY` | References `accounts(id)`. |
| `date` | `TEXT` | `NOT NULL` | Posted transaction date (`YYYY-MM-DD`) for chronological pay-cycle sorting. |
| `merchant_clean` | `TEXT` | `NOT NULL` | Sanitized merchant string output by `cleanMerchantName()`. |
| `amount` | `REAL` | `NOT NULL` | Plaid convention: **Positive (`> 0`) = Outflow/Expense**, **Negative (`< 0`) = Inflow/Revenue**. |
| `transaction_type` | `TEXT` | `NOT NULL` | Validated Chart of Accounts enum (e.g., `Expense:Food`, `Revenue:Five_Guys_Paycheck`, `Transfer:Internal`). |
| `classification_source` | `TEXT` | `NOT NULL DEFAULT 'LLM'` | Tracks how it was tagged: `'RULE_CACHE'`, `'LLM'`, `'TRANSFER_GUARD'`, or `'MANUAL_OVERRIDE'`. |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 timestamp when ingested into SQLite. |

```sql
CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    date TEXT NOT NULL,
    merchant_clean TEXT NOT NULL,
    amount REAL NOT NULL,
    transaction_type TEXT NOT NULL,
    classification_source TEXT NOT NULL DEFAULT 'LLM' CHECK (
        classification_source IN ('RULE_CACHE', 'LLM', 'TRANSFER_GUARD', 'MANUAL_OVERRIDE')
    ),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(transaction_type);
```

---

### Table 3: `merchant_rules`
*Local classification cache that accelerates syncs and persists user corrections made on the frontend.*

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | Auto-incrementing rule ID. |
| `merchant_pattern` | `TEXT` | `NOT NULL UNIQUE` | Normalized uppercase merchant key (e.g., `'FIVE GUYS'`, `'SHELL OIL'`). |
| `transaction_type` | `TEXT` | `NOT NULL` | Mapped Chart of Accounts category. |
| `is_user_override` | `INTEGER` | `NOT NULL DEFAULT 0` | `1` if manually corrected by you in the web UI (locks rule from LLM overwrite), `0` if learned automatically. |
| `updated_at` | `TEXT` | `NOT NULL` | ISO-8601 timestamp of last update. |

```sql
CREATE TABLE IF NOT EXISTS merchant_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    merchant_pattern TEXT NOT NULL UNIQUE,
    transaction_type TEXT NOT NULL,
    is_user_override INTEGER NOT NULL DEFAULT 0 CHECK (is_user_override IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

---

### Table 4: `expected_expenses`
*Replaces the 6-column `Expected Expense` sheet tab and feeds the frontend expense manager.*

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | Unique row identifier for frontend CRUD operations. |
| `item_name` | `TEXT` | `NOT NULL` | Label of the obligation (e.g., `'Rent'`, `'Sunoco Gas'`, `'Spotify'`). |
| `category` | `TEXT` | `NOT NULL` | Chart of Accounts expense tag (e.g., `'Expense:Gas'`). |
| `frequency` | `TEXT` | `NOT NULL` | Amortization interval: `'WEEKLY'`, `'BIWEEKLY'`, or `'MONTHLY'`. |
| `expected_amount` | `REAL` | `NOT NULL` | Baseline expected dollar cost per occurrence. |
| `is_fixed` | `INTEGER` | `NOT NULL DEFAULT 1` | `1` = Fixed Bill (non-negotiable), `0` = Variable Expense. |
| `worst_case_ceiling` | `REAL` | `NULLABLE` | Maximum spend cap used for Hard-Limiter math when `is_fixed = 0`. |

```sql
CREATE TABLE IF NOT EXISTS expected_expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_name TEXT NOT NULL,
    category TEXT NOT NULL,
    frequency TEXT NOT NULL CHECK (frequency IN ('WEEKLY', 'BIWEEKLY', 'MONTHLY')),
    expected_amount REAL NOT NULL CHECK (expected_amount >= 0),
    is_fixed INTEGER NOT NULL DEFAULT 1 CHECK (is_fixed IN (0, 1)),
    worst_case_ceiling REAL CHECK (worst_case_ceiling IS NULL OR worst_case_ceiling >= expected_amount)
);
```

---

### Table 5: `budget_snapshots`
*Replaces the 17-row `Calculated Budget` sheet tab. Stores the latest calculated cycle state and serves as the frozen fallback if a bank token expires.*

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | Snapshot ID (latest row = current dashboard state). |
| `calculated_at` | `TEXT` | `NOT NULL` | Timestamp of calculation run. |
| `pay_cycle_interval` | `TEXT` | `NOT NULL` | `'Weekly'` or `'Bi-Weekly'`. |
| `active_cycle_income` | `REAL` | `NOT NULL` | Net `Revenue:*` inflows detected within the active cycle window. |
| `is_off_cycle` | `INTEGER` | `NOT NULL` | `1` if drawing from bank balance buffer (`active_cycle_income == 0`), `0` otherwise. |
| `fixed_bills_alloc` | `REAL` | `NOT NULL` | Interval-scaled sum of fixed obligations. |
| `variable_baseline` | `REAL` | `NOT NULL` | Interval-scaled sum of baseline variable estimates. |
| `variable_worst_case` | `REAL` | `NOT NULL` | Interval-scaled sum of variable worst-case ceilings. |
| `savings_min_10` | `REAL` | `NOT NULL` | `active_cycle_income * 0.10`. |
| `savings_max_20` | `REAL` | `NOT NULL` | `active_cycle_income * 0.20`. |
| `free_to_spend_lower` | `REAL` | `NOT NULL` | Conservative discretionary limit (`20%` savings tier). |
| `free_to_spend_upper` | `REAL` | `NOT NULL` | Upper discretionary limit (`10%` savings tier). |
| `hard_limiter_floor` | `REAL` | `NOT NULL` | `active_cycle_income - (fixed_bills_alloc + variable_worst_case)`. |
| `system_status_flag` | `TEXT` | `NOT NULL` | `'NORMAL_CYCLE'`, `'OFF_CYCLE_GAP'`, `'DEFICIT_RISK_OFF_CYCLE'`, `'WORST_CASE_CEILING_EXCEEDED'`, or `'SYNC_PAUSED_TOKEN_EXPIRED'`. |

```sql
CREATE TABLE IF NOT EXISTS budget_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    calculated_at TEXT NOT NULL DEFAULT (datetime('now')),
    pay_cycle_interval TEXT NOT NULL,
    active_cycle_income REAL NOT NULL,
    is_off_cycle INTEGER NOT NULL CHECK (is_off_cycle IN (0, 1)),
    fixed_bills_alloc REAL NOT NULL,
    variable_baseline REAL NOT NULL,
    variable_worst_case REAL NOT NULL,
    savings_min_10 REAL NOT NULL,
    savings_max_20 REAL NOT NULL,
    free_to_spend_lower REAL NOT NULL,
    free_to_spend_upper REAL NOT NULL,
    hard_limiter_floor REAL NOT NULL,
    system_status_flag TEXT NOT NULL
);
```

---

## 4. Updated Chart of Accounts (`ALLOWED_CATEGORIES`)
To support single-table classification without double-entry rows, the authorized category enum is updated as follows:
* **Revenue (Inflows):**
  * `Revenue:Five_Guys_Paycheck`
  * `Revenue:Uncategorized`
* **Expenses (Outflows):**
  * `Expense:Food`
  * `Expense:Gas`
  * `Expense:Tickets`
  * `Expense:Monthly_Subscriptions`
  * `Expense:Car_Maintenance`
  * `Expense:Transportation`
  * `Expense:Education_Tech` *(for CS vendors like GitHub, AWS, SparkFun, Adafruit)*
  * `Expense:Uncategorized_Pending`
* **Excluded Transfers & Offsets (Ignored by Income & Spend Math):**
  * `Transfer:Internal` *(Chase $\leftrightarrow$ USAA transfers)*
  * `Transfer:Refund` *(Merchant returns/chargebacks)*

---

## 5. End-to-End Ingestion & Calculation Flow

1. **Token Gate Check:** Query `accounts`. If any account has `token_status = 'NEEDS_REAUTH'`, skip syncing that bank, do **not** run a new pay-cycle calculation (preserving the last healthy row in `budget_snapshots`), and surface a re-link alert to the web frontend.
2. **Plaid Sync & Pending Filter:** Fetch `/transactions/sync` using `sync_cursor`. Discard any item where `tx.pending == True`. Process `data.removed` IDs (`DELETE FROM transactions WHERE id = ?`) and upsert `data.added` / `data.modified`.
3. **3-Tier Classification Pipeline:**
   * **Tier 1 (Internal Transfer Guard):** Rule check for bank-to-bank transfer keywords (`CHASE`, `USAA`, `ONLINE TRANSFER`, `ZELLE TO SELF`) $\rightarrow$ tag as `Transfer:Internal`.
   * **Tier 2 (Merchant Cache Lookup):** Check `merchant_rules` for an exact `merchant_pattern` match $\rightarrow$ instant tag (`RULE_CACHE`).
   * **Tier 3 (Local Ollama LLM):** Send unseen merchants to local Ollama (`llama3.2:3b` / `qwen2.5:3b`) with strict JSON schema validation $\rightarrow$ save result to both `transactions` and `merchant_rules`.
4. **Predictive Budget Snapshot:** Query `transactions` where `transaction_type LIKE 'Revenue:%'` to determine interval (`Weekly` vs. `Bi-Weekly`) and `active_cycle_income`, amortize `expected_expenses`, validate against `SUM(accounts.live_balance)`, and insert a fresh row into `budget_snapshots`.
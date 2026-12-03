# Personal Ledger & Predictive Budget Engine — Frontend Blueprint

## 1. Architectural Pattern: Server-Driven Static SPA
To keep this open-source project readable, zero-build, and easy to deploy on a headless Docker + Tailscale server, the frontend uses a **Decoupled Static Single-Page Architecture**:

* **Tech Stack:** Semantic HTML5 + Tailwind CSS (via CDN) + Vanilla ES6 JavaScript (`fetch()` API).
* **Zero Build Step:** No Node.js, Webpack, Vite, or React compilation required. FastAPI mounts the `static/` directory and serves `index.html` directly at `http://<tailscale-ip>:8000/`.
* **State & Privacy Rules:**
  * Raw checking balances (`live_balance`) from the `accounts` table are **never** rendered in the DOM.
  * All dynamic strings (merchant names, error messages) are injected via `.textContent` rather than `.innerHTML` to eliminate XSS risks.
  * Tab switching uses instant CSS `.hidden` class toggles without page reloads.

---

## 2. Global Chrome & System Alert Layer

### Top Navigation Bar (`<header>`)
* **Left:** Application Title (`Personal Ledger & Budget Engine`) + active pay cycle badge (`Weekly` / `Bi-Weekly`).
* **Center:** Tab Switcher Buttons:
  * `[ Budget & Ledger ]` (Active default)
  * `[ Expected Expenses ]`
* **Right (Controls & Telemetry):**
  * **Ollama / Sync Status Indicator:** Subtle status pill showing last background sync timestamp (e.g., `Synced: Today 04:00 AM`).
  * **`[ Sync Now ]` Button:** Manual override triggering `POST /api/sync` (disabled with a loading spinner while running).
  * **`[ + Link Bank ]` Button:** Launches Plaid Link modal (`POST /api/plaid/link-token` $\rightarrow$ `POST /api/plaid/exchange`) for initial setup or expired token recovery.

### Conditional System Alert Banner (`#alert-banner`)
* Hidden by default (`class="hidden"`).
* Automatically expands below the header when `budget_snapshots.system_status_flag` or `accounts.token_status` flags an issue:
  * **Amber Warning (`SYNC_PAUSED_TOKEN_EXPIRED`):** *"Action Required: Chase/USAA OAuth token expired. Background sync paused and budget frozen at last healthy snapshot. Click 'Link Bank' to re-authenticate."*
  * **Red Alert (`DEFICIT_RISK_OFF_CYCLE` / `WORST_CASE_CEILING_EXCEEDED`):** *"Liquidity Warning: Current cycle obligations exceed safe buffer bounds."*

---

## 3. Tab 1: Budget Overview & Classified Ledger (`#view-dashboard`)

### Section A: Hero KPI Cards (3-Column Grid)
Populated by `GET /api/dashboard` (reads latest row of `budget_snapshots`):

1. **Card 1 — Safe-to-Spend Range (Primary Highlight):**
   * **Main Metric:** `$[free_to_spend_lower] – $[free_to_spend_upper]`
   * **Subtext:** *"Discretionary allowance after 10%–20% savings & obligations"*
   * **Off-Cycle State:** Displays `$0.00 – $0.00` with a badge noting *"Off-Cycle Week (Drawing from Buffer)"*.
2. **Card 2 — Hard Limiter Floor (Worst-Case Scenario):**
   * **Main Metric:** `$[hard_limiter_floor]`
   * **Subtext:** *"Worst-case floor assuming all variable expenses hit ceiling"*
   * **Visual Cue:** Turns red text if negative (`< $0.00`).
3. **Card 3 — Cycle Income & Savings Reserves:**
   * **Main Metric:** `$[active_cycle_income]` *(Detected Paycheck Inflow)*
   * **Subtext:** *"10% Reserve: `$[savings_min_10]` | 20% Reserve: `$[savings_max_20]`"*

### Section B: Obligations Allocation Bar
A compact 3-stat horizontal strip showing normalized per-cycle deductions:
* **Fixed Bills Allocation:** `$[fixed_bills_alloc]`
* **Variable Baseline Estimate:** `$[variable_baseline]`
* **Variable Worst-Case Ceiling:** `$[variable_worst_case]`

### Section C: Classified Transaction Feed
Populated by `GET /api/transactions`:
* **Filter Toolbar:**
  * Search input (`Filter by merchant...`)
  * Account filter dropdown (`All Accounts`, `Chase Bank`, `USAA Bank`)
  * Category filter dropdown (`All Categories`, `Revenue:*`, `Expense:*`, `Transfer:*`)
* **Ledger Table Columns:**
  1. `Date` (`YYYY-MM-DD`)
  2. `Merchant` (`merchant_clean`)
  3. `Bank` (`Chase Bank` / `USAA Bank`)
  4. `Amount` (Formatted green `+$XXX.XX` for negative Plaid inflows; neutral `$XX.XX` for positive outflows)
  5. `Classification (Interactive Dropdown)`:
     * Renders current `transaction_type` as a colored pill/select menu containing all `ALLOWED_CATEGORIES`.
     * Changing the dropdown fires `PATCH /api/transactions/{id}/category`, updating SQLite and saving a locked `is_user_override = 1` rule in `merchant_rules`.
  6. `Source Tag` (Small muted badge: `AI`, `RULE`, `TRANSFER`, or `MANUAL`).

---

## 4. Tab 2: Expected Expenses Manager (`#view-expenses`)

Populated by `GET /api/expenses`, `POST /api/expenses`, `PUT /api/expenses/{id}`, and `DELETE /api/expenses/{id}`.

### Section A: Add / Edit Expense Form Card
* **Item Name:** Text input (e.g., `"94 Octane Gas"`, `"Spotify"`).
* **Category:** Dropdown synced with `Expense:*` categories.
* **Frequency:** Select dropdown (`Weekly`, `Monthly`, `Yearly`). *(Note: Backend normalizes `Yearly` via `/ 52` or `/ 26` alongside `Monthly` and `Weekly`.)*
* **Expected Amount ($):** Numeric currency input (`step="0.01"`).
* **Expense Type Toggle (`Fixed` vs. `Variable`):**
  * When **Fixed (`is_fixed = 1`)** is selected: The `Worst-Case Ceiling` input is automatically disabled (`disabled = true`) and cleared.
  * When **Variable (`is_fixed = 0`)** is selected: The `Worst-Case Ceiling` input unlocks so you can enter your maximum spend cap.
* **Submit Button:** `[ + Add Obligation ]` (switches to `[ Save Changes ]` when editing an existing row).

### Section B: Organized Obligation Groups
Displays user-inputted expenses separated into three clean collapsible/stacked cards by frequency:
1. **Weekly Obligations** *(Subtotal: `$XX.XX / wk`)*
2. **Monthly Obligations** *(Subtotal: `$XX.XX / mo` $\rightarrow$ `$XX.XX / cycle`)*
3. **Yearly Obligations** *(Subtotal: `$XX.XX / yr` $\rightarrow$ `$XX.XX / cycle`)*

**Table Columns per Group:**
* `Item Name`
* `Category`
* `Expected Cost`
* `Type Badge` (`FIXED` in blue vs. `VARIABLE` in purple)
* `Worst-Case Ceiling` (Displays `$XX.XX` for Variable, or `—` for Fixed)
* `Actions` (`[ Edit ]` button populates the top form; `[ Delete ]` fires `DELETE /api/expenses/{id}`).

---

## 5. REST API Contract (Frontend $\leftrightarrow$ FastAPI)

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/dashboard` | Returns latest `budget_snapshots` row + any `NEEDS_REAUTH` account warnings. |
| `GET` | `/api/transactions` | Returns posted transactions with optional `?account=`, `?category=`, and `?search=` filters. |
| `PATCH` | `/api/transactions/{id}/category` | Updates `transaction_type` to `MANUAL_OVERRIDE` and upserts `merchant_rules`. |
| `GET` | `/api/expenses` | Returns all rows from `expected_expenses` grouped/sorted for Tab 2. |
| `POST` | `/api/expenses` | Inserts a new user-defined expected expense. |
| `PUT` | `/api/expenses/{id}` | Updates an existing expected expense row. |
| `DELETE` | `/api/expenses/{id}` | Deletes an expected expense row. |
| `POST` | `/api/sync` | Manually triggers the Plaid delta sync + Ollama classification + budget calculation pipeline. |
| `POST` | `/api/plaid/link-token` | Generates a Plaid Link token for initial linking or re-authentication. |
| `POST` | `/api/plaid/exchange` | Exchanges Plaid `public_token` for permanent `access_token` and resets `token_status = 'ACTIVE'`. |
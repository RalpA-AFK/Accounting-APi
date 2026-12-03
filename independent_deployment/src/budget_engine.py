from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from database import get_db


def _money(val: Decimal) -> float:
    return float(val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def recalculate_budget() -> dict:
    """
    Ported from main.js runPredictiveBudgetEngine().
    Freezes recalculation if any bank account token is EXPIRED to prevent false deficit alarms.
    """
    with get_db() as conn:
        expired_rows = conn.execute(
            "SELECT account_name FROM accounts WHERE status = 'EXPIRED'"
        ).fetchall()
        expired_banks = [r["account_name"] for r in expired_rows]

        # If any token is expired, freeze last known good snapshot
        if expired_banks:
            snap = conn.execute("SELECT * FROM budget_snapshots WHERE id = 1").fetchone()
            result = dict(snap)
            result["expired_banks"] = expired_banks
            return result

        # 1. Scan transactions for Revenue inflows (Plaid negative amounts -> positive credits)
        rev_rows = conn.execute(
            """
            SELECT date, ABS(amount) AS credit_val
            FROM transactions
            WHERE transaction_type LIKE 'Revenue:%' AND amount < 0
            ORDER BY date ASC
            """
        ).fetchall()

        revenue_events = [
            {
                "date": datetime.strptime(r["date"], "%Y-%m-%d").replace(tzinfo=timezone.utc),
                "amount": Decimal(str(r["credit_val"])),
            }
            for r in rev_rows
        ]

        # 2. Identify Deposit Interval (Weekly vs. Bi-Weekly)
        pay_interval_days = 7
        if len(revenue_events) >= 2:
            last_dep = revenue_events[-1]["date"]
            prev_dep = revenue_events[-2]["date"]
            pay_interval_days = round((last_dep - prev_dep).total_seconds() / 86400)

        is_bi_weekly = 10 <= pay_interval_days <= 16
        interval_label = "Bi-Weekly" if is_bi_weekly else "Weekly"
        monthly_scale = Decimal("12") / Decimal("26" if is_bi_weekly else "52")
        yearly_scale = Decimal("1") / Decimal("26" if is_bi_weekly else "52")

        # Determine income received in active cycle window
        latest_income = Decimal("0.00")
        now = datetime.now(timezone.utc)
        cycle_window_days = 14 if is_bi_weekly else 7

        if revenue_events:
            recent = revenue_events[-1]
            if (now - recent["date"]).days <= cycle_window_days:
                latest_income = recent["amount"]

        is_off_cycle = latest_income == Decimal("0.00")

        # 3. Read Expected Expenses & Amortize per Pay Cycle
        expense_rows = conn.execute("SELECT * FROM expected_expenses").fetchall()
        fixed_bills = Decimal("0.00")
        var_baseline = Decimal("0.00")
        var_worst_case = Decimal("0.00")

        for exp in expense_rows:
            freq = exp["frequency"].upper()
            amt = Decimal(str(exp["expected_amount"]))
            ceil = Decimal(str(exp["price_ceiling"]))
            is_fixed = bool(exp["is_fixed"])

            if freq == "MONTHLY":
                scaled_exp = amt * monthly_scale
                scaled_ceil = ceil * monthly_scale
            elif freq == "YEARLY":
                scaled_exp = amt * yearly_scale
                scaled_ceil = ceil * yearly_scale
            else:  # WEEKLY
                mult = Decimal("2") if is_bi_weekly else Decimal("1")
                scaled_exp = amt * mult
                scaled_ceil = ceil * mult

            if is_fixed:
                fixed_bills += scaled_exp
            else:
                var_baseline += scaled_exp
                var_worst_case += scaled_ceil

        # 4. Savings Targets (10% to 20%)
        savings_10 = latest_income * Decimal("0.10")
        savings_20 = latest_income * Decimal("0.20")

        # 5. Free-to-Spend Bounds & Hard-Limiter Floor
        max_free = (latest_income * Decimal("0.90")) - fixed_bills - var_baseline
        min_free = (latest_income * Decimal("0.80")) - fixed_bills - var_baseline

        hard_max_burn = fixed_bills + var_worst_case
        hard_floor = latest_income - hard_max_burn

        # 6. Hard-Limiter Validation via Live Bank Balances
        bal_row = conn.execute("SELECT COALESCE(SUM(live_balance), 0) AS total FROM accounts").fetchone()
        total_liquid = Decimal(str(bal_row["total"]))

        system_status = "NORMAL_CYCLE"
        if is_off_cycle:
            system_status = "OFF_CYCLE_GAP"
            required_buffer = fixed_bills + var_baseline
            if total_liquid < required_buffer:
                system_status = "DEFICIT_RISK_OFF_CYCLE"
            min_free = Decimal("0.00")
            max_free = Decimal("0.00")
        elif (total_liquid + latest_income) < hard_max_burn:
            system_status = "WORST_CASE_CEILING_EXCEEDED"
            min_free = max(Decimal("0.00"), min_free)
            max_free = max(Decimal("0.00"), max_free)

        final_min_free = max(Decimal("0.00"), min_free)
        final_max_free = max(Decimal("0.00"), max_free)

        # 7. Persist Snapshot
        conn.execute(
            """
            UPDATE budget_snapshots SET
                pay_cycle_interval = ?,
                active_cycle_income = ?,
                is_off_cycle = ?,
                fixed_bills_alloc = ?,
                var_baseline_alloc = ?,
                var_ceiling_alloc = ?,
                savings_target_10 = ?,
                savings_target_20 = ?,
                free_to_spend_lower = ?,
                free_to_spend_upper = ?,
                hard_limiter_floor = ?,
                system_status = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = 1
            """,
            (
                interval_label,
                _money(latest_income),
                1 if is_off_cycle else 0,
                _money(fixed_bills),
                _money(var_baseline),
                _money(var_worst_case),
                _money(savings_10),
                _money(savings_20),
                _money(final_min_free),
                _money(final_max_free),
                _money(hard_floor),
                system_status,
            ),
        )

        snap = conn.execute("SELECT * FROM budget_snapshots WHERE id = 1").fetchone()
        result = dict(snap)
        result["expired_banks"] = []
        return result
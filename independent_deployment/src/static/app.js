const ALLOWED_CATEGORIES = [
    "Revenue:Five_Guys_Paycheck",
    "Revenue:Uncategorized",
    "Expense:Food",
    "Expense:Gas",
    "Expense:Tickets",
    "Expense:Monthly_Subscriptions",
    "Expense:Car_Maintenance",
    "Expense:Transportation",
    "Expense:Uncategorized_Pending",
    "Transfer:Internal"
];

// Application State
let state = {
    budget: null,
    transactions: [],
    expenses: [],
    accounts: []
};

// ==========================================
// INITIALIZATION & DATA FETCHING
// ==========================================
document.addEventListener("DOMContentLoaded", () => {
    populateCategoryDropdowns();
    loadAllData();
});

function populateCategoryDropdowns() {
    const filterSelect = document.getElementById("filter-category");
    const expenseSelect = document.getElementById("exp-category");

    ALLOWED_CATEGORIES.forEach(cat => {
        const opt1 = document.createElement("option");
        opt1.value = cat;
        opt1.textContent = cat;
        filterSelect.appendChild(opt1);

        if (cat.startsWith("Expense:")) {
            const opt2 = document.createElement("option");
            opt2.value = cat;
            opt2.textContent = cat.replace("Expense:", "");
            expenseSelect.appendChild(opt2);
        }
    });
}

function populateBankDropdown() {
    const accountSelect = document.getElementById("filter-account");
    const currentSelection = accountSelect.value;

    const bankSet = new Set([
        ...(state.accounts || []).map(a => a.account_name),
        ...(state.transactions || []).map(t => t.account_name)
    ]);

    accountSelect.innerHTML = `<option value="ALL">All Banks</option>`;
    bankSet.forEach(bankName => {
        if (!bankName) return;
        const opt = document.createElement("option");
        opt.value = bankName;
        opt.textContent = bankName;
        accountSelect.appendChild(opt);
    });

    if ([...bankSet].includes(currentSelection)) {
        accountSelect.value = currentSelection;
    }
}

async function loadAllData() {
    try {
        // Browsers block fetch() when opened directly via file:// protocol
        if (window.location.protocol === "file:") {
            throw new Error("Opened locally via file://");
        }

        const [budgetRes, txRes, expRes] = await Promise.all([
            fetch("/api/budget"),
            fetch("/api/transactions"),
            fetch("/api/expenses")
        ]);

        if (!budgetRes.ok) throw new Error("Backend not reachable yet");

        state.budget = await budgetRes.json();
        state.transactions = await txRes.json();
        state.expenses = await expRes.json();
        state.accounts = state.budget.linked_accounts || [];
    } catch (err) {
        console.warn("Running in standalone preview mode:", err.message);
        loadMockPreviewData();
    }

    populateBankDropdown();
    renderDashboard();
    renderTransactionsTable();
    renderExpenseGroups();
}

// ==========================================
// TAB NAVIGATION & UI CONTROLS
// ==========================================
function switchTab(tabName) {
    const dashTab = document.getElementById("tab-dashboard");
    const expTab = document.getElementById("tab-expenses");
    const navDash = document.getElementById("nav-dashboard");
    const navExp = document.getElementById("nav-expenses");

    if (tabName === "dashboard") {
        dashTab.style.display = "block";
        expTab.style.display = "none";
        dashTab.classList.remove("hidden");
        expTab.classList.add("hidden");
        navDash.className = "px-4 py-1.5 text-sm font-medium rounded-md bg-sky-500/10 text-sky-400 border border-sky-500/20 transition";
        navExp.className = "px-4 py-1.5 text-sm font-medium rounded-md text-slate-400 hover:text-slate-200 transition";
    } else {
        dashTab.style.display = "none";
        expTab.style.display = "block";
        dashTab.classList.add("hidden");
        expTab.classList.remove("hidden");
        navExp.className = "px-4 py-1.5 text-sm font-medium rounded-md bg-sky-500/10 text-sky-400 border border-sky-500/20 transition";
        navDash.className = "px-4 py-1.5 text-sm font-medium rounded-md text-slate-400 hover:text-slate-200 transition";
    }
}

function toggleCeilingInput() {
    const isFixed = document.getElementById("exp-fixed").checked;
    const ceilingInput = document.getElementById("exp-ceiling");
    ceilingInput.disabled = isFixed;
    if (isFixed) {
        ceilingInput.value = "";
        ceilingInput.placeholder = "Same as Expected";
    } else {
        ceilingInput.placeholder = "Max ceiling ($)";
    }
}

// ==========================================
// RENDERING: TAB 1 (DASHBOARD & LEDGER)
// ==========================================
function formatCurrency(val) {
    const num = Number(val) || 0;
    return num.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function renderDashboard() {
    const b = state.budget;
    if (!b) return;

    document.getElementById("kpi-free-lower").textContent = formatCurrency(b.free_to_spend_lower);
    document.getElementById("kpi-free-upper").textContent = formatCurrency(b.free_to_spend_upper);
    document.getElementById("kpi-hard-floor").textContent = formatCurrency(b.hard_limiter_floor);
    document.getElementById("kpi-income").textContent = formatCurrency(b.active_cycle_income);
    document.getElementById("kpi-savings-range").textContent = `${formatCurrency(b.savings_target_10)} – ${formatCurrency(b.savings_target_20)}`;

    document.getElementById("summary-fixed").textContent = formatCurrency(b.fixed_bills_alloc);
    document.getElementById("summary-var-base").textContent = formatCurrency(b.var_baseline_alloc);
    document.getElementById("summary-var-ceil").textContent = formatCurrency(b.var_ceiling_alloc);

    document.getElementById("badge-interval").textContent = `${b.pay_cycle_interval} Cycle`;
    document.getElementById("badge-offcycle").textContent = b.is_off_cycle ? "Off-Cycle Gap" : "On-Cycle";

    const statusBadge = document.getElementById("badge-status");
    statusBadge.textContent = b.system_status;
    if (b.system_status === "NORMAL_CYCLE") {
        statusBadge.className = "text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20";
    } else if (b.system_status === "OFF_CYCLE_GAP") {
        statusBadge.className = "text-xs font-bold px-2.5 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20";
    } else {
        statusBadge.className = "text-xs font-bold px-2.5 py-0.5 rounded-full bg-red-500/10 text-red-400 border border-red-500/20";
    }

    // Handle Token Health Warning Banner
    const alertBanner = document.getElementById("alert-banner");
    const healthDot = document.getElementById("health-dot");
    if (b.expired_banks && b.expired_banks.length > 0) {
        alertBanner.classList.remove("hidden");
        document.getElementById("alert-message").textContent = `Token expired for: ${b.expired_banks.join(", ")}. Background sync paused for affected accounts.`;
        healthDot.className = "h-3 w-3 rounded-full bg-red-500 animate-ping";
    } else {
        alertBanner.classList.add("hidden");
        healthDot.className = "h-3 w-3 rounded-full bg-emerald-500";
    }
}

function renderTransactionsTable() {
    const tbody = document.getElementById("transactions-tbody");
    const searchVal = document.getElementById("filter-search").value.toLowerCase();
    const accountVal = document.getElementById("filter-account").value;
    const categoryVal = document.getElementById("filter-category").value;

    const filtered = state.transactions.filter(tx => {
        const matchesSearch = tx.merchant_name.toLowerCase().includes(searchVal);
        const matchesAcc = accountVal === "ALL" || tx.account_name === accountVal;
        const matchesCat = categoryVal === "ALL" || tx.transaction_type === categoryVal;
        return matchesSearch && matchesAcc && matchesCat;
    });

    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="py-8 text-center text-slate-500 text-sm">No posted transactions match your filters.</td></tr>`;
        return;
    }

    tbody.innerHTML = filtered.map(tx => {
        const isInflow = tx.amount < 0;
        const displayAmt = formatCurrency(Math.abs(tx.amount));
        const amtClass = isInflow ? "text-emerald-400 font-semibold" : "text-slate-200 font-medium";
        const signPrefix = isInflow ? "+" : "-";

        const optionsHtml = ALLOWED_CATEGORIES.map(cat =>
            `<option value="${cat}" ${cat === tx.transaction_type ? "selected" : ""}>${cat}</option>`
        ).join("");

        return `
            <tr class="hover:bg-slate-800/40 transition">
                <td class="py-3 px-4 text-xs text-slate-400 whitespace-nowrap">${tx.date}</td>
                <td class="py-3 px-4 font-medium text-slate-100">${escapeHtml(tx.merchant_name)}</td>
                <td class="py-3 px-4 text-xs text-slate-400">${escapeHtml(tx.account_name)}</td>
                <td class="py-3 px-4">
                    <select onchange="overrideTransactionCategory('${tx.id}', this.value)" class="bg-slate-950 border border-slate-700/80 rounded px-2 py-1 text-xs text-sky-300 focus:outline-none focus:border-sky-500">
                        ${optionsHtml}
                    </select>
                </td>
                <td class="py-3 px-4 text-right whitespace-nowrap ${amtClass}">${signPrefix}${displayAmt}</td>
            </tr>
        `;
    }).join("");
}

// ==========================================
// RENDERING: TAB 2 (EXPECTED EXPENSES)
// ==========================================
function renderExpenseGroups() {
    const container = document.getElementById("expenses-groups-container");
    const groups = [
        { key: "WEEKLY", title: "Weekly Obligations", subtitle: "Charged every 7 days" },
        { key: "MONTHLY", title: "Monthly Obligations", subtitle: "Amortized across your pay cycle" },
        { key: "YEARLY", title: "Yearly Obligations", subtitle: "Annual renewals amortized per cycle" }
    ];

    container.innerHTML = groups.map(group => {
        const items = state.expenses.filter(e => e.frequency === group.key);
        const groupTotal = items.reduce((sum, item) => sum + Number(item.expected_amount), 0);

        const rowsHtml = items.length === 0
            ? `<tr><td colspan="6" class="py-6 text-center text-xs text-slate-500">No ${group.key.toLowerCase()} expenses configured yet.</td></tr>`
            : items.map(item => `
                <tr class="hover:bg-slate-800/40 transition">
                    <td class="py-3 px-4 font-medium text-slate-100">${escapeHtml(item.item_name)}</td>
                    <td class="py-3 px-4 text-xs text-slate-400">${escapeHtml(item.category)}</td>
                    <td class="py-3 px-4">
                        ${item.is_fixed
                            ? `<span class="text-[11px] font-semibold px-2 py-0.5 rounded bg-sky-500/10 text-sky-400 border border-sky-500/20">FIXED</span>`
                            : `<span class="text-[11px] font-semibold px-2 py-0.5 rounded bg-purple-500/10 text-purple-400 border border-purple-500/20">VARIABLE</span>`
                        }
                    </td>
                    <td class="py-3 px-4 text-right font-medium text-slate-200">${formatCurrency(item.expected_amount)}</td>
                    <td class="py-3 px-4 text-right text-slate-400">${item.is_fixed ? "—" : formatCurrency(item.price_ceiling)}</td>
                    <td class="py-3 px-4 text-right">
                        <button type="button" onclick="deleteExpense(${item.id})" class="text-xs text-red-400 hover:text-red-300 font-medium">Delete</button>
                    </td>
                </tr>
            `).join("");

        return `
            <div class="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
                <div class="p-4 border-b border-slate-800 flex items-center justify-between">
                    <div>
                        <h3 class="text-sm font-bold text-white">${group.title}</h3>
                        <p class="text-xs text-slate-400">${group.subtitle}</p>
                    </div>
                    <div class="text-right">
                        <span class="text-xs text-slate-400 block">Group Subtotal</span>
                        <span class="text-sm font-bold text-sky-400">${formatCurrency(groupTotal)}</span>
                    </div>
                </div>
                <div class="overflow-x-auto">
                    <table class="w-full text-left border-collapse">
                        <thead>
                            <tr class="border-b border-slate-800 bg-slate-950/50 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                                <th class="py-2.5 px-4">Item Name</th>
                                <th class="py-2.5 px-4">Category</th>
                                <th class="py-2.5 px-4">Type</th>
                                <th class="py-2.5 px-4 text-right">Expected Cost</th>
                                <th class="py-2.5 px-4 text-right">Worst-Case Ceiling</th>
                                <th class="py-2.5 px-4 text-right">Action</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-800/60 text-sm">
                            ${rowsHtml}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    }).join("");
}

// ==========================================
// API MUTATIONS (CRUD & SYNC)
// ==========================================
async function handleAddExpense(event) {
    event.preventDefault();
    const isFixed = document.getElementById("exp-fixed").checked;
    const expectedAmt = parseFloat(document.getElementById("exp-amount").value);
    const ceilingVal = document.getElementById("exp-ceiling").value;

    const payload = {
        item_name: document.getElementById("exp-name").value.trim(),
        category: document.getElementById("exp-category").value,
        frequency: document.getElementById("exp-frequency").value,
        expected_amount: expectedAmt,
        is_fixed: isFixed,
        price_ceiling: isFixed ? expectedAmt : (parseFloat(ceilingVal) || expectedAmt)
    };

    try {
        if (window.location.protocol === "file:") throw new Error("Standalone preview");

        const res = await fetch("/api/expenses", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (!res.ok) throw new Error("Failed to save expense");
        document.getElementById("expense-form").reset();
        toggleCeilingInput();
        await loadAllData();
    } catch (err) {
        payload.id = Date.now();
        state.expenses.push(payload);
        document.getElementById("expense-form").reset();
        toggleCeilingInput();
        renderExpenseGroups();
    }
}

async function deleteExpense(id) {
    try {
        if (window.location.protocol === "file:") throw new Error("Standalone preview");

        const res = await fetch(`/api/expenses/${id}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Delete failed");
        await loadAllData();
    } catch (err) {
        state.expenses = state.expenses.filter(e => e.id !== id);
        renderExpenseGroups();
    }
}

async function overrideTransactionCategory(txId, newCategory) {
    try {
        if (window.location.protocol === "file:") throw new Error("Standalone preview");

        await fetch(`/api/transactions/${txId}/category`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ transaction_type: newCategory })
        });
        await loadAllData();
    } catch (err) {
        const tx = state.transactions.find(t => t.id === txId);
        if (tx) tx.transaction_type = newCategory;
    }
}

async function triggerManualSync() {
    const btn = document.getElementById("btn-sync");
    const icon = document.getElementById("sync-icon");
    btn.disabled = true;
    icon.classList.add("spin-sync");

    try {
        if (window.location.protocol === "file:") throw new Error("Standalone preview");
        await fetch("/api/sync", { method: "POST" });
        await loadAllData();
    } catch (err) {
        console.warn("Sync endpoint unavailable in standalone preview.");
    } finally {
        btn.disabled = false;
        icon.classList.remove("spin-sync");
    }
}

async function openPlaidLink() {
    try {
        if (window.location.protocol === "file:") throw new Error("Standalone preview");
        const res = await fetch("/api/plaid/link-token");
        const data = await res.json();
        const handler = Plaid.create({
            token: data.link_token,
            onSuccess: async (public_token, metadata) => {
                await fetch("/api/plaid/exchange-token", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        public_token: public_token,
                        bank_name: metadata.institution.name
                    })
                });
                await loadAllData();
            }
        });
        handler.open();
    } catch (err) {
        alert("Start the FastAPI backend first so /api/plaid/link-token can generate a session token.");
    }
}

function escapeHtml(str) {
    if (!str) return "";
    return str.replace(/[&<>"']/g, m => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[m]);
}

// ==========================================
// MOCK DATA FOR STANDALONE UI PREVIEW
// ==========================================
function loadMockPreviewData() {
    state.accounts = [
        { account_name: "Chase Bank", status: "ACTIVE" },
        { account_name: "USAA Bank", status: "ACTIVE" }
    ];

    state.budget = {
        pay_cycle_interval: "Weekly",
        active_cycle_income: 540.00,
        is_off_cycle: false,
        fixed_bills_alloc: 42.50,
        var_baseline_alloc: 85.00,
        var_ceiling_alloc: 120.00,
        savings_target_10: 54.00,
        savings_target_20: 108.00,
        free_to_spend_lower: 304.50,
        free_to_spend_upper: 358.50,
        hard_limiter_floor: 377.50,
        system_status: "NORMAL_CYCLE",
        expired_banks: []
    };

    state.transactions = [
        { id: "tx_1", date: "2026-11-27", merchant_name: "Five Guys Payroll", account_name: "Chase Bank", transaction_type: "Revenue:Five_Guys_Paycheck", amount: -540.00 },
        { id: "tx_2", date: "2026-11-28", merchant_name: "Shell Oil 57442", account_name: "Chase Bank", transaction_type: "Expense:Gas", amount: 34.20 },
        { id: "tx_3", date: "2026-11-29", merchant_name: "Chipotle 2091", account_name: "USAA Bank", transaction_type: "Expense:Food", amount: 14.85 },
        { id: "tx_4", date: "2026-11-30", merchant_name: "Spotify USA", account_name: "USAA Bank", transaction_type: "Expense:Monthly_Subscriptions", amount: 11.99 }
    ];

    state.expenses = [
        { id: 1, item_name: "Weekly Gas", category: "Expense:Gas", frequency: "WEEKLY", expected_amount: 40.00, is_fixed: false, price_ceiling: 55.00 },
        { id: 2, item_name: "Groceries & Dining", category: "Expense:Food", frequency: "WEEKLY", expected_amount: 45.00, is_fixed: false, price_ceiling: 65.00 },
        { id: 3, item_name: "Spotify Student", category: "Expense:Monthly_Subscriptions", frequency: "MONTHLY", expected_amount: 11.99, is_fixed: true, price_ceiling: 11.99 },
        { id: 4, item_name: "Car Insurance", category: "Expense:Car_Maintenance", frequency: "MONTHLY", expected_amount: 145.00, is_fixed: true, price_ceiling: 145.00 },
        { id: 5, item_name: "Amazon Prime Annual", category: "Expense:Monthly_Subscriptions", frequency: "YEARLY", expected_amount: 69.00, is_fixed: true, price_ceiling: 69.00 }
    ];
}
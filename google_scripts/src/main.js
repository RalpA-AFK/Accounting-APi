// Global Authorized Chart of Accounts Array
const allowedCategories = [
  "Asset:Bank_Checking",
  "Revenue:Five_Guys_Paycheck",
  "Revenue:Uncategorized",
  "Expense:Food",
  "Expense:Gas",
  "Expense:Tickets",
  "Expense:Monthly_Subscriptions",
  "Expense:Car_Maintenance",
  "Expense:Transportation",
  "Expense:Uncategorized_Pending"
];

/**
 * Main Engine: Personal Ledger Automation Pipeline
 * Workflow Strategy:
 * 1. Pulls Delta updates & Live Balances from Plaid.
 * 2. Appends to Raw 'Transactions' history log immediately.
 * 3. Batches to 'General Journal' using Rate-Safe Groq AI processing.
 * 4. Triggers the Predictive Budget Engine to update calculated metrics.
 */
function syncTransactions() {
  const creds = getApiCredentials();
  const plaidUrl = "https://sandbox.plaid.com/transactions/sync";
  const balanceUrl = "https://sandbox.plaid.com/accounts/balance/get";
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  
  // Verify target tab existences
  const rawLogSheet = ss.getSheetByName("Transactions");
  const journalSheet = ss.getSheetByName("General Journal");
  
  if (!rawLogSheet || !journalSheet) {
    console.error("Error: Ensure both 'Transactions' and 'General Journal' tabs are built out.");
    return;
  }
  
  // Map bank accounts and ensure property key fallbacks
  const bankAccounts = [
    { 
      name: "Chase Bank", 
      token: creds.chaseToken || PropertiesService.getScriptProperties().getProperty("CHASE_ACCESS_TOKEN"), 
      propertyKey: "CURSOR_CHASE",
      balancePropKey: "CHASE_LIVE_BALANCE"
    },
    { 
      name: "USAA Bank", 
      token: creds.usaaToken || PropertiesService.getScriptProperties().getProperty("USAA_ACCESS_TOKEN"), 
      propertyKey: "CURSOR_USAA",
      balancePropKey: "USAA_LIVE_BALANCE"
    }
  ];
  
  // TESTING FLAG: Force cursor to null so fresh testing data pulls every time
  const IS_TEST_MODE = true; 
  const props = PropertiesService.getScriptProperties();

  let allFetchedTransactions = [];
  let cursorsToUpdate = {};

  // -------------------------------------------------------------
  // PHASE 0: Fetch Balances & Collect Transactions Across Accounts
  // -------------------------------------------------------------
  bankAccounts.forEach(account => {
    if (!account.token) {
      console.warn(`Skipping ${account.name}: No access token found in Script Properties.`);
      return;
    }

    // Fetch & Save Live Account Balances
    try {
      const balancePayload = {
        "client_id": creds.clientId,
        "secret": creds.secret,
        "access_token": account.token
      };

      const balanceOptions = {
        "method": "post",
        "contentType": "application/json",
        "payload": JSON.stringify(balancePayload),
        "muteHttpExceptions": true
      };

      const balanceResp = UrlFetchApp.fetch(balanceUrl, balanceOptions);
      if (balanceResp.getResponseCode() === 200) {
        const balData = JSON.parse(balanceResp.getContentText());
        if (balData.accounts && balData.accounts.length > 0) {
          const currentBal = balData.accounts[0].balances.available || balData.accounts[0].balances.current || 0;
          props.setProperty(account.balancePropKey, String(currentBal));
          console.log(`Saved live balance for ${account.name}`);
        }
      }
    } catch (balErr) {
      console.warn(`Could not fetch live balance for ${account.name}: ${balErr.message}`);
    }
    
    // Fetch Transactions Delta
    const lastCursor = IS_TEST_MODE ? null : props.getProperty(account.propertyKey);
    
    const payloadData = {
      "client_id": creds.clientId,
      "secret": creds.secret,
      "access_token": account.token,
      "cursor": lastCursor,
      "count": 100
    };
    
    const options = {
      "method": "post",
      "contentType": "application/json",
      "payload": JSON.stringify(payloadData),
      "muteHttpExceptions": true
    };
    
    try {
      console.log(`Plaid Sync Request sent for: ${account.name}...`);
      const response = UrlFetchApp.fetch(plaidUrl, options);
      
      if (response.getResponseCode() !== 200) {
        console.error(`Plaid API Error (${account.name}): Status ${response.getResponseCode()} - ${response.getContentText()}`);
        return;
      }
      
      const data = JSON.parse(response.getContentText());
      const addedTransactions = data.added || [];
      console.log(`Fetched ${addedTransactions.length} transactions from ${account.name}.`);
      
      // Attach bank account identity to each transaction object
      addedTransactions.forEach(tx => {
        tx.accountName = account.name;
        allFetchedTransactions.push(tx);
      });

      if (data.next_cursor && !IS_TEST_MODE) {
        cursorsToUpdate[account.propertyKey] = data.next_cursor;
      }

    } catch (err) {
      console.error(`Runtime error for ${account.name}: ${err.message}`);
    }
  });

  if (allFetchedTransactions.length === 0) {
    console.log("No new transactions found across accounts.");
    runPredictiveBudgetEngine();
    return;
  }

  // -------------------------------------------------------------
  // CHRONOLOGICAL SORT & TEST MODE CLEANUP
  // -------------------------------------------------------------
  // Sort Oldest -> Newest across all merged bank records
  allFetchedTransactions.sort((a, b) => new Date(a.date) - new Date(b.date));
  console.log(`📊 Total aggregated & sorted transactions: ${allFetchedTransactions.length}`);

  // Clear previous test records if running in TEST_MODE
  if (IS_TEST_MODE) {
    if (rawLogSheet.getLastRow() > 1) {
      rawLogSheet.getRange(2, 1, rawLogSheet.getLastRow() - 1, 5).clearContent();
    }
    if (journalSheet.getLastRow() > 1) {
      journalSheet.getRange(2, 1, journalSheet.getLastRow() - 1, 7).clearContent();
    }
    console.log("🧹 Test Mode Active: Cleared previous entries from 'Transactions' and 'General Journal'.");
  }

  // -------------------------------------------------------------
  // PHASE 1: Chronological Batch Write to "Transactions" Tab
  // -------------------------------------------------------------
  const rawRows = allFetchedTransactions.map(tx => [
    tx.accountName,
    tx.date,
    tx.name,
    tx.amount,
    tx.transaction_id
  ]);

  const rawStartRow = rawLogSheet.getLastRow() + 1;
  rawLogSheet.getRange(rawStartRow, 1, rawRows.length, rawRows[0].length).setValues(rawRows);
  console.log(`✅ Success: ${rawRows.length} raw rows pasted directly to 'Transactions' tab in date order.`);

  // -------------------------------------------------------------
  // PHASE 2: Groq Classification + Double-Entry Journal Write
  // -------------------------------------------------------------
  console.log(`🚀 Starting Groq AI processing for ${allFetchedTransactions.length} items...`);

  allFetchedTransactions.forEach((tx, index) => {
    const txId = tx.transaction_id;
    const date = tx.date;
    const merchantName = cleanMerchantName(tx.name);
    const rawAmount = tx.amount; // Positive = Outflow, Negative = Inflow
    const absAmount = Math.abs(rawAmount);
    const accountName = tx.accountName;

    console.log(`[${index + 1}/${allFetchedTransactions.length}] Processing "${merchantName}"...`);

    // Classify via Groq API
    const aiOutputObj = classifyWithGroqSafe(merchantName, rawAmount, creds.groqApiKey);
    const chosenCategory = aiOutputObj.category;

    console.log(`   └─ Classified as: "${chosenCategory}". Writing Double-Entry...`);

    // Calculate true last row based on Column A
    const trueLastRow = journalSheet.getRange("A" + journalSheet.getMaxRows()).getNextDataCell(SpreadsheetApp.Direction.UP).getRow();
    const nextRow = Math.max(trueLastRow + 1, 2);

    // Build double-entry rows
    let doubleEntryRows = [];
    if (rawAmount > 0) {
      // Outflow / Expense: Debit Expense Account, Credit Bank Checking
      doubleEntryRows = [
        [txId, date, merchantName, chosenCategory, absAmount, "", accountName],
        [txId, date, "   " + accountName + " Checking Account Balance", "Asset:Bank_Checking", "", absAmount, accountName]
      ];
    } else {
      // Inflow / Income: Debit Bank Checking, Credit Revenue Account
      doubleEntryRows = [
        [txId, date, merchantName, "Asset:Bank_Checking", absAmount, "", accountName],
        [txId, date, "   " + accountName + " Checking Account Balance", chosenCategory, "", absAmount, accountName]
      ];
    }

    journalSheet.getRange(nextRow, 1, 2, 7).setValues(doubleEntryRows);

    // Rate-limit pause for Groq calls
    Utilities.sleep(2500);
  });

  // Save new cursors if not in test mode
  if (!IS_TEST_MODE) {
    Object.keys(cursorsToUpdate).forEach(key => {
      props.setProperty(key, cursorsToUpdate[key]);
    });
  }

  console.log("🎉 Finished processing all aggregated transactions.");

  // -------------------------------------------------------------
  // PHASE 3: Recalculate Predictive Budget Dashboard
  // -------------------------------------------------------------
  console.log("📊 Executing Predictive Budget Engine calculation...");
  runPredictiveBudgetEngine();
}
/**
 * Predictive Budget Calculation Engine
 * Formats 'Calculated Budget' into a clean 2-column key-value summary,
 * hiding live bank balances while tracking safe spending bounds.
 */
function runPredictiveBudgetEngine() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const journalSheet = ss.getSheetByName("General Journal");
  const expenseSheet = ss.getSheetByName("Expected Expense");
  const budgetSheet = ss.getSheetByName("Calculated Budget");

  if (!expenseSheet || !budgetSheet || !journalSheet) {
    console.error("Error: Ensure 'General Journal', 'Expected Expense', and 'Calculated Budget' tabs exist.");
    return;
  }

  // 1. Scan General Journal for Revenue entries & record dates/amounts
  const journalLastRow = journalSheet.getLastRow();
  let revenueEvents = [];

  if (journalLastRow >= 2) {
    const journalData = journalSheet.getRange(2, 1, journalLastRow - 1, 7).getValues();
    journalData.forEach(row => {
      const category = String(row[3]);
      const creditVal = Number(row[5]) || 0;
      const rawDateStr = row[1];

      if (category.indexOf("Revenue:") === 0 && creditVal > 0) {
        revenueEvents.push({
          date: new Date(rawDateStr),
          amount: creditVal
        });
      }
    });
  }

  // Sort deposits chronologically
  revenueEvents.sort((a, b) => a.date - b.date);

  // 2. Identify Deposit Interval (Weekly vs. Bi-Weekly)
  let payIntervalDays = 7;
  if (revenueEvents.length >= 2) {
    const lastDeposit = revenueEvents[revenueEvents.length - 1];
    const prevDeposit = revenueEvents[revenueEvents.length - 2];
    const diffMs = lastDeposit.date - prevDeposit.date;
    payIntervalDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
  }

  const isBiWeekly = payIntervalDays >= 10 && payIntervalDays <= 16;
  const intervalLabel = isBiWeekly ? "Bi-Weekly" : "Weekly";
  const intervalScale = isBiWeekly ? (12 / 26) : (12 / 52);

  // Determine income received in active cycle
  let latestIncome = 0;
  const now = new Date();
  const cycleWindowMs = (isBiWeekly ? 14 : 7) * 24 * 60 * 60 * 1000;
  
  if (revenueEvents.length > 0) {
    const recentEvent = revenueEvents[revenueEvents.length - 1];
    if ((now - recentEvent.date) <= cycleWindowMs) {
      latestIncome = recentEvent.amount;
    }
  }

  const isOffCycleWeek = (latestIncome === 0);

  // 3. Read Expected Expense Tab (6-Column layout)
  const expenseLastRow = expenseSheet.getLastRow();
  let intervalFixedBills = 0;
  let intervalVariableBaseline = 0;
  let intervalVariableWorstCase = 0;

  if (expenseLastRow >= 2) {
    const expenseData = expenseSheet.getRange(2, 1, expenseLastRow - 1, 6).getValues();
    
    expenseData.forEach(row => {
      const frequency = String(row[2]).trim().toUpperCase();
      const expectedAmt = Number(row[3]) || 0;
      const isFixedFlag = String(row[4]).trim().toUpperCase();
      const isFixed = (isFixedFlag === "Y" || isFixedFlag === "TRUE");
      const priceCeiling = row[5] !== "" && row[5] !== null ? Number(row[5]) : expectedAmt;

      let scaledExpected = 0;
      let scaledCeiling = 0;

      if (frequency === "M" || frequency === "MONTHLY") {
        scaledExpected = expectedAmt * intervalScale;
        scaledCeiling = priceCeiling * intervalScale;
      } else if (frequency === "W" || frequency === "WEEKLY") {
        scaledExpected = isBiWeekly ? expectedAmt * 2 : expectedAmt;
        scaledCeiling = isBiWeekly ? priceCeiling * 2 : priceCeiling;
      } else {
        scaledExpected = expectedAmt;
        scaledCeiling = priceCeiling;
      }

      if (isFixed) {
        intervalFixedBills += scaledExpected;
      } else {
        intervalVariableBaseline += scaledExpected;
        intervalVariableWorstCase += scaledCeiling;
      }
    });
  }

  // 4. Calculate Savings Targets (10% to 20%)
  const savingsMin = latestIncome * 0.10;
  const savingsMax = latestIncome * 0.20;

  // 5. Calculate Free-to-Spend Bounds
  let maxFreeToSpend = (latestIncome * 0.90) - intervalFixedBills - intervalVariableBaseline;
  let minFreeToSpend = (latestIncome * 0.80) - intervalFixedBills - intervalVariableBaseline;

  let hardLimiterMaxBurn = intervalFixedBills + intervalVariableWorstCase;
  let hardLimiterFloor = latestIncome - hardLimiterMaxBurn;

  // 6. Hard-Limiter Validation via Live Bank Balance Buffer stored in ScriptProperties
  const props = PropertiesService.getScriptProperties();
  const chaseBal = Number(props.getProperty("CHASE_LIVE_BALANCE") || 0);
  const usaaBal = Number(props.getProperty("USAA_LIVE_BALANCE") || 0);
  const totalLiquidBalance = chaseBal + usaaBal;

  let systemStatus = "NORMAL_CYCLE";

  if (isOffCycleWeek) {
    systemStatus = "OFF_CYCLE_GAP";
    const requiredBuffer = intervalFixedBills + intervalVariableBaseline;
    
    if (totalLiquidBalance < requiredBuffer) {
      systemStatus = "DEFICIT_RISK_OFF_CYCLE";
      minFreeToSpend = 0;
      maxFreeToSpend = 0;
    } else {
      maxFreeToSpend = 0;
      minFreeToSpend = 0;
    }
  } else if ((totalLiquidBalance + latestIncome) < hardLimiterMaxBurn) {
    systemStatus = "WORST_CASE_CEILING_EXCEEDED";
    minFreeToSpend = Math.max(0, minFreeToSpend);
    maxFreeToSpend = Math.max(0, maxFreeToSpend);
  }

  // 7. Render Clean Structured Layout
  budgetSheet.clear(); // Clear all cells and previous formatting

  const budgetOutput = [
    ["Parameter Label", "Calculated Value"],
    ["Detected Pay Cycle Interval", intervalLabel],
    ["Active Cycle Income Detected", latestIncome],
    ["Off Cycle Week Status", isOffCycleWeek ? "YES (Drawing from Balance Buffer)" : "NO (Fresh Income Detected)"],
    ["---------OBLIGATIONS AND TARGETS---------", "-----------------------------------------"],
    ["Fixed Bills Allocation", intervalFixedBills],
    ["Variable Baseline Estimate", intervalVariableBaseline],
    ["Variable Worst-Case Ceiling", intervalVariableWorstCase],
    ["---------SAVINGS RESERVES---------", "-----------------------------------------"],
    ["Savings Target (10%)", savingsMin],
    ["Savings Target (20%)", savingsMax],
    ["---------SAFE SPENDING BOUNDS---------", "-----------------------------------------"],
    ["Estimated Free-to-Spend (Lower)", Math.max(0, minFreeToSpend)],
    ["Estimated Free-to-Spend (Upper)", Math.max(0, maxFreeToSpend)],
    ["Hard Limiter Worst-Case Floor", hardLimiterFloor],
    ["---------SYSTEM AUDIT---------", "-----------------------------------------"],
    ["System Safety Status Flag", systemStatus]
  ];

  // Write values
  budgetSheet.getRange(1, 1, budgetOutput.length, 2).setValues(budgetOutput);

  // Formatting & Visuals
  budgetSheet.getRange("A1:B1").setBackground("#1C1C1C").setFontColor("#FFFFFF").setFontWeight("bold");
  budgetSheet.setColumnWidth(1, 280);
  budgetSheet.setColumnWidth(2, 240);

  // Apply Currency formatting to relevant rows (Rows 3, 6, 7, 8, 10, 11, 13, 14, 15)
  const currencyRows = [3, 6, 7, 8, 10, 11, 13, 14, 15];
  currencyRows.forEach(r => {
    budgetSheet.getRange(r, 2).setNumberFormat("$#,##0.00");
  });

  // Apply Section Header styling (Rows 5, 9, 12, 16)
  const sectionHeaderRows = [5, 9, 12, 16];
  sectionHeaderRows.forEach(r => {
    budgetSheet.getRange(r, 1, 1, 2).setFontWeight("bold").setFontColor("#666666");
  });

  console.log(`✅ Predictive Budget Engine Execution Complete. System Status: ${systemStatus}`);
}

/**
 * Core AI Evaluation Engine wrapped inside an exponential backoff loop 
 * to securely prevent HTTP 429 errors from crashing the dashboard runtime.
 */
function classifyWithGroqSafe(merchant, amount, apiKey) {
  const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
  
  const systemPrompt = `You are a strict financial ledger matching engine. Categorize this bank line log into a valid structural category value chosen explicitly from this array: ${JSON.stringify(allowedCategories)}.
  Rules:
  1. If the amount is NEGATIVE, it represents a standard cash deposit or merchant refund. Match to a Revenue classification line, or default to "Revenue:Uncategorized".
  2. The student context is Computer Science. Vendors like SparkFun, Adafruit, GitHub, and AWS are core education tracking fields.
  3. Respond ONLY using structured JSON formatting matching this scheme: {"reasoning": "text explanation string", "category": "Exact Chosen String Category Value From The Array"}. 
  Do not omit the word JSON from your internal parsing constraints.`;

  const userPrompt = `Merchant Profile Name: "${merchant}", Transaction Cost Value Evaluated: $${amount}`;
  
  const payload = {
    "model": "openai/gpt-oss-20b",
    "messages": [
      { "role": "system", "content": systemPrompt },
      { "role": "user", "content": userPrompt }
    ],
    "response_format": { "type": "json_object" },
    "temperature": 0.0
  };
  
  const options = {
    "method": "post",
    "contentType": "application/json",
    "headers": { "Authorization": "Bearer " + apiKey },
    "payload": JSON.stringify(payload),
    "muteHttpExceptions": true
  };

  let attempts = 0;
  const maxAttempts = 5;
  let delayTime = 2000; // Start at a 2-second fallback gap

  while (attempts < maxAttempts) {
    try {
      const response = UrlFetchApp.fetch(GROQ_URL, options);
      const code = response.getResponseCode();
      const rawText = response.getContentText();
      
      if (code === 429) {
        console.warn(`Rate limit triggered (429). Retrying attempt ${attempts + 1} after backoff sleep of ${delayTime}ms...`);
        Utilities.sleep(delayTime);
        attempts++;
        delayTime *= 2; // Expand gap window dynamically
        continue;
      }
      
      if (code !== 200) {
        console.error(`Non-429 error received from Groq instance: Status ${code}. Retrying in ${delayTime}ms...`);
        Utilities.sleep(delayTime);
        attempts++;
        delayTime *= 2;
        continue;
      }
      
      const jsonResponse = JSON.parse(rawText);
      const parsedContent = JSON.parse(jsonResponse.choices[0].message.content);
      
      // Ensure generated value matches permitted categories list
      if (allowedCategories.indexOf(parsedContent.category) !== -1) {
        return parsedContent;
      } else {
        console.warn(`AI returned invalid category form string [${parsedContent.category}]. Dropping to safe default template standard.`);
        return { category: "Expense:Uncategorized_Pending" };
      }
      
    } catch (error) {
      console.error(`Internal exception handled inside Groq runtime loop wrapper: ${error.toString()}`);
      attempts++;
      Utilities.sleep(delayTime);
      delayTime *= 2;
    }
  }
  
  // Ultimate default fallback if all retry attempts are exhausted
  return { category: "Expense:Uncategorized_Pending" };
}

// ==========================================
// WEBHOOK / ROUTING GATEWAYS
// ==========================================

/**
 * Handles incoming HTTP GET requests (e.g. creating link tokens for Plaid)
 */
function doGet(e) {
  try {
    var props = PropertiesService.getScriptProperties();
    var EXPECTED_SECRET = props.getProperty("WEB_APP_SECRET");
    
    // 1. Extract parameters safely
    var providedKey = e && e.parameter ? e.parameter.key : null;
    var action = e && e.parameter ? e.parameter.action : null;

    // 2. Validate Secret Handshake for API endpoints
    if (action) {
      if (!providedKey || providedKey !== EXPECTED_SECRET) {
        console.warn("Unauthorized API attempt blocked: Invalid or missing key.");
        return ContentService.createTextOutput(JSON.stringify({ 
          "error": "Unauthorized access: Invalid handshake key." 
        })).setMimeType(ContentService.MimeType.JSON);
      }
    }

    // 3. API Route: Plaid Link Token Generator
    if (action === "getLinkToken") {
      // --- RATE LIMITER LAYER ---
      var cache = CacheService.getScriptCache();
      var requestCount = parseInt(cache.get("link_token_count") || "0", 10);

      // Hard Limit: Max 5 token generation calls per 15 minutes (900 seconds)
      if (requestCount >= 5) {
        console.warn("Rate limit reached on getLinkToken endpoint.");
        return ContentService.createTextOutput(JSON.stringify({
          "error": "Rate limit exceeded. Please wait 15 minutes before generating another token."
        })).setMimeType(ContentService.MimeType.JSON);
      }

      // Increment request counter and store/refresh for 15 minutes
      cache.put("link_token_count", (requestCount + 1).toString(), 900);
      // --------------------------

      var creds = getApiCredentials();
      var payload = {
        "client_id": creds.clientId,
        "secret": creds.secret,
        "client_name": "Personal Ledger Automation",
        "user": { "client_user_id": "unique-user-id-bk-student" },
        "products": ["transactions"],
        "country_codes": ["US"],
        "language": "en"
      };
      var options = {
        "method": "post",
        "contentType": "application/json",
        "payload": JSON.stringify(payload),
        "muteHttpExceptions": true
      };

      var url = "https://sandbox.plaid.com/link/token/create";
      var response = UrlFetchApp.fetch(url, options);
      return ContentService.createTextOutput(response.getContentText()).setMimeType(ContentService.MimeType.JSON);
    }

    // DEFAULT FALLBACK: Render dynamic HTML template
    var template = HtmlService.createTemplateFromFile('index');
    template.apiKey = EXPECTED_SECRET;

    return template.evaluate()
      .setTitle('Plaid Link Gateway')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);

  } catch (err) {
    console.error("Backend Execution Error occurred.");
    return ContentService.createTextOutput(JSON.stringify({ "error": err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
/**
 * Handles incoming HTTP POST requests (e.g. exchanging public tokens for access tokens)
 */
function doPost(e) {
  var action = e ? e.parameter.action : null;

  if (action === "exchangeToken") {
    var publicToken = e.parameter.public_token;
    var bankName = e.parameter.bank_name;

    try {
      var creds = getApiCredentials();
      var payload = {
        "client_id": creds.clientId,
        "secret": creds.secret,
        "public_token": publicToken
      };

      var options = {
        "method": "post",
        "contentType": "application/json",
        "payload": JSON.stringify(payload),
        "muteHttpExceptions": true
      };

      var url = "https://sandbox.plaid.com/item/public_token/exchange";
      var response = UrlFetchApp.fetch(url, options);
      var responseData = JSON.parse(response.getContentText());

      var permanentAccessToken = responseData.access_token;

      if (permanentAccessToken) {
        var propertyKey = "";
        if (bankName.toLowerCase().includes("chase")) propertyKey = "CHASE_ACCESS_TOKEN";
        else if (bankName.toLowerCase().includes("usaa")) propertyKey = "USAA_ACCESS_TOKEN";
        else propertyKey = bankName.toUpperCase().replace(/\s+/g, '_') + "_ACCESS_TOKEN";

        PropertiesService.getScriptProperties().setProperty(propertyKey, permanentAccessToken);
        console.log("Success! Access token securely stored for item: " + propertyKey);
      }

      return ContentService.createTextOutput(JSON.stringify({ "status": "Token saved safely" })).setMimeType(ContentService.MimeType.JSON);

    } catch (err) {
      console.error("Critical Token Exchange Failure: " + err.toString());
    }
  }
}

/**
 * Sanitizes merchant names by stripping special characters, symbols,
 * and extra spaces, returning clean capitalized words.
 */
function cleanMerchantName(rawName) {
  if (!rawName) return "Uncategorized Merchant";
  
  return rawName
    .replace(/[^a-zA-Z0-9\s]/g, '') // Remove special characters (*, #, -, etc.)
    .replace(/\s+/g, ' ')           // Collapse multiple spaces into a single space
    .trim();                        // Trim leading/trailing white space
}
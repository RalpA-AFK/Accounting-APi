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
 * 1. Pulls Delta updates from Plaid.
 * 2. Appends to Raw 'Transactions' history log immediately.
 * 3. Batches to 'General Journal' using Rate-Safe Groq AI processing with targeted row calculations.
 */
function syncTransactions() {
  const creds = getApiCredentials();
  const plaidUrl = "https://sandbox.plaid.com/transactions/sync";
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
      propertyKey: "CURSOR_CHASE" 
    },
    { 
      name: "USAA Bank", 
      token: creds.usaaToken || PropertiesService.getScriptProperties().getProperty("USAA_ACCESS_TOKEN"), 
      propertyKey: "CURSOR_USAA" 
    }
  ];
  
  // TESTING FLAG: Force cursor to null so fresh testing data pulls every time
  const IS_TEST_MODE = true; 

  bankAccounts.forEach(account => {
    if (!account.token) {
      console.warn(`Skipping ${account.name}: No access token found in Script Properties.`);
      return;
    }
    
    const props = PropertiesService.getScriptProperties();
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
      
      if (addedTransactions.length === 0) return;

      // -------------------------------------------------------------
      // PHASE 1: Instant 1-to-1 Batch Write to "Transactions" Tab
      // -------------------------------------------------------------
      const rawRows = addedTransactions.map(tx => [
        account.name,
        tx.date,
        tx.name,
        tx.amount,
        tx.transaction_id
      ]);

      // Bulk append all raw rows instantly in one API call
      rawLogSheet.getRange(
        rawLogSheet.getLastRow() + 1, 
        1, 
        rawRows.length, 
        rawRows[0].length
      ).setValues(rawRows);

      console.log(`✅ Success: ${rawRows.length} raw rows pasted directly to 'Transactions' tab.`);

      // -------------------------------------------------------------
      // PHASE 2: Groq Classification + Targeted Double-Entry Write
      // -------------------------------------------------------------
      console.log(`🚀 Starting Groq AI processing for ${addedTransactions.length} items...`);

      addedTransactions.forEach((tx, index) => {
        const txId = tx.transaction_id;
        const date = tx.date;
        const merchantName = cleanMerchantName(tx.name);
        const rawAmount = tx.amount; // Positive = Outflow, Negative = Inflow
        const absAmount = Math.abs(rawAmount);

        console.log(`[${index + 1}/${addedTransactions.length}] Processing "${merchantName}" ($${rawAmount})...`);

        // Classify via Groq API
        const aiOutputObj = classifyWithGroqSafe(merchantName, rawAmount, creds.groqApiKey);
        const chosenCategory = aiOutputObj.category;

        console.log(`   └─ Classified as: "${chosenCategory}". Writing Double-Entry to General Journal...`);

        // Calculate true last row based on Column A to prevent appending after 1,000 blank rows
        const trueLastRow = journalSheet.getRange("A" + journalSheet.getMaxRows()).getNextDataCell(SpreadsheetApp.Direction.UP).getRow();
        const nextRow = Math.max(trueLastRow + 1, 2);

        // Build double-entry rows
        let doubleEntryRows = [];
        if (rawAmount > 0) {
          // Outflow / Expense: Debit Expense Account, Credit Bank Checking
          doubleEntryRows = [
            [txId, date, merchantName, chosenCategory, absAmount, "", account.name],
            [txId, date, "   " + account.name + " Checking Account Balance", "Asset:Bank_Checking", "", absAmount, account.name]
          ];
        } else {
          // Inflow / Income: Debit Bank Checking, Credit Revenue Account
          doubleEntryRows = [
            [txId, date, merchantName, "Asset:Bank_Checking", absAmount, "", account.name],
            [txId, date, "   " + account.name + " Checking Account Balance", chosenCategory, "", absAmount, account.name]
          ];
        }

        // Paste directly to target range right below existing populated rows
        journalSheet.getRange(nextRow, 1, 2, 7).setValues(doubleEntryRows);

        console.log(`   └─ Row appends complete at Row ${nextRow}. Sleeping 2.5s for rate-limiting...`);
        
        // Rate-limit pause for Groq calls
        Utilities.sleep(2500);
      });

      console.log(`🎉 Finished processing all transactions for ${account.name}.`);

      // Cursor Handling
      if (data.next_cursor && !IS_TEST_MODE) {
        props.setProperty(account.propertyKey, data.next_cursor);
      }

    } catch (err) {
      console.error(`Runtime error for ${account.name}: ${err.message}`);
    }
  });
}

/**
 * Core AI Evaluation Engine wrapped inside an exponential backoff loop 
 * to securely prevent HTTP 429 errors from crashing the dashboard runtime.
 */
function classifyWithGroqSafe(merchant, amount, apiKey) {
  const groqUrl = "https://api.groq.com/openai/v1/chat/completions";
  
  const systemPrompt = `You are a strict financial ledger matching engine. Categorize this bank line log into a valid structural category value chosen explicitly from this array: ${JSON.stringify(allowedCategories)}.
  Rules:
  1. If the amount is NEGATIVE, it represents a standard cash deposit or merchant refund. Match to a Revenue classification line, or default to "Revenue:Uncategorized".
  2. The student context is Computer Science. Vendors like SparkFun, Adafruit, GitHub, and AWS are core education tracking fields.
  3. Respond ONLY using structured JSON formatting matching this scheme: {"reasoning": "text explanation string", "category": "Exact Chosen String Category Value From The Array"}. 
  Do not omit the word JSON from your internal parsing constraints.`;

  const userPrompt = `Merchant Profile Name: "${merchant}", Transaction Cost Value Evaluated: $${amount}`;
  
  const payload = {
    "model": "llama-3.1-8b-instant",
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
      const response = UrlFetchApp.fetch(groqUrl, options);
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
  var action = e && e.parameter ? e.parameter.action : null;

  // API Call: Plaid Link Token Generator
  if (action === "getLinkToken") {
    try {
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

    } catch (err) {
      return ContentService.createTextOutput(JSON.stringify({ "error": err.toString() })).setMimeType(ContentService.MimeType.JSON);
    }
  }

  // DEFAULT FALLBACK: Render HTML front-end interface
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('Plaid Link Gateway')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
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
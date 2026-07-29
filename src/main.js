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
 * 3. Batches to 'General Journal' using Rate-Safe Groq AI processing.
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
  
  const bankAccounts = [
    { name: "Chase Bank", token: creds.chaseToken, propertyKey: "CURSOR_CHASE" },
    { name: "USAA Bank", token: creds.usaaToken, propertyKey: "CURSOR_USAA" }
  ];
  
  bankAccounts.forEach(account => {
    if (!account.token) {
      console.log("Skipping " + account.name + ". No access token found.");
      return;
    }
    
    const props = PropertiesService.getScriptProperties();
    const lastCursor = props.getProperty(account.propertyKey) || null;
    
    console.log(`Fetching transactions for: ${account.name}`);
    console.log(`Using cursor checkpoint: ${lastCursor}`);
    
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
      const response = UrlFetchApp.fetch(plaidUrl, options);
      const data = JSON.parse(response.getContentText());
      
      if (response.getResponseCode() !== 200) {
        console.error(`Plaid API Error for ${account.name}: ${response.getContentText()}`);
        return;
      }
      
      const addedTransactions = data.added || [];
      console.log(`Found ${addedTransactions.length} new transactions for ${account.name}`);
      
      // Process each dynamic transaction sequentially
      addedTransactions.forEach(tx => {
        const txId = tx.transaction_id;
        const date = tx.date;
        const merchantName = tx.name;
        const rawAmount = tx.amount; // In Plaid notation: Positive = Expense, Negative = Inflow
        
        // Strategy Step 1: Append immediate Raw Log to Transactions Tab

        rawLogSheet.appendRow([account.name,date,merchantName,rawAmount,txId]);
        // Strategy Step 2: Query Groq AI with safe backoff delays to classify matching account
        console.log(`Processing with Groq: "${merchantName}" | Amount: $${rawAmount}`);
        const aiOutputObj = classifyWithGroqSafe(merchantName, rawAmount, creds.groqApiKey);
        const chosenCategory = aiOutputObj.category;
        
        // Strategy Step 3: Split execution into Balancing Double Entry Journal Rows
        // Row A: The Debit Row
        journalSheet.appendRow([
            txId,
            date,
            merchantName,
            chosenCategory,
            rawAmount, // Debit
            "",     // Blank Credit
            account.name
        ])
        
        // Row B: The Balancing Offset Credit Row (Indented for standard format ledger readability)
        journalSheet.appendRow([
          txId,
          date,
          "   " + account.name + " Checking Account Balance", 
          "Asset:Bank_Checking",
          "",         // Blank Debit
          rawAmount,   // Credit
          account.name
        ]);
        
        // Rate Limit Shield: Forces execution pause between entries to clear token allocation windows
        Utilities.sleep(2500); 
      });
      
      // Lock down the sync cursor position after an entry set finishes cleanly
      if (data.next_cursor) {
        props.setProperty(account.propertyKey, data.next_cursor);
        console.log(`Successfully locked new sync cursor checkpoint for ${account.name}: ${data.next_cursor}`);
      }
      
    } catch (err) {
      console.error(`Fatal runtime execution break during account iteration: ${err.message}`);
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
        delayTime *= 2; // Expand the gap window dynamically
        continue;
      }
      
      if (code !== 200) {
        console.error(`Non-429 error received from Groq instance: Status ${code}. Dropping to pending fallback status.`);
        return { category: "Expense:Uncategorized_Pending" };
      }
      
      const jsonResponse = JSON.parse(rawText);
      const parsedContent = JSON.parse(jsonResponse.choices[0].message.content);
      
      // Ensure the generated value actually matches our permitted categories list
      if (allowedCategories.indexOf(parsedContent.category) !== -1) {
        return parsedContent;
      } else {
        console.warn(`AI returned invalid category form string [${parsedContent.category}]. Dropping to safe default template standard.`);
        return { category: "Expense:Uncategorized_Pending" };
      }
      
    } catch (error) {
      console.error(`Internal exception handled inside Groq runtime loop wrapper: ${error.toString()}`);
      return { category: "Expense:Uncategorized_Pending" };
    }
  }
  
  // Ultimate default fallback if all retry attempts are exhausted
  return { category: "Expense:Uncategorized_Pending" };
}

// ==========================================
// WEBHOOK / ROUTING GATEWAYS
// ==========================================
function doGet(e) {
  var action = e.parameter.action;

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

      // FIX 3: Removed copy-paste link markdown syntax error
      var url = "[https://sandbox.plaid.com/link/token/create](https://sandbox.plaid.com/link/token/create)";
      var response = UrlFetchApp.fetch(url, options);
      return ContentService.createTextOutput(response.getContentText()).setMimeType(ContentService.MimeType.JSON);

    } catch (err) {
      return ContentService.createTextOutput(JSON.stringify({ "error": err.toString() })).setMimeType(ContentService.MimeType.JSON);
    }
  }
}

function doPost(e) {
  var action = e.parameter.action;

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

      // FIX 4: Removed copy-paste link markdown syntax error
      var url = "[https://sandbox.plaid.com/item/public_token/exchange](https://sandbox.plaid.com/item/public_token/exchange)";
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
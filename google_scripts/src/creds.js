//CREDS.JS
function getApiCredentials() {
  const props = PropertiesService.getScriptProperties();
  return {
    clientId: props.getProperty('PLAID_CLIENT_ID'),
    secret: props.getProperty('PLAID_SECRET'),
    chaseToken: props.getProperty('CHASE_ACCESS_TOKEN'),
    usaaToken: props.getProperty('USAA_ACCESS_TOKEN'),
    groqApiKey: props.getProperty('GROQ_API_KEY')
  };
}
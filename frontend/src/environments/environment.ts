// ---------------------------------------------------------------------------
// Local development environment — fill in your Entra ID app registration values
// ---------------------------------------------------------------------------
export const environment = {
  production: false,

  // Angular SPA app registration (Single-page application platform)
  msalConfig: {
    auth: {
      clientId: 'f43d7cd1-6e54-4e9b-ad0f-6ea958f3d9e8',         // Application (client) ID of the SPA registration
      authority: 'https://login.microsoftonline.com/a76de4d7-b296-4cfe-8f0b-4a3f350f0e79',
      redirectUri: 'http://localhost:4200', // Must match the redirect URI in the SPA registration
    },
  },

  // Scopes to request when calling the backend API
  // api://<API_CLIENT_ID>/user_impersonation — from the backend API app registration
  apiConfig: {
    scopes: ['api://22992fcc-58fa-4692-a137-b5538878c90d/user_impersonation'],
    uri: 'http://localhost:8000',
  },

  // Delegated scope for calling the Function App directly from the SPA
  functionAppScopes: ['api://22d966d1-9f2b-4c4a-bb4d-2f480179f80f/Function.Call'],

  functionAppUrl: 'https://func-readinessacclerator-eqcfcqa7hybyejah.northcentralus-01.azurewebsites.net/',
};

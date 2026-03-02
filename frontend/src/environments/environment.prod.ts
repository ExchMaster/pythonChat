// ---------------------------------------------------------------------------
// Production environment — update with production app registration values
// ---------------------------------------------------------------------------
export const environment = {
  production: true,

  msalConfig: {
    auth: {
      clientId: '<SPA_CLIENT_ID>',
      authority: 'https://login.microsoftonline.com/<TENANT_ID>',
      redirectUri: 'https://<your-production-domain>/',
    },
  },

  apiConfig: {
    scopes: ['api://<API_CLIENT_ID>/user_impersonation'],
    uri: 'https://<your-production-api-domain>',
  },

  functionAppUrl: 'https://func-readinessacclerator-eqcfcqa7hybyejah.northcentralus-01.azurewebsites.net/',
};

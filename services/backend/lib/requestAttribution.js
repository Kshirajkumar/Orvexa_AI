const CLIENT_APPLICATIONS = new Set(['orvexa-desktop', 'orvexa-web', 'orvexa-website']);
const API_ORIGINS = new Map([
  ['api.getorvexa.in', 'https://api.getorvexa.in'],
  ['orvexa-ai-8vbc.onrender.com', 'https://orvexa-ai-8vbc.onrender.com']
]);

function getRequestAttribution(request) {
  const clientApplication = request.get('X-Client-Application');
  const hostname = String(request.hostname || '').toLowerCase();
  return {
    clientApplication: CLIENT_APPLICATIONS.has(clientApplication) ? clientApplication : 'unknown',
    apiOrigin: API_ORIGINS.get(hostname) || 'unknown'
  };
}

module.exports = { API_ORIGINS, getRequestAttribution };

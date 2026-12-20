const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
);

for (const origin of [
  'https://getorvexa.in',
  'https://www.getorvexa.in',
  'https://app.getorvexa.in',
  'http://localhost:1420',
  'http://127.0.0.1:1420',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://tauri.localhost',
  'tauri://localhost'
]) {
  allowedOrigins.add(origin);
}

function isAllowedCorsOrigin(origin) {
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  if (process.env.NODE_ENV === 'production') return false;
  try {
    const url = new URL(origin);
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

const corsOptions = {
  origin: (origin, callback) => callback(null, isAllowedCorsOrigin(origin)),
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'If-None-Match',
    'X-File-Name',
    'X-File-Mime-Type',
    'X-Upload-Purpose',
    'X-Upload-Purpose-Text',
    'X-Assessment-Year',
    'X-Client-Application'
  ],
  exposedHeaders: ['ETag', 'X-Request-Id']
};

module.exports = { corsOptions, isAllowedCorsOrigin };

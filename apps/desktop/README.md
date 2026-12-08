# Orvexa Desktop

The desktop client is a React 18 and TypeScript application built with Vite and wrapped with Tauri v2. It connects to the Express API in `services/backend`; cloud storage, authentication, and server-side AI features require a configured backend and Supabase project.

## Requirements

- Node.js 18 or newer and npm
- Rust stable and the platform build tools when building the native Tauri app
- Backend credentials and Supabase migrations for cloud-backed workflows
- Windows Credential Manager for the optional local OpenRouter key

## Development

Install dependencies and run the desktop Vite server:

```bash
npm install
npm run dev
```

From `apps/desktop`, `npm run dev:full` starts the Vite UI and backend together. To run the Tauri desktop shell, start the backend separately from `services/backend` with `npm run dev`, then run this from `apps/desktop`:

```bash
npm run tauri dev
```

Configure backend secrets in `services/backend/.env` using `.env.example` as a reference. Keep Supabase service-role keys and provider credentials on the server; do not put them in the desktop app.

## Backend connection and retries

The app uses `https://api.getorvexa.in` as its only deployed API origin. Retry-safe reads use a 10-second per-attempt timeout and make up to three attempts with 1- and 2.5-second backoff after network errors or HTTP 502/503/504. Mutations, uploads, and requests cancelled by the caller are not automatically replayed. Retries are bounded so an unavailable backend returns an error rather than hanging indefinitely.

## Browser deployment on Vercel

The same React workspace can be built for a browser and hosted separately from the native Windows app. It talks directly to the production API at `https://api.getorvexa.in`; it does not use a Vercel-hosted or Windows `localhost` backend.

In Vercel, import this repository and configure:

- **Production branch:** `main` (merge/review the web-app changes into `main` before switching production traffic).
- **Root Directory:** `apps/desktop`.
- **Framework:** Vite.
- **Install command:** `npm ci`.
- **Build command:** `npm run build`.
- **Output directory:** `dist`.
- **Environment variables:** none for the frontend. The API origin is intentionally fixed in `src/lib/api.ts`.

Add `app.getorvexa.in` to this Vercel project, then create the DNS record Vercel specifies at the domain provider. Leave `api.getorvexa.in` pointed at the backend deployment and keep the marketing site on `www.getorvexa.in`. The backend already permits the `https://app.getorvexa.in` browser origin; deploy the backend source changes with the web client so API traffic is attributed as `orvexa-web`.

Keep Supabase secret keys, Resend credentials, and other server-only secrets in the backend host's environment—not Vercel. Keep `CLIENT_PORTAL_URL` on the backend set to `https://www.getorvexa.in`; client invitations still open the existing marketing-site portal at `/portal`. Password recovery still uses the existing `https://www.getorvexa.in/reset-password` flow.

The browser version cannot use Windows Credential Manager or open files in Windows applications. It uses the server AI path; file preview/download must happen in the browser.

**Do not use this browser build with real client records until web-session storage has been hardened.** The current shared app stores access and refresh tokens in browser-accessible `localStorage`; a future web production release should move browser sessions to secure, `HttpOnly`, `SameSite` cookies and test the complete login, refresh, logout, and account-recovery flows.

## Build

```bash
npm run build       # TypeScript check and Vite production build
npm run preview     # Preview the web production build
npm run tauri build # Build a native installer
```

## Application areas

- `src/pages/`: dashboard, clients, files, extraction queue and review, deadlines, generation, messaging, onboarding, profile, and subscriptions
- `src/components/`: shared navigation, titlebar, icons, and chat UI
- `src/state/`: React Context and reducer-backed application state
- `src/lib/`: API client, local OpenRouter integration, formatting, and domain helpers
- `src-tauri/`: Tauri configuration and native Rust integration

GST invoice approval is a cloud workflow: duplicate checks and versioned JSON exports are handled by the backend and require the invoice-review database migrations described in the repository [README](../../README.md#database-setup--migrations). The backend deterministic extraction runs first. If AI fallback is required and a local OpenRouter key is saved, the desktop retrieves the private original through the authenticated API and sends it directly to OpenRouter with the selected model; otherwise, the backend uses Gemini only when practice approval is enabled. The local key never reaches Orvexa's backend, but document contents are sent to the chosen provider, so review its processing terms before using real client files. The current app does not submit tax filings to government portals.

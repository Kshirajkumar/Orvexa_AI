# Orvexa interactive demo

This is a browser-only copy of the desktop app frontend. It starts with 35 fictional client records and related sample documents, deadlines, invoices, and conversations.

## Run locally

```powershell
cd apps/demo
npm install
npm run dev
```

Open `http://localhost:5174`. The main desktop app uses port `5173`.

Create a production build with `npm run build`.

## Demo boundary

- All application actions use local sample data and in-memory demo services.
- The demo makes no production API, database, authentication, AI-provider, or native desktop connections.
- Uploads use file names and metadata only; file contents are never read, sent, or stored remotely.
- Use **Reset demo** in the top banner to restore the starter workspace.
- Generated extracts and assistant responses are simulated and are not professional advice or filing outputs.

Deploy the static `dist` output independently on a demo subdomain. Do not configure production credentials or point the demo at the production API.

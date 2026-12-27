# Repository Guidelines

## Context & Memory System (MANDATORY — applies to all work in this repo)

This workspace has a mandatory persistent-memory system at the workspace root: `../Main Working Space/Context & Memory/`. Read `../Main Working Space/Context & Memory/README.md` for the full protocol and follow the mandatory summary in the root `../AGENTS.md` section "Context & Memory System (MANDATORY)". In short, for every substantive task in this repo: (1) check `../Main Working Space/Context & Memory/Presently Working Task.md` first — resume any `IN PROGRESS` task from its recorded next step instead of restarting; (2) if empty, write the new task's deep record (original request, understanding, plan, exact next step) into it **before** starting work; (3) checkpoint progress, decisions, files touched, and blockers at every milestone with `Exact next step` always current; (4) on verified completion, save a short clean summary to the top of `../Main Working Space/Context & Memory/Past and History Tasks.md` **first**, then reset `Presently Working Task.md` to its empty template and re-read both files to verify. One active task at a time; park (don't delete) superseded work as a `Parked` history entry with resume context. Never store secrets in these files. Also skim `../Main Working Space/Context & Memory/Learnings, Mistakes & Never Repeat.md` at task start (skill: `learnings-never-repeat`) and follow the root AGENTS.md Senior-Dev Operating System for the full production-grade loop.

## Project Structure

TaxFlow.AI is a small full-stack monorepo:

- `apps/desktop/` contains the React + TypeScript + Vite UI and Tauri wrapper. Put screens in `src/pages/`, reusable UI in `src/components/`, shared state in `src/state/`, and domain helpers in `src/lib/`.
- `services/backend/` contains the Node.js + Express API. Add domain routes under `routes/`, Supabase integration under `db/`, and private document handling through `lib/documentStorage.js`.
- `docs/` contains product and architecture references; `DESIGN_GUIDE.md` documents the visual system.

## Skills and Guide Usage

### Mandatory Frontend Design Skills

For every frontend design or UI/UX task, including new screens, component styling, layout, responsive behavior, typography, color, interaction design, visual polish, and design review, always load and use both of these skills before making changes:

- `ui-ux-pro-max`: use its searchable design guidance, stack-specific recommendations, accessibility rules, and pre-delivery checklist.
- `unslop`: audit for generic AI-generated design patterns and apply its direction plus ordered refinement passes for spacing, color, icons, copy, type, layout, details, visuals, and motion.

Use `ui-ux-pro-max` for design-system and UX/accessibility decisions, then use `unslop` to audit and refine the rendered interface. Follow both skills together with `DESIGN_GUIDE.md` and the existing frontend architecture. Do not skip either skill for frontend design work unless the user explicitly waives it. If a required skill is unavailable, report that limitation before proceeding.

Always choose and use the best available skill for the task and the project’s stack. For frontend work, apply the most suitable React, TypeScript, Vite, and Tauri practices; for backend work, apply the most suitable Node.js, Express, Supabase, vault, and API-design practices. Do not introduce a new framework or pattern when an existing project convention already covers the need.

Before making changes, follow the relevant repository guides:

- Frontend changes: read and follow `DESIGN_GUIDE.md`, and consult `CLAUDE.md` for the frontend architecture and conventions.
- Backend changes: read and follow `BACKEND_GUIDE.md`, and consult `CLAUDE.md` for the backend architecture and conventions.
- Cross-cutting changes: follow both guides and keep frontend/backend responsibilities separated.

Keep implementation, validation, security, and documentation decisions consistent with these guides. If a guide conflicts with the live codebase, inspect the current implementation, preserve established working conventions, and update the guide only when the user explicitly requests documentation changes.

## Build, Test, and Development Commands

Run commands from the relevant package directory:

```bash
cd apps/desktop && npm install
cd apps/desktop && npm run dev       # Start the Vite development server
cd apps/desktop && npm run build     # Type-check and create a production build
cd apps/desktop && npm run preview   # Serve the production build locally
cd services/backend && npm install
cd services/backend && npm run dev   # Start the Express server on PORT or 5000
```

The backend uses Node's built-in test runner (`npm test`, currently `node --test test/*.test.js`). The desktop has no separate test or lint script; run `npm run build` for TypeScript checking and a production Vite build. For backend changes, also manually exercise affected API paths when configuration permits.

## Coding Style and Naming

Use two-space indentation, semicolons, and the existing TypeScript/JavaScript conventions. Use `PascalCase` for React components, `camelCase` for functions and variables, and descriptive plural names for API resources (for example, `/api/v1/clients`). Keep route modules focused by domain and preserve the standard `{ success, source, data }` response shape. Run formatting through the project’s existing style; no formatter or lint command is currently defined.

## Testing Guidelines

For UI changes, validate with `npm run build` and a local `npm run dev` session. For backend changes, run `npm test` and verify success, validation, and failure responses, including explicitly documented demo-mode behavior when Supabase is unavailable.

## Security and Configuration

Keep backend secrets in `services/backend/.env` and never commit them. Use `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and server-side Gemini/WhatsApp credentials only on the server. A user's optional OpenRouter key is stored in Windows Credential Manager and used automatically on that desktop. Extraction still starts with the backend's isolated deterministic pipeline; if AI fallback is needed, the desktop retrieves the source through the authenticated private-storage API and sends it directly to OpenRouter. Never send the local key to Orvexa's backend, expose server keys, or expose public document URLs.

## Commits and Pull Requests

Use concise Conventional Commit-style subjects, such as `feat: add client export` or `chore: update dependencies`. PRs should explain the change, list verification commands, link the related issue when applicable, and include screenshots or a short recording for UI changes. Call out schema, environment-variable, or migration requirements explicitly.

## Production Engineering, Testing, and Security Audit Rules

Apply these rules to every repository task. They supplement the project-specific guidance above and do not authorize destructive or production changes without explicit user approval.

### Inspect before modifying

- Inspect the relevant repository structure, guides, dependencies, existing tests, configuration, and current implementation before changing code.
- For cross-cutting work, understand the frontend, backend, API routes, database access, authentication/authorization, Supabase policies, payments/subscriptions, credit wallets, AI integrations, and fallback behavior as applicable.
- Read environment-variable names when needed, but never print or expose their values.
- Preserve existing functionality and conventions; avoid blind rewrites and unnecessary refactors.

### Required validation

- Run the strongest applicable existing checks after changes: formatting/linting, TypeScript checks, unit tests, integration/API tests, production builds, end-to-end tests, and security/dependency scans.
- Use the project’s existing package manager and scripts. Do not invent successful results or hide/suppress failures.
- Before committing or pushing, inspect the GitHub Actions workflows and path filters affected by the diff, then run their applicable checks locally with the same runtime/toolchain versions and lockfiles. For backend Rust or image changes, run the locked Rust tests and Docker build/readiness check; for status-monitor changes, run dependency installation, type-check, and production build. Do not commit while a reproducible check is failing. If a required GitHub-only check cannot run locally, push only to a non-deployment branch and wait for that check to pass before merging; report the limitation clearly.
- For UI work, cover loading, empty, error, success, timeout, unauthorized, insufficient-credit, and rate-limit states where relevant; verify desktop and mobile layouts and avoid blank screens, broken buttons, and infinite loading.
- For backend work, test valid and invalid requests, missing authentication, unauthorized access, payload validation, database/provider failures, rate limiting, insufficient credits, duplicate requests, and concurrent credit deductions where relevant.
- Use mocked or sandboxed payment providers in automated tests; never perform real transactions.

### Security and data integrity

- Audit applicable changes for API-key and secret exposure, unsafe environment handling, authentication bypasses, authorization failures, Supabase Row Level Security, SQL injection, XSS, CSRF, input sanitization, server-side authorization, rate limiting, payment verification, webhook signature verification, sensitive logging, and dependency vulnerabilities.
- Never expose API keys, service-role keys, database credentials, authentication tokens, private user information, or payment secrets.
- Never trust payment-success information supplied directly by the frontend; verify it server-side.
- Keep credit deductions, refunds, and other financial mutations atomic and transaction-safe. Verify failed AI requests do not consume credits incorrectly.
- Never weaken security controls, modify production data, or delete existing features to make tests pass. Ask for approval before destructive database changes.

### Bug and regression workflow

When a bug is discovered: reproduce it, identify the root cause, write a regression test, implement the smallest appropriate fix, run the regression test, and run relevant existing tests. Classify findings as Critical, High, Medium, or Low. Do not merely hide errors or suppress failing tests.

### Final engineering report

At the end of substantive work, report: issues discovered; issues fixed; tests added; security vulnerabilities discovered; remaining risks; build and test results; files modified; and recommended next steps. Do not claim production readiness until all applicable mandatory checks pass. If a check cannot run, state why and label the result accordingly.

### Skill and workflow usage

- Always select and use the best available local skill for the task (for example, frontend design/UI review, systematic debugging, security review, TDD, web-app testing, Supabase, database best practices, documents, PDFs, presentations, or spreadsheets).
- Read the selected skill instructions before acting and follow their required validation workflow. Use multiple skills when the task spans multiple domains, in the order needed.
- Skills are task-specific capabilities, not a substitute for inspection, meaningful tests, security review, or human approval. Do not install arbitrary third-party skill collections or duplicate hooks/commands without an explicit, scoped request and a compatibility review.

#### Gstack team workflow

- This repository includes the official `garrytan/gstack` skill pack at `.agents/skills/gstack/`.
- When a request matches Gstack, use its router and the applicable specialist workflow: planning, architecture, design, implementation checks, code review, QA, security, documentation, release, or retrospective.
- For substantial work, follow the Gstack sequence where applicable: think/plan, build, review, test, ship, and reflect. Use the smallest matching workflow for small changes.
- Use the full set of applicable Gstack capabilities rather than stopping after code generation: use planning and architecture reviews before complex work; design reviews for UI; build checks and test audits for implementation; code review and security review before handoff; QA for user-visible behavior; and release, canary, documentation, and retrospective workflows when shipping.
- Use Gstack’s independent-model or second-opinion review workflows when they are available and materially useful, especially for architecture, security, payment, authentication, or high-risk production changes. Record which model/reviewer ran and summarize disagreements; never present an unavailable or unexecuted review as completed.
- Prefer parallel specialist perspectives when the task has genuinely separate concerns, then reconcile them against the repository guides and actual code. Do not invoke every specialist or model for trivial edits, duplicate checks, or without the required host access, credentials, browser, dependencies, or user approval.
- Treat model output as review input, not authority. Verify recommendations against source code, tests, security requirements, and the user’s requested scope before implementing them.
- Treat Gstack as an advisory workflow layer. It must not override repository rules, host permissions, user approval, security controls, or the requirement to report actual test evidence.
- Do not claim that Gstack ran unless its instructions were actually loaded and executed. If a Gstack feature requires unavailable Bun, browser, CLI, or another host integration, state that limitation and use the closest available workflow.
- Do not enable Claude-specific hooks, team auto-update behavior, telemetry, browser integrations, or outside-model reviews unless explicitly requested and compatible with the current host.
- Keep Gstack source updates deliberate. Review changes before upgrading the vendored skill pack and never auto-commit installation changes.

### Non-negotiable execution rules

- Inspect before modifying.
- Never fabricate test results.
- Never expose secrets.
- Never make real payments during testing.
- Never weaken security controls or delete features to bypass failures.
- Never modify production data without explicit approval.
- Preserve existing functionality.
- Work systematically, prioritizing security, data integrity, payment correctness, and authentication.

### Mandatory GitHub CI verification & lockfile integrity

- Before pushing after any merge, dependency change, or backend/worker edit, verify `services/backend/extraction-worker/orvexa_core_rs/Cargo.lock` matches `Cargo.toml` by running `cargo test --manifest-path services/backend/extraction-worker/orvexa_core_rs/Cargo.toml --locked --lib`.
- Never blind-keep `--ours` / `--theirs` on `Cargo.lock` or `package-lock.json` during merge conflict resolution; always regenerate and re-verify with `--locked` / `npm ci`.
- Run `npm --prefix services/backend test` for backend changes and `npm --prefix apps/desktop run build` for desktop changes before committing.
- Keep `.github/workflows/backend-worker.yml`'s Docker smoke check on `/api/v1/health` (fast in-memory liveness check).

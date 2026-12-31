# HRJ MCP Server dashboard

The local dashboard is served at `http://192.168.8.133:8787/dashboard`
(server: `/home/hrj/hrj-mcp`, systemd unit `hrj-http`, data `data/hrj.sqlite`).
It is a LAN-only app with its own password login, **not** a bearer-token gate.

## Authentication

- `/api/dashboard/auth` (GET) returns `{ required, passwordIsDefault, version, readOnly }`.
  `required` reflects the saved setting in the `dashboard_auth` table, not the
  `dashboardRequireAuth` value in `config/settings.yaml` (that is only the
  default for a fresh database).
- When `required: true`, the browser shows a password form. The default password
  is `admin`. POST `/api/dashboard/login` with `{ "password": "..." }` returns a
  short-lived session token (`hrjs_...`) stored in `sessionStorage` as
  `hrj.token` and sent as `Authorization: Bearer <session>` on subsequent
  `/api/dashboard/*` calls. This session token is **different** from
  `HRJ_HTTP_TOKEN` in `.env`; do not paste the `.env` token into the login form.
- `/api/dashboard/logout` (POST) invalidates the session;
  `/api/dashboard/security` (POST) toggles `{ requireLogin: boolean }` or changes
  the password with `{ currentPassword, newPassword }`. A password change
  invalidates all sessions and returns the browser to the login screen.
- Without a valid session while login is required, `/api/dashboard/*` returns
  `401`, while `/dashboard` still serves the HTML shell so the login form can
  render. To check whether a page is actually logged in, read
  `/api/dashboard/auth` or `/api/dashboard/overview`, not the HTML status code.

## Verifying dashboard edits

- The HTTP server caches the dashboard static files (`app.js`, `styles.css`,
  `index.html`, logo) in memory at startup. After editing any of them, run
  `sudo systemctl restart hrj-http` before testing in the browser; otherwise the
  browser keeps getting the old bundle even with `cache-control: no-cache`.
- Run `npm test` in `/home/hrj/hrj-mcp` (40 tests) and `node --check
  dist/dashboard/public/app.js` after changes.
- End-to-end check: open `/dashboard`, submit `admin` in `#hrj-token` if the
  login card is shown, then inspect the DOM text for expected labels. Do not rely
  on `sessionStorage` from `page.evaluate()` in a different document context.

## Providers and client keys

- Page «🧠 Providers» (Arabic: «المزودين»): add named providers with URL and
  encrypted API key; import models from the provider or enter them manually;
  routing mode is «مخصص» (fixed provider + model) or «تلقائي» (failover).
- The server advertises one fixed, non-editable model name: **HRJ 3.5**.
  Client keys are created with one click (no label/name field) and shown once;
  the table shows only a masked key, last-used time, and a revoke button.
  Endpoint: `http://192.168.8.133:8787/v1`.
- Logs and audits live in the «📜 Audit» tab; approvals stay CLI-only.

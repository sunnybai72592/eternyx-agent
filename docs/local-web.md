# Local web workspace

Run npm ci --ignore-scripts then npm run web (Windows PowerShell: npm.cmd run web). Open http://127.0.0.1:4173 in a browser. Use sample data, compose a mission with either of the two existing computation tools, review, explicitly approve, and inspect actual server receipts. Ctrl+C stops the runtime. The browser uses a single volatile pending review; a new review supersedes the old one across tabs. Reviews expire after five minutes. Theme choice is saved locally in browser storage. No other user data is retained by the web interface.

The first working vertical slice uses native HTML/CSS/JS instead of the proposed React/TypeScript/Vite stack to preserve zero dependencies and avoid introducing a frontend build supply chain before the local flow is verified. A React migration is planned, not implemented. The interface intentionally omits unavailable features rather than simulating them.

The Node server binds IPv4 loopback only, serves a fixed asset allowlist, verifies exact Host and Origin and a per-process request token, sets restrictive CSP, bounds body size, uses strict JSON and Sentinel approval. This is a trusted local development workspace, NOT real authentication or a public web server. Do not expose it on a tunnel, proxy, or public interface. Other local processes are outside the threat boundary. No AI model planning, memory editor, accounts, hosted database, or cloud execution is connected in this UI. HTTP tests exercise genuine execution; interactive browser layout and accessibility still require acceptance.

Future: React/TypeScript frontend, explicit hosted authentication and RLS, separate eligible Supabase project or local Postgres development fallback, hosted worker authorization, Cloudflare static build and staging. No paid service, existing Universe project or credential is changed.

## Opening the workspace
Type http://127.0.0.1:4173/ directly into the browser address bar. User-initiated top-level document navigation from another site may also open the static landing page, including the exact `?utm_source=chatgpt.com` tracking suffix. This exception never applies to API routes, other assets, iframes or cross-site POST requests. Host, Origin, request token and mission approval checks remain unchanged. Browser-level private-network policies may still block external links; direct address entry is the reliable fallback.

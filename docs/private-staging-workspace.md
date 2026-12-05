# Private staging Mission Control workspace

The private Worker serves the redesigned workspace at the existing root. The public static preview and its build are separate and unchanged. The design adapts the Lovable reference without importing its auth, billing, mock modes, services, or data.

Ten changes in this milestone:

1. Branded sticky desktop header.
2. Three thumb-friendly bottom links on narrow screens.
3. Console, Missions, and Receipts landmarks with native anchor navigation.
4. Objective-first console with the existing deterministic planner.
5. A prominent fixed sample entry, alongside the existing advanced forms.
6. A staging status strip with refresh, freshness, and access-mode feedback.
7. A review panel that keeps the exact record beside approval controls.
8. A separate results panel with the existing downloadable receipt.
9. Focus visibility, a skip link, native disclosure controls, and a forced-colors fallback.
10. Workspace regressions for authenticated asset serving and the client-to-markup contract.

## Staging acceptance

Run the private Worker tests before deploying. Deploying the shell in admission mode requires no database migration, scheduler, auth change, or execution activation. On phone and desktop, verify that each navigation link reaches its section, that sign-in remains required, and that admission mode disables preparation and approval. Do not infer that execution is active from the redesign.

For a separately authorized active window: prepare the fixed sample, review the exact inputs, type the exact approval, close the tab, then reopen after a worker tick. Select the saved job and verify the two outputs and receipt download. Re-lock staging at the end. See the [private staging runbook](private-agent-staging.md) for the activation and closeout controls.

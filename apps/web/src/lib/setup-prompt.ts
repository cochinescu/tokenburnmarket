import { SYNC_SLOT_TIMES } from "@tokenburnmarket/core";

const PRODUCT_URL = "https://tokenburnmarket.vercel.app";

/**
 * The setup handoff shown to a new Builder. It gives the coding agent an
 * outcome to reach and checks to run, while leaving OS-specific service work to
 * the agent that can inspect the machine it is changing.
 */
export function agentSetupPrompt(handle?: string): string {
  const account = handle ? ` for @${handle}` : "";

  return `Set up tokenburnmarket on this machine${account}. Complete every check.

1. Check \`node --version\`. Install Node 22.15 or newer if needed. Run \`npm install --global tokenburnmarket@latest\` with a user-owned npm prefix. Never use sudo. Verify PATH with \`command -v tokenburnmarket\` (macOS/Linux) or \`Get-Command tokenburnmarket\` (PowerShell). Fix the prefix until it resolves outside an npx cache.
2. Run \`tokenburnmarket connect --server ${PRODUCT_URL}\`. Show the approval URL, code, and fingerprint. Wait for browser approval and confirm the account in the terminal if asked. Connection uploads usage. If upload fails, retry with \`tokenburnmarket sync\`, not connect.
3. Run \`tokenburnmarket daemon install\`; it installs and starts the service itself. Automatic sync runs at ${SYNC_SLOT_TIMES} while this computer runs. Use the installed CLI path.
4. Run \`tokenburnmarket status\` and check for version 0.6.0 or later. Run \`tokenburnmarket sync --dry-run\` to check the local estimate and runtime record count. Finish only when the account is connected, the background service is running and its latest log is clear of errors. If there is no eligible history and sync reports "Nothing to sync.", both sync values may stay "never". "Synced to" can also stay "never" when no records qualify. New scores require completed T3 Code turns or live Claude Code, Codex, Grok CLI and Antigravity responses matched to local history, or a server-fetched provider report. Report missing evidence separately from service errors.

Report the handle, device, last sync, number of runtime records and service status. Omit secrets. MCP is optional. Offer it after setup and change agent configuration only if I ask.

Upload only usage dates, model and agent names, token totals, cost estimates, per-turn counters and hashed identifiers. Keep prompts, paths, credentials, private keys and raw session IDs on this computer.`;
}

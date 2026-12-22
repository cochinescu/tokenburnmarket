import type { Metadata } from "next";
import Link from "next/link";
import { SYNC_SLOT_TIMES } from "@tokenburnmarket/core";
import { Glyph } from "@/components/ui/glyph";
import { AgentSetup } from "@/components/setup/agent-setup";
import { ManualSetup } from "@/components/setup/manual-setup";
import { CommandLine } from "@/components/ui/command-line";
import { agentSetupPrompt } from "@/lib/setup-prompt";

export const metadata: Metadata = {
  title: "Setup",
  description: "Give your coding agent one prompt to install tokenburnmarket and keep usage synced.",
  alternates: { canonical: "/docs/setup" },
};

/*
  Every command here matches packages/cli: what it prints, or the service
  names it installs. If the CLI changes, change this page in the same PR.
*/
const codexConfig = `[mcp_servers.tokenburnmarket]
command = "npx"
args = ["-y", "tokenburnmarket", "mcp"]`;

const claudeLiveConfig = `{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:47318/v1/logs",
    "OTEL_METRICS_INCLUDE_SESSION_ID": "false",
    "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false"
  }
}`;

const codexLiveConfig = `[otel]
log_sse_deltas = false
tool_result = { max_bytes = 0 }
exporter = { otlp-http = { endpoint = "http://127.0.0.1:47318/v1/logs", protocol = "json" } }`;

const grokLiveConfig = `export GROK_EXTERNAL_OTEL=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:47318`;

const agyLiveConfig = `export ANTIGRAVITY_OTEL_ENABLED=true
export ANTIGRAVITY_OTEL_LOGS_EXPORTER=otlp
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:47318
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE=true`;

export default function DocsSetupPage() {
  return (
    <article>
      <p className="eyebrow"><Glyph name="computer" size={16} />Setup</p>
      <h1 className="type-title mt-3">Connect a computer.</h1>
      <p className="page-intro mt-4">
        Run setup once on each machine where you code. Use collector 0.6.0 or later.
        New scores need matching runtime evidence from T3 Code, Claude Code, Codex, Grok CLI or Antigravity, or a provider report.
      </p>
      <p className="mt-3 text-sm text-muted">
        Supported T3 Code agents include Codex, Claude and{" "}
        <a className="inline-link" href="#antigravity">Antigravity (agy)</a>.
        Outside T3 Code, <a className="inline-link" href="#live">turn on live usage</a> for Claude Code, Codex, Grok CLI and Antigravity CLI.
        {" "}<Link href="/docs/verification" className="inline-link">Check what counts</Link>
      </p>
      <div className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-sm text-primary-text">
        <a href="#manual" className="hover:underline">New computer: manual setup</a>
        <a href="#update" className="hover:underline">Already connected: update and sync</a>
      </div>

      <div className="mt-8">
        <AgentSetup prompt={agentSetupPrompt()} showManual={false} />
      </div>

      <div className="signal-rail my-10" aria-hidden />

      <ManualSetup>
        <h2 className="type-label">1. install the CLI</h2>
        <p className="mt-3 text-[0.95rem] text-muted">
          Requires Node.js 22.15 or newer. Check your version, then install the CLI.
        </p>
        <div className="mt-4 grid max-w-[38rem] gap-2">
          <CommandLine command="node --version" />
          <CommandLine command="npm install --global tokenburnmarket@latest" />
        </div>
        <p className="mt-4 text-[0.95rem] text-muted">
          Use a user-owned npm prefix. Do not use sudo. Verify the installed command with{" "}
          <span className="type-data">command -v tokenburnmarket</span> on macOS/Linux or{" "}
          <span className="type-data">Get-Command tokenburnmarket</span> in PowerShell.
          Make sure the global executable directory is on your PATH and the command resolves
          outside an npx cache.
        </p>

        <h2 className="type-label mt-8">2. connect and approve this computer</h2>
        <div className="mt-4 max-w-[38rem]">
          <CommandLine command="tokenburnmarket connect" />
        </div>
        <p className="mt-3 text-[0.95rem] text-muted">
          Open the approval URL printed in the terminal and sign in with GitHub if asked. Match
          the browser fingerprint to the terminal, approve, then confirm the account in the terminal
          if asked. The code lasts ten minutes. The private key stays on this computer.
        </p>
        <p className="mt-3 text-[0.95rem] text-muted">
          Connection checks today and the previous six UTC days. Wait for the first upload
          to finish before continuing. If the upload fails, run{" "}
          <span className="type-data">tokenburnmarket sync</span>.
        </p>

        <h2 className="type-label mt-8">3. enable automatic sync and check it</h2>
        <div className="mt-4 grid max-w-[38rem] gap-2">
          <CommandLine command="tokenburnmarket daemon install" />
          <CommandLine command="tokenburnmarket status" />
        </div>
        <p className="mt-3 text-[0.95rem] text-muted">
          The daemon installs and starts a background service. It runs independently of your
          coding agent at {SYNC_SLOT_TIMES} while this computer is running. Check that the install
          reports success and that status shows your handle, this device, and a last sync time.
          On macOS, the install output shows the log path for checking sync errors.
        </p>
        <p className="mt-3 text-[0.95rem] text-muted">
          If this computer has no eligible history, &quot;Synced to&quot; and &quot;Last sync&quot; may show &quot;never&quot;.
          Run <span className="type-data">tokenburnmarket sync --dry-run</span> to see local estimates and the number of runtime records.
          A connected service can keep running while you wait for a qualifying turn.
        </p>
        <p className="mt-3 text-[0.95rem] text-muted">
          Reconnecting a machine keeps its device. If you connected one machine more than once
          before, mark those devices as the same machine in{" "}
          <Link href="/settings" className="inline-link">
            settings
          </Link>
          . Each day then counts once for that machine.
        </p>
      </ManualSetup>

      <div className="signal-rail my-10" aria-hidden />

      <section id="update" className="scroll-mt-20">
        <h2 className="type-heading">Already connected? Update and sync.</h2>
        <p className="mt-3 text-[0.95rem] text-muted">
          Run these on every computer you already connected. Update installs the latest version
          with the package manager you used the first time, and restarts the daemon on macOS and
          Linux. Then install the background service. A computer set up with MCP only does not
          have one yet, and running it again on one that does is safe.
        </p>
        <div className="mt-4 grid max-w-[38rem] gap-2">
          <CommandLine command="tokenburnmarket update" />
          <CommandLine command="tokenburnmarket daemon install" />
        </div>

        <h3 className="type-label mt-8">if update does not run</h3>
        <p className="mt-3 text-[0.95rem] text-muted">
          If <span className="type-data">update</span> is an unknown command or says it cannot
          update itself, install the latest CLI with the package manager you used the first time,
          shown here for npm. Then reinstall the service so it runs the new version. On macOS
          that also restarts it.
        </p>
        <div className="mt-4 grid max-w-[38rem] gap-2">
          <CommandLine command="npm install --global tokenburnmarket@latest" />
          <CommandLine command="tokenburnmarket daemon install" />
        </div>
        <p className="mt-3 text-[0.95rem] text-muted">On Linux, restart the user service.</p>
        <div className="mt-3 max-w-[38rem]">
          <CommandLine command="systemctl --user restart tokenburnmarket" />
        </div>

        <h3 className="type-label mt-8">windows</h3>
        <p className="mt-3 text-[0.95rem] text-muted">
          Neither path restarts the scheduled task. Stop it, wait until Task Scheduler no longer
          shows it as Running, then start it. If it was not running, only start it.
        </p>
        <div className="mt-4 grid max-w-[38rem] gap-2">
          <CommandLine command="schtasks /End /TN tokenburnmarket" />
          <CommandLine command="schtasks /Run /TN tokenburnmarket" />
        </div>

        <h3 className="type-label mt-8">sync and check</h3>
        <p className="mt-3 text-[0.95rem] text-muted">
          Retry the seven-day evidence window, then let the daemon keep it current.{" "}
          <span className="type-data">status</span> shows the version and says when a newer one
          is available.
        </p>
        <div className="mt-4 grid max-w-[38rem] gap-2">
          <CommandLine command="tokenburnmarket sync --all" />
          <CommandLine command="tokenburnmarket status" />
        </div>
        <p className="mt-3 text-[0.95rem] text-muted">
          If sync says &quot;Not connected&quot;, complete{" "}
          <a href="#manual" className="inline-link">the connection steps above</a>
          {" "}first, then retry. Restart agent sessions that use MCP after updating.
        </p>
        <h3 className="type-label mt-8">fix your history</h3>
        <p className="mt-3 text-[0.95rem] text-muted">
          Run <span className="type-data">tokenburnmarket sync --all --dry-run</span> on each computer to
          look for local estimates and runtime records. Only a sync tells you what counted.
          Earlier scores keep their original values.
        </p>
        <p className="mt-3 text-[0.95rem] text-muted">
          If you connected one machine more than once, open{" "}
          <Link href="/settings" className="inline-link">
            settings
          </Link>{" "}
          and set its devices to the same machine.
        </p>
      </section>

      <div className="signal-rail my-10" aria-hidden />

      <section id="live" className="scroll-mt-20">
        <h2 className="type-heading">Score agents used outside T3 Code</h2>
        <p className="mt-3 text-[0.95rem] text-muted">
          This needs collector 0.7.0 or later. T3 Code turns count on their own. To count Claude Code, Codex, Grok CLI and Antigravity CLI used
          directly, let them report each
          response to the daemon. Add this to <span className="type-data">~/.claude/settings.json</span>:
        </p>
        <pre className="type-data mt-4 max-w-[38rem] overflow-x-auto rounded-(--radius-panel) border border-border bg-surface-sunken p-4 text-[0.88rem] text-foreground">
          {claudeLiveConfig}
        </pre>
        <p className="mt-5 text-[0.95rem] text-muted">
          And this to <span className="type-data">~/.codex/config.toml</span>:
        </p>
        <pre className="type-data mt-4 max-w-[38rem] overflow-x-auto rounded-(--radius-panel) border border-border bg-surface-sunken p-4 text-[0.88rem] text-foreground">
          {codexLiveConfig}
        </pre>
        <p className="mt-5 text-[0.95rem] text-muted">
          For Grok CLI, set these in the shell that starts it. They were found working on grok 1.0.112:
        </p>
        <pre className="type-data mt-4 max-w-[38rem] overflow-x-auto rounded-(--radius-panel) border border-border bg-surface-sunken p-4 text-[0.88rem] text-foreground">
          {grokLiveConfig}
        </pre>
        <p className="mt-5 text-[0.95rem] text-muted">
          For Antigravity CLI (agy), set these in the same place. Google does not document these
          switches. They were found working on agy 1.6.1.
        </p>
        <pre className="type-data mt-4 max-w-[38rem] overflow-x-auto rounded-(--radius-panel) border border-border bg-surface-sunken p-4 text-[0.88rem] text-foreground">
          {agyLiveConfig}
        </pre>
        <p className="mt-5 text-[0.95rem] text-muted">
          Restart the agents, then check that <span className="type-data">tokenburnmarket status</span> says the
          daemon is listening. If you already send telemetry to a collector of your own, these lines replace the
          logs endpoint and drop the session and account ids from Claude Code&apos;s metrics too.
        </p>
        <p className="mt-3 text-[0.95rem] text-muted">
          The telemetry goes only to 127.0.0.1, your own computer. The daemon keeps the time and a hash of each
          response, and for Grok its token counts, and drops the rest. Claude Code, Codex and Grok put your account
          email in these events, with no setting to leave it out. The daemon never stores, logs or uploads it. If you stop using the daemon, remove these
          lines.{" "}
          <a href="https://github.com/formidable-oss/tokenburnmarket/blob/main/packages/cli/README.md#score-agents-used-outside-t3-code" className="inline-link">
            What each agent sends
          </a>
        </p>
        <p className="mt-3 text-[0.95rem] text-muted">
          Earlier work has no live record and does not score.
        </p>
      </section>

      <div className="signal-rail my-10" aria-hidden />

      <section id="antigravity">
        <h2 className="type-heading">Checking Antigravity (agy)</h2>
        <p className="mt-3 text-muted">
          T3 Code can keep Antigravity conversations in a separate profile. The collector looks there
          as well as in the usual Antigravity folders. It uses ccusage 20.1.4 by default.
          On a connected device, finish a turn and check the local estimate without uploading.
        </p>
        <div className="mt-4 max-w-[38rem]"><CommandLine command="tokenburnmarket sync --dry-run" /></div>
        <p className="mt-4 text-muted">
          If local usage is missing, check the account running the service. A custom T3 Code home
          needs <span className="type-data">T3CODE_HOME</span> in that environment.
          Setting <span className="type-data">ANTIGRAVITY_DATA_DIR</span> overrides automatic discovery,
          including T3 profiles. Remove a stale override or point it to your actual data folder.
        </p>
        <p className="mt-3 text-muted">
          If local tokens appear but your score is lower, each completed T3 turn must match its individual responses.
          Partial turns and unmatched standalone logs earn no score.
          The server applies standard model prices to the matching subset.
        </p>
      </section>

      <div className="signal-rail my-10" aria-hidden />

      <h2 className="type-heading">Add MCP to your agent (optional)</h2>
      <p className="mt-3 text-[0.95rem] text-muted">
        Add the MCP server to Claude Code or Codex for the tools below. While the agent session is
        running, MCP syncs on the same schedule as the daemon: {SYNC_SLOT_TIMES}.
        The daemon keeps syncing when your agent is closed.
      </p>
      <div className="mt-4 max-w-[38rem]">
        <CommandLine command="claude mcp add tokenburnmarket -- npx -y tokenburnmarket mcp" />
      </div>
      <p className="mt-5 text-[0.95rem] text-muted">
        Codex gets the same from <span className="type-data">~/.codex/config.toml</span>:
      </p>
      <pre className="type-data mt-4 max-w-[38rem] overflow-x-auto rounded-(--radius-panel) border border-border bg-surface-sunken p-4 text-[0.88rem] text-foreground">
        {codexConfig}
      </pre>
      <p className="mt-5 text-[0.95rem] text-muted">
        Run <span className="type-data">tokenburnmarket sync</span> or ask your agent to call{" "}
        <span className="type-data">sync_usage</span> to upload now, outside the automatic schedule.
        {" "}<span className="type-data">tokenburnmarket mcp setup</span> prints both configurations.
      </p>

      <h3 className="type-label mt-8">MCP tools</h3>
      <table className="mt-6 w-full border-collapse text-left text-[0.92rem]">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="type-label py-2 pr-4 font-normal">
              tool
            </th>
            <th scope="col" className="type-label py-2 font-normal">
              what it does
            </th>
          </tr>
        </thead>
        <tbody className="text-muted">
          {[
            ["sync_usage", "uploads this machine's usage and reports what the server made of it"],
            ["my_stats", "today, this week and this month of spend and tokens, credits, trust"],
            ["my_communities", "the communities you belong to"],
            ["list_markets", "open markets you can trade, with the price of every outcome"],
            ["place_bet", "quotes a trade, and places it only with confirm: true"],
          ].map(([tool, what]) => (
            <tr key={tool} className="border-b border-border-faint">
              <td className="type-data py-2.5 pr-4 align-top text-foreground">{tool}</td>
              <td className="py-2.5 align-top">{what}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-5 text-[0.95rem] text-muted">
        <span className="type-data">place_bet</span> never spends without{" "}
        <span className="type-data">confirm: true</span>. Called without it, it prices the trade
        against the live book, writes nothing, and returns the cost, the average price and where
        the price would land. See{" "}
        <Link href="/docs/markets" className="inline-link">
          markets
        </Link>{" "}
        for what happens when the price moves between the quote and the fill.
      </p>
      <p className="mt-3 text-[0.95rem] text-muted">
        A new device can only quote. To let your agent place bets, tick the box when you approve
        the device, or allow bets for it in{" "}
        <Link href="/settings" className="inline-link">
          settings
        </Link>
        .
      </p>

      <div className="signal-rail my-10" aria-hidden />

      <h2 className="type-heading">Sync and service reference</h2>
      <p className="mt-3 text-[0.95rem] text-muted">
        Setup is complete once this computer is connected and its background service is running.
        Use these commands when you need to inspect or sync usage manually. The collector sends usage dates,
        model and agent names, local estimates, token totals, per-turn counters and hashed identifiers.
        Your prompts, paths and raw session IDs stay local.
      </p>
      <dl className="mt-4 grid max-w-[38rem] grid-cols-1 gap-5 text-[0.95rem] text-muted">
        <div>
          <dt><CommandLine command="tokenburnmarket sync" /></dt>
          <dd className="mt-2">Checks recent days for changes within the evidence window.</dd>
        </div>
        <div>
          <dt><CommandLine command="tokenburnmarket sync --since 7" /></dt>
          <dd className="mt-2">The last seven days.</dd>
        </div>
        <div>
          <dt><CommandLine command="tokenburnmarket sync --all" /></dt>
          <dd className="mt-2">
            Retries all seven eligible UTC days. Older local history cannot add new scores.
          </dd>
        </div>
        <div>
          <dt><CommandLine command="tokenburnmarket sync --dry-run" /></dt>
          <dd className="mt-2">Shows local estimates and the runtime record count without uploading. Only a sync confirms what counted.</dd>
        </div>
        <div>
          <dt><CommandLine command="tokenburnmarket sync --quiet" /></dt>
          <dd className="mt-2">Prints nothing unless something went wrong. For cron lines and scripts.</dd>
        </div>
        <div>
          <dt><CommandLine command="tokenburnmarket status" /></dt>
          <dd className="mt-2">Handle, device, server, and the last day synced from this machine.</dd>
        </div>
      </dl>

      <h3 className="type-label mt-8">background service</h3>
      <p className="mt-3 text-[0.95rem] text-muted">
        If you followed the setup above, the daemon is already installed. Its lock file allows
        one copy per computer.
      </p>
      <div className="mt-4 grid max-w-[30rem] gap-2">
        <CommandLine command="tokenburnmarket daemon install" />
        <CommandLine command="tokenburnmarket daemon install --dry-run" />
      </div>
      <p className="mt-4 text-[0.95rem] text-muted">
        <span className="type-data">daemon install</span> creates and starts the per-user
        LaunchAgent, systemd service, or Windows scheduled task. The dry run previews the service
        definition and changes nothing.
      </p>

      <div className="signal-rail my-10" aria-hidden />

      <h2 className="type-heading">Where things are stored</h2>
      <p className="mt-3 text-[0.95rem] text-muted">
        Config lives in the platform config directory:{" "}
        <span className="type-data">~/Library/Application Support/tokenburnmarket</span> on macOS,{" "}
        <span className="type-data">%APPDATA%\tokenburnmarket</span> on Windows,{" "}
        <span className="type-data">$XDG_CONFIG_HOME/tokenburnmarket</span> on Linux, falling back
        to <span className="type-data">~/.config/tokenburnmarket</span> when XDG_CONFIG_HOME is unset
        or relative. It holds a device token and a private key, and is written owner-only.
      </p>
      <p className="mt-3 text-[0.95rem] text-muted">
        <span className="type-data">TBM_SERVER</span> points the collector at another server, the
        same as <span className="type-data">--server</span>.{" "}
        <span className="type-data">TBM_CCUSAGE</span> names a local ccusage command to run instead
        of the tested ccusage version the collector fetches with npx.{" "}
        <span className="type-data">npx tokenburnmarket --help</span> lists every command.
      </p>
    </article>
  );
}

# tokenburnmarket

Connect your machine to [tokenburnmarket](https://tokenburnmarket.vercel.app), sync what
your coding agents burned, and trade the markets from inside the agent you are
already talking to.

New scoring requires **0.6.0 or later**. The server counts completed T3 Code
turns and live Claude Code, Codex, Grok CLI or Antigravity CLI responses that
match local history, or a
matching report it fetches for a dedicated organization API key. A transcript or
a signed total alone is insufficient. Earlier scores stay in place.

Uploads contain UTC dates, agent and model names, token totals, local cost
estimates, per-turn counters and hashed identifiers. For Claude Code, Codex and
Antigravity used outside T3 Code the counters are per API response, which shows a
finer pattern of your day than T3 turns do. Prompts, raw session IDs, credentials and
file paths stay local.

## Connect

Requires Node.js 22.15 or later.

```
npm install --global tokenburnmarket@latest
tokenburnmarket connect
```

Verify `command -v tokenburnmarket` resolves before connecting. If it does not,
use a user-owned npm prefix whose bin directory is on your `PATH`.

It prints a short code and a URL. Approve it in the browser and this machine is
bound to your account, then it runs the first sync and prints where to see
yourself. The private key it generates never leaves the machine.

In a terminal, `connect` asks before it connects the machine to the account that
approved the code, because anyone signed in can approve a code they can see.

Running `connect` again on a connected machine keeps its key, so the server keeps
the same device and the machine's history counts once. A device you revoked in
Settings is not brought back: connecting with its key makes a new device, and
the revoked one keeps the usage it uploaded. A key that another account's device
still uses cannot be approved until that device is revoked. If you connected one machine more
than once with an older version, open Settings on the site and set those devices
to the same machine.

## Keep it synced

```
tokenburnmarket daemon install
tokenburnmarket daemon install --dry-run
```

`daemon install` creates and starts the per-user LaunchAgent, systemd service,
or Windows scheduled task. The daemon syncs on the shared sync slots, 00:00,
06:00, 12:00 and 18:00 UTC, while the computer runs, whether or not an agent is
open. Every machine syncs in the same few minutes so the database behind the
site only wakes four times a day, which is what keeps it cheap to run. Boards
therefore move every six hours; run `sync` to count today now.

The daemon is a foreground loop, one per machine, held by a lock file. The dry
run previews the service definition and changes nothing. It refuses to persist
an executable from a temporary npx cache.

## Score agents used outside T3 Code

This needs **0.7.0 or later**. T3 Code turns count on their own. To count Claude Code, Codex, Grok CLI and
Antigravity CLI used directly, let them report each response to the daemon. Add this to `~/.claude/settings.json`:

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:47318/v1/logs",
    "OTEL_METRICS_INCLUDE_SESSION_ID": "false",
    "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false"
  }
}
```

And this to `~/.codex/config.toml`:

```toml
[otel]
log_sse_deltas = false
tool_result = { max_bytes = 0 }
exporter = { otlp-http = { endpoint = "http://127.0.0.1:47318/v1/logs", protocol = "json" } }
```

For Grok CLI, set these in the shell that starts it, for example in `~/.zshrc`.
They are from Grok's monitoring guide and were found working on grok 1.0.112.
The guide also lists `[telemetry] otel_*` keys for `~/.grok/config.toml`. Those
were not tried here.

```sh
export GROK_EXTERNAL_OTEL=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:47318
```

The `OTEL_*` names are shared. Another program started from the same shell that
reads them will send its telemetry to the daemon too, which drops what it does
not know.

For Antigravity CLI (`agy`), set these in the same place. Google does not
document these switches. They were found working on agy 1.6.1 and another
version may ignore them.

```sh
export ANTIGRAVITY_OTEL_ENABLED=true
export ANTIGRAVITY_OTEL_LOGS_EXPORTER=otlp
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:47318
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE=true
```

Restart the agents and check `tokenburnmarket status`: "Live usage" says whether
the daemon is listening and when it last recorded a response. If you already
send telemetry to a collector of your own, these lines replace the logs endpoint
and drop the session and account ids from Claude Code's metrics too.

A sync sends a response only if the local
transcript has it at the same time, with the same model and token counts. Each
report counts for one response. Grok transcripts only total each turn, and name
its prompt differently from the events. A Grok turn counts when the responses
reported for one prompt in that session are as many as the turn billed and add up
to it exactly. A turn that used two models, or that billed a response Grok did not
report, does not score. Work done before you turn this on, or while the
daemon is off, has no live record and does not score. Neither does Claude Code
behind a proxy (`ANTHROPIC_BASE_URL`) that drops the `request-id` header, because
its events cannot be matched.

What happens to the telemetry:

- It goes to `127.0.0.1`, your own computer, and nowhere else.
- The daemon keeps the time and a hash per response, and drops everything else.
  The hash covers the request, thread or response id, the model and the token
  counts. For Grok it keeps the token counts themselves, a hash of the session id
  and model, and a hash of the session and prompt ids.
- Claude Code, Codex and Grok put your account email in their events, and none has
  a setting to leave it out. The daemon never stores, logs or uploads it.
- The lines above turn off what can be turned off: the session and account ids in
  Claude Code, and tool output in Codex. Prompt text is off by default in both.
- The daemon also receives and drops the rest of what they send. Claude Code: the
  organization id, a random user id, your plan, and plugin, hook, tool and some MCP
  server names. Codex: the account id, the computer's name, the list of MCP
  servers, and tool names with their arguments, such as the commands it runs.
  Grok: your user and team ids, session and prompt ids, prompt and response
  lengths, and tool and MCP server events. Prompt text, tool arguments and tool
  output are off unless you turn them on. Antigravity: conversation and execution ids, and
  step, hook and error events. It also tries to send traces. The daemon refuses
  those without reading them, so what they hold has not been checked.

One risk is left. While the daemon is not running, another program could listen on
port 47318 and receive the events. It would have to be running on your computer
already, and a program running as you can read your agents' local history anyway.
If you stop using the daemon, remove the lines.

## Add MCP (optional)

```
claude mcp add tokenburnmarket -- npx -y tokenburnmarket mcp
```

This gives Claude Code the trading tools below. While the agent runs, the MCP
server also syncs on the same slots, and the agent can call `sync_usage` to
count today now. Codex gets the same from `~/.codex/config.toml`:

```toml
[mcp_servers.tokenburnmarket]
command = "npx"
args = ["-y", "tokenburnmarket", "mcp"]
```

`tokenburnmarket mcp setup` prints both again.

## Sync by hand

```
tokenburnmarket sync            # the days since the last sync
tokenburnmarket sync --since 7  # the last seven days
tokenburnmarket sync --all      # retry all seven eligible UTC days
tokenburnmarket sync --dry-run  # local estimates and coverage, no upload
tokenburnmarket status          # what is stored on this machine
```

Manual sync works outside automatic slots. A sync uploads changed days and
rechecks recent ones. The server accepts today and the previous six UTC days,
matching its retention of individual receipts and replay checks. Repeating an
upload does not add the same work twice. `--review-history` still aliases `--all`.
For local estimates outside that window use `sync --all --dry-run`.

## Check your score

```sh
tokenburnmarket update
tokenburnmarket sync --dry-run
tokenburnmarket sync --all
tokenburnmarket daemon install
```

The preview shows local estimates and how many runtime records were found.
The upload shows the server value per row. The total is the counted amount
for those rows, not an increase to your balance. A refused row contributes
zero to the upload result and leaves any previously scored usage unchanged.
A device can stay connected without any qualifying rows.

The collector reads completed Codex, Claude and Antigravity turns from T3
Code's local `statev2.sqlite`. It uses `turnTokenUsage`, skips partial and
ambiguous turns, and matches the counters to history by UTC day and model.
Antigravity responses must also agree with the completed turn in the same
native thread. Usage outside the matched portion earns no score. Missing
runtime records may mean the tool is unsupported, the local profile was
unavailable, or no eligible turn has completed yet.

Responses reported to the daemon are matched with local history, one report to
one response. If T3 Code covers the same day and model, the fuller source
counts and the two are never added.

Both local sources can be edited. A runtime score means they agreed. Only a
provider score has independent confirmation. An operator can assign a dedicated
OpenAI or Anthropic organization API key to a device for closed-day checks.
Keep admin credentials off the device. Consumer subscriptions do not provide
that confirmation.

The server applies versioned standard model rates. Provider invoices may
include speed or long-context premiums, discounts and other adjustments.
Unknown model prices do not earn points. Group reconnections of the same
machine in Settings to keep one score per machine.

## Usage sources

The collector uses ccusage 20.1.4 for Claude Code, Codex, Grok, Pi, OpenCode,
Antigravity, Gemini CLI, Copilot CLI, and its other supported agents. It uses an
isolated ccusage configuration so project settings cannot hide costs or filter
the sync window. It disables ccusage telemetry. Set source directories with
the environment variables below.

Antigravity CLI (`agy`) appears as `antigravity`. The collector discovers
[Antigravity conversation databases](https://ccusage.com/guide/antigravity/)
in the standard locations, including T3 Code and Orca profiles. For T3 Code
it checks both `~/.t3` and `T3CODE_HOME`, under
`{userdata,dev}/providers/antigravity/*/antigravity-acp/conversations/`.
Set `ANTIGRAVITY_DATA_DIR` to restrict the scan to specific profiles.

The collector checks Antigravity's local SQLite metadata against every
model's input, cache and visible output counts and the complete UTC day total.
When they agree, it includes per-model reasoning and hashes of response IDs.
A copied profile counts once. When the metadata is incomplete or changes
during the scan, only local estimates remain available. Existing scored
usage stays in place. Reasoning may be missing on multi-model days.
After upgrading, use `tokenburnmarket sync --all --dry-run` to check for
previously missing days, then `tokenburnmarket sync --all` to send them.

Cursor estimates use its dashboard API with a saved Cursor CLI login. This
includes account usage from other machines. Credentials go only to Cursor.
These estimates alone do not qualify for scoring.

The collector reads Codex archives and compressed logs. Codex rollouts that record
only a model alias, such as the auto-review subagent's `codex-auto-review`, take the
model ccusage priced that session under, read from `ccusage codex session`.
It counts reasoning once and restores OpenCode reasoning from the local database
or legacy message files.
OpenCode, Pi and other file-only sources remain available as local estimates.
A receipt stream alone no longer qualifies a new upload.

Compare reports over the same UTC dates. T3 Code can use another timezone, retain
deleted transcripts, and price historical requests differently. For other agents,
set any custom account directories explicitly. Missing model prices produce a
warning. Some Gemini CLI reports omit tokens from model breakdowns. The collector
recovers them for one model and warns when attribution is ambiguous.

## MCP tools

Five tools:

| tool | what it does |
| --- | --- |
| `sync_usage` | uploads this machine's usage and reports what the server made of it |
| `my_stats` | today, this week and this month of spend and tokens, credits, trust |
| `my_communities` | the communities you belong to |
| `list_markets` | open markets you can trade, with the price of every outcome |
| `place_bet` | quotes a trade, and places it only with `confirm: true` |

`place_bet` never spends without `confirm: true`. Called without it, it prices
the trade against the live book, writes nothing, and returns the cost, the
average price and where the price would land, so the person can decide. Prices
move, so a quote is an offer, not a promise: the server re-prices under a lock
and refuses a fill that drifted too far.

A new device can only quote. To let your agent place bets, tick the box when you
approve the device, or allow bets for it in Settings on the site.

Credits are play money. A winning share pays 1 credit.

## Updates

```
tokenburnmarket update            # install the latest version
tokenburnmarket update --dry-run  # print the command, run nothing
tokenburnmarket --version
```

`update` reinstalls the package with the package manager that installed it:
npm, bun, pnpm or yarn. It then restarts the daemon, if one is installed.
Agent sessions keep the MCP server they started with, so restart them too.

On macOS and Linux, pnpm services use the global launcher so later updates
can change the package directory. After the first upgrade from 0.3.0, run
`tokenburnmarket daemon install` once to replace an older service definition.

The CLI asks the npm registry for the latest version at most once a day. When
a newer one is out, `sync`, `status` and `connect` print one line on stderr,
and the MCP server adds the line to the first tool answer of each session so
the agent tells you. The daemon installs the update after its next sync, then
exits so launchd or systemd starts it again on the new version. A Windows task
keeps running the old version until the next logon. Checks never call the
tokenburnmarket server, and they are off in CI.

## Environment

| variable | what it does |
| --- | --- |
| `TBM_SERVER` | the server to talk to, same as `--server` |
| `TBM_CCUSAGE` | a local ccusage command to run instead of the tested `ccusage@20.1.4` |
| `CLAUDE_CONFIG_DIR` | comma-separated Claude Code config directories |
| `CODEX_HOME` | comma-separated Codex homes, including archives or separate T3 accounts |
| `OPENCODE_DATA_DIR` | comma-separated OpenCode data directories |
| `ANTIGRAVITY_DATA_DIR` | comma-separated Antigravity data roots or conversation directories, replacing all defaults |
| `T3CODE_HOME` | T3 Code home containing `userdata` or `dev`. Defaults to `~/.t3` |
| `ORCA_USER_DATA_PATH` | additional Orca data root to search for Antigravity sessions |
| `PI_AGENT_DIR` | comma-separated Pi session directories for ccusage |
| `PI_CODING_AGENT_SESSION_DIR` | Pi session directory, used when `PI_AGENT_DIR` is absent |
| `PI_CODING_AGENT_DIR` | Pi agent home, with usage under `sessions/` |
| `GROK_HOME` | Grok config directory containing `sessions/`; defaults to `~/.grok` |
| `AGENT_CLI_CREDENTIAL_STORE` | Cursor credential mode; `file` uses its saved auth file, `memory` disables account collection |
| `TBM_NO_UPDATE_CHECK` | set to anything to stop checking npm for a newer version |
| `TBM_NO_AUTO_UPDATE` | set to anything to keep the daemon to a log line instead of updating itself |

Receipt streams are supported for Claude Code, Codex, Grok, Pi, OpenCode, Antigravity, and Cursor. Grok receipts
come from completed turns in `sessions/**/updates.jsonl`. Receipts help identify
duplicates. New scores also require runtime or provider evidence.

On macOS and Linux, `daemon install` preserves source directories from the current
environment. Run it again after you change those directories. It does not copy API
keys into the service definition.

Config lives in the platform config directory: `~/Library/Application Support/tokenburnmarket`
on macOS, `%APPDATA%\tokenburnmarket` on Windows, `$XDG_CONFIG_HOME/tokenburnmarket`
elsewhere. It holds a device token and a private key, and is written owner-only.

`npx tokenburnmarket --help` lists every command.

## Releasing

```sh
cd packages/cli
npm publish
```

`prepublishOnly` runs check, test and build first. Bump `version` in
`package.json` before, and `npm pack --dry-run` prints what would ship.

Licensed under the MIT + NO CLAUDE License (`MITNC-1.0`), see
[`LICENSE`](https://github.com/formidable-oss/tokenburnmarket/blob/main/LICENSE).
Versions published before the switch stay available under the MIT License.

### Process lifecycle

MCP servers stop when the client closes stdin or their parent exits, cancelling
active collection. Each ccusage command has a five-minute limit; shutdown and
timeout terminate its process tree. Sync uploads time out after one minute.
MCP startup, manual sync, and the daemon share a per-config lock, so only one
usage scan runs at a time. Locks left by exited processes recover automatically.

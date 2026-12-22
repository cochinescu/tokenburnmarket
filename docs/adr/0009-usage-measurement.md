# ADR 0009 — Scoring from runtime observations and provider reports

Accepted 2026-12-20. Changes the ingestion rules in ADRs 0003, 0005, 0006 and 0007.

## Decision

A signed file total no longer qualifies for new scoring. A device signature identifies the uploader. A local file, its receipt hashes and a price can all be changed together. Changing the daily total or price alone must never raise the score.

Collector 0.6.0 sends signed v2 pages. A v1 upload receives HTTP 426 with an upgrade instruction. The service validates the device, signature, clock, daily keys and collector consistency before measuring candidates. The wire format accepts no decision, trust flag, price version, provider credentials or custom endpoint.

The server prices only eligible counters. It writes one row per device, UTC day, agent and model. Boards, mints and markets consume the existing deduplicated values. A refused upload earns zero, creates no scoring row and leaves already accepted numbers alone. A valid collection with no eligible evidence updates the device contact time without advancing its day cursor. Refusal is distinct from a finding of abuse.

## Evidence

- **Runtime.** T3 Code captures provider events as work happens. The collector reads completed main-agent `turnTokenUsage` records from the read-only local projection. It skips context snapshots, local commands, partial or ambiguous records and turns crossing midnight. It hashes the native session and turn identity, converts inclusive counts to disjoint counters and groups them by UTC day, agent and model. It excludes other usage to avoid adding child turns twice. See [Codex](https://github.com/pingdotgg/t3code/blob/10f21c43a8df02b00219475367ed28236777f813/apps/server/src/provider/CodexTurnTokenUsage.ts) and [Claude](https://github.com/pingdotgg/t3code/blob/10f21c43a8df02b00219475367ed28236777f813/apps/server/src/provider/ClaudeTurnTokenUsage.ts).
- **Live responses.** Claude Code, Codex, Grok CLI and Antigravity CLI used outside T3 Code can export an OpenTelemetry event for each API response, as OTLP/JSON or, for Grok and Antigravity, protobuf. The daemon receives them on loopback and stores the event time and one hash per response, over the native ID, the model and the exact counters. It drops every other attribute, including the account email, without storing or logging it. Claude Code reports its request ID. Codex reports no response ID, so its hash uses the thread ID. At sync each recorded event can confirm at most one transcript response, with the same hash and written within a minute of the event. Copies, a changed model and a changed day therefore stay unconfirmed. The recorded hashes sit in the owner's config directory and can be edited like a transcript, so this has the same trust boundary as the T3 runtime tier. For one day and model the collector sends whichever source is fuller, never both, because T3 Code may be running the same agent.
- **Grok turns.** The transcript totals each turn and its prompt ID does not appear in the events. A line therefore hashes the session and model, and keeps the counters with a hash of the event's session and prompt IDs. A turn is confirmed when the reports of one such prompt number its model calls, sum exactly to its counters and end within a minute of it. The model names are related only by the server's Grok build rule. A turn billing two models stays unconfirmed. The runtime record is named after the reported prompt, so renaming a transcript turn does not make a new one. A Grok receipt covers a whole turn, so the server allows it more input than a receipt for one response.
- **Antigravity responses.** The report and the conversation database share the response ID. A match on ID, model, counters and time sends the same record a T3 Code turn would. A row the collector cannot reconcile with ccusage, such as one named `model_placeholder_…`, has no responses to confirm.
- **Local reconciliation.** The server compares disjoint inputs, both caches and output against the corresponding ccusage history. For a report with no reasoning breakdown, output includes reasoning. Only the sum of supported observations scores. Antigravity additionally requires a complete match to the actual responses within a unique native thread interval. Its replay checks use the response identity because turn references can be weak. The device owner controls both local sources. The runtime tier resists transcript-only inflation but cannot authenticate a malicious collector.
- **Provider.** A server-fetched report for a dedicated organization key can confirm a closed UTC day. Key ID, date, exact model and all comparable counters must match. Provider output includes reasoning. Server pricing uses that combined figure once. No consumer subscription or local report receives independent status. A conflicting report refuses the new submission. If no report is available, a qualifying runtime measurement can still count at its own tier. A runtime upload cannot replace provider-confirmed usage.
- **Legacy.** Existing usage keeps its figures, original trust level and credit history. A closed legacy day on that device stays unchanged. Grouping a sibling device cannot displace the historical reading with a partial runtime observation. On the transition day a smaller runtime subset cannot replace a larger legacy reading. Only the migration assigns legacy status in production. Dropping the database default prevents older deployed code from writing new legacy totals.

A measurement is separate from the existing trust level. The profile and `/api/me/stats` show the sources separately. A verified badge can include locally checked usage. Only the provider tier reflects an independent source.

## Replay protection and privacy

No prompts, raw message or session IDs, local paths or provider credentials go in a sync. Runtime evidence contains only hashed identities and counters in a signed day. The server stores a hash and a digest binding it to one owner, device, model, date and set of counters. The primary key prevents concurrent cross-account claims. Matching retries are idempotent. Daily receipt fingerprints continue to identify historical copies.

New scoring is limited to the seven UTC days for which individual receipts can be checked. The midnight mint job expires turn claims with the receipts, with no additional scheduled database wake. `sync --all --dry-run` can still inspect older local estimates. An operator's `confirmed_synthetic` invalidation is final for normal review, sync and nightly restores. Corrections require a [separate, audited operator action](../usage-review.md). Missing evidence, high volume and price differences cannot establish cheating.

## Prices

`apps/web/src/lib/usage-rates.json` pins a LiteLLM revision and source digest. The server multiplies each disjoint counter by its standard rate and rounds the combined cost once to six decimals. Unknown prices receive no score. The result is a comparable estimate. Invoices may include discounts, context tiers, speed premiums and other charges. Never import new prices during sync or build. For an update, review the revision and checksum in `apps/web/scripts/refresh-usage-pricing.mjs`, run the script, inspect the diff and run the pricing tests.

## Optional independent reporting

Leave the three `TBM_*` settings in `.env.example` blank unless reporting has been explicitly configured. The server accepts one dedicated key per provider per device. Use a distinct dedicated key and key ID per assignment and never reassign one during the evidence window. Store only non-secret IDs in `TBM_PROVIDER_BINDINGS`, a JSON array with this shape.

```json
[{
  "builderId": "11111111-1111-4111-8111-111111111111",
  "deviceId": "22222222-2222-4222-8222-222222222222",
  "provider": "openai",
  "apiKeyId": "key_example",
  "fromDay": "2026-12-20"
}]
```

Use `openai` for Codex or `anthropic` for Claude. Configure the corresponding server secret `TBM_OPENAI_ADMIN_KEY` or `TBM_ANTHROPIC_ADMIN_KEY`. The collector receives neither. The server requests daily groups from [OpenAI organization usage](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions) or [Anthropic usage analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api). It refuses redirects, incomplete pages, wrong key IDs or ambiguous attribution. Reports can arrive late or be revised. Retry a closed day with `sync --all` while its evidence is retained.

## Rollout

Apply migration 0013 before switching traffic to the new server. Publish the compatible collector after the server accepts v2. An older binary cannot score. On a service failure, keep the evidence gate and roll forward with a compatible build. Reverting the database or re-enabling legacy writes would reopen the file-only path.

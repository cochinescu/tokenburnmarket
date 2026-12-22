import type { Metadata } from "next";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Glyph } from "@/components/ui/glyph";
import { CommandLine } from "@/components/ui/command-line";

export const metadata: Metadata = {
  title: "Verification",
  description: "See how runtime evidence, provider reports and standard model prices determine which usage counts.",
  alternates: { canonical: "/docs/verification" },
};

export default function DocsVerificationPage() {
  return (
    <article>
      <p className="eyebrow"><Glyph name="verified" size={16} />Verification</p>
      <h1 className="type-title mt-3">What counts toward your score?</h1>
      <p className="page-intro mt-4">
        Completed T3 Code turns count when they match local history. From collector 0.7.0, so do live Claude Code,
        Codex, Grok CLI and Antigravity responses. Usage the server confirms directly with a provider counts too.
        You can still inspect unsupported usage locally.
      </p>
      <h2 className="type-heading mt-10">Read the source on your profile</h2>
      <dl className="mt-4 divide-y divide-border border-y border-border">
        <div className="py-5">
          <dt className="flex items-center gap-2 font-semibold"><Glyph name="computer" className="text-primary" />T3 Code runtime</dt>
          <dd className="mt-2 text-muted">
            T3 Code records token counters while Codex, Claude and Antigravity run.
            Only completed turns that agree with the corresponding local history qualify.
            Partial turns, turns spanning midnight UTC and ambiguous matches are skipped.
            A machine owner can edit both local records.
          </dd>
        </div>
        <div className="py-5">
          <dt className="flex items-center gap-2 font-semibold"><Glyph name="computer" className="text-primary" />Agents outside T3 Code, live</dt>
          <dd className="mt-2 text-muted">
            From collector 0.7.0, Claude Code, Codex, Grok CLI and Antigravity CLI can report each response to the daemon
            while they work. A response counts when local history has it at the same time, with the same model and token
            counts. Grok history totals each turn, so its responses must add up to the turn. Each report counts once. Work done before you turn this on, or while the daemon is off, has no live record and does not score.{" "}
            <Link href="/docs/setup#live" className="inline-link">Turn it on</Link>
          </dd>
        </div>
        <div className="py-5">
          <dt className="flex items-center gap-2 font-semibold"><Glyph name="verified" className="text-primary" />Provider report</dt>
          <dd className="mt-2 text-muted">
            This is the only independently confirmed source. An operator must configure a dedicated organization API key.
            For a closed UTC day the server checks the key, model and token counts directly with OpenAI or Anthropic.
            A personal subscription cannot provide that report.
          </dd>
        </div>
        <div className="py-5">
          <dt className="flex items-center gap-2 font-semibold"><Glyph name="clock" className="text-primary" />Earlier history</dt>
          <dd className="mt-2 text-muted">
            Previously accepted scores keep their original prices and checks. Some of these entries qualified with
            plausible signed totals and message receipts. They cannot establish evidence for a new upload.
          </dd>
        </div>
      </dl>

      <h2 className="type-heading mt-10">Why a local estimate can be higher</h2>
      <p className="mt-3 text-muted">
        The server prices only the measured portion, using standard rates for each model.
        It counts fresh input, cache reads, cache writes, output and reasoning once each.
        An unknown model price earns no new score. Discounts, subscriptions and premium processing can make your invoice different.
      </p>
      <p className="mt-3 text-muted">
        New scores use a seven-day evidence window covering today and the previous six UTC days. A retry of the same turn
        can’t add it twice. Local estimates can cover older dates.
      </p>

      <h2 className="type-heading mt-10">What the badges mean</h2>
      <ul className="panel mt-5 divide-y divide-border">
        <li className="p-5">
          <Badge tone="verified">Checked</Badge>
          <p className="mt-2 text-muted">Verified usage passed the checks available at the time. Look at its source to see which records came from a provider.</p>
        </li>
        <li className="p-5">
          <Badge tone="reported">reported</Badge>
          <p className="mt-2 text-muted">Earlier usage with limited evidence can still appear in personal history and individual standings. A profile group is marked reported if any included row is reported. Reported rows earn no team points and cannot decide a new market.</p>
        </li>
        <li className="p-5">
          <Badge tone="quarantined">quarantined</Badge>
          <p className="mt-2 text-muted">Usage under review stays out of scores, credits and payouts. Confirmed synthetic usage remains excluded. Missing evidence alone does not establish cheating.</p>
        </li>
      </ul>

      <h2 className="type-heading mt-10">Check a missing session</h2>
      <p className="mt-3 mb-4 text-muted">
        Use a connected machine and the same user account that ran your agent. This command shows local estimates
        and the runtime record count without uploading. Only a sync confirms what counted.
      </p>
      <CommandLine command="tokenburnmarket sync --dry-run" />
      <p className="mt-4 text-muted">
        For Antigravity, see the <Link className="inline-link" href="/docs/setup#antigravity">agy setup notes</Link>.
        A sync includes usage dates, agent and model names, token totals, estimated costs, counters and hashed identifiers.
        Your prompts, paths, credentials and raw session IDs stay local.
      </p>
    </article>
  );
}

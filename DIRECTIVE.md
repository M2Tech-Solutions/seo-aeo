# DIRECTIVE — plugin `seo-aeo`

## 1. Goal & User Story

The plugin lets the agent run **SEO and AEO (AI answer engine) analyses** on any website domain,
backed by the treg tool catalog (one prepaid token, billed per call), and keeps a **weekly
automated watch** on configured domains.

- *"Analyse le SEO de example.com"* → the agent runs `ob-plugin-seo-aeo-cli keywords example.com`,
  `audit example.com`, `backlinks example.com`, reads compact JSON, then `report example.com`
  and links a self-contained French HTML playbook from the workspace.
- *"Pourquoi ChatGPT recommande-t-il le concurrent X et pas nous ?"* → the agent runs
  `answers <domain> --topic "..." --rival ...`, reads mention/citation stats, builds the report.
- *"Compare notre site au concurrent"* (gap mode) → `keywords <user-domain> --rival <rival>`
  computes keyword gaps; report includes "You vs them" rows.
- Weekly: the cron job runs `watch --notify` silently; the agent is woken only when a notable
  change is detected, and summarizes it in the user's language.

## 2. Clarified Decisions & Scope

Confirmed with the user (dashboard card, 2026-12-20): **v1 covers the whole plan** —
gap analysis (own sites vs rivals), full competitor teardown, and weekly automated monitoring.

- Deliverables are **files + chat** (report HTML linked in chat). **No dashboard tab in v1.**
- Reports default **French** (`report_lang` config; `en` available).
- The treg token is a **user-held secret** stored via the plugin vault — never in chat, code, or
  config defaults.
- Costs: per-run budget cap enforced in code (default 8 USD, configurable); each treg call carries
  `X-Treg-Route-Max-Cost` and an `Idempotency-Key`; costs are tracked and reported per run.
- **Out of scope (v1):** dashboard tabs/pages/actions, ECharts/animated graphs, Jev AI-judge
  labeling, email outreach tooling, Google Search Console connections, prompt re-runs across
  multiple countries, MCP servers, personas, textbox UI.

## 3. Chosen Shape & Surfaces

Smallest shape: **tools + skill + cron** (ladder rungs 2–3). No `dashboard` section, no server,
no `files[]` page payloads beyond the tool sources.

- `files[]` — **one self-contained strict-TypeScript file** (revised 2026-12-20 during testing:
  the desktop installs `files[]` under flat renamed paths `ob-plugin-<id>-<name>`, which breaks
  relative imports between files, so the original three-file plan was consolidated into one):
  - `seo-aeo.ts` (declared `{name: "cli", exec: true}`) — everything in one file, in sections:
    treg HTTP client (token from plugin config, budget guard, cost tracking, idempotency,
    fallbacks), robots.txt/sitemap/HTML fetchers and parsers (SSRF-guarded, size-capped),
    keyword grouping, answer extraction/aggregation, watch state/diffing, self-contained HTML
    report builder (inline CSS, minimal inline JS tabs, zero external requests) + rule-based
    playbook generator, CLI entry with subcommand dispatch and one compact JSON line on stdout.
    `main()` runs only when the file is the entry (`import.meta.main`), so `bun test` can import
    the exported helpers.
- Installed binary: `ob-plugin-seo-aeo-cli` (single binary `cli`, subcommands).
- Subcommands: `status`, `audit <domain>`, `keywords <domain> [--rival d2 …]`,
  `answers <domain> (--topic T [--rival R …] | --questions file) [--runs N] [--tools list]`,
  `backlinks <domain>`, `report <domain>`, `watch [--domain d] [--notify]`, `help`.
- `skills[]`: one lean procedure skill `seo-aeo` (<120 lines) — when to load, command map,
  cost etiquette, output conventions, CONFIG walkthrough offer, watch setup, reply in user language.
- `cron[]`: one job `seo-aeo-weekly`, `cronExpr: "0 13 * * 1"` (UTC; Monday 08:00 EST),
  `run: "auto"`, silent-guard script (≤ a few hundred chars) that runs
  `ob-plugin-seo-aeo-cli watch --notify --all-domains`, prints nothing when nothing notable, else
  prints `[cron-agent]` + the French change lines. `message` is a short French instruction.
- `configs[]` (all with defaults; settings rendered on the Plugins page):
  - `budget_cap_usd` (number, def 8, min 1, max 50) — max treg spend per invocation.
  - `location_code` (number, def 2840 = US), `language_code` (string, def "en").
  - `report_lang` (enum fr/en, def fr), `prompt_lang` (enum fr/en, def fr).
  - `ai_tools` (string, def "chatgpt,gemini,perplexity") — subset of chatgpt,gemini,ai_mode,perplexity.
  - `prompt_count` (number, def 10, min 4, max 12 — the template pool ceiling so no identical
    question is paid twice), `runs_per_prompt` (number, def 2, min 1, max 3).
  - `watch_domains` (string, def "") — comma-separated; empty disables the watch.
  - `treg_org` (string, def "") — team slug, only needed with a personal sign-in token.
- `permissions`: `vaultCreate: ["treg_token"]` — user fills the token on the Plugins page
  (Plugins → seo-aeo → Vault keys). No other permissions. No `agentsMd`.
- CONFIG.md replaces the scaffold placeholder: token walkthrough, settings table, watch setup,
  ask → fill → verify order.

## 4. Architecture, File Plan & Data Flow

Repo files: `open-bot.plugin.json`, `CONFIG.md`, `README.md`, `seo-aeo.ts` (single-file CLI),
`seo-aeo.test.ts` (+ repo-root `tsconfig.json`, kept out of `files[]`).
Scaffold `server/` directory deleted; `smoke.test.ts` replaced by `seo-aeo.test.ts`.

- **treg client (in seo-aeo.ts):** `callTool(id, init)` → POST/GET `https://treg.to/call/<id>`
  with `X-Treg-Token`, `X-Treg-Route-Max-Cost: <min(perCallCap, remaining budget)>`,
  `Idempotency-Key` (uuid), optional `X-Treg-Org`. Reads `X-Treg-Cost-Micro`, accumulates,
  hard-stops before exceeding `budget_cap_usd`. Failures: 424/429/5xx → one named alternative
  (keywords: `seranking.google.domain.ranked_keywords`); other 4xx → abort with provider message;
  402/403 balance → error naming the fix. 60 s timeout per call. Never logs the token.
  Catalog tool ids (from treg's rea-seo guide, verified 2026-12-20):
  `dataforseo.google.domain.ranked_keywords`, `seranking.google.domain.ranked_keywords`,
  `treg.web.backlinks.summary`, `cloro.ai-search.chatgpt.scrape`, `cloro.ai-search.gemini.scrape`,
  `cloro.google.serp.ai_mode`, `perplexity.web.answer.fast`.
- **Free fetches:** robots.txt, llms.txt, sitemap.xml, home page HTML via `fetch` (no treg),
  with timeouts; parse per-bot rules (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-User,
  Claude-SearchBot, PerplexityBot, Perplexity-User, Google-Extended, Bingbot, anthropic-ai,
  meta-externalagent), sitemap URL families, and no-JS text presence.
- **Keyword grouping:** regex rules → groups (brand, pricing, "best/alternatives/vs", how-to,
  ideas/templates, docs/help, other); brand = domain name + config extras via `--brand` arg.
  Gap = rival top-10 keywords the target lacks (top-20).
- **Answer analysis (deterministic, no AI judge):** brand/rival mention counts, top-3 pick
  extraction (numbered-list heuristics), cited-URL extraction, source-type classification by
  hostname (reddit, youtube, review sites, own pages, rival pages, other). Aggregates per tool:
  mentioned/`x` runs, recommended/`x`, average position.
- **Prompts:** rule templates in 4 buyer types (category, problem, comparison, price/fit) built
  from `--topic` + rivals in `prompt_lang`, or read from `--questions` file (one per line,
  `#` comments ignored). Generated prompts are unique — never more than the template pool, so
  no identical question is paid for twice. The `answers` JSON echoes the questions-file path so
  the agent can tell the user what was sent where.
- **Data layout:** `~/.open-bot/seo-aeo/<domain>/` — `runs/<utc-ts>-<kind>/` (raw JSON +
  `summary.json`, raw AI answers in `answers.jsonl`), `latest.json` mapping kind → run dir
  (the watch baseline is the latest `watch` run's summary; prompts live inside the latest
  `answers` summary). Reports written to `<home>/workspace/seo-aeo/<domain>/seo-playbook-<date>.html`.
  All paths printed in JSON.
- **watch:** per configured domain (or `--domain`), re-run the cheap set (audit + keywords +
  stored prompts re-asked twice) and compare with `latest`: mention-rate delta ≥ 10 points on
  any tool, new/lost cited domains, new/lost top-50 keywords, AI-access regression (a bot newly
  blocked, llms.txt removed). Failure lines use the `ERREUR:` prefix (never `CHANGEMENT:`), and
  the watch **baseline persists only after a complete run** (audit reachable, keywords pulled,
  and stored prompts answered when present); a partial run exits non-zero so the cron job
  surfaces it as an error notice instead of waking the agent. First-run baselines without AI
  answers never fire spurious diffs later (mention/citation comparisons are gated on both sides
  having AI runs). Emits `{ok, changed, changes:[French lines], file}` (`changes` flattened
  across domains, `file` = the first domain's watch summary, plus a per-domain `files` map);
  `--notify` prints French
  `CHANGEMENT:`/`ERREUR:`/`OK:`/`NOTE:`/`COUT:` lines for the cron relay.
- **Config read:** fresh from `~/.config/open-bot/plugin-seo-aeo.json` on every run
  (`configs.*` settings; the token comes only from the vault slot `vault.treg_token` — never a
  plaintext config value). Overridable config/data paths via env `SEO_AEO_CONFIG`/`SEO_AEO_DATA`
  (tests only). Free fetches (audit, sitemap children) are SSRF-guarded (public same-site
  http(s) URLs only) and size-capped.
- **No server, no network listeners, no subprocesses** beyond none; tools use fetch/Bun.file only.

## 5. UX, States & Output Conventions

- Tools print exactly **one compact JSON line** on stdout (`{ok:true,…}` / `{error:"…"}`, exit 1
  on failure); diagnostics and progress to stderr; large payloads go to files referenced in JSON.
- Error strings are actionable **French** lines naming the fix (missing token → where to set it;
  missing topic/questions → the exact flag to add; balance → where to top up).
- No treg token: `status` still works (lists settings + data dirs + `token: missing`); every
  network subcommand fails cleanly with the walkthrough pointer (tested path).
- `watch` with no `watch_domains` and no `--domain`: `{ok:true, changed:false, note:"aucun domaine configuré"}`.
- Report HTML: French copy, white background in light mode with a dark-mode variant via
  `prefers-color-scheme`, one accent colour, KPI tiles, tables with labelled numbers, tabs
  (SEO / AEO / Accès IA / Plan d'action) via inline JS, works at 390 px, no external requests,
  no `window.confirm`, links rendered as anchors only for http(s) URLs. Empty sections render
  an explicit "non vérifié" line. The AEO tab also shows a per-rival mention table.

## 6. Verification Plan

- `seo-aeo.test.ts` (hermetic, zero network — fetch is injected as a stub via `injectFetch`,
  temp data dirs via env override, asserted before cleanup):
  - robots parser: per-bot allow/block matrix (all 12 bots incl. `anthropic-ai`) + llms.txt detection;
  - sitemap family grouping (pure `sitemapFamilies`) + SSRF guard (`isPublicSameSiteUrl`);
  - keyword grouping + word-boundary brand split + gap computation on fixtures;
  - answer extraction: mentions (own and per-rival), top picks, cited URLs, source types on fixture texts;
  - budget guard: per-call `X-Treg-Route-Max-Cost` header + `Idempotency-Key` + cost accounting
    captured through the fetch stub; the next call refuses before any fetch once the cap is
    exceeded; missing token refuses before any fetch;
  - watch diff: thresholds fire / stay silent (incl. no spurious diffs from answerless baselines);
    `ERREUR:` lines never match the cron `CHANGEMENT` guard; baseline persists only after a
    complete run (`decidePersistWatch` matrix);
  - CLI end-to-end (local only): `status` token paths (missing / vault), missing-token paid
    failure, invalid domain, watch no-domains silence (no state written), watch_domains round-trip;
  - report builder: emits KPI/tabs/AI-access/playbook/rival-mention sections from fixtures,
    contains no external `src`/`link` references, never renders a `javascript:` href.
- `ob-plugin compat-test`, `ob-plugin validate`, `ob-plugin doctor` on the exact revision.
- After council approval: `tsc --noEmit`, `bun test`, `ob-plugin test`, `ob-plugin install --path`,
  installed checks (`status`, `audit` on example.com — free fetches only, no paid treg calls
  without the token), stress-test cases: missing token, no watch domains, blocked site,
  treg provider error stub, report regeneration idempotence.
- Live paid runs happen only on the user's explicit ask, with the cap shown first.

## 7. Privacy & Safety Constraints

- Zero secrets, zero real PII, zero real client domains in any shipped file — fixtures use
  `example.com` / `Acme Corp`; placeholders only in README, CONFIG.md, skill body, cron text.
- The token is read fresh at each run from the plugin config, never printed, never logged, only
  sent to `https://treg.to`. No other host receives anything.
- Cron script: idempotent relay, no stdin reads, state advance only after success.
- Minimum permissions: `vaultCreate` only. Report files land in the workspace; raw runs stay in
  `~/.open-bot/seo-aeo/`.

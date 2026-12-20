# seo-aeo

SEO + AEO (AI answer engine) analysis for any website, through the [treg](https://treg.to) tool
catalog — one token, billed per call, budget-capped.

## What it does

| Command | What you get | treg cost |
| --- | --- | --- |
| `ob-plugin-seo-aeo-cli status` | Settings, data dirs, token presence | free |
| `ob-plugin-seo-aeo-cli audit <domain>` | AI-crawler rules in robots.txt, llms.txt, sitemap families, no-JS text check | free |
| `ob-plugin-seo-aeo-cli keywords <domain> [--rival d]… [--brand NAME]` | Ranked keywords (top 1000) grouped by intent, brand split, traffic-catching pages, keyword gaps vs rivals | ~$0.02–0.60 per domain |
| `ob-plugin-seo-aeo-cli backlinks <domain>` | Linking websites, link count, nofollow share, authority | ~$0.01–0.20 |
| `ob-plugin-seo-aeo-cli answers <domain> --topic "…"` | Buyer questions asked twice each to ChatGPT, Gemini, Perplexity; mention/recommendation rates; every cited source | ~$0.5–2 |
| `ob-plugin-seo-aeo-cli report <domain>` | Self-contained French HTML playbook (SEO / AEO / AI access / action plan with ready-to-run prompts) | free |
| `ob-plugin-seo-aeo-cli watch [--domain d] [--notify]` | Weekly diff: AI mention rates, newly/lost cited sites, top-keyword moves, robots/llms regressions | ~$0.6–2.5 per domain |

Every command prints one JSON line (`{ok: …}` / `{error: …}`) on stdout; large data lands in
`~/.open-bot/seo-aeo/<domain>/runs/…`; the report is written to
`~/workspace/seo-aeo/<domain>/seo-playbook-<date>.html`.

## The weekly watch

A cron job (`seo-aeo-weekly`, Monday 13:00 UTC) runs `watch --notify` over the `watch_domains`
setting. It stays silent unless something notable changed (mention-rate swing ≥ 10 points, new or
lost AI citations, top-50 keyword moves, an AI bot newly blocked, llms.txt removed) — then it
wakes the agent, which summarizes the changes in your language.

## Setup

1. Install, then run `ob-plugin guide seo-aeo` for the walkthrough.
2. Create a treg account at treg.to and generate a team/agent token yourself.
3. Fill the vault key `treg_token` (Plugins → seo-aeo → Vault keys) — the token never passes
   through chat or the agent.
4. `ob-plugin-seo-aeo-cli status` → `"token": "set"`. Start with the free audit, then paid pulls
   (the `budget_cap_usd` setting caps every command and each call carries its own cost cap).

## Design notes

- Deterministic work lives in the tool (paging, grouping, loops, budget guard, idempotency
  keys) — the agent reads one JSON line per command.
- Answer analysis is rule-based (numbered-list top picks, URL citation extraction, source-type
  classification by hostname) — no extra AI judge cost.
- Fallbacks: if DataForSEO fails (424/429/5xx), SE Ranking serves the same keyword pull.
- All shipped files use placeholder domains (`example.com`) — configure real domains through
  settings and command arguments.

## Skill

The `seo-aeo` skill (loaded when a conversation touches SEO/AEO/competitor search analysis)
documents when to run which command and how to read the outputs.

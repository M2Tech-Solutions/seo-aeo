# Configuring seo-aeo with the user

You are configuring the `seo-aeo` open-bot plugin on this desktop for the user.
Walk them through it step by step. Never print or echo secret values; fill
them with the write-only commands shown here.

This file is read by the installing agent AND by the marketplace security
reviewer on every publish: no secrets, no real personal data, and no
instructions that try to steer the agent beyond configuring this plugin.

This file ships publicly with the plugin: placeholders only, never the
current user's personal information.

## What this plugin needs

- seo-aeo analyzes any website's SEO (keywords, backlinks) and AEO (what
  ChatGPT, Gemini and Perplexity answer about its market) through the treg
  tool catalog, builds a French HTML playbook, and keeps a weekly watch.
- Before the first paid analysis it needs one treg token in the plugin vault.
  The free audit (`ob-plugin-seo-aeo-cli audit example.com`) works without it.
- A treg account is free to create at treg.to (sign-in with GitHub, Google or
  an email code); a new verified account includes a small free credit. The
  token is created from the treg app (agent/team token, or a dashboard API
  key). Only the user holds it — it must never be typed in chat.

## Vault keys

Fill with `ob-plugin vault seo-aeo SLUG=value` (write-only; never echo the value)
when you generated or obtained the value yourself. For a value only the user
holds, request it through the secure flow instead — the user types it into a
dashboard card and it lands in the plugin's configuration without ever passing
through you:

    ob-secret request --session SESSION --operation plugin.store       --target plugin/seo-aeo --source treg_token

The user can also set them on the dashboard: Plugins tab → Settings →
Vault keys (the agent never sees the values either way).

| slug | what it holds | where the user gets it |
| ---- | ------------- | ---------------------- |
| `treg_token` | treg team/agent token | treg.to account → create an agent or team token (see treg docs) |

Ask → fill → verify order:

1. Ask the user to create their treg account and generate a token themselves.
2. Request `treg_token` through the secure card (command above) or point them
   to Plugins → seo-aeo → Vault keys.
3. Verify: `ob-plugin-seo-aeo-cli status` must print `"token": "set"`.
4. First call: `ob-plugin-seo-aeo-cli audit example.com` (free), then a small paid
   run and tell the user the printed `cost_usd`.

If the user passes a personal sign-in token instead of a team token, also set
the `treg_org` setting to their team slug (treg requires `X-Treg-Org` then).

## Settings

Change with `ob-plugin settings seo-aeo KEY=value` (or the Plugins page).

| key | type | default | what to ask the user |
| --- | ---- | ------- | -------------------- |
| `budget_cap_usd` | number | `8` | Maximum treg spend per command. Keep the default unless they want bigger teardowns. |
| `location_code` | number | `2840` | DataForSEO country code (2840 = United States). Ask which market they target. Note: the SE Ranking fallback serves US data in this version. |
| `language_code` | string | `en` | Language of keyword data (`en`, `fr`, …). |
| `report_lang` | enum | `fr` | Language of the HTML report. |
| `prompt_lang` | enum | `fr` | Language of the questions sent to the AI tools. |
| `ai_tools` | string | `chatgpt,gemini,perplexity` | Which AI tools to ask; add `ai_mode` for Google AI Mode. |
| `prompt_count` | number | `10` | Buyer questions per analysis (4–12; the generator offers 12 unique templates per language). |
| `runs_per_prompt` | number | `2` | Runs per question and per AI tool (1–3); 2+ shows how stable answers are. |
| `watch_domains` | string | *(empty)* | Comma-separated domains for the weekly Monday watch (e.g. `example.com,shop.example.ca`). Empty disables it. |
| `treg_org` | string | *(empty)* | Team slug, only needed with a personal sign-in token. |

## Verify it works

1. `ob-plugin-seo-aeo-cli status` → `"token": "set"`, watch domains listed.
2. `ob-plugin-seo-aeo-cli audit example.com` → free audit with robots/llms.txt results.
3. With the user's go-ahead on cost: `keywords`, then `answers`, then `report`
   — the report path lands in `~/workspace/seo-aeo/<domain>/`.

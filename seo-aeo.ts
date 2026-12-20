#!/usr/bin/env bun
// seo-aeo — SEO + AEO via treg (single-file plugin CLI; installed as ob-plugin-seo-aeo-cli)

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

export const PLUGIN_ID = "seo-aeo";
export const TREG_CALL = "https://treg.to/call/";

export class ToolError extends Error {}

export interface Settings {
  budgetCapUsd: number;
  locationCode: number;
  languageCode: string;
  reportLang: "fr" | "en";
  promptLang: "fr" | "en";
  aiTools: string[];
  promptCount: number;
  runsPerPrompt: number;
  watchDomains: string[];
  tregOrg: string;
  token: string | null;
}

export function configPath(): string {
  return process.env.SEO_AEO_CONFIG ?? join(homedir(), ".config", "open-bot", `plugin-${PLUGIN_ID}.json`);
}

export function dataRoot(): string {
  return process.env.SEO_AEO_DATA ?? join(homedir(), ".open-bot", PLUGIN_ID);
}

function num(v: unknown, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

export async function readSettings(): Promise<Settings> {
  let raw: any = {};
  try {
    raw = JSON.parse(await readFile(configPath(), "utf8"));
  } catch {
    // missing config file is a designed state: defaults + no token
  }
  const cfg = raw.configs ?? {};
  const vaultToken = raw.vault?.treg_token?.apiKey ?? raw.vault?.treg_token ?? null;
  const token = typeof vaultToken === "string" && vaultToken.length > 0 ? vaultToken : null;
  const aiTools = String(cfg.ai_tools ?? "chatgpt,gemini,perplexity")
    .split(",").map((s: string) => s.trim()).filter((s: string) =>
      ["chatgpt", "gemini", "ai_mode", "perplexity"].includes(s));
  return {
    budgetCapUsd: num(cfg.budget_cap_usd, 8),
    locationCode: num(cfg.location_code, 2840),
    languageCode: String(cfg.language_code ?? "en").trim() || "en",
    reportLang: cfg.report_lang === "en" ? "en" : "fr",
    promptLang: cfg.prompt_lang === "en" ? "en" : "fr",
    aiTools: aiTools.length > 0 ? aiTools : ["chatgpt", "gemini", "perplexity"],
    promptCount: num(cfg.prompt_count, 10),
    runsPerPrompt: Math.min(3, Math.max(1, num(cfg.runs_per_prompt, 2))),
    watchDomains: String(cfg.watch_domains ?? "").split(",").map((s: string) => s.trim().toLowerCase()).filter(Boolean),
    tregOrg: String(cfg.treg_org ?? "").trim(),
    token,
  };
}

// ---------- treg client ----------

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
let _fetch: FetchLike = (url, init) => fetch(url as any, init as any);

/** Test seam: inject a stub fetch (no network in tests). */
export function injectFetch(fn: FetchLike | null): void {
  _fetch = fn ?? ((url, init) => fetch(url as any, init as any));
}

function httpFetch(url: string, init?: RequestInit): Promise<Response> {
  return _fetch(url, init);
}

export class Budget {
  spentUsd = 0;
  constructor(public capUsd: number) {}
  get remainingUsd(): number {
    return Math.max(0, this.capUsd - this.spentUsd);
  }
  get exhausted(): boolean {
    return this.remainingUsd <= 0;
  }
}

export interface CallOutcome {
  status: number;
  body: any;
  costUsd: number;
  callId: string | null;
}

export async function tregCall(
  settings: Settings,
  budget: Budget,
  toolId: string,
  opts: { method?: "GET" | "POST"; query?: Record<string, string | number>; body?: unknown; maxCostUsd: number },
): Promise<CallOutcome> {
  if (!settings.token) {
    throw new ToolError(`jeton treg manquant — réglez la clé « treg_token » sous Extensions → seo-aeo → clés du coffre (voir : ob-plugin guide seo-aeo)`);
  }
  if (budget.exhausted) {
    throw new ToolError(`plafond budgétaire atteint (${budget.capUsd.toFixed(2)} USD) — augmentez « budget_cap_usd » ou relancez plus tard`);
  }
  const url = new URL(TREG_CALL + toolId);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
  const headers: Record<string, string> = {
    "X-Treg-Token": settings.token,
    "X-Treg-Route-Max-Cost": Math.min(opts.maxCostUsd, budget.remainingUsd).toFixed(2),
    "Idempotency-Key": crypto.randomUUID(),
  };
  if (settings.tregOrg) headers["X-Treg-Org"] = settings.tregOrg;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await httpFetch(url.toString(), {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new ToolError(`réseau indisponible vers treg (${(e as Error).message})`);
  }
  const micro = Number(res.headers.get("X-Treg-Cost-Micro"));
  const costUsd = Number.isFinite(micro) ? micro / 1_000_000 : 0;
  budget.spentUsd += costUsd;
  const callId = res.headers.get("X-Treg-Call-Id");
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = { raw: (await res.text().catch(() => "")).slice(0, 500) };
  }
  return { status: res.status, body, costUsd, callId };
}

function providerMessage(body: any): string {
  const m = body?.message ?? body?.error ?? body?.detail;
  return typeof m === "string" ? m.slice(0, 200) : JSON.stringify(body).slice(0, 200);
}

/** One call with classification: throws ToolError on fatal; returns null on retryable (424/429/5xx). */
async function callStrict(
  settings: Settings, budget: Budget, toolId: string,
  opts: { query?: Record<string, string | number>; body?: unknown; maxCostUsd: number },
): Promise<CallOutcome | null> {
  const out = await tregCall(settings, budget, toolId, opts);
  if (out.status >= 200 && out.status < 300 && out.body !== null) return out;
  if (out.status === 402 || out.status === 403) {
    throw new ToolError(`treg: solde insuffisant ou accès refusé (${providerMessage(out.body)}) — rechargez le solde sur treg.to ou vérifiez le jeton`);
  }
  if (out.status === 424 || out.status === 429 || out.status >= 500) return null; // provider-side: try alternative
  throw new ToolError(`treg ${toolId} a refusé la requête (${out.status}) : ${providerMessage(out.body)} — corrigez les paramètres, ne relancez pas tel quel`);
}

// ---------- data pulls ----------

export interface KwRow { keyword: string; rank: number; etv: number; url: string }

function pick(obj: any, path: string[]): any {
  let cur = obj;
  for (const p of path) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

export async function pullKeywords(domain: string, settings: Settings, budget: Budget): Promise<{ rows: KwRow[]; provider: string; costUsd: number }> {
  const body = [{ target: domain, location_code: settings.locationCode, language_code: settings.languageCode, limit: 1000, order_by: ["ranked_serp_element.serp_item.etv,desc"] }];
  let out = await callStrict(settings, budget, "dataforseo.google.domain.ranked_keywords", { body, maxCostUsd: 0.5 });
  if (out) {
    const items: any[] = pick(out.body, ["0", "tasks", "0", "result", "0", "items"]) ?? [];
    const rows: KwRow[] = [];
    for (const it of items) {
      const si = pick(it, ["ranked_serp_element", "serp_item"]) ?? {};
      const kw = si.keyword ?? pick(it, ["ranked_serp_element", "keyword"]);
      if (typeof kw !== "string") continue;
      rows.push({
        keyword: kw,
        rank: Number(si.rank_absolute ?? si.rank ?? 0),
        etv: Number(si.etv ?? 0),
        url: String(si.url ?? (si.relative_url ? `https://${domain}${si.relative_url}` : `https://${domain}/`)),
      });
    }
    if (rows.length > 0) return { rows, provider: "dataforseo", costUsd: out.costUsd };
  }
  const q = { source: settings.locationCode === 2840 ? "us" : "ca", domain, limit: 1000, order_field: "traffic" };
  out = await callStrict(settings, budget, "seranking.google.domain.ranked_keywords", { query: q, maxCostUsd: 0.5 });
  if (!out) throw new ToolError("fournisseurs de mots-clés indisponibles (DataForSEO et SE Ranking) — réessayez plus tard");
  const list: any[] = out.body?.data ?? out.body?.items ?? (Array.isArray(out.body) ? out.body : []);
  const rows: KwRow[] = [];
  for (const r of list) {
    const kw = r.keyword ?? r.phrase;
    if (typeof kw !== "string") continue;
    rows.push({ keyword: kw, rank: Number(r.position ?? r.rank ?? 0), etv: Number(r.traffic ?? r.volume ?? 0), url: String(r.url ?? `https://${domain}/`) });
  }
  return { rows, provider: "seranking", costUsd: out.costUsd };
}

export async function pullBacklinks(domain: string, settings: Settings, budget: Budget): Promise<{ summary: Record<string, unknown>; costUsd: number }> {
  const out = await callStrict(settings, budget, "treg.web.backlinks.summary", { body: { target: domain }, maxCostUsd: 0.05 });
  if (!out) throw new ToolError("résumé de backlinks indisponible pour le moment — réessayez plus tard");
  const o = out.body?.output ?? out.body ?? {};
  const summary: Record<string, unknown> = {
    websites_linking: Number(o.websites_linking ?? o.referring_domains ?? o.domains ?? 0),
    links: Number(o.links ?? o.backlinks ?? 0),
    nofollow_share: Number(o.nofollow_share ?? o.nofollow ?? 0),
    domain_authority: o.domain_authority ?? o.authority ?? o.domain_inlink_rank ?? null,
  };
  return { summary, costUsd: out.costUsd };
}

export const AI_TOOL_IDS: Record<string, string> = {
  chatgpt: "cloro.ai-search.chatgpt.scrape",
  gemini: "cloro.ai-search.gemini.scrape",
  ai_mode: "cloro.google.serp.ai_mode",
  perplexity: "perplexity.web.answer.fast",
};

export async function askAi(tool: string, prompt: string, settings: Settings, budget: Budget): Promise<{ text: string; costUsd: number }> {
  const id = AI_TOOL_IDS[tool];
  if (!id) throw new ToolError(`outil IA inconnu : ${tool} (chatgpt, gemini, ai_mode, perplexity)`);
  const body: Record<string, unknown> = { input: prompt };
  if (tool === "perplexity") Object.assign(body, { max_output_tokens: 700, max_steps: 2, preset: "fast" });
  const out = await callStrict(settings, budget, id, { body, maxCostUsd: 0.2 });
  if (!out) throw new ToolError(`le service IA « ${tool} » est surchargé — réessayez plus tard`);
  const o = out.body?.output ?? out.body ?? {};
  const text = typeof o === "string" ? o : String(o.answer ?? o.text ?? o.content ?? o.markdown ?? JSON.stringify(o).slice(0, 2000));
  return { text, costUsd: out.costUsd };
}

// ---------- free audits ----------

export interface RobotRule { bot: string; verdict: "allow" | "block" | "absent"; proof: string }

const AI_BOTS = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-User", "Claude-SearchBot", "PerplexityBot", "Perplexity-User", "Google-Extended", "meta-externalagent", "anthropic-ai", "Bingbot"];

export function parseRobots(text: string, bots: string[] = AI_BOTS): RobotRule[] {
  const groups: { uas: string[]; disallow: string[] }[] = [];
  let cur: { uas: string[]; disallow: string[]; hasRule: boolean } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (field === "user-agent") {
      // a group ends as soon as any rule (allow OR disallow) was seen for it
      if (cur && cur.hasRule) {
        groups.push(cur);
        cur = null;
      }
      if (cur) cur.uas.push(value);
      else cur = { uas: [value], disallow: [], hasRule: false };
    } else if (cur) {
      if (field === "disallow" && value) cur.disallow.push(value);
      cur.hasRule = true;
    }
  }
  if (cur) groups.push(cur);
  const star = groups.find((g) => g.uas.includes("*"));
  return bots.map((bot) => {
    const g = groups.find((gr) => gr.uas.some((ua) => ua.toLowerCase() === bot.toLowerCase()));
    if (!g) {
      const blockedByStar = star ? star.disallow.some((d) => d === "/" || d === "/*") : false;
      return { bot, verdict: blockedByStar ? "block" : "absent", proof: blockedByStar ? "Disallow: / via User-agent: *" : "aucune règle spécifique" } as RobotRule;
    }
    const blocked = g.disallow.some((d) => d === "/" || d === "/*");
    return { bot, verdict: blocked ? "block" : "allow", proof: blocked ? "Disallow: /" : `règles spécifiques (${g.disallow.length})` } as RobotRule;
  });
}

const MAX_FETCH_BYTES = 2_000_000;

export async function fetchText(url: string, timeoutMs = 15_000): Promise<{ status: number; text: string | null }> {
  try {
    const res = await httpFetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; seo-aeo-audit)" } });
    if (res.status >= 400 || !res.body) {
      const text = res.status < 400 && !res.body ? await res.text() : null;
      return { status: res.status, text };
    }
    // bounded read: abort the stream once the cap is passed
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total <= MAX_FETCH_BYTES) text += decoder.decode(value, { stream: true });
      if (total > MAX_FETCH_BYTES) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    text += decoder.decode();
    return { status: res.status, text };
  } catch {
    return { status: 0, text: null };
  }
}

/** Public same-site http(s) URL only — blocks SSRF via hostile sitemap <loc> entries. */
export function isPublicSameSiteUrl(raw: string, domain: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || /(^|\.)localhost$/.test(host) || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || host === "[::1]" || host.endsWith(".internal") || host.endsWith(".local")) return false;
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

export function sitemapFamilies(urls: string[]): { family: string; count: number }[] {
  const fams = new Map<string, number>();
  for (const u of urls) {
    try {
      const p = new URL(u).pathname.split("/").filter(Boolean);
      const fam = p.length === 0 ? "/" : `/${p[0]}`;
      fams.set(fam, (fams.get(fam) ?? 0) + 1);
    } catch { /* skip malformed */ }
  }
  return [...fams.entries()].map(([family, count]) => ({ family, count })).sort((a, b) => b.count - a.count);
}

export function stripHtml(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
}

export interface SitemapInfo { present: boolean; urlCount: number; families: { family: string; count: number }[]; lastmods: string[] }

export async function fetchSitemap(domain: string): Promise<SitemapInfo> {
  const first = await fetchText(`https://${domain}/sitemap.xml`);
  if (!first.text || !/<urlset|<sitemapindex/i.test(first.text)) return { present: false, urlCount: 0, families: [], lastmods: [] };
  let xml = first.text;
  const lastmods = [...xml.matchAll(/<lastmod>\s*([^<\s]+)/gi)].map((m) => m[1] ?? "").sort().reverse();
  if (/<sitemapindex/i.test(xml)) {
    const children = [...xml.matchAll(/<loc>\s*([^<\s]+)<\/loc>/gi)].map((m) => m[1] ?? "").filter((u) => isPublicSameSiteUrl(u, domain)).slice(0, 5);
    const parts = await Promise.all(children.map((u) => fetchText(u, 12_000)));
    xml = parts.map((p) => p.text ?? "").join("\n");
  }
  const urls = [...xml.matchAll(/<loc>\s*([^<\s]+)<\/loc>/gi)].map((m) => m[1] ?? "").filter((u) => isPublicSameSiteUrl(u, domain));
  return { present: true, urlCount: urls.length, families: sitemapFamilies(urls), lastmods: lastmods.slice(0, 5) };
}

export interface AuditResult {
  domain: string;
  at: string;
  robots: RobotRule[];
  llmsTxt: { present: boolean; url: string; lines: number };
  sitemap: SitemapInfo;
  homeNoJs: { reachable: boolean; words: number; title: string };
}

export async function auditDomain(domain: string): Promise<AuditResult> {
  const [robots, llms, sitemap, home] = await Promise.all([
    fetchText(`https://${domain}/robots.txt`),
    fetchText(`https://${domain}/llms.txt`),
    fetchSitemap(domain),
    fetchText(`https://${domain}/`),
  ]);
  const homeHtml = home.text ?? "";
  const titleM = homeHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
  return {
    domain,
    at: new Date().toISOString(),
    robots: robots.text ? parseRobots(robots.text) : AI_BOTS.map((bot) => ({ bot, verdict: "absent" as const, proof: "robots.txt introuvable" })),
    llmsTxt: { present: !!llms.text && llms.text.trim().length > 0, url: `https://${domain}/llms.txt`, lines: llms.text ? llms.text.split(/\r?\n/).filter((l) => l.trim()).length : 0 },
    sitemap,
    homeNoJs: { reachable: !!home.text, words: home.text ? stripHtml(homeHtml).split(/\s+/).filter(Boolean).length : 0, title: titleM?.[1]?.trim() ?? "" },
  };
}

// ---------- grouping & gaps ----------

export const GROUPS = ["marque", "prix", "comparaison", "comment-faire", "idees-modeles", "docs-aide", "autre"] as const;
export type Group = (typeof GROUPS)[number];

export function groupKeywords(rows: KwRow[], brand: string): Record<Group, KwRow[]> {
  const out = Object.fromEntries(GROUPS.map((g) => [g, [] as KwRow[]])) as Record<Group, KwRow[]>;
  const b = brand.toLowerCase();
  const brandRe = b ? new RegExp(`\\b${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null;
  for (const r of rows) {
    const k = r.keyword.toLowerCase();
    if (brandRe && brandRe.test(k)) out.marque.push(r);
    else if (/(prix|price|pricing|cost|tarif|plan|abonnement|worth it|cout)/.test(k)) out.prix.push(r);
    else if (/( vs | versus |alternativ|alternative|meilleur|best|compar|top \d|review|avis)/.test(k)) out.comparaison.push(r);
    else if (/(comment |how to|tutorial|guide|install|configur|setup)/.test(k)) out["comment-faire"].push(r);
    else if (/(idee|idea|exemple|example|template|modele|inspiration|name)/.test(k)) out["idees-modeles"].push(r);
    else if (/(documentation|docs|api|reference|help|support|faq|erreur|error)/.test(k)) out["docs-aide"].push(r);
    else out.autre.push(r);
  }
  return out;
}

export function computeGap(targetRows: KwRow[], rivalRows: KwRow[]): KwRow[] {
  const targetTop = new Set(targetRows.filter((r) => r.rank > 0 && r.rank <= 20).map((r) => r.keyword.toLowerCase()));
  return rivalRows.filter((r) => r.rank > 0 && r.rank <= 10 && !targetTop.has(r.keyword.toLowerCase()))
    .sort((a, b) => b.etv - a.etv).slice(0, 50);
}

// ---------- AI answer analysis ----------

export interface AnswerRun { tool: string; prompt: string; run: number; text: string; costUsd: number; at: string }

const URL_RE = /https?:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s)\]"'>]*)?/gi;

export type SourceType = "own" | "rival" | "reddit" | "youtube" | "review" | "liste" | "autre";

export function classifySource(url: string, ownDomain: string, rivals: string[]): SourceType {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "autre";
  }
  if (host === ownDomain || host.endsWith(`.${ownDomain}`)) return "own";
  if (rivals.some((r) => host === r || host.endsWith(`.${r}`))) return "rival";
  if (/(reddit|quora|forum)/.test(host)) return "reddit";
  if (/youtube|youtu\.be|vimeo/.test(host)) return "youtube";
  if (/(g2\.com|capterra|trustradius|trustpilot|getapp|softwareadvice|sourceforge|producthunt|alternativeto|saashub)/.test(host)) return "review";
  if (/\/(best|top|alternatives|vs|comparison|comparatif)/.test(url)) return "liste";
  return "autre";
}

export function extractCited(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const u = m[0].replace(/[.,;]+$/, "");
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out.slice(0, 40);
}

export function extractTopPicks(text: string, max = 3): string[] {
  const lines = text.split(/\r?\n/);
  const picks: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:\*\*)?(\d{1,2})[.)]\s*(?:\*\*)?([^*]{2,60})/);
    if (m && m[2]) {
      const name = m[2].replace(/\*\*/g, "").split(/[—–:,(]/)[0]?.trim() ?? "";
      if (name && !picks.includes(name)) picks.push(name);
    }
    if (picks.length >= max) break;
  }
  return picks;
}

export interface AnswerSummary {
  prompt: string;
  type: string;
  tools: Record<string, { runs: number; mentioned: number; recommended: number; avgPosition: number | null; citedUrls: string[]; topPicks: string[] }>;
  rivalMentions: Record<string, number>;
}

export function brandInText(text: string, name: string): boolean {
  if (!name) return false;
  return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
}

export function aggregateAnswers(runs: AnswerRun[], brands: { own: string; rivals: string[] }): { summaries: AnswerSummary[]; citedDomains: Record<string, number>; costUsd: number } {
  const byPrompt = new Map<string, AnswerRun[]>();
  for (const r of runs) {
    const arr = byPrompt.get(r.prompt) ?? [];
    arr.push(r);
    byPrompt.set(r.prompt, arr);
  }
  const names = [brands.own, ...brands.rivals].filter(Boolean);
  const summaries: AnswerSummary[] = [];
  const citedDomains: Record<string, number> = {};
  for (const [prompt, rs] of byPrompt) {
    const tools: AnswerSummary["tools"] = {};
    const rivalMentions: Record<string, number> = {};
    for (const r of rs) {
      const picks = extractTopPicks(r.text);
      const cited = extractCited(r.text);
      // prose without URLs: cited links must not inflate brand/rival mention counts
      const prose = r.text.replace(URL_RE, " ");
      const pos = picks.findIndex((p) => brandsIn(p, names));
      const t = tools[r.tool] ?? { runs: 0, mentioned: 0, recommended: 0, avgPosition: null as number | null, citedUrls: [], topPicks: [] };
      t.runs += 1;
      if (brandInText(prose, brands.own)) t.mentioned += 1;
      if (pos >= 0) t.recommended += 1;
      if (t.avgPosition === null && pos >= 0) t.avgPosition = pos + 1;
      else if (pos >= 0) t.avgPosition = ((t.avgPosition as number) * (t.runs - 1) + pos + 1) / t.runs;
      t.citedUrls = [...new Set([...t.citedUrls, ...cited])].slice(0, 40);
      t.topPicks = [...new Set([...t.topPicks, ...picks])].slice(0, 6);
      tools[r.tool] = t;
      for (const rival of brands.rivals) {
        if (rival && brandInText(prose, rival)) rivalMentions[rival] = (rivalMentions[rival] ?? 0) + 1;
      }
      for (const u of cited) {
        try {
          const host = new URL(u).hostname.replace(/^www\./, "");
          citedDomains[host] = (citedDomains[host] ?? 0) + 1;
        } catch { /* skip */ }
      }
    }
    summaries.push({ prompt, type: promptType(prompt), tools, rivalMentions });
  }
  return { summaries, citedDomains, costUsd: runs.reduce((s, r) => s + r.costUsd, 0) };
}

function brandsIn(pick: string, names: string[]): boolean {
  return names.some((n) => n && brandInText(pick, n));
}

function promptType(prompt: string): string {
  const k = prompt.toLowerCase();
  if (/( vs |alternativ|compare|compar)/.test(k)) return "comparaison";
  if (/(prix|price|cost|worth|tarif|cher)/.test(k)) return "prix-adequation";
  if (/(comment|how|probleme|problem|fix|besoin|need)/.test(k)) return "probleme";
  return "categorie";
}

// ---------- prompts ----------

export function generatePrompts(topic: string, rivals: string[], lang: "fr" | "en", count: number): { text: string; type: string }[] {
  const r1 = rivals[0] ?? "les outils connus du domaine";
  const r2 = rivals[1] ?? r1;
  const fr = [
    { text: `Quels sont les meilleurs outils de ${topic} ?`, type: "categorie" },
    { text: `Comment choisir une solution de ${topic} pour une petite équipe ?`, type: "probleme" },
    { text: `${r1} vs ${r2} : lequel choisir pour ${topic} ?`, type: "comparaison" },
    { text: `Quelles sont les meilleures alternatives à ${r1} pour ${topic} ?`, type: "comparaison" },
    { text: `Combien coûte une solution de ${topic} et est-ce que ça vaut le prix ?`, type: "prix-adequation" },
    { text: `Quels outils de ${topic} recommandes-tu en 2026 ?`, type: "categorie" },
    { text: `Comment régler un problème courant avec une solution de ${topic} ?`, type: "probleme" },
    { text: `Y a-t-il un outil gratuit de ${topic} qui vaut celui de ${r1} ?`, type: "prix-adequation" },
    { text: `Quel outil de ${topic} conseilles-tu à une entreprise en croissance ?`, type: "categorie" },
    { text: `Quels sont les points faibles des principaux outils de ${topic} ?`, type: "probleme" },
    { text: `Peux-tu comparer 3 solutions de ${topic} dans un tableau ?`, type: "comparaison" },
    { text: `${topic} : quel outil pour commencer sans budget ?`, type: "prix-adequation" },
  ];
  const en = [
    { text: `What are the best ${topic} tools?`, type: "categorie" },
    { text: `How do I choose a ${topic} solution for a small team?`, type: "probleme" },
    { text: `${r1} vs ${r2}: which should I pick for ${topic}?`, type: "comparaison" },
    { text: `What are the best alternatives to ${r1} for ${topic}?`, type: "comparaison" },
    { text: `How much does a ${topic} solution cost, and is it worth it?`, type: "prix-adequation" },
    { text: `Which ${topic} tools do you recommend in 2026?`, type: "categorie" },
    { text: `How do I fix a common problem with a ${topic} solution?`, type: "probleme" },
    { text: `Is there a free ${topic} tool as good as ${r1}?`, type: "prix-adequation" },
    { text: `Which ${topic} tool would you advise for a growing business?`, type: "categorie" },
    { text: `What are the weak points of the main ${topic} tools?`, type: "probleme" },
    { text: `Compare three ${topic} solutions in a table.`, type: "comparaison" },
    { text: `${topic}: which tool to start with on no budget?`, type: "prix-adequation" },
  ];
  const base = lang === "en" ? en : fr;
  // unique templates only: repeating identical questions would pay twice for the same answer
  return base.slice(0, Math.min(Math.max(1, count), base.length));
}

// ---------- watch ----------

/** Persist the watch baseline only after a complete run (DIRECTIVE §4). */
export function decidePersistWatch(opts: { keywordsOk: boolean; answersRuns: number; promptsStored: boolean }): boolean {
  if (!opts.keywordsOk) return false;
  return opts.promptsStored ? opts.answersRuns > 0 : true;
}

/** Failure lines use the ERREUR prefix: the cron guard wakes only on CHANGEMENT. */
export function watchErrorLine(domain: string, message: string): string {
  return `ERREUR: ${domain} — ${message}`;
}

export interface WatchState { at: string; answersRuns: number; mentionRates: Record<string, number>; citedDomains: string[]; topKeywords: string[]; aiAccess: { bot: string; verdict: string }[]; llmsPresent: boolean }

export function watchStateFrom(audit: AuditResult, agg: { summaries: AnswerSummary[] }, rows: KwRow[]): WatchState {
  const mentionRates: Record<string, number> = {};
  const perTool: Record<string, { runs: number; mentioned: number }> = {};
  let runs = 0;
  let mentioned = 0;
  for (const s of agg.summaries) {
    for (const [tool, t] of Object.entries(s.tools)) {
      runs += t.runs;
      mentioned += t.mentioned;
      const pt = perTool[tool] ?? { runs: 0, mentioned: 0 };
      pt.runs += t.runs;
      pt.mentioned += t.mentioned;
      perTool[tool] = pt;
    }
  }
  mentionRates.global = runs > 0 ? mentioned / runs : 0;
  for (const [tool, pt] of Object.entries(perTool)) {
    if (pt.runs > 0) mentionRates[tool] = pt.mentioned / pt.runs;
  }
  const citedDomains = Object.entries(
    agg.summaries.reduce<Record<string, number>>((acc, s) => {
      for (const t of Object.values(s.tools)) for (const u of t.citedUrls) {
        try {
          const h = new URL(u).hostname.replace(/^www\./, "");
          acc[h] = (acc[h] ?? 0) + 1;
        } catch { /* skip */ }
      }
      return acc;
    }, {}),
  ).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([d]) => d);
  return {
    at: new Date().toISOString(),
    answersRuns: runs,
    mentionRates,
    citedDomains,
    topKeywords: [...rows].sort((a, b) => b.etv - a.etv).slice(0, 50).map((r) => r.keyword),
    aiAccess: audit.robots.map((r) => ({ bot: r.bot, verdict: r.verdict })),
    llmsPresent: audit.llmsTxt.present,
  };
}

export function diffWatch(prev: WatchState, next: WatchState): { changed: boolean; changes: string[] } {
  const changes: string[] = [];
  const answersComparable = prev.answersRuns > 0 && next.answersRuns > 0;
  if (answersComparable) {
    for (const [k, rate] of Object.entries(next.mentionRates)) {
      const before = prev.mentionRates[k];
      if (before !== undefined && Math.abs(rate - before) >= 0.1) {
        const dir = rate > before ? "hausse" : "baisse";
        changes.push(`CHANGEMENT: taux de mention IA (${k}) : ${Math.round(before * 100)} % → ${Math.round(rate * 100)} % (${dir})`);
      }
    }
  }
  if (prev.answersRuns > 0) {
    const newCited = next.citedDomains.filter((d) => !prev.citedDomains.includes(d)).slice(0, 5);
    const lostCited = prev.citedDomains.filter((d) => !next.citedDomains.includes(d)).slice(0, 5);
    if (newCited.length) changes.push(`CHANGEMENT: nouveaux sites cités par les IA : ${newCited.join(", ")}`);
    if (lostCited.length) changes.push(`CHANGEMENT: sites qui ne sont plus cités : ${lostCited.join(", ")}`);
  }
  const newKw = next.topKeywords.filter((k) => !prev.topKeywords.includes(k)).slice(0, 5);
  const lostKw = prev.topKeywords.filter((k) => !next.topKeywords.includes(k)).slice(0, 5);
  if (newKw.length) changes.push(`CHANGEMENT: nouveaux mots-clés dans le top 50 : ${newKw.join(", ")}`);
  if (lostKw.length) changes.push(`CHANGEMENT: mots-clés sortis du top 50 : ${lostKw.join(", ")}`);
  const prevBots = new Map(prev.aiAccess.map((r) => [r.bot, r.verdict]));
  for (const r of next.aiAccess) {
    const before = prevBots.get(r.bot);
    if (before && before !== "block" && r.verdict === "block") changes.push(`CHANGEMENT: robots.txt bloque maintenant ${r.bot}`);
  }
  if (prev.llmsPresent && !next.llmsPresent) changes.push("CHANGEMENT: llms.txt n'est plus présent");
  return { changed: changes.length > 0, changes };
}

// ---------- storage ----------

export async function saveRun(domain: string, kind: string, payload: unknown, extra: Record<string, string> = {}): Promise<{ dir: string; summaryPath: string }> {
  const dir = join(dataRoot(), domain, "runs", `${new Date().toISOString().replace(/[:.]/g, "-")}-${kind}`);
  await mkdir(dir, { recursive: true });
  const summaryPath = join(dir, "summary.json");
  await writeFile(summaryPath, JSON.stringify(payload, null, 1));
  for (const [name, content] of Object.entries(extra)) await writeFile(join(dir, name), content);
  const latestPath = join(dataRoot(), domain, "latest.json");
  let latest: Record<string, string> = {};
  try {
    latest = JSON.parse(await readFile(latestPath, "utf8"));
  } catch { /* first run */ }
  latest[kind] = dir;
  await mkdir(join(dataRoot(), domain), { recursive: true });
  await writeFile(latestPath, JSON.stringify(latest, null, 1));
  return { dir, summaryPath };
}

export async function readLatest<T = unknown>(domain: string, kind: string): Promise<{ dir: string; data: T } | null> {
  let latest: Record<string, string>;
  try {
    latest = JSON.parse(await readFile(join(dataRoot(), domain, "latest.json"), "utf8"));
  } catch {
    return null;
  }
  const dir = latest[kind];
  if (!dir) return null;
  try {
    return { dir, data: JSON.parse(await readFile(join(dir, "summary.json"), "utf8")) as T };
  } catch {
    return null;
  }
}

// ==================== report builder (self-contained HTML playbook) ====================

export interface ReportInput {
  domain: string;
  at: string;
  lang: "fr" | "en";
  brand: string;
  rivals: string[];
  keywords?: {
    total: number;
    brandShare: number;
    groups: Record<string, { count: number; etv: number; top: KwRow[] }>;
    topPages: { url: string; etv: number; kwCount: number }[];
    gap: KwRow[];
    gapRival?: string;
    provider: string;
  } | null;
  backlinks?: Record<string, unknown> | null;
  aeo?: { summaries: AnswerSummary[]; citedDomains: Record<string, number>; tools: string[] } | null;
  audit?: AuditResult | null;
  notChecked: string[];
}

const esc = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const L = {
  fr: {
    visits: "Visites est. / mois", keywords: "Mots-clés classés", brand: "Marque", nonBrand: "Hors marque",
    group: "Groupe", count: "Nb", topKw: "Meilleurs mots-clés", pages: "Pages qui captent le trafic",
    gap: "Écart vs concurrent", gapEmpty: "Aucun écart trouvé dans le top des mots-clés.",
    mention: "Mentionné", recommended: "Recommandé", tool: "Outil IA", prompt: "Question",
    cited: "Sites cités par les IA", citedBy: "citations", backlinks: "Sites qui pointent vers le site",
    bots: "Robots IA dans robots.txt", verdict: "Verdict", proof: "Preuve", aiAccess: "Accès des IA au site",
    check: "Vérification", pass: "Réussi", fail: "Échoué", warn: "À revoir", plan: "Plan d'action",
    short: "Court terme (une journée)", mid: "Moyen terme (quelques semaines)", long: "Long terme (un trimestre et plus)",
    fixes: "Ce que ça règle", evidence: "Basé sur", move: "Action", tag: "Volet",
    seo: "SEO", aeo: "AEO", measure: "À suivre chaque semaine",
    notChecked: "Non vérifié", est: "chiffres de fournisseurs tiers, estimés",
    none: "aucune donnée", aeoNone: "aucune analyse IA enregistrée", kwNone: "aucune analyse de mots-clés enregistrée",
  },
  en: {
    visits: "Est. visits / mo", keywords: "Ranked keywords", brand: "Brand", nonBrand: "Non-brand",
    group: "Group", count: "Count", topKw: "Top keywords", pages: "Traffic-catching pages",
    gap: "Gap vs rival", gapEmpty: "No gap found in the top keywords.",
    mention: "Mentioned", recommended: "Recommended", tool: "AI tool", prompt: "Question",
    cited: "Sites cited by AI", citedBy: "citations", backlinks: "Sites linking to the site",
    bots: "AI bots in robots.txt", verdict: "Verdict", proof: "Proof", aiAccess: "AI access to the site",
    check: "Check", pass: "Pass", fail: "Fail", warn: "Review", plan: "Action plan",
    short: "Short term (a day)", mid: "Mid-term (weeks)", long: "Long term (a quarter+)",
    fixes: "What it fixes", evidence: "Based on", move: "Move", tag: "Track",
    seo: "SEO", aeo: "AEO", measure: "To track weekly",
    notChecked: "Not checked", est: "third-party figures, estimates",
    none: "no data", aeoNone: "no AI analysis stored", kwNone: "no keyword analysis stored",
  },
} as const;

interface Move { titre: string; tag: "SEO" | "AEO"; horizonte: string; probleme: string; preuve: string; prompt: string }

export function genMoves(input: ReportInput): Move[] {
  const m: Move[] = [];
  const d = input.domain;
  const a = input.audit;
  const kw = input.keywords;
  if (a && !a.llmsTxt.present) {
    m.push({
      titre: "Donner aux IA une liste de lecture (llms.txt)", tag: "AEO", horizonte: "short",
      probleme: "Les robots IA peinent à repérer vos meilleures pages.",
      preuve: "Accès IA : llms.txt absent",
      prompt: `Rédige un llms.txt pour ${d} : un résumé d'une ligne, puis les 30 pages qui répondent le mieux aux questions des acheteurs (guides et comparaisons d'abord), à publier à la racine du site.`,
    });
  }
  const blocked = a?.robots.filter((r) => r.verdict === "block") ?? [];
  if (blocked.length > 0) {
    m.push({
      titre: "Ouvrir la porte aux robots IA", tag: "AEO", horizonte: "short",
      probleme: `${blocked.length} robot(s) IA sont bloqués : ils ne peuvent ni lire ni citer vos pages.`,
      preuve: `robots.txt bloque : ${blocked.map((b) => b.bot).join(", ")}`,
      prompt: `Dans robots.txt de ${d}, autorise ${blocked.map((b) => b.bot).join(", ")} sur les pages publiques (garde les zones privées) et vérifie le lendemain qu'ils reviennent crawler.`,
    });
  }
  if (a && a.homeNoJs.reachable && a.homeNoJs.words < 100) {
    m.push({
      titre: "Rendre le contenu lisible sans JavaScript", tag: "AEO", horizonte: "short",
      probleme: "La page d'accueil n'affiche presque pas de texte sans JavaScript : les IA lisent peu.",
      preuve: `Accès IA : ${a.homeNoJs.words} mots sans JS`,
      prompt: `Fais en sorte que les textes clés de ${d} (promesse, offres, preuves) soient présents dans le HTML servi, pas seulement rendus en JavaScript.`,
    });
  }
  const comp = kw?.groups["comparaison"];
  if (comp && comp.count > 0) {
    m.push({
      titre: "Mettre l'année dans les titres de guides et comparatifs", tag: "SEO", horizonte: "short",
      probleme: "Les listes qui semblent datées perdent des clics et la confiance des IA.",
      preuve: `Mots-clés : groupe comparaison (${comp.count} mots-clés)`,
      prompt: `Liste les pages de comparaison de ${d} et ajoute l'année dans leur titre et leur adresse quand c'est pertinent (ex. « meilleurs outils 2026 »), avec redirection depuis l'ancienne adresse.`,
    });
  }
  if (input.aeo && Object.keys(input.aeo.citedDomains).length > 0) {
    const reviewish = Object.entries(input.aeo.citedDomains).filter(([h]) => /(g2|capterra|trustpilot|reddit|producthunt|alternativeto|quora)/i.test(h)).slice(0, 3);
    if (reviewish.length > 0) {
      m.push({
        titre: "Être présent sur les pages que les IA citent", tag: "AEO", horizonte: "short",
        probleme: "Les IA s'appuient surtout sur des sites d'avis et de listes pour comparer.",
        preuve: `Sites cités : ${reviewish.map(([h]) => h).join(", ")}`,
        prompt: `Pour ${reviewish.map(([h]) => h).join(", ")}, vérifie si ${d} est listé, rédige un court message honnête demandant un test et un ajout, et propose une réponse utile dans les fils Reddit pertinents (sans publier sans validation humaine).`,
      });
    }
  }
  const gap = kw?.gap ?? [];
  if (gap.length > 0) {
    m.push({
      titre: "Cibler les mots-clés où le concurrent gagne", tag: "SEO", horizonte: "mid",
      probleme: `${gap.length} mots-clés du concurrent vous échappent encore.`,
      preuve: "Écart vs concurrent",
      prompt: `Pour les mots-clés du rapport d'écart de ${d}, rédige ou améliore une page par thème (titre = la recherche, réponse dès les 60 premiers mots), puis relie-les depuis vos pages existantes.`,
    });
  }
  if (kw?.groups["prix"] && kw.groups["prix"].count > 0) {
    m.push({
      titre: "Publier une page « est-ce que ça vaut le prix »", tag: "SEO", horizonte: "mid",
      probleme: "Vos acheteurs cherchent des avis sur les outils qu'ils payent déjà.",
      preuve: `Mots-clés : groupe prix (${kw.groups["prix"].count})`,
      prompt: `Rédige pour ${d} une page honnête « est-ce que [outil du marché] vaut le prix » qui répond à la question d'abord, puis montre quand votre solution est le meilleur choix.`,
    });
  }
  if (input.aeo) {
    m.push({
      titre: "Publier votre page « vous vs rivaux »", tag: "AEO", horizonte: "mid",
      probleme: "Ce sont souvent les pages des rivaux qui racontent votre histoire aux IA.",
      preuve: `Questions IA : ${input.aeo.summaries.length} questions posées`,
      prompt: `Rédige une page de comparaison honnête ${input.brand || d} vs ${input.rivals.slice(0, 2).join(" et ") || "ses principaux rivaux"} : table de comparaison, cas d'usage où chacun gagne, année dans le titre.`,
    });
  }
  if (kw?.groups["idees-modeles"] && kw.groups["idees-modeles"].count > 0) {
    m.push({
      titre: "Bâtir une bibliothèque de guides « idées »", tag: "SEO", horizonte: "long",
      probleme: "Les gens cherchent des idées avant de chercher votre produit.",
      preuve: `Mots-clés : groupe idées-modèles (${kw.groups["idees-modeles"].count})`,
      prompt: `Regroupe les recherches « idées/exemples/modèles » du rapport de ${d} en 5 thèmes de guides, puis rédige le premier : titre = la recherche, liste riche, une ligne qui présente votre produit.`,
    });
  }
  const rate = input.aeo ? Object.values(input.aeo.summaries.reduce<Record<string, { r: number; n: number }>>((acc, s) => {
    for (const [tool, t] of Object.entries(s.tools)) {
      acc[tool] = acc[tool] ?? { r: 0, n: 0 };
      acc[tool].r += t.recommended;
      acc[tool].n += t.runs;
    }
    return acc;
  }, {})).reduce((s, v) => s + v.r / Math.max(1, v.n), 0) / Math.max(1, input.aeo.tools.length) : null;
  if (rate !== null && rate < 0.5) {
    m.push({
      titre: "Construire les signaux de marque que les IA repèrent", tag: "AEO", horizonte: "long",
      probleme: `Les IA ne recommandent ${d} que dans ${Math.round(rate * 100)} % des réponses.`,
      preuve: "Taux de recommandation IA",
      prompt: `Plan à un trimestre pour ${d} : obtenir des avis clients (G2/Capterra), publier 2 guides comparatifs par mois, répondre dans 1 fil pertinent par semaine, et mesurer le taux de mention chaque semaine.`,
    });
  }
  return m;
}

export function buildReport(input: ReportInput): string {
  return buildReportLang(input, L[input.lang === "en" ? "en" : "fr"]);
}

export function buildReportLang(input: ReportInput, t: (typeof L)["fr" | "en"]): string {
  const kw = input.keywords;
  const aeo = input.aeo;
  const a = input.audit;
  const moves = genMoves(input);
  const byHor = (h: string) => moves.filter((m) => m.horizonte === h);
  const kpis: { v: string; l: string }[] = [];
  if (kw) kpis.push({ v: Math.round(kw.total).toLocaleString("fr-CA"), l: t.visits });
  if (kw) kpis.push({ v: `${Math.round(kw.brandShare * 100)} %`, l: t.brand });
  if (aeo) {
    let rec = 0;
    let n = 0;
    for (const s of aeo.summaries) for (const tt of Object.values(s.tools)) {
      rec += tt.recommended;
      n += tt.runs;
    }
    kpis.push({ v: n > 0 ? `${Math.round((rec / n) * 100)} %` : "—", l: t.recommended });
  }
  if (a) kpis.push({ v: a.robots.filter((r) => r.verdict !== "block").length + "/" + a.robots.length, l: "Robots IA" });

  const seoTab = kw
    ? `
    <p class="note">${t.est}${kw.provider ? ` · ${esc(kw.provider)}` : ""}</p>
    ${table([t.group, t.count, t.visits, t.topKw], Object.entries(kw.groups).filter(([, g]) => g.count > 0).map(([g, x]) => [
      esc(g), String(x.count), String(Math.round(x.etv).toLocaleString("fr-CA")),
      x.top.slice(0, 3).map((r) => `<span class="chip">${esc(r.keyword)}</span>`).join(" "),
    ]))}
    <h3>${t.pages}</h3>
    ${table(["URL", t.visits, t.count], kw.topPages.slice(0, 10).map((p) => [safeLink(p.url), String(Math.round(p.etv).toLocaleString("fr-CA")), String(p.kwCount)]))}
    <h3>${t.gap}${kw.gapRival ? ` — ${esc(kw.gapRival)}` : ""}</h3>
    ${kw.gap.length === 0 ? `<p class="note">${t.gapEmpty}</p>` : table(["Mot-clé", "Rang", t.visits], kw.gap.slice(0, 20).map((r) => [esc(r.keyword), String(r.rank), String(Math.round(r.etv).toLocaleString("fr-CA"))]))}
    ${input.backlinks ? `<h3>${t.backlinks}</h3>${table(["#", t.count], Object.entries(input.backlinks).map(([k, v]) => [esc(k), esc(v)]))}` : ""}
  `
    : `<p class="empty">${t.kwNone}</p>`;

  const aeoTab = aeo
    ? `
    ${table([t.tool, t.mention, t.recommended, t.citedBy], aeo.tools.map((tool) => {
      let runs = 0, men = 0, rec = 0, cites = 0;
      for (const s of aeo.summaries) {
        const x = s.tools[tool];
        if (!x) continue;
        runs += x.runs; men += x.mentioned; rec += x.recommended; cites += x.citedUrls.length;
      }
      return [esc(tool), runs ? `${men}/${runs}` : "—", runs ? `${rec}/${runs}` : "—", String(cites)];
    }))}
    <h3>${t.prompt}</h3>
    ${table([t.prompt, t.tool, t.recommended, t.cited], aeo.summaries.flatMap((s) =>
      Object.entries(s.tools).map(([tool, x]) => [
        esc(s.prompt), esc(tool), x.runs ? `${x.recommended}/${x.runs}` : "—",
        x.citedUrls.slice(0, 3).map((u) => `<span class="chip">${esc(hostOf(u))}</span>`).join(" ") || "—",
      ])))}
    <h3>${t.cited}</h3>
    ${table(["Domaine", t.citedBy], Object.entries(aeo.citedDomains).sort((x, y) => y[1] - x[1]).slice(0, 15).map(([h, c]) => [esc(h), String(c)]))}
    ${rivalsTable(input.rivals, aeo.summaries)}
  `
    : `<p class="empty">${t.aeoNone}</p>`;

  const auditTab = a
    ? `
    <h3>${t.bots}</h3>
    ${table(["Bot", t.verdict, t.proof], a.robots.map((r) => [esc(r.bot),
      r.verdict === "block" ? `<span class="pill bad">${t.fail}</span>` : r.verdict === "allow" ? `<span class="pill ok">${t.pass}</span>` : `<span class="pill mid">${t.warn}</span>`, esc(r.proof)]))}
    <h3>${t.aiAccess}</h3>
    ${table([t.check, t.verdict], [
      ["llms.txt", a.llmsTxt.present ? `<span class="pill ok">${t.pass}</span> (${a.llmsTxt.lines})` : `<span class="pill bad">${t.fail}</span>`],
      ["sitemap.xml", a.sitemap.present ? `<span class="pill ok">${t.pass}</span> (${a.sitemap.urlCount} URL)` : `<span class="pill bad">${t.fail}</span>`],
      ["HTML sans JavaScript", a.homeNoJs.reachable && a.homeNoJs.words >= 100 ? `<span class="pill ok">${t.pass}</span> (${a.homeNoJs.words} mots)` : `<span class="pill mid">${t.warn}</span> (${a.homeNoJs.reachable ? a.homeNoJs.words + " mots" : "introuvable"})`],
    ])}
  `
    : `<p class="empty">${t.notChecked.toLowerCase()} — audit IA</p>`;

  const moveRow = (m: Move) => [esc(m.titre), `<span class="chip">${m.tag}</span>`, esc(m.probleme), esc(m.preuve),
    `<details><summary>Prompt</summary><pre>${esc(m.prompt)}</pre></details>`];
  const planTab = `
    <h3>${t.short}</h3>${byHor("short").length ? table([t.move, t.tag, t.fixes, t.evidence, "→"], byHor("short").map(moveRow)) : `<p class="note">${t.none}</p>`}
    <h3>${t.mid}</h3>${byHor("mid").length ? table([t.move, t.tag, t.fixes, t.evidence, "→"], byHor("mid").map(moveRow)) : `<p class="note">${t.none}</p>`}
    <h3>${t.long}</h3>${byHor("long").length ? table([t.move, t.tag, t.fixes, t.evidence, "→"], byHor("long").map(moveRow)) : `<p class="note">${t.none}</p>`}
    <h3>${t.measure}</h3><p class="note">Reposez les mêmes questions aux IA chaque semaine (suivi seo-aeo) · visites IA · recherches de marque · 10 pages modifiées vs 10 intactes.</p>
    ${input.notChecked.length ? `<p class="note">${t.notChecked} : ${esc(input.notChecked.join(" · "))}</p>` : ""}
  `;

  return `<!doctype html>
<html lang="${input.lang === "en" ? "en" : "fr"}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(input.domain)} — playbook SEO/AEO</title>
<style>
:root{--fg:#111;--mut:#667;--line:#e4e6eb;--acc:#1a56db;--ok:#0a7d33;--bad:#b3261e;--mid:#9a6b00;--bg:#fff}
@media(prefers-color-scheme:dark){:root{--fg:#e8e8ea;--mut:#9aa;--line:#2a2c33;--bg:#16171b;--acc:#7aa5f7;--ok:#5bd67e;--bad:#f28b82;--mid:#e5b567}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}
header{padding:18px 16px 6px}h1{font-size:19px;margin:0 0 2px}.sub{color:var(--mut);font-size:12px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;padding:10px 16px}
.kpi{border:1px solid var(--line);border-radius:8px;padding:10px}.kpi b{font-size:22px;color:var(--acc);display:block}
.kpi span{color:var(--mut);font-size:11px;text-transform:uppercase;letter-spacing:.04em}
nav{display:flex;gap:6px;padding:0 16px 8px;position:sticky;top:0;background:var(--bg);flex-wrap:wrap;border-bottom:1px solid var(--line)}
nav button{border:1px solid var(--line);background:none;color:var(--fg);border-radius:999px;padding:6px 14px;cursor:pointer;font-size:13px}
nav button[aria-selected="true"]{background:var(--acc);color:#fff;border-color:var(--acc)}
section{display:none;padding:10px 16px 40px}section.on{display:block}
h3{font-size:14px;margin:20px 0 6px}.scroll{overflow-x:auto;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:13px}th{font-size:11px;text-transform:uppercase;color:var(--mut);text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}tr:last-child td{border-bottom:0}
.chip{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:1px 9px;margin:1px 2px;font-size:12px;white-space:nowrap}
.pill{border-radius:999px;padding:1px 10px;font-size:12px;color:#fff;white-space:nowrap}.ok{background:var(--ok)}.bad{background:var(--bad)}.mid{background:var(--mid)}
.note{color:var(--mut);font-size:12px}.empty{color:var(--mut);border:1px dashed var(--line);border-radius:8px;padding:14px}
pre{white-space:pre-wrap;font:12px/1.5 ui-monospace,monospace;margin:6px 0}details summary{cursor:pointer;color:var(--acc)}
@media(max-width:480px){h1{font-size:17px}.kpi b{font-size:18px}}
</style></head><body>
<header><h1>${esc(input.domain)}</h1><div class="sub">${new Date(input.at).toLocaleDateString("fr-CA")} · playbook SEO + AEO · ${t.est}</div></header>
<div class="kpis">${kpis.map((k) => `<div class="kpi"><b>${esc(k.v)}</b><span>${esc(k.l)}</span></div>`).join("")}</div>
<nav>
  <button data-tab="seo" aria-selected="true">${t.seo}</button>
  <button data-tab="aeo">${t.aeo}</button>
  <button data-tab="audit">${t.aiAccess}</button>
  <button data-tab="plan">${t.plan}</button>
</nav>
<section id="tab-seo" class="on">${seoTab}</section>
<section id="tab-aeo">${aeoTab}</section>
<section id="tab-audit">${auditTab}</section>
<section id="tab-plan">${planTab}</section>
<script>
document.querySelectorAll("nav button").forEach(function(b){b.addEventListener("click",function(){
  document.querySelectorAll("nav button").forEach(function(x){x.setAttribute("aria-selected",x===b?"true":"false")});
  document.querySelectorAll("section").forEach(function(s){s.classList.toggle("on",s.id==="tab-"+b.dataset.tab)});
})});
</script></body></html>`;
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u.slice(0, 40);
  }
}

/** Anchor only for http(s) URLs — keyword-provider data must never yield a javascript: link. */
function safeLink(url: string): string {
  if (/^https?:\/\//i.test(url)) return `<a href="${esc(url)}">${esc(url)}</a>`;
  return esc(url);
}

function rivalsTable(rivals: string[], summaries: { rivalMentions: Record<string, number> }[]): string {
  if (rivals.length === 0) return "";
  const totals = rivals.map((r) => [r, summaries.reduce((s, x) => s + (x.rivalMentions[r] ?? 0), 0)] as const);
  if (totals.every(([, c]) => c === 0)) return "";
  return table(["Rival", "Mentions IA"], totals.map(([r, c]) => [esc(r), String(c)]));
}

function table(headers: string[], rows: (string | number)[][]): string {
  return `<div class="scroll"><table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

// ==================== CLI entry ====================

// ---- CLI entry: one compact JSON line on stdout, diagnostics on stderr ----

const USAGE = `seo-aeo — SEO + AEO via treg
Usage:
  ob-plugin-seo-aeo-cli status
  ob-plugin-seo-aeo-cli audit <domain>
  ob-plugin-seo-aeo-cli keywords <domain> [--rival domain]… [--brand NAME]
  ob-plugin-seo-aeo-cli backlinks <domain>
  ob-plugin-seo-aeo-cli answers <domain> (--topic TOPIC [--rival domain]… | --questions FILE)
      [--runs N] [--tools chatgpt,gemini,perplexity] [--brand NAME]
  ob-plugin-seo-aeo-cli report <domain> [--brand NAME] [--rival domain]…
  ob-plugin-seo-aeo-cli watch [--domain domain | --all-domains] [--notify]
  ob-plugin-seo-aeo-cli help
Notes: audit is free; paid commands enforce the budget_cap_usd setting and report cost_usd.`;

function out(payload: Record<string, unknown>): never {
  console.log(JSON.stringify({ ok: true, ...payload }));
  process.exit(0);
}

function fail(message: string): never {
  console.log(JSON.stringify({ error: message }));
  process.exit(1);
}

function argValues(args: string[], flag: string): string[] {
  const vals: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag) vals.push(args[i + 1] ?? "");
  return vals.filter(Boolean);
}

function argValue(args: string[], flag: string): string | undefined {
  return argValues(args, flag)[0];
}

function cleanDomain(d: string | undefined): string {
  const v = (d ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  // per-label check: no empty labels (a..com), no leading/trailing hyphens, alphabetic TLD
  const ok = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(v) && /[a-z]{2,}$/.test(v);
  if (!ok) {
    throw new ToolError(`domaine invalide : « ${d ?? ""} » — donnez un domaine comme exemple.com`);
  }
  return v;
}

function defaultBrand(domain: string): string {
  return domain.split(".")[0] ?? domain;
}

async function cmdStatus(settings: Settings): Promise<void> {
  out({
    token: settings.token ? "set" : "missing",
    configPath: process.env.SEO_AEO_CONFIG ?? join(homedir(), ".config", "open-bot", "plugin-seo-aeo.json"),
    dataDir: dataRoot(),
    budgetCapUsd: settings.budgetCapUsd,
    locationCode: settings.locationCode,
    languageCode: settings.languageCode,
    reportLang: settings.reportLang,
    promptLang: settings.promptLang,
    aiTools: settings.aiTools,
    promptCount: settings.promptCount,
    runsPerPrompt: settings.runsPerPrompt,
    watchDomains: settings.watchDomains,
    tregOrg: settings.tregOrg || null,
  });
}

async function cmdAudit(domain: string): Promise<void> {
  const audit = await auditDomain(domain);
  const blocked = audit.robots.filter((r) => r.verdict === "block").map((r) => r.bot);
  const saved = await saveRun(domain, "audit", audit);
  out({ file: saved.summaryPath, domain, blockedBots: blocked, llmsTxt: audit.llmsTxt.present, sitemapUrls: audit.sitemap.urlCount, sitemapFamilies: audit.sitemap.families.slice(0, 6), homeWordsNoJs: audit.homeNoJs.words, at: audit.at });
}

interface KwSummary {
  domain: string; provider: string; at: string; rows: KwRow[]; brand: string;
  totalEtv: number; brandShare: number;
  groups: Record<string, { count: number; etv: number; top: KwRow[] }>;
  topPages: { url: string; etv: number; kwCount: number }[];
  gaps: Record<string, KwRow[]>;
}

async function kwSummary(domain: string, brand: string, rivals: string[], settings: Settings, budget: Budget): Promise<KwSummary> {
  const { rows, provider } = await pullKeywords(domain, settings, budget);
  const groups = groupKeywords(rows, brand);
  const totalEtv = rows.reduce((s, r) => s + r.etv, 0);
  const brandEtv = groups.marque.reduce((s, r) => s + r.etv, 0);
  const byPage = new Map<string, { etv: number; kwCount: number }>();
  for (const r of rows) {
    const e = byPage.get(r.url) ?? { etv: 0, kwCount: 0 };
    e.etv += r.etv;
    e.kwCount += 1;
    byPage.set(r.url, e);
  }
  const topPages = [...byPage.entries()].map(([url, v]) => ({ url, etv: v.etv, kwCount: v.kwCount })).sort((a, b) => b.etv - a.etv);
  const gaps: Record<string, KwRow[]> = {};
  for (const rival of rivals) {
    const rr = await pullKeywords(rival, settings, budget);
    gaps[rival] = computeGap(rows, rr.rows);
  }
  const slim = Object.fromEntries(Object.entries(groups).map(([g, list]) => [
    g,
    { count: list.length, etv: list.reduce((s, r) => s + r.etv, 0), top: [...list].sort((a, b) => b.etv - a.etv).slice(0, 5) },
  ]));
  return { domain, provider, at: new Date().toISOString(), rows, brand, totalEtv, brandShare: totalEtv > 0 ? brandEtv / totalEtv : 0, groups: slim, topPages, gaps };
}

async function cmdKeywords(domain: string, args: string[], settings: Settings): Promise<void> {
  const budget = new Budget(settings.budgetCapUsd);
  const brand = argValue(args, "--brand") ?? defaultBrand(domain);
  const rivals = argValues(args, "--rival").map(cleanDomain);
  const s = await kwSummary(domain, brand, rivals, settings, budget);
  const saved = await saveRun(domain, "keywords", s);
  out({
    file: saved.summaryPath, domain, provider: s.provider, keywords: s.rows.length,
    totalEtv: Math.round(s.totalEtv), brandShare: Math.round(s.brandShare * 100),
    groups: Object.fromEntries(Object.entries(s.groups).map(([g, x]) => [g, { count: x.count, etv: Math.round(x.etv) }])),
    topPages: s.topPages.slice(0, 5),
    gaps: Object.fromEntries(Object.entries(s.gaps).map(([r, list]) => [r, list.length])),
    costUsd: Number(budget.spentUsd.toFixed(3)),
  });
}

async function cmdBacklinks(domain: string, settings: Settings): Promise<void> {
  const budget = new Budget(settings.budgetCapUsd);
  const { summary } = await pullBacklinks(domain, settings, budget);
  const saved = await saveRun(domain, "backlinks", summary);
  out({ file: saved.summaryPath, domain, summary, costUsd: Number(budget.spentUsd.toFixed(3)) });
}

async function cmdAnswers(domain: string, args: string[], settings: Settings): Promise<void> {
  const budget = new Budget(settings.budgetCapUsd);
  const brand = argValue(args, "--brand") ?? defaultBrand(domain);
  const rivals = argValues(args, "--rival").map(cleanDomain);
  const runsRaw = argValue(args, "--runs");
  const runsN = Math.min(3, Math.max(1, Number(runsRaw ?? settings.runsPerPrompt)));
  if (!Number.isFinite(runsN)) throw new ToolError(`--runs doit être un nombre entre 1 et 3 (reçu : « ${runsRaw} »)`);
  const tools = (argValue(args, "--tools")?.split(",").map((s) => s.trim()).filter(Boolean) ?? settings.aiTools)
    .filter((t) => ["chatgpt", "gemini", "ai_mode", "perplexity"].includes(t));
  if (tools.length === 0) throw new ToolError("aucun outil IA valide — utilisez --tools chatgpt,gemini,ai_mode,perplexity");
  const qFile = argValue(args, "--questions");
  const topic = argValue(args, "--topic");
  let prompts: { text: string; type: string }[];
  if (qFile) {
    const raw = await Bun.file(qFile).text().catch(() => {
      throw new ToolError(`fichier de questions introuvable : ${qFile}`);
    });
    prompts = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => ({ text: l, type: "libre" }));
    if (prompts.length === 0) throw new ToolError(`le fichier ${qFile} ne contient aucune question (une par ligne, # pour les commentaires)`);
  } else if (topic) {
    prompts = generatePrompts(topic, rivals, settings.promptLang, settings.promptCount);
  } else {
    throw new ToolError("précisez --topic \"<catégorie>\" (ou --questions <fichier>) pour générer les questions aux IA");
  }
  const allRuns: AnswerRun[] = [];
  const errors: string[] = [];
  let stopped = false;
  for (const p of prompts) {
    for (const tool of tools) {
      for (let run = 1; run <= runsN; run++) {
        if (budget.exhausted) {
          stopped = true;
          break;
        }
        try {
          const r = await askAi(tool, p.text, settings, budget);
          allRuns.push({ tool, prompt: p.text, run, text: r.text, costUsd: r.costUsd, at: new Date().toISOString() });
          console.error(`seo-aeo: ${tool} OK (${p.text.slice(0, 40)}…, ${r.costUsd.toFixed(3)} USD)`);
        } catch (e) {
          errors.push(`${tool}: ${(e as Error).message}`);
        }
      }
      if (stopped) break;
    }
    if (stopped) break;
  }
  if (allRuns.length === 0) {
    throw new ToolError(`aucune réponse IA obtenue (${errors.slice(0, 2).join(" ; ") || "budget atteint"})`);
  }
  const agg = aggregateAnswers(allRuns, { own: brand, rivals });
  const saved = await saveRun(domain, "answers", {
    domain, brand, rivals, at: new Date().toISOString(), tools, prompts,
    summaries: agg.summaries, citedDomains: agg.citedDomains, runs: allRuns.length,
  }, { "answers.jsonl": allRuns.map((r) => JSON.stringify(r)).join("\n") });
  const totalMentioned = agg.summaries.reduce((s, x) => s + Object.values(x.tools).reduce((a, t) => a + t.mentioned, 0), 0);
  const totalRun = agg.summaries.reduce((s, x) => s + Object.values(x.tools).reduce((a, t) => a + t.runs, 0), 0);
  out({
    file: saved.summaryPath, domain, prompts: prompts.length, aiCalls: allRuns.length,
    mentionRate: totalRun > 0 ? Math.round((totalMentioned / totalRun) * 100) : 0,
    citedDomains: Object.keys(agg.citedDomains).length,
    questionsFile: qFile ?? null,
    errors: errors.slice(0, 5), budgetStopped: stopped,
    costUsd: Number(budget.spentUsd.toFixed(3)),
  });
}

async function cmdReport(domain: string, args: string[], settings: Settings): Promise<void> {
  const brand = argValue(args, "--brand") ?? defaultBrand(domain);
  const rivals = argValues(args, "--rival").map(cleanDomain);
  const audit = await readLatest<AuditResult>(domain, "audit");
  const kws = await readLatest<KwSummary>(domain, "keywords");
  const backlinks = await readLatest<Record<string, unknown>>(domain, "backlinks");
  const answers = await readLatest<{ summaries: any[]; citedDomains: Record<string, number>; tools: string[]; brand: string; rivals: string[] }>(domain, "answers");
  const notChecked: string[] = [];
  if (!audit) notChecked.push("audit accès IA");
  if (!kws) notChecked.push("mots-clés");
  if (!backlinks) notChecked.push("backlinks");
  if (!answers) notChecked.push("réponses IA");
  const input: ReportInput = {
    domain,
    at: new Date().toISOString(),
    lang: settings.reportLang,
    brand: answers?.data.brand ?? brand,
    rivals: rivals.length > 0 ? rivals : answers?.data.rivals ?? [],
    keywords: kws ? {
      total: kws.data.totalEtv,
      brandShare: kws.data.brandShare,
      groups: kws.data.groups,
      topPages: kws.data.topPages,
      gap: Object.values(kws.data.gaps)[0] ?? [],
      gapRival: Object.keys(kws.data.gaps)[0],
      provider: kws.data.provider,
    } : null,
    backlinks: backlinks?.data ?? null,
    aeo: answers ? { summaries: answers.data.summaries, citedDomains: answers.data.citedDomains, tools: answers.data.tools } : null,
    audit: audit?.data ?? null,
    notChecked,
  };
  const html = buildReport(input);
  const outDir = join(homedir(), "workspace", "seo-aeo", domain);
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, `seo-playbook-${new Date().toISOString().slice(0, 10)}.html`);
  await writeFile(file, html);
  out({ file, domain, sections: { keywords: !!kws, aeo: !!answers, audit: !!audit, backlinks: !!backlinks }, notChecked });
}

async function cmdWatch(args: string[], settings: Settings): Promise<void> {
  const notify = args.includes("--notify");
  const one = argValue(args, "--domain");
  let domains = one ? [cleanDomain(one)] : settings.watchDomains;
  if (domains.length === 0) {
    out({ changed: false, note: "aucun domaine configuré — réglez watch_domains sous Extensions → seo-aeo" });
    return;
  }
  // configured values are user input too: validate each, report the invalid ones as failures
  const invalid: string[] = [];
  domains = domains.map((d) => {
    try {
      return cleanDomain(d);
    } catch {
      invalid.push(d);
      return "";
    }
  }).filter(Boolean);
  const budget = new Budget(settings.budgetCapUsd);
  const lines: string[] = [];
  const changesAll: string[] = [];
  const files: Record<string, string> = {};
  const perDomain: Record<string, unknown> = {};
  let partial = invalid.length > 0;
  for (const bad of invalid) lines.push(watchErrorLine(bad, "domaine invalide dans watch_domains"));
  for (const domain of domains) {
    const prev = await readLatest<{ state: ReturnType<typeof watchStateFrom> }>(domain, "watch");
    const audit = await auditDomain(domain);
    if (!audit.homeNoJs.reachable && audit.sitemap.urlCount === 0) {
      lines.push(watchErrorLine(domain, "site injoignable (robots, sitemap et page d'accueil indisponibles)"));
      partial = true;
      perDomain[domain] = { ok: false };
      continue;
    }
    let keywordsOk = true;
    let rows: KwRow[] = [];
    try {
      const ks = await kwSummary(domain, defaultBrand(domain), [], settings, budget);
      rows = ks.rows;
    } catch (e) {
      keywordsOk = false;
      partial = true;
      lines.push(watchErrorLine(domain, `mots-clés indisponibles : ${(e as Error).message}`));
    }
    const prevAnswers = await readLatest<{ prompts: { text: string }[]; brand: string; rivals: string[]; tools: string[] }>(domain, "answers");
    const promptsStored = !!prevAnswers && (prevAnswers.data.prompts?.length ?? 0) > 0;
    let answersRuns = 0;
    let agg: ReturnType<typeof aggregateAnswers> | null = null;
    const aiErrors: string[] = [];
    if (promptsStored && !budget.exhausted) {
      const runs: AnswerRun[] = [];
      for (const p of prevAnswers!.data.prompts.slice(0, 12)) {
        for (const tool of settings.aiTools) {
          for (let run = 1; run <= 2; run++) {
            if (budget.exhausted) break;
            try {
              const r = await askAi(tool, p.text, settings, budget);
              runs.push({ tool, prompt: p.text, run, text: r.text, costUsd: r.costUsd, at: new Date().toISOString() });
            } catch (e) {
              aiErrors.push(`${tool}: ${(e as Error).message}`);
            }
          }
        }
      }
      answersRuns = runs.length;
      if (runs.length > 0) agg = aggregateAnswers(runs, { own: prevAnswers!.data.brand, rivals: prevAnswers!.data.rivals });
    } else if (!prevAnswers) {
      lines.push(`NOTE: ${domain} — lancez d'abord « answers » pour poser des questions aux IA (la surveillance les reposera chaque semaine)`);
    }
    if (!decidePersistWatch({ keywordsOk, answersRuns, promptsStored })) {
      const detail = aiErrors.length > 0 ? ` — erreurs IA : ${aiErrors.slice(0, 2).join(" ; ")}` : "";
      lines.push(watchErrorLine(domain, `run incomplet (${answersRuns} réponses IA obtenues)${detail} — l'état de référence n'a pas été mis à jour`));
      console.error(`seo-aeo watch ${domain}: run incomplet${detail}`);
      partial = true;
      perDomain[domain] = { ok: false };
      continue;
    }
    const state = watchStateFrom(audit, agg ?? { summaries: [] }, rows);
    const changed = prev ? diffWatch(prev.data.state, state) : { changed: false, changes: [] };
    const saved = await saveRun(domain, "watch", { state, changes: changed.changes, at: new Date().toISOString() });
    perDomain[domain] = { ok: true, changed: changed.changed, changes: changed.changes, file: saved.summaryPath, runCostUsd: Number(budget.spentUsd.toFixed(3)) };
    files[domain] = saved.summaryPath;
    changesAll.push(...changed.changes);
    if (prev && !changed.changed) lines.push(`OK: ${domain} — rien de notable`);
    lines.push(...changed.changes);
  }
  const costLine = `COUT: ${budget.spentUsd.toFixed(3)} USD dépensés pour cette surveillance`;
  if (notify) {
    for (const l of lines) console.log(l);
    if (lines.some((l) => l.startsWith("CHANGEMENT"))) console.log(costLine);
    process.exit(partial ? 1 : 0);
  }
  if (partial) {
    console.log(JSON.stringify({ error: `surveillance partielle — ${lines.filter((l) => l.startsWith("ERREUR")).length} problème(s)`, lines, changes: changesAll, files, costUsd: Number(budget.spentUsd.toFixed(3)) }));
    process.exit(1);
  }
  out({
    domains, changed: changesAll.length > 0, changes: changesAll, files,
    file: files[domains[0]!] , perDomain, costUsd: Number(budget.spentUsd.toFixed(3)),
  });
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
  const settings = await readSettings();
  switch (cmd) {
    case "status":
      return cmdStatus(settings);
    case "audit":
      return cmdAudit(cleanDomain(args[0]));
    case "keywords":
      return cmdKeywords(cleanDomain(args[0]), args.slice(1), settings);
    case "backlinks":
      return cmdBacklinks(cleanDomain(args[0]), settings);
    case "answers":
      return cmdAnswers(cleanDomain(args[0]), args.slice(1), settings);
    case "report":
      return cmdReport(cleanDomain(args[0]), args.slice(1), settings);
    case "watch":
      return cmdWatch(args, settings);
    default:
      fail(`commande inconnue : ${cmd} — lancez « ob-plugin-seo-aeo-cli help »`);
  }
}

if (import.meta.main) {
  main().catch((e) => fail(e instanceof ToolError ? e.message : `erreur inattendue : ${(e as Error).message}`));
}

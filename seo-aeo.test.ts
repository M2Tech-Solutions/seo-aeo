// seo-aeo.test.ts — hermetic tests (zero network: fetch is stubbed, temp dirs only)
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRobots, stripHtml, sitemapFamilies, isPublicSameSiteUrl, groupKeywords, computeGap,
  extractCited, extractTopPicks, classifySource, brandInText, aggregateAnswers, generatePrompts,
  diffWatch, watchStateFrom, decidePersistWatch, watchErrorLine, injectFetch, tregCall, Budget,
  auditDomain, fetchSitemap, ToolError, type AnswerRun, type AuditResult, type KwRow, type Settings,
} from "./seo-aeo";
import { buildReport } from "./seo-aeo";

let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "seo-aeo-test-"));
  if (!tmp.startsWith(join(tmpdir(), "seo-aeo-test-"))) throw new Error("temp dir assertion failed");
  process.env.SEO_AEO_DATA = join(tmp, "modata"); // module-level storage tests stay in temp
});

afterAll(async () => {
  injectFetch(null);
  await rm(tmp, { recursive: true, force: true });
});

const kw = (keyword: string, rank: number, etv: number, url = "https://example.com/"): KwRow => ({ keyword, rank, etv, url });

const SETTINGS: Settings = {
  budgetCapUsd: 8, locationCode: 2840, languageCode: "en", reportLang: "fr", promptLang: "fr",
  aiTools: ["chatgpt"], promptCount: 10, runsPerPrompt: 2, watchDomains: [], tregOrg: "", token: "tok-test",
};

describe("parseRobots", () => {
  test("covers every agreed AI bot, all 12 names", () => {
    const r = parseRobots("");
    const bots = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-User", "Claude-SearchBot", "PerplexityBot", "Perplexity-User", "Google-Extended", "meta-externalagent", "anthropic-ai", "Bingbot"];
    for (const bot of bots) expect(r.some((x) => x.bot === bot)).toBeTrue();
    expect(r.length).toBe(12);
  });
  test("specific group blocks a bot, others fall back to *", () => {
    const r = parseRobots("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\n");
    expect(r.find((x) => x.bot === "GPTBot")?.verdict).toBe("block");
    expect(r.find((x) => x.bot === "ClaudeBot")?.verdict).toBe("absent");
  });
  test("empty robots allows everyone", () => {
    const r = parseRobots("User-agent: *\nAllow: /\n");
    expect(r.every((x) => x.verdict !== "block")).toBeTrue();
  });
  test("star wildcard disallow blocks unspecified bots", () => {
    const r = parseRobots("User-agent: *\nDisallow: /\n");
    expect(r.every((x) => x.verdict === "block")).toBeTrue();
  });
  test("allow-list pattern: GPTBot allowed while the rest stays blocked", () => {
    const r = parseRobots("User-agent: GPTBot\nAllow: /\n\nUser-agent: *\nDisallow: /\n");
    expect(r.find((x) => x.bot === "GPTBot")?.verdict).toBe("allow");
    expect(r.find((x) => x.bot === "ClaudeBot")?.verdict).toBe("block");
  });
  test("multi-user-agent groups stay together", () => {
    const r = parseRobots("User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /\n");
    expect(r.find((x) => x.bot === "GPTBot")?.verdict).toBe("block");
    expect(r.find((x) => x.bot === "ClaudeBot")?.verdict).toBe("block");
  });
});

describe("auditDomain assembly (stubs, no network)", () => {
  test("llms.txt, sitemap and robots are detected from fetched files", async () => {
    injectFetch(async (url) => {
      const u = String(url);
      const body = u.endsWith("/robots.txt") ? "User-agent: GPTBot\nDisallow: /\n"
        : u.endsWith("/llms.txt") ? "# llms\n\n- [Guide](https://example.com/guide)\n"
        : u.endsWith("/sitemap.xml") ? '<urlset><url><loc>https://example.com/blog/a</loc></url></urlset>'
        : "<html><title>Example</title><body><p>" + "mot ".repeat(150) + "</p></body></html>";
      return new Response(body, { status: 200 });
    });
    const a = await auditDomain("example.com");
    expect(a.llmsTxt.present).toBeTrue();
    expect(a.llmsTxt.lines).toBeGreaterThan(0);
    expect(a.robots.find((x) => x.bot === "GPTBot")?.verdict).toBe("block");
    expect(a.sitemap.present).toBeTrue();
    expect(a.sitemap.families).toEqual([{ family: "/blog", count: 1 }]);
    expect(a.homeNoJs.words).toBeGreaterThan(100);
    injectFetch(null);
  });
  test("sitemap counting ignores other-site <loc> hosts", () => {
    injectFetch(async () => new Response('<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://notexample.com/b</loc></url></urlset>', { status: 200 }));
    return fetchSitemap("example.com").then((s) => {
      expect(s.urlCount).toBe(1);
      injectFetch(null);
    });
  });
});

test("stripHtml removes scripts, tags and entities (no-JS text heuristic)", () => {
  const words = stripHtml("<html><head><script>var x=1;</script></head><body><h1>Bonjour &amp; salut</h1><p>Monde</p></body></html>");
  expect(words).toBe("Bonjour salut Monde");
  expect(words).not.toContain("var x");
});

describe("sitemap families", () => {
  test("groups URLs by first path segment, counts them, sorts by size", () => {
    const f = sitemapFamilies([
      "https://example.com/blog/a", "https://example.com/blog/b", "https://example.com/blog/c",
      "https://example.com/pricing", "https://docs.example.com/api/x",
    ]);
    expect(f[0]).toEqual({ family: "/blog", count: 3 });
    expect(f.find((x) => x.family === "/pricing")?.count).toBe(1);
  });
  test("root URL counts as /", () => {
    expect(sitemapFamilies(["https://example.com/"])).toEqual([{ family: "/", count: 1 }]);
  });
});

describe("isPublicSameSiteUrl (SSRF guard)", () => {
  test("allows https same-site", () => {
    expect(isPublicSameSiteUrl("https://example.com/sitemap-shop.xml", "example.com")).toBeTrue();
    expect(isPublicSameSiteUrl("https://cdn.example.com/s.xml", "example.com")).toBeTrue();
  });
  test("rejects other hosts, private ranges and odd schemes", () => {
    expect(isPublicSameSiteUrl("http://169.254.169.254/latest", "example.com")).toBeFalse();
    expect(isPublicSameSiteUrl("http://localhost/x", "example.com")).toBeFalse();
    expect(isPublicSameSiteUrl("https://rival.com/x", "example.com")).toBeFalse();
    expect(isPublicSameSiteUrl("file:///etc/passwd", "example.com")).toBeFalse();
    expect(isPublicSameSiteUrl("https://user:pw@example.com/x", "example.com")).toBeFalse();
    expect(isPublicSameSiteUrl("not a url", "example.com")).toBeFalse();
  });
});

describe("keyword grouping (brand-first, word boundary)", () => {
  const rows = [
    kw("example login", 1, 500), kw("example pricing", 3, 300), kw("example app", 2, 200),
    kw("crm pricing", 5, 200), kw("best crm for startups", 6, 180),
    kw("how to install a crm", 8, 100), kw("logo ideas", 12, 50), kw("crm api docs", 4, 40),
    kw("random thing", 30, 10), kw("exampler tool", 20, 5),
  ];
  const g = groupKeywords(rows, "example");
  test("brand queries (name, name+pricing/login/app) land in marque", () => {
    expect(g.marque.map((r) => r.keyword)).toEqual(["example login", "example pricing", "example app"]);
  });
  test("word boundary: examplex is not the brand", () => {
    expect(g.marque.map((r) => r.keyword)).not.toContain("exampler tool");
  });
  test("non-brand rule groups land in their buckets", () => {
    expect(g.prix.map((r) => r.keyword)).toContain("crm pricing");
    expect(g.comparaison.map((r) => r.keyword)).toContain("best crm for startups");
    expect(g["comment-faire"].map((r) => r.keyword)).toContain("how to install a crm");
    expect(g["idees-modeles"].map((r) => r.keyword)).toContain("logo ideas");
    expect(g["docs-aide"].map((r) => r.keyword)).toContain("crm api docs");
    expect(g.autre.map((r) => r.keyword)).toContain("random thing");
  });
  test("gap: rival top-10 keywords the target lacks", () => {
    const rival = [kw("example alternative", 2, 400, "https://rival.com/"), kw("example login", 9, 500, "https://rival.com/"), kw("far keyword", 40, 10, "https://rival.com/")];
    const gap = computeGap(rows, rival);
    expect(gap.map((r) => r.keyword)).toEqual(["example alternative"]);
  });
});

describe("answer extraction", () => {
  const text = `Voici mes choix :\n1. Acme CRM — le meilleur rapport qualité prix\n2. Beta Tools\n3. Example Inc\nSources : https://reddit.com/r/saas https://www.g2.com/categories/crm https://example.com/pricing https://rival.com/vs`;
  test("top picks parsed from numbered lists", () => {
    expect(extractTopPicks(text)).toEqual(["Acme CRM", "Beta Tools", "Example Inc"]);
  });
  test("cited URLs extracted once", () => {
    const urls = extractCited(text);
    expect(urls.length).toBe(4);
    expect(urls.some((u) => u.startsWith("https://reddit.com"))).toBeTrue();
  });
  test("source classification", () => {
    expect(classifySource("https://www.g2.com/categories/crm", "example.com", [])).toBe("review");
    expect(classifySource("https://reddit.com/r/saas", "example.com", [])).toBe("reddit");
    expect(classifySource("https://example.com/pricing", "example.com", [])).toBe("own");
    expect(classifySource("https://rival.com/vs", "example.com", ["rival.com"])).toBe("rival");
    expect(classifySource("https://blog.elsewhere.io/best-crm-tools", "example.com", [])).toBe("liste");
  });
  test("brand detection is word-bounded", () => {
    expect(brandInText("We like Example Inc", "Example Inc")).toBeTrue();
    expect(brandInText("Exampler is different", "Example")).toBeFalse();
  });
  test("aggregation counts own mentions, rival mentions, recommendations, citations", () => {
    const runs: AnswerRun[] = [
      { tool: "chatgpt", prompt: "best crm?", run: 1, text, costUsd: 0.01, at: "2026-12-20" },
      { tool: "chatgpt", prompt: "best crm?", run: 2, text: "1. Beta Tools\n2. Example Inc\nRival Inc est moins cher.\nhttps://youtube.com/watch?v=x", costUsd: 0.01, at: "2026-12-20" },
    ];
    const agg = aggregateAnswers(runs, { own: "Example Inc", rivals: ["rival.com", "Rival Inc"] });
    expect(agg.summaries.length).toBe(1);
    const t = agg.summaries[0]!.tools["chatgpt"]!;
    expect(t.runs).toBe(2);
    expect(t.mentioned).toBe(2);
    expect(t.recommended).toBe(2);
    expect(agg.summaries[0]!.rivalMentions["Rival Inc"]).toBe(1);
    expect((agg.summaries[0]!.rivalMentions["rival.com"] ?? 0)).toBe(0); // domain name is not prose mention
    expect(agg.costUsd).toBeCloseTo(0.02);
    expect(agg.citedDomains["example.com"]).toBe(1);
  });
});

describe("prompt generation", () => {
  test("covers the four buyer types with placeholder rivals only", () => {
    const ps = generatePrompts("comptabilité", ["Acme Corp", "Beta LLC"], "fr", 8);
    expect(ps.length).toBe(8);
    const types = new Set(ps.map((p) => p.type));
    for (const want of ["categorie", "comparaison", "prix-adequation", "probleme"]) expect(types.has(want)).toBeTrue();
    expect(ps.some((p) => p.text.includes("Acme Corp"))).toBeTrue();
    expect(ps.every((p) => !p.text.includes("QuickBooks"))).toBeTrue();
  });
  test("never repeats an identical paid question", () => {
    const ps = generatePrompts("comptabilité", ["Acme Corp"], "fr", 30);
    expect(new Set(ps.map((p) => p.text)).size).toBe(ps.length);
    expect(ps.length).toBeLessThanOrEqual(12);
  });
});

describe("budget guard", () => {
  test("accumulates and exhausts", () => {
    const b = new Budget(1);
    b.spentUsd += 0.6;
    expect(b.exhausted).toBeFalse();
    b.spentUsd += 0.4;
    expect(b.exhausted).toBeTrue();
    expect(b.remainingUsd).toBe(0);
  });
  test("treg call: budget-capped headers, cost accounting, stop before the cap", async () => {
    const calls: { init?: RequestInit }[] = [];
    injectFetch(async (_url, init) => {
      calls.push({ init });
      return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { "X-Treg-Cost-Micro": "60000", "X-Treg-Call-Id": "c1" } });
    });
    const budget = new Budget(0.05);
    const out = await tregCall(SETTINGS, budget, "some.tool", { body: { x: 1 }, maxCostUsd: 0.2 });
    expect(out.status).toBe(200);
    const h = new Headers(calls[0]!.init?.headers);
    expect(h.get("X-Treg-Token")).toBe("tok-test");
    expect(h.get("X-Treg-Route-Max-Cost")).toBe("0.05"); // min(0.2, remaining 0.05)
    expect(h.get("Idempotency-Key")).toBeTruthy();
    expect(budget.spentUsd).toBeCloseTo(0.06); // 60000 micro-USD
    // cap exceeded: next call refuses before any fetch
    await expect(tregCall(SETTINGS, budget, "some.tool", { maxCostUsd: 0.1 })).rejects.toThrow("plafond");
    expect(calls.length).toBe(1);
  });
  test("missing token refuses before any network", async () => {
    injectFetch(async () => {
      throw new Error("network must not be reached");
    });
    await expect(tregCall({ ...SETTINGS, token: null }, new Budget(1), "x", { maxCostUsd: 0.1 })).rejects.toThrow("treg_token");
  });
});

describe("watch diffing", () => {
  const audit = (verdict: string): AuditResult => ({
    domain: "example.com", at: "2026-12-20",
    robots: [{ bot: "GPTBot", verdict: verdict as any, proof: "x" }],
    llmsTxt: { present: true, url: "https://example.com/llms.txt", lines: 3 },
    sitemap: { present: true, urlCount: 10, families: [], lastmods: [] },
    homeNoJs: { reachable: true, words: 300, title: "t" },
  });
  const state = (mention: number, cited: string[], kws: string[], verdict = "allow", llms = true, runs = 4, rates?: Record<string, number>) => ({
    at: "2026-12-20", answersRuns: runs, mentionRates: rates ?? { global: mention }, citedDomains: cited, topKeywords: kws,
    aiAccess: [{ bot: "GPTBot", verdict }], llmsPresent: llms,
  });
  test("silence when nothing notable", () => {
    const d = diffWatch(state(0.5, ["a.com"], ["kw1"]), state(0.52, ["a.com"], ["kw1"]));
    expect(d.changed).toBeFalse();
  });
  test("fires on mention-rate delta >= 10 points", () => {
    const d = diffWatch(state(0.5, ["a.com"], ["kw1"]), state(0.65, ["a.com"], ["kw1"]));
    expect(d.changed).toBeTrue();
    expect(d.changes.some((c) => c.includes("taux de mention"))).toBeTrue();
  });
  test("per-tool swing fires even when the global rate holds", () => {
    const base = state(0.5, ["a.com"], ["kw1"], "allow", true, 4, { global: 0.5, chatgpt: 0.5, gemini: 0.5 });
    const next = { ...state(0.5, ["a.com"], ["kw1"]), mentionRates: { global: 0.5, chatgpt: 0.1, gemini: 0.9 } };
    const d = diffWatch(base, next);
    expect(d.changed).toBeTrue();
    expect(d.changes.some((c) => c.includes("(chatgpt)"))).toBeTrue();
    expect(d.changes.some((c) => c.includes("(gemini)"))).toBeTrue();
  });
  test("watchStateFrom records per-tool mention rates", () => {
    const runs: AnswerRun[] = [
      { tool: "chatgpt", prompt: "q", run: 1, text: "Example Inc", costUsd: 0, at: "" },
      { tool: "chatgpt", prompt: "q", run: 2, text: "rien", costUsd: 0, at: "" },
      { tool: "perplexity", prompt: "q", run: 1, text: "Example Inc", costUsd: 0, at: "" },
    ];
    const agg = aggregateAnswers(runs, { own: "Example Inc", rivals: [] });
    const s = watchStateFrom(audit("allow"), agg, []);
    expect(s.mentionRates.chatgpt).toBeCloseTo(0.5);
    expect(s.mentionRates.perplexity).toBe(1);
    expect(s.mentionRates.global).toBeCloseTo(2 / 3);
  });
  test("fires on new/lost citations and keywords", () => {
    const d = diffWatch(state(0.5, ["a.com"], ["kw1"]), state(0.5, ["a.com", "b.com"], ["kw1", "kw2"]));
    expect(d.changed).toBeTrue();
    expect(d.changes.some((c) => c.includes("nouveaux sites cités"))).toBeTrue();
    expect(d.changes.some((c) => c.includes("nouveaux mots-clés"))).toBeTrue();
  });
  test("no spurious diffs when the previous baseline had no AI answers", () => {
    const d = diffWatch(state(0, [], ["kw1"], "allow", true, 0), state(0.8, ["a.com"], ["kw1"], "allow", true, 4));
    expect(d.changed).toBeFalse();
  });
  test("fires on robots regression and llms removal", () => {
    const d1 = diffWatch(state(0.5, [], [], "allow", true), state(0.5, [], [], "block", false));
    expect(d1.changes.some((c) => c.includes("bloque maintenant GPTBot"))).toBeTrue();
    expect(d1.changes.some((c) => c.includes("llms.txt"))).toBeTrue();
  });
  test("failure lines never wake the cron guard", () => {
    const line = watchErrorLine("example.com", "mots-clés indisponibles");
    expect(line.startsWith("ERREUR:")).toBeTrue();
    expect(line.includes("CHANGEMENT")).toBeFalse();
  });
  test("state persists only after a complete run", () => {
    expect(decidePersistWatch({ keywordsOk: false, answersRuns: 5, promptsStored: true })).toBeFalse();
    expect(decidePersistWatch({ keywordsOk: true, answersRuns: 0, promptsStored: true })).toBeFalse();
    expect(decidePersistWatch({ keywordsOk: true, answersRuns: 3, promptsStored: true })).toBeTrue();
    expect(decidePersistWatch({ keywordsOk: true, answersRuns: 0, promptsStored: false })).toBeTrue();
  });
  test("watchStateFrom builds comparable state", () => {
    const runs: AnswerRun[] = [{ tool: "chatgpt", prompt: "q", run: 1, text: "Example Inc https://example.com/x", costUsd: 0, at: "" }];
    const agg = aggregateAnswers(runs, { own: "Example Inc", rivals: [] });
    const s = watchStateFrom(audit("allow"), agg, [kw("kw1", 1, 10)]);
    expect(s.answersRuns).toBe(1);
    expect(s.mentionRates.global).toBe(1);
    expect(s.topKeywords).toEqual(["kw1"]);
    expect(s.aiAccess[0]!.verdict).toBe("allow");
  });
});

describe("report builder", () => {
  const input = {
    domain: "example.com", at: "2026-12-20T00:00:00Z", lang: "fr" as const, brand: "Example", rivals: ["rival.com"],
    keywords: {
      total: 1234, brandShare: 0.4, provider: "dataforseo",
      groups: { marque: { count: 5, etv: 500, top: [kw("example login", 1, 500)] }, comparaison: { count: 3, etv: 300, top: [kw("best crm", 5, 200)] } },
      topPages: [{ url: "https://example.com/", etv: 800, kwCount: 6 }],
      gap: [kw("example alternative", 2, 400, "https://rival.com/")],
    },
    backlinks: { websites_linking: 42, links: 300 },
    aeo: {
      summaries: [{ prompt: "best crm?", type: "categorie", tools: { chatgpt: { runs: 2, mentioned: 2, recommended: 1, avgPosition: 2, citedUrls: ["https://example.com/pricing"], topPicks: ["Acme"] } }, rivalMentions: { "rival.com": 1 } }],
      citedDomains: { "g2.com": 3, "example.com": 1 }, tools: ["chatgpt"],
    },
    audit: {
      domain: "example.com", at: "2026-12-20",
      robots: [{ bot: "GPTBot", verdict: "allow" as const, proof: "ok" }, { bot: "ClaudeBot", verdict: "block" as const, proof: "Disallow: /" }],
      llmsTxt: { present: false, url: "https://example.com/llms.txt", lines: 0 },
      sitemap: { present: true, urlCount: 40, families: [{ family: "/blog", count: 30 }], lastmods: [] },
      homeNoJs: { reachable: true, words: 250, title: "Example" },
    } as AuditResult,
    notChecked: ["backlinks" as string],
  };
  const html = buildReport(input);
  test("key sections render, including rival mentions", () => {
    expect(html).toContain("example.com");
    expect(html).toContain("Plan d'action");
    expect(html).toContain("Accès des IA au site");
    expect(html).toContain("example alternative");
    expect(html).toContain("llms.txt");
    expect(html).toContain("Ouvrir la porte aux robots IA");
    expect(html).toContain("Donner aux IA une liste de lecture");
    expect(html).toContain("Mentions IA");
    expect(html).toContain("rival.com");
  });
  test("self-contained: no external script/link/img sources", () => {
    expect(html).not.toMatch(/src="https?:\/\//);
    expect(html).not.toMatch(/<link[^>]+href="https?:\/\//);
  });
  test("links are http(s) only — no javascript: hrefs from provider data", () => {
    const input2 = { ...input, keywords: { ...input.keywords!, topPages: [{ url: "javascript:alert(1)", etv: 5, kwCount: 1 }] } } as typeof input;
    const html2 = buildReport(input2);
    expect(html2).not.toContain('href="javascript:');
    expect(html2).toContain("javascript:alert(1)"); // rendered as plain text instead
  });
});

describe("CLI end-to-end (local only)", () => {
  test("status prints one JSON line with token missing", async () => {
    const cfg = join(tmp, "cfg.json");
    await writeFile(cfg, JSON.stringify({ configs: { budget_cap_usd: "8" } }));
    const p = Bun.spawnSync(["bun", "seo-aeo.ts", "status"], { cwd: import.meta.dir, env: { ...process.env, SEO_AEO_CONFIG: cfg, SEO_AEO_DATA: join(tmp, "data") }, stdout: "pipe", stderr: "pipe" });
    const j = JSON.parse(p.stdout.toString().trim());
    expect(j.ok).toBeTrue();
    expect(j.token).toBe("missing");
    expect(j.budgetCapUsd).toBe(8);
  });
  test("paid command fails cleanly without a token (no network)", async () => {
    const cfg = join(tmp, "cfg2.json");
    await writeFile(cfg, "{}");
    const p = Bun.spawnSync(["bun", "seo-aeo.ts", "keywords", "example.com"], { cwd: import.meta.dir, env: { ...process.env, SEO_AEO_CONFIG: cfg, SEO_AEO_DATA: join(tmp, "data2") }, stdout: "pipe", stderr: "pipe" });
    const j = JSON.parse(p.stdout.toString().trim());
    expect(j.error).toContain("treg_token");
    expect(p.exitCode).toBe(1);
  });
  test("invalid domain is rejected before any call", async () => {
    const cfg = join(tmp, "cfg3.json");
    await writeFile(cfg, "{}");
    for (const bad of ["notadomain", "a..com", "-bad.example.com"]) {
      const p = Bun.spawnSync(["bun", "seo-aeo.ts", "audit", bad], { cwd: import.meta.dir, env: { ...process.env, SEO_AEO_CONFIG: cfg, SEO_AEO_DATA: join(tmp, "data3") }, stdout: "pipe", stderr: "pipe" });
      const j = JSON.parse(p.stdout.toString().trim());
      expect(j.error).toContain("domaine invalide");
    }
  });
  test("vault token is read from the plugin config", async () => {
    const cfg = join(tmp, "cfg4.json");
    await writeFile(cfg, JSON.stringify({ configs: {}, vault: { treg_token: { apiKey: "tok-test" } } }));
    const p = Bun.spawnSync(["bun", "seo-aeo.ts", "status"], { cwd: import.meta.dir, env: { ...process.env, SEO_AEO_CONFIG: cfg, SEO_AEO_DATA: join(tmp, "data4") }, stdout: "pipe", stderr: "pipe" });
    expect(JSON.parse(p.stdout.toString().trim()).token).toBe("set");
  });
  test("watch with no domains stays silent and writes no state", async () => {
    const cfg = join(tmp, "cfg5.json");
    const dataDir = join(tmp, "wdata");
    await writeFile(cfg, JSON.stringify({ configs: { watch_domains: "" } }));
    const p = Bun.spawnSync(["bun", "seo-aeo.ts", "watch"], { cwd: import.meta.dir, env: { ...process.env, SEO_AEO_CONFIG: cfg, SEO_AEO_DATA: dataDir }, stdout: "pipe", stderr: "pipe" });
    const j = JSON.parse(p.stdout.toString().trim());
    expect(j.ok).toBeTrue();
    expect(j.changed).toBeFalse();
    expect(j.note).toContain("aucun domaine configuré");
    expect(existsSync(dataDir)).toBeFalse();
  });
  test("watch_domains survives a config round-trip", async () => {
    const cfg = join(tmp, "cfg6.json");
    await writeFile(cfg, JSON.stringify({ configs: { watch_domains: "example.com, shop.example.ca" } }));
    const p = Bun.spawnSync(["bun", "seo-aeo.ts", "status"], { cwd: import.meta.dir, env: { ...process.env, SEO_AEO_CONFIG: cfg, SEO_AEO_DATA: join(tmp, "data6") }, stdout: "pipe", stderr: "pipe" });
    expect(JSON.parse(p.stdout.toString().trim()).watchDomains).toEqual(["example.com", "shop.example.ca"]);
  });
});

test("storage round-trip: saveRun + readLatest", async () => {
  // exercised indirectly by keywords/watch flows; direct check via module functions
  const { saveRun, readLatest } = await import("./seo-aeo");
  const saved = await saveRun("roundtrip.example", "audit", { hello: "world" });
  expect(saved.summaryPath.startsWith(saved.dir)).toBeTrue();
  const back = await readLatest<{ hello: string }>("roundtrip.example", "audit");
  expect(back?.data.hello).toBe("world");
  // latest.json is updated for the second kind too
  await saveRun("roundtrip.example", "keywords", { rows: [] });
  const map = JSON.parse(await readFile(join(saved.dir, "..", "..", "latest.json"), "utf8"));
  expect(map.audit).toBe(saved.dir);
  expect(Object.keys(map)).toContain("keywords");
});

test("ToolError exists for clean failures", () => {
  expect(new ToolError("x").message).toBe("x");
});

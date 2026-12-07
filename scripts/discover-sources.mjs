#!/usr/bin/env node
// Discover fresh open-source tools and libraries from multiple public sources:
//   1. Hacker News Show HN (Algolia official API)
//   2. GitHub Trending (weekly & monthly)
//   3. GitHub Search API (recent high-growth repos by domain topics)
//   4. Lobste.rs release feed (optional public JSON feed)
//
// Newly discovered GitHub repositories are filtered to exclude non-software
// repos (awesome lists, books, tutorials, prompt/skill packs, datasets, models),
// auto-labelled into data/labels.json + data/category-map.json, and appended to
// data/discovered.json (never overwriting existing manual edits or historical
// HelloGitHub archive entries).
//
// Env knobs:
//   DISCOVER_DAYS   lookback window in days (default: 45; use 180 for initial backfill)
//   DISCOVER_LIMIT  max new repos to admit per run (default: 30)
//   GH_TOKEN / GITHUB_TOKEN / `gh auth token` for GitHub API

import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { CATEGORY_IDS } from '../src/lib/categories.mjs';

const DISCOVERED = 'data/discovered.json';
const LABELS = 'data/labels.json';
const CATEGORIES = 'data/category-map.json';
const LOOKBACK_DAYS = Number(process.env.DISCOVER_DAYS ?? 45);
const MAX_NEW = Number(process.env.DISCOVER_LIMIT ?? 30);

const token =
  process.env.GH_TOKEN ||
  process.env.GITHUB_TOKEN ||
  (() => {
    try {
      return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  })();

if (!token) throw new Error('need GH_TOKEN, GITHUB_TOKEN, or a logged-in gh CLI');

const readJson = async (path, fallback) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
};

const GH_HEADERS = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'hellotools-discover/1.0',
};

function parseGithubRepo(url) {
  if (!url) return null;
  const m = url.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/i);
  if (!m) return null;
  const [, owner, repo] = m;
  if (['topics', 'orgs', 'sponsors', 'features', 'marketplace', 'trending', 'explore', 'settings'].includes(owner.toLowerCase())) {
    return null;
  }
  return `${owner}/${repo}`;
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'hellotools-discover/1.0', ...headers },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchShowHN() {
  const sinceSec = Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 86_400;
  const out = [];
  for (let page = 0; page < 3; page++) {
    const url =
      `https://hn.algolia.com/api/v1/search?tags=show_hn` +
      `&numericFilters=points>=80,created_at_i>${sinceSec}&hitsPerPage=50&page=${page}`;
    try {
      const data = await fetchJson(url);
      for (const hit of data.hits ?? []) {
        const fullName = parseGithubRepo(hit.url);
        if (!fullName) continue;
        out.push({
          fullName,
          source: 'show-hn',
          sourceUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
          hintTitle: (hit.title || '').replace(/^Show HN:\s*/i, '').trim(),
          firstSeen: (hit.created_at || new Date().toISOString()).slice(0, 10),
          minStars: 150,
          score: hit.points || 0,
        });
      }
      if (page + 1 >= (data.nbPages ?? 1)) break;
    } catch (err) {
      console.warn(`show-hn page ${page} failed: ${err.message}`);
      break;
    }
  }
  return out;
}

async function fetchGitHubTrending() {
  const out = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const since of ['weekly', 'monthly']) {
    try {
      const res = await fetch(`https://github.com/trending?since=${since}`, {
        headers: { 'user-agent': 'hellotools-discover/1.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const html = await res.text();
      const matches = [...html.matchAll(/<h2[^>]*class="h3 lh-condensed"[\s\S]*?href="\/([^"\/]+\/[^"\/]+)"/g)];
      for (const m of matches) {
        out.push({
          fullName: m[1].trim(),
          source: 'github-trending',
          sourceUrl: `https://github.com/trending?since=${since}`,
          hintTitle: '',
          firstSeen: today,
          minStars: 400,
          score: since === 'monthly' ? 300 : 200,
        });
      }
    } catch (err) {
      console.warn(`github-trending (${since}) failed: ${err.message}`);
    }
  }
  return out;
}

async function fetchGitHubSearch() {
  const sinceDate = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const queries = [
    `created:>${sinceDate} stars:>1000 fork:false archived:false`,
    `topic:cli created:>${sinceDate} stars:>400 fork:false archived:false`,
    `topic:self-hosted created:>${sinceDate} stars:>400 fork:false archived:false`,
    `topic:developer-tools created:>${sinceDate} stars:>400 fork:false archived:false`,
    `topic:tui created:>${sinceDate} stars:>300 fork:false archived:false`,
  ];
  const out = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const q of queries) {
    try {
      const url =
        `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}` +
        `&sort=stars&order=desc&per_page=25`;
      const data = await fetchJson(url, GH_HEADERS);
      for (const r of data.items ?? []) {
        out.push({
          fullName: r.full_name,
          source: 'github-search',
          sourceUrl: null,
          hintTitle: '',
          firstSeen: today,
          minStars: 300,
          score: Math.min(500, Math.round(Math.log10(Math.max(10, r.stargazers_count)) * 100)),
          prefetched: r,
        });
      }
    } catch (err) {
      console.warn(`github-search failed (${q}): ${err.message}`);
    }
  }
  return out;
}

async function fetchLobsters() {
  const out = [];
  try {
    const items = await fetchJson('https://lobste.rs/t/release.json');
    for (const item of items ?? []) {
      if ((item.score ?? 0) < 15) continue;
      const fullName = parseGithubRepo(item.url);
      if (!fullName) continue;
      out.push({
        fullName,
        source: 'lobsters',
        sourceUrl: item.short_id_url || item.comments_url || null,
        hintTitle: item.title || '',
        firstSeen: (item.created_at || new Date().toISOString()).slice(0, 10),
        minStars: 150,
        score: (item.score || 0) * 5,
      });
    }
  } catch (err) {
    console.warn(`lobsters failed: ${err.message}`);
  }
  return out;
}

// Reject books, tutorials, awesome lists, prompt/skill packs, datasets, weights,
// and non-code doc repositories so the directory stays strictly installable
// software & importable libraries.
const NON_SOFTWARE_NAME = /(?:^|[-_])(awesome|roadmap|interview|cheatsheet|cheat-sheet|tutorial|course|book|ebook|skills?|prompts?|papers?|notes|blog|dotfiles|config|profile)(?:$|[-_])/i;
const NON_SOFTWARE_TEXT = /\b(curated list|awesome list|study guide|learning path|interview questions|free books?|e-?book|cheat ?sheet|collection of .*(links|resources|prompts|skills|papers)|agent skills?|claude skills?|benchmark|dataset|model weights|pre-?trained weights|how to live|tutorial for|step-by-step guide)\b/i;
const NON_SOFTWARE_TOPICS = new Set([
  'awesome', 'awesome-list', 'list', 'book', 'books', 'ebook', 'tutorial', 'tutorials',
  'course', 'roadmap', 'interview', 'cheatsheet', 'dataset', 'datasets', 'benchmark',
  'prompts', 'prompt-engineering', 'agent-skills', 'claude-skills', 'skills', 'learning',
]);

function isRealSoftware(repo) {
  if (!repo || repo.archived || repo.disabled || repo.fork || repo.is_template) return false;
  if (!repo.language) return false; // pure markdown / doc / list repos
  if (repo.language === 'Markdown' || repo.language === 'TeX' || repo.language === 'Jupyter Notebook') {
    return false;
  }
  const text = `${repo.name} ${repo.description || ''}`;
  if (NON_SOFTWARE_NAME.test(repo.name)) return false;
  if (NON_SOFTWARE_TEXT.test(text)) return false;
  const topics = (repo.topics || []).map((t) => t.toLowerCase());
  if (topics.some((t) => NON_SOFTWARE_TOPICS.has(t))) return false;
  if (!repo.description || repo.description.trim().length < 10) return false;
  return true;
}

// Heuristic kind + category classifier matching the 13 HelloTools buckets.
const LIBRARY_RE = /\b(library|sdk|framework|runtime library|crate|npm package|python package|go package|bindings?|parser|serializer|orm|driver|middleware|component library|ui kit|react component|vue component|state management|algorithm|toolkit for building)\b/i;
const TOOL_OVERRIDE_RE = /\b(cli|tui|command[- ]line|desktop app|gui|self[- ]hosted|server|daemon|proxy|editor|terminal|browser|client|dashboard|player|launcher|manager|studio|workspace|workbench|app|agent|assistant)\b/i;

const CATEGORY_RULES = [
  ['fun', /\b(game|browser game|emulator|retro|ascii art|screensaver|toy|generative art|music visualizer|simulator|chess|tetris|doom|pixel art|shadertoy|funny|useless|easter egg)\b/i, ['game', 'games', 'emulator', 'retro', 'ascii-art', 'fun', 'creative-coding']],
  ['hardware', /\b(firmware|esp32|arduino|raspberry|fpga|embedded|iot|mqtt|home assistant|zigbee|bluetooth|usb|serial|keyboard|qmk|zmk|3d print|klipper|e-?ink|e-?paper|embroidery|sdr|radio|can bus|robotics)\b/i, ['embedded', 'firmware', 'iot', 'esp32', 'hardware', 'arduino', 'robotics', 'e-ink', 'keyboard', 'home-assistant']],
  ['media', /\b(video|audio|music|ffmpeg|image|photo editor|screen ?record|screenshot|ocr|pdf|svg|render|shader|3d|player|stream|podcast|transcod|subtitle|camera|gif|mp4|flac|daw|synth|paint|draw|canvas|capcut|video editor)\b/i, ['video', 'audio', 'media', 'ffmpeg', 'image-processing', 'music', 'streaming', 'screenshot', 'pdf']],
  ['network', /\b(proxy|vpn|tunnel|dns|doh|wireguard|ssh|http client|curl|sniff|packet|firewall|mesh|p2p|torrent|downloader|crawler|scraper|load balancer|reverse proxy|ingress|tailscale|clash|sing-box|mihomo|screen sharing|live stream|port scan)\b/i, ['networking', 'network', 'proxy', 'vpn', 'dns', 'ssh', 'tunnel', 'p2p', 'downloader', 'wireguard']],
  ['privacy', /\b(password|vault|encrypt|pgp|gpg|2fa|totp|passkey|zero[- ]knowledge|e2ee|ad[- ]?block|tracker|privacy|data broker|opt[- ]out|anonym|backup|personal cloud|self[- ]hosted cloud|keychain|secret manager|leak audit|privacy audit)\b/i, ['privacy', 'security', 'password-manager', 'encryption', 'adblock', 'backup']],
  ['data', /\b(database|sql|sqlite|postgres|mysql|clickhouse|duckdb|redis|vector db|timeseries|bi |analytics|etl|parquet|csv|json viewer|dataframe|notebook|chart|query|search engine|full[- ]text search)\b/i, ['database', 'sql', 'sqlite', 'postgres', 'analytics', 'data', 'bi', 'duckdb', 'search-engine']],
  ['sysops', /\b(docker|kubernetes|k8s|container|helm|terraform|ansible|ci\/cd|monitor|prometheus|grafana|observability|log viewer|deploy|vps|homelab|systemd|nginx|caddy|traefik|uptime|status page|orchestrat|workers-compatible|serverless|microvm)\b/i, ['docker', 'kubernetes', 'devops', 'sysadmin', 'monitoring', 'observability', 'deployment', 'homelab', 'containers', 'infrastructure']],
  ['productivity', /\b(note|markdown|wiki|knowledge base|todo|task|kanban|calendar|mail|email|rss|reader|bookmark|read[- ]it[- ]later|translat|dictionary|flashcard|pomodoro|time track|journal|habit|writing|resume|office suite|invoice|finance|budget|diagram)\b/i, ['notes', 'markdown', 'productivity', 'todo', 'knowledge-base', 'rss', 'email', 'calendar', 'bookmarks']],
  ['desktop', /\b(window manager|launcher|file manager|clipboard|dock|menubar|menu bar|status bar|wallpaper|ime|input method|macos|debloat|apple intelligence|wayland|hyprland|finder|explorer|hotkey|shortcut|battery|monitor brightness)\b/i, ['macos', 'desktop', 'window-manager', 'wayland', 'file-manager', 'launcher', 'clipboard', 'linux-desktop']],
  ['web', /\b(cms|forum|blog|pastebin|shortener|url short|whiteboard|collab|multiplayer|chat app|messaging|form builder|survey|ecommerce|storefront|admin panel|file share|cloud drive|gallery|self[- ]hosted web)\b/i, ['cms', 'forum', 'blog', 'web-app', 'whiteboard', 'chat', 'file-sharing', 'pastebin', 'url-shortener']],
  ['ai', /\b(llm|gpt|claude|gemini|openai|anthropic|ollama|gguf|mlx|vllm|whisper|tts|stt|diffusion|embedding|rag|mcp|model context protocol|coding agent|ai agent|local model|inference|transformer|copilot|chatbot|agentic|ai workbench|deepseek|grok)\b/i, ['ai', 'llm', 'machine-learning', 'mcp', 'ai-agent', 'ollama', 'rag', 'deep-learning', 'generative-ai']],
  ['devtools', /\b(cli|tui|terminal|editor|ide|git|diff|merge|linter|formatter|compiler|debugger|profiler|api client|graphql|rest|mock|test|benchmark|package manager|build tool|bundler|shell|zsh|tmux|neovim|vim|vscode|code review|worktree|codebase)\b/i, ['cli', 'tui', 'devtools', 'developer-tools', 'git', 'terminal', 'editor', 'testing', 'linter', 'neovim', 'shell']],
];

function classifyRepo(repo) {
  const topics = new Set((repo.topics || []).map((t) => t.toLowerCase()));
  const text = `${repo.name} ${repo.description || ''} ${[...topics].join(' ')}`;

  const isLib =
    (LIBRARY_RE.test(text) || topics.has('library') || topics.has('sdk') || topics.has('framework')) &&
    !TOOL_OVERRIDE_RE.test(text);
  if (isLib) return { kind: 'library', category: 'library' };

  let bestCat = 'devtools';
  let bestScore = 0;
  for (const [cat, re, topicList] of CATEGORY_RULES) {
    let score = 0;
    if (re.test(repo.description || '')) score += 3;
    if (re.test(repo.name || '')) score += 2;
    for (const t of topicList) {
      if (topics.has(t)) score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCat = cat;
    }
  }
  if (!CATEGORY_IDS.includes(bestCat)) bestCat = 'devtools';
  return { kind: 'tool', category: bestCat };
}

async function main() {
  const discovered = await readJson(DISCOVERED, {});
  const labels = await readJson(LABELS, {});
  const categoryMap = await readJson(CATEGORIES, {});

  // Build case-insensitive set of already known repos (both admitted and rejected).
  const knownLower = new Set([
    ...Object.keys(labels).map((k) => k.toLowerCase()),
    ...Object.keys(discovered).map((k) => k.toLowerCase()),
  ]);

  const [hn, trending, ghSearch, lobsters] = await Promise.all([
    fetchShowHN(),
    fetchGitHubTrending(),
    fetchGitHubSearch(),
    fetchLobsters(),
  ]);

  console.log(
    `raw candidates: show-hn=${hn.length}, github-trending=${trending.length}, ` +
      `github-search=${ghSearch.length}, lobsters=${lobsters.length}`,
  );

  // Interleave candidates round-robin across sources so Show HN, GitHub Trending,
  // Lobste.rs, and GitHub Search all get fair representation instead of one query
  // hogging the whole budget.
  const buckets = [hn, trending, lobsters, ghSearch].map((list) =>
    [...list].sort((a, b) => b.score - a.score),
  );
  const seenCand = new Set();
  const candidates = [];
  let more = true;
  while (more) {
    more = false;
    for (const bucket of buckets) {
      while (bucket.length) {
        const cand = bucket.shift();
        const key = cand.fullName.toLowerCase();
        if (knownLower.has(key) || seenCand.has(key)) continue;
        seenCand.add(key);
        candidates.push(cand);
        more = true;
        break;
      }
    }
  }
  let added = 0;
  let skipped = 0;

  for (const cand of candidates) {
    if (added >= MAX_NEW) break;

    let repo = cand.prefetched ?? null;
    if (!repo) {
      try {
        repo = await fetchJson(`https://api.github.com/repos/${cand.fullName}`, GH_HEADERS);
      } catch {
        skipped++;
        continue;
      }
    }

    const canonical = repo.full_name;
    if (knownLower.has(canonical.toLowerCase())) continue;

    if ((repo.stargazers_count ?? 0) < cand.minStars || !isRealSoftware(repo)) {
      skipped++;
      continue;
    }

    const { kind, category } = classifyRepo(repo);
    discovered[canonical] = {
      full_name: canonical,
      name: repo.name,
      url: repo.html_url || `https://github.com/${canonical}`,
      source: cand.source,
      sourceUrl: cand.sourceUrl || null,
      description: '',
      descriptionEn: (repo.description || cand.hintTitle || '').trim(),
      firstSeen: cand.firstSeen || new Date().toISOString().slice(0, 10),
    };
    labels[canonical] = kind;
    if (kind === 'tool') categoryMap[canonical] = category;

    knownLower.add(canonical.toLowerCase());
    added++;
  }

  // Sort keys stably for clean git diffs.
  const sortObj = (obj) =>
    Object.fromEntries(Object.keys(obj).sort((a, b) => a.localeCompare(b)).map((k) => [k, obj[k]]));

  if (added > 0) {
    await writeFile(DISCOVERED, `${JSON.stringify(sortObj(discovered), null, 2)}\n`);
    await writeFile(LABELS, `${JSON.stringify(sortObj(labels), null, 2)}\n`);
    await writeFile(CATEGORIES, `${JSON.stringify(sortObj(categoryMap), null, 2)}\n`);
  }

  console.log(`discover: +${added} new repos (skipped ${skipped}), total discovered=${Object.keys(discovered).length}`);
}

main();

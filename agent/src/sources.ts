import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { CapabilityId, SourceFile } from "./capabilities.js";

const MAX_FILES = 4;
const MAX_FILE_CHARS = 40_000;
const MAX_PAGES = 2;
const MAX_PAGE_CHARS = 24_000;
const TIMEOUT_MS = 10_000;
const CODE_EXT = /\.(sol|rs|ts|tsx|js|jsx|mjs|py|go|move|cairo|vy|md|json|toml|yaml|yml)$/i;
const SKIP_PATH = /(^|\/)(node_modules|lib|dist|build|out|vendor|\.github|test|tests|__tests__|mocks?|scripts?|docs?)\//i;

export interface Resolved {
  files: SourceFile[];
  notes: string[];
}

function priority(path: string, cap: CapabilityId): number {
  const p = path.toLowerCase();
  let s = 0;
  if (cap === "security-audit" || cap === "code-review") {
    if (p.endsWith(".sol") || p.endsWith(".rs") || p.endsWith(".vy") || p.endsWith(".move")) s += 50;
    if (/escrow|vault|settle|pool|token|auth|bridge|router|treasury|stak|lend|swap|core|main|lib/.test(p)) s += 20;
    if (/\.(ts|js|py|go)$/.test(p)) s += 10;
  } else {
    if (/readme|spec|whitepaper|docs?\//.test(p) || p.endsWith(".md")) s += 40;
    if (p.endsWith(".json")) s += 10;
  }
  if (/\.(t\.sol|test\.\w+|spec\.\w+)$/.test(p)) s -= 60;
  return s - p.split("/").length;
}

async function getText(url: string, accept = "text/plain"): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": "snowmoon-omni-agent", Accept: accept },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) return /^(::1|fc|fd|fe80|::ffff:(127|10|192\.168|169\.254)\.)/i.test(ip) || ip === "::";
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
}

/** Only public https hosts: the worker must never be steered into its own network. */
async function assertPublic(url: URL) {
  if (url.protocol !== "https:") throw new Error("only https URLs are fetched");
  const { address } = await lookup(url.hostname);
  if (isPrivateIp(address)) throw new Error("private address blocked");
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

async function githubRepoFiles(owner: string, repo: string, ref: string | undefined, sub: string, cap: CapabilityId, budget: number): Promise<SourceFile[]> {
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  const branch = ref ?? (JSON.parse(await getText(api, "application/vnd.github+json")) as { default_branch: string }).default_branch;
  const tree = JSON.parse(await getText(`${api}/git/trees/${encodeURIComponent(branch)}?recursive=1`, "application/vnd.github+json")) as {
    tree: { path: string; type: string; size?: number }[];
  };
  const prefix = sub ? `${sub.replace(/\/+$/, "")}/` : "";
  const picks = tree.tree
    .filter((t) => t.type === "blob" && t.path.startsWith(prefix) && CODE_EXT.test(t.path) && !SKIP_PATH.test(`/${t.path}`) && (t.size ?? 0) < 200_000)
    .sort((a, b) => priority(b.path, cap) - priority(a.path, cap))
    .slice(0, budget);
  const out: SourceFile[] = [];
  for (const p of picks) {
    const content = await getText(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${p.path}`);
    out.push({ name: `${repo}/${p.path}`, content: content.slice(0, MAX_FILE_CHARS), origin: "github" });
  }
  return out;
}

/** Pulls GitHub files/repos and public pages referenced in the client's text into the worker's context. */
export async function resolveSources(text: string, cap: CapabilityId, existing: SourceFile[]): Promise<Resolved> {
  const files: SourceFile[] = [];
  const notes: string[] = [];
  const urls = [...new Set(text.match(/https:\/\/[^\s)<>"'`\]]+/g) ?? [])].map((u) => u.replace(/[.,;:]+$/, ""));
  let pages = 0;
  for (const raw of urls) {
    const room = MAX_FILES - files.length;
    if (room <= 0) break;
    try {
      const u = new URL(raw);
      const blob = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(u.pathname);
      const repo = /^\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/.exec(u.pathname);
      if (u.hostname === "github.com" && blob) {
        const [, o, r, ref, path] = blob;
        const content = await getText(`https://raw.githubusercontent.com/${o}/${r}/${ref}/${path}`);
        files.push({ name: `${r}/${decodeURIComponent(path!)}`, content: content.slice(0, MAX_FILE_CHARS), origin: "github" });
        notes.push(`Fetched ${r}/${path} from GitHub`);
      } else if (u.hostname === "github.com" && repo) {
        const got = await githubRepoFiles(repo[1]!, repo[2]!, repo[3], repo[4] ?? "", cap, room);
        files.push(...got);
        notes.push(got.length ? `Mapped ${repo[1]}/${repo[2]} and fetched ${got.length} highest-priority file(s): ${got.map((f) => f.name.split("/").pop()).join(", ")}` : `No source files found in ${repo[1]}/${repo[2]}`);
      } else if (u.hostname === "raw.githubusercontent.com" || u.hostname === "gist.githubusercontent.com") {
        const content = await getText(raw);
        files.push({ name: u.pathname.split("/").pop() || "github-file", content: content.slice(0, MAX_FILE_CHARS), origin: "github" });
        notes.push(`Fetched ${u.pathname.split("/").pop()} from GitHub`);
      } else if (pages < MAX_PAGES) {
        await assertPublic(u);
        const body = await getText(raw, "text/html,text/plain,application/json");
        const content = /<html|<body|<div/i.test(body) ? htmlToText(body) : body;
        files.push({ name: `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 80), content: content.slice(0, MAX_PAGE_CHARS), origin: "url" });
        notes.push(`Fetched ${u.hostname} (${content.length.toLocaleString()} chars)`);
        pages++;
      }
    } catch (e) {
      notes.push(`Could not fetch ${raw}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Never duplicate a file the client already attached.
  const seen = new Set(existing.map((f) => f.name.toLowerCase()));
  return { files: files.filter((f) => !seen.has(f.name.toLowerCase())), notes };
}

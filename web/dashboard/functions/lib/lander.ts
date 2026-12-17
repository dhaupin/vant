import type { PagesContext } from "../types";
import { StoreUnavailableError, storeFor } from "./kv";

/**
 * The lander store (wave 19.28, the OSS setting): ONE KV key carries the
 * operator's signed-out landing content. Reading is public BY CONTRACT -
 * the lander content renders for the anonymous visitor (it is the page
 * they are looking at; a public read leaks nothing the render itself
 * does not already show). Writing is admin-gated at the route (the ONE
 * gate, ensure_admin), never here.
 *
 * The html lane is sanitized at WRITE and again at READ: the operator's own
 * content, but hygiene is not censorship — a stray <script> inside a pasted
 * widget is an accident waiting at the anonymous surface, so script/iframe/
 * object/embed frames and on* handlers and javascript:/data: URLs are dropped
 * here. Read-side sanitization also covers rows saved before this choke point
 * existed. The md lane is stored verbatim: the client's lilmd renderer escapes
 * everything before it renders.
 */

export const LANDER_KEY = "lander:content";
export const LANDER_FIELD_MAX = 12000;

export interface LanderContent {
  html: string;
  md: string;
}

export interface StoreLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Typed: the store call refuses UP HERE (E_STORE_UNCONFIGURED), so a
 *  route handler never invents its own 503 shape. */
export async function readLander(store: StoreLike): Promise<LanderContent | null> {
  const raw = await store.get(LANDER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { html?: unknown; md?: unknown };
    if (typeof parsed !== "object" || parsed === null) return null;
    const html = typeof parsed.html === "string" ? sanitizeOwnedHtml(parsed.html) : "";
    const md = typeof parsed.md === "string" ? parsed.md : "";
    if (!html && !md) return null;
    return { html, md };
  } catch {
    return null;
  }
}

export async function writeLander(store: StoreLike, content: LanderContent): Promise<void> {
  await store.put(LANDER_KEY, JSON.stringify({ v: 1, ...content }));
}

export async function clearLander(store: StoreLike): Promise<void> {
  await store.delete(LANDER_KEY);
}

/** The context-shaped helper every route uses; typed refusal on no-KV. */
export async function landerStore(context: PagesContext) {
  const store = storeFor(context);
  return store;
}

export { StoreUnavailableError };

/**
 * sanitizeOwnedHtml — the ONE strip the operator's html lane carries.
 * It is an allowlist rebuild, not a blocklist patch: every tag is tokenized
 * (quote-aware), unsafe elements are dropped with their content, and only
 * safe formatting tags + attributes survive. URL attributes are checked
 * after HTML-entity decoding and whitespace/control folding, so encoded
 * `javascript:` / `data:` payloads cannot slip through. No script, embed,
 * base, meta, form, style block, SVG/MathML, on* attribute, or unsafe URL
 * reaches the anonymous landing page.
 */
const ALLOWED_TAGS = new Set([
  "a", "abbr", "article", "aside", "b", "blockquote", "br", "caption", "code", "dd",
  "del", "details", "div", "dl", "dt", "em", "figcaption", "figure", "footer", "h1",
  "h2", "h3", "h4", "h5", "h6", "header", "hr", "i", "img", "ins", "kbd", "li",
  "main", "mark", "nav", "ol", "p", "q", "s", "samp", "section", "small", "span",
  "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead",
  "time", "tr", "u", "ul", "var",
]);
const VOID_TAGS = new Set(["br", "hr", "img"]);
const GLOBAL_ATTRS = new Set(["class", "id", "title", "style"]);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href"]),
  img: new Set(["src", "alt", "width", "height", "loading"]),
  blockquote: new Set(["cite"]),
  q: new Set(["cite"]),
  td: new Set(["colspan", "rowspan"]),
  th: new Set(["colspan", "rowspan"]),
};
const DROP_WITH_CONTENT = new Set([
  "applet", "frameset", "iframe", "math", "noembed", "noframes", "noscript", "object",
  "plaintext", "script", "style", "svg", "template", "textarea", "title", "xmp",
]);
const DROP_VOID = new Set(["base", "embed", "frame", "link", "meta", "param", "source", "track"]);

function codePointChar(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return "\uFFFD";
  try {
    return String.fromCodePoint(n);
  } catch {
    return "\uFFFD";
  }
}

/** Decode numeric + common named entities repeatedly (the browser decodes
 *  entities in attribute values before resolving URLs). */
function decodeEntities(value: string): string {
  let out = value;
  for (let pass = 0; pass < 5; pass++) {
    const next = out
      .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => codePointChar(parseInt(hex, 16)))
      .replace(/&#([0-9]+);?/g, (_m, dec: string) => codePointChar(parseInt(dec, 10)))
      .replace(/&(colon|tab|newline|amp);/gi, (_m, name: string) => {
        const n = name.toLowerCase();
        return n === "colon" ? ":" : n === "tab" ? "\t" : n === "newline" ? "\n" : "&";
      });
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Fold characters URL parsers ignore in a scheme (controls, whitespace,
 *  zero-width marks) so `java\nscript:` is judged as `javascript:`. */
function stripInvisible(value: string): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      cp <= 0x20 ||
      (cp >= 0x7f && cp <= 0xa0) ||
      cp === 0xad ||
      (cp >= 0x200b && cp <= 0x200f) ||
      cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x2060 ||
      cp === 0x3000 || cp === 0xfeff
    ) {
      continue;
    }
    out += ch;
  }
  return out;
}

function urlIsSafe(value: string, kind: "href" | "src"): boolean {
  const norm = stripInvisible(decodeEntities(value)).toLowerCase();
  if (!norm) return false;
  if (/^(javascript|vbscript|data|file|blob):/.test(norm)) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(norm);
  if (!scheme) return true; // relative path, anchor, query, protocol-relative
  if (scheme[1] === "http" || scheme[1] === "https") return true;
  return kind === "href" && (scheme[1] === "mailto" || scheme[1] === "tel");
}

function styleIsSafe(value: string): boolean {
  const decoded = decodeEntities(value);
  if (decoded.includes("\\")) return false; // CSS escapes bypass simple url() checks
  const norm = stripInvisible(decoded).toLowerCase();
  return !/(url\s*\(|expression\s*\(|javascript:|vbscript:|data:|@import|behavior\s*:|-moz-binding)/.test(norm);
}

function escapeAttr(value: string): string {
  return value.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface ParsedAttr {
  name: string;
  value: string;
}

function parseAttributes(rest: string): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  const len = rest.length;
  const ws = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  while (i < len) {
    while (i < len && (ws(rest[i]) || rest[i] === "/")) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !ws(rest[i]) && rest[i] !== "=" && rest[i] !== ">" && rest[i] !== "/") i++;
    const name = rest.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && ws(rest[i])) i++;
    let value = "";
    if (rest[i] === "=") {
      i++;
      while (i < len && ws(rest[i])) i++;
      if (rest[i] === '"' || rest[i] === "'") {
        const quote = rest[i++];
        const start = i;
        while (i < len && rest[i] !== quote) i++;
        value = rest.slice(start, i);
        if (i < len && rest[i] === quote) i++;
      } else {
        const start = i;
        while (i < len && !ws(rest[i]) && rest[i] !== ">") {
          // An unquoted value that runs into `/on...=` is treated as a
          // separator so the handler token is parsed and dropped as its own
          // attribute (the browser-quirk payloads <img/src=x/onerror=...>).
          if (rest[i] === "/" && /^\/\s*on[a-z]+\s*=/i.test(rest.slice(i))) break;
          i++;
        }
        value = rest.slice(start, i);
      }
    }
    attrs.push({ name, value });
  }
  return attrs;
}

function rebuildAttrs(tag: string, attrs: ParsedAttr[]): string[] {
  const allowedForTag = TAG_ATTRS[tag];
  const out: string[] = [];
  for (const attr of attrs) {
    const name = attr.name;
    if (!name || name.startsWith("on")) continue;
    const allowed = GLOBAL_ATTRS.has(name) || (allowedForTag ? allowedForTag.has(name) : false);
    if (!allowed) continue;
    if (name === "href") {
      if (!urlIsSafe(attr.value, "href")) continue;
    } else if (name === "src" || name === "cite") {
      if (!urlIsSafe(attr.value, "src")) continue;
    } else if (name === "style") {
      if (!styleIsSafe(attr.value)) continue;
    } else if (name === "width" || name === "height" || name === "colspan" || name === "rowspan") {
      if (!/^\d{1,4}%?$/.test(attr.value.trim())) continue;
    } else if (name === "loading") {
      if (attr.value !== "lazy" && attr.value !== "eager") continue;
    }
    // belt and braces: never emit a handler-looking fragment inside a value
    if (/[/"']\s*on[a-z]+\s*=/i.test(attr.value)) continue;
    out.push(`${name}="${escapeAttr(attr.value)}"`);
  }
  return out;
}

export function sanitizeOwnedHtml(dirty: string): string {
  let out = "";
  let i = 0;
  const len = dirty.length;
  while (i < len) {
    const lt = dirty.indexOf("<", i);
    if (lt === -1) {
      out += dirty.slice(i);
      break;
    }
    out += dirty.slice(i, lt);
    if (dirty.startsWith("<!--", lt)) {
      const end = dirty.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    const next = dirty[lt + 1] ?? "";
    if (!next || !/[A-Za-z/!?]/.test(next)) {
      out += "&lt;";
      i = lt + 1;
      continue;
    }
    if (next === "!" || next === "?") {
      const gt = dirty.indexOf(">", lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }
    const closing = next === "/";
    let j = lt + (closing ? 2 : 1);
    let quote: string | null = null;
    while (j < len) {
      const c = dirty[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === ">") {
        break;
      }
      j++;
    }
    if (j >= len) {
      // Unterminated tag: escape the '<' so it stays text, never a tag.
      out += "&lt;";
      i = lt + 1;
      continue;
    }
    const rawInner = dirty.slice(lt + (closing ? 2 : 1), j);
    const selfClosing = !closing && /\/\s*$/.test(rawInner);
    const nameMatch = /^\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(rawInner);
    i = j + 1;
    if (!nameMatch) continue;
    const tag = nameMatch[1].toLowerCase();
    if (closing) {
      if (ALLOWED_TAGS.has(tag) && !VOID_TAGS.has(tag)) out += `</${tag}>`;
      continue;
    }
    if (DROP_VOID.has(tag)) continue;
    if (DROP_WITH_CONTENT.has(tag)) {
      if (selfClosing) continue;
      const endRe = new RegExp(`</${tag}\s*>`, "gi");
      endRe.lastIndex = i;
      const endMatch = endRe.exec(dirty);
      i = endMatch ? endMatch.index + endMatch[0].length : len;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;
    const attrs = parseAttributes(rawInner.slice(nameMatch[0].length));
    const rebuilt = rebuildAttrs(tag, attrs);
    out += `<${tag}${rebuilt.length ? " " + rebuilt.join(" ") : ""}${VOID_TAGS.has(tag) ? " /" : ""}>`;
  }
  return out;
}

/** The write-side field law: html optional, md optional, both capped. */
export function shapeLander(body: unknown): { ok: true; content: LanderContent } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "E_LANDER_SHAPE: the save body must be a JSON object like { html, md }" };
  }
  const raw = body as { html?: unknown; md?: unknown };
  const html = typeof raw.html === "string" ? raw.html.trim() : "";
  const md = typeof raw.md === "string" ? raw.md.trim() : "";
  if (!html && !md) {
    return { ok: false, error: "E_LANDER_EMPTY: add html or md, or send DELETE to reset the page to its default" };
  }
  if (html.length > LANDER_FIELD_MAX) {
    return { ok: false, error: `E_LANDER_TOO_LARGE: html is ${html.length} characters; the limit is ${LANDER_FIELD_MAX}` };
  }
  if (md.length > LANDER_FIELD_MAX) {
    return { ok: false, error: `E_LANDER_TOO_LARGE: md is ${md.length} characters; the limit is ${LANDER_FIELD_MAX}` };
  }
  return { ok: true, content: { html: sanitizeOwnedHtml(html), md } };
}

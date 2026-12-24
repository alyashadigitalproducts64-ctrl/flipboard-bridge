// Standalone single-cycle FlipBridge auto-publisher for GitHub Actions (pure ESM)
// Does NOT start Express, does NOT bind a port, does NOT use node-cron.
// Keeps server.js completely untouched as a backup.

import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { XMLParser } from 'fast-xml-parser';
import {
  isSupabaseConfigured,
  listConnectedAccounts,
  upsertConnectedAccount,
} from './supabaseSync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GEMINI_MODEL = 'gemini-helium';
const FLIP_COOLDOWN_MS = 20 * 60 * 1000;
const SUBSTACK_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const MEDIUM_ACCOUNT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MEDIUM_BLOG_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const BLUESKY_COOLDOWN_MS = 150 * 60 * 1000;
const BLUESKY_MAX_IMAGE_BYTES = 950 * 1024;
const MAX_BLOG_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVITY_ITEMS = 100;
const RUNNER_STATE_PLATFORM = 'system';
const RUNNER_STATE_HANDLE = 'runner_state';
const MEDIUM_DEFAULT_CLIENT_VERSION = 'main-20261218-221755-b72e90f9b7';
const DEFAULT_SUBSTACK_HOOK =
  'Want to know what happened next? Read the full story in the first comment 👇';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MEDIUM_XSSI_PREFIX_RE = /^\s*\]\)\}\s*while\s*\(\s*1\s*\)\s*;?\s*(?:<\/x>)?\s*/i;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
});

// ---------------------------------------------------------------------------
// Utility & Safe Network Helpers
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function readLocalJson(fileName, fallback) {
  try {
    const filePath = path.join(__dirname, fileName);
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (Array.isArray(fallback) && !Array.isArray(parsed)) return fallback;
    if (isPlainObject(fallback) && !isPlainObject(parsed)) return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    return typeof value['#text'] === 'string' ? value['#text'].replace(/\s+/g, ' ').trim() : '';
  }
  return String(value).replace(/\s+/g, ' ').trim();
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripUrlsFromText(text) {
  return String(text || '')
    .replace(/https?:\/\/[^\s)>\]]+/gi, '')
    .replace(/\bwww\.[^\s)>\]]+/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function isSafeHttpUrl(url) {
  try {
    const p = new URL(url);
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch {
    return false;
  }
}

function isPrivateIpAddress(address) {
  if (!address) return true;
  if (net.isIPv4(address)) {
    const parts = address.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  const lower = address.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
}

async function validatePublicUrl(rawInput) {
  let candidate = String(rawInput || '').trim();
  if (!candidate) throw new Error('INVALID_URL');
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('INVALID_URL');
  if (parsed.username || parsed.password) throw new Error('INVALID_URL');
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('BLOCKED_URL');
  }
  if (net.isIP(host) && isPrivateIpAddress(host)) throw new Error('BLOCKED_URL');
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) throw new Error('BLOG_UNREACHABLE');
  for (const r of records) {
    if (isPrivateIpAddress(r.address)) throw new Error('BLOCKED_URL');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

async function withNetworkRetry(fn, maxRetries = 3, baseDelayMs = 1800) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '').toLowerCase();
      const nonRetry = /expired|unauthorized|missing|invalid|no_blog_image|blocked|rate_limit|auth_failed/.test(msg);
      if (attempt >= maxRetries || nonRetry) throw err;
      await new Promise((r) => setTimeout(r, baseDelayMs * attempt));
    }
  }
  throw lastErr;
}

function getTodayDateKey(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function extractDateKeyFromRaw(rawDate) {
  if (!rawDate) return null;
  const str = String(rawDate).trim();
  const iso = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const ms = Date.parse(str);
  if (!Number.isFinite(ms)) return null;
  return getTodayDateKey(new Date(ms));
}

function getStartOfDayMs(rawDate) {
  const key = extractDateKeyFromRaw(rawDate);
  if (!key) return null;
  const ms = Date.parse(`${key}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function parsePostPublishedMs(publishedAt) {
  if (!publishedAt) return null;
  const ms = Date.parse(String(publishedAt).trim());
  return Number.isFinite(ms) ? ms : null;
}

function isPostOnOrAfterStartDate(publishedAt, publishedMs, startDateRaw) {
  if (!startDateRaw) return true;
  const startKey = extractDateKeyFromRaw(startDateRaw);
  if (!startKey) return true;
  const postKey = extractDateKeyFromRaw(publishedAt) || (publishedMs ? getTodayDateKey(new Date(publishedMs)) : null);
  if (!postKey) return false;
  return postKey >= startKey;
}

// ---------------------------------------------------------------------------
// Cookie Helpers (Shared by Flipboard, Substack, Medium)
// ---------------------------------------------------------------------------

function buildCookieHeader(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && c.name && c.value)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function getCookieValue(cookies, name) {
  const target = String(name || '').toLowerCase();
  const found = (Array.isArray(cookies) ? cookies : []).find(
    (c) => String(c?.name || '').toLowerCase() === target && c?.value
  );
  return found ? String(found.value).trim() : '';
}

function repairPlatformCookieDomains(cookies, keyword, defaultDomain) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && typeof c.name === 'string' && c.name.trim() && c.value !== undefined && String(c.value).trim())
    .map((c) => {
      const rawDomain = typeof c.domain === 'string' ? c.domain.trim() : '';
      const domain = rawDomain && (!keyword || rawDomain.toLowerCase().includes(keyword)) ? rawDomain : defaultDomain;
      return {
        name: c.name.trim(),
        value: String(c.value).trim(),
        domain,
        path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
      };
    });
}

function mergeSetCookieHeaders(existing, headers, defaultDomain, expectedKeyword) {
  const map = new Map();
  for (const c of repairPlatformCookieDomains(existing, expectedKeyword, defaultDomain)) {
    map.set(c.name, c);
  }
  const setCookies = typeof headers?.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const rawLine of setCookies) {
    const parts = String(rawLine || '').split(';').map((p) => p.trim());
    const eqIdx = (parts[0] || '').indexOf('=');
    if (eqIdx <= 0) continue;
    const name = parts[0].slice(0, eqIdx).trim();
    const value = parts[0].slice(eqIdx + 1).trim();
    if (!name) continue;
    let domain = defaultDomain;
    let cookiePath = '/';
    let expired = !value || value.toLowerCase() === 'deleted';
    for (const attr of parts.slice(1)) {
      const lower = attr.toLowerCase();
      if (lower.startsWith('domain=')) {
        const d = attr.slice(7).trim();
        if (d && (!expectedKeyword || d.toLowerCase().includes(expectedKeyword))) domain = d;
      } else if (lower.startsWith('path=')) {
        const p = attr.slice(5).trim();
        if (p.startsWith('/')) cookiePath = p;
      } else if (lower.startsWith('max-age=')) {
        const ma = Number(attr.slice(8).trim());
        if (Number.isFinite(ma) && ma <= 0) expired = true;
      } else if (lower.startsWith('expires=')) {
        const expMs = Date.parse(attr.slice(8).trim());
        if (Number.isFinite(expMs) && expMs <= Date.now()) expired = true;
      }
    }
    if (expired) map.delete(name);
    else map.set(name, { name, value, domain, path: cookiePath });
  }
  return Array.from(map.values());
}

// ---------------------------------------------------------------------------
// Blogger RSS Feed & Mandatory Original Blog Image Extraction
// ---------------------------------------------------------------------------

function upgradeBloggerImageUrl(rawUrl, targetSize = 1600) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let candidate = decodeHtmlEntities(rawUrl.trim());
  if (candidate.startsWith('//')) candidate = `https:${candidate}`;
  if (!isSafeHttpUrl(candidate)) return '';
  const size = Number(targetSize) > 0 ? Math.round(Number(targetSize)) : 1600;
  if (/blogger\.googleusercontent\.com|bp\.blogspot\.com/i.test(candidate)) {
    candidate = candidate
      .replace(/\/s\d+(?:-[a-z0-9]+)?\//i, `/s${size}/`)
      .replace(/\/w\d+(?:-h\d+)?(?:-[a-z0-9]+)?\//i, `/w${size}/`)
      .replace(/=s\d+(?:-[a-z0-9]+)?$/i, `=s${size}`);
  }
  return candidate;
}

function extractPlainExcerpt(rawHtmlOrObj, maxLen = 2500) {
  const raw = cleanText(rawHtmlOrObj);
  if (!raw) return '';
  return decodeHtmlEntities(
    raw
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractImageFromFeedNode(node, htmlBody = '') {
  const tryMedia = (media) => {
    if (!media) return '';
    for (const entry of Array.isArray(media) ? media : [media]) {
      if (!entry || typeof entry !== 'object') continue;
      const url = typeof entry['@_url'] === 'string' ? entry['@_url'] : '';
      const type = String(entry['@_type'] || '').toLowerCase();
      if (url && (!type || type.startsWith('image/'))) {
        const up = upgradeBloggerImageUrl(url);
        if (up) return up;
      }
    }
    return '';
  };
  const fromMedia = tryMedia(node?.['media:content']) || tryMedia(node?.['media:thumbnail']) || tryMedia(node?.enclosure);
  if (fromMedia) return fromMedia;
  const htmlStr = typeof htmlBody === 'string' ? htmlBody : cleanText(htmlBody);
  const m = htmlStr.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i);
  if (m && m[1]) return upgradeBloggerImageUrl(m[1]);
  return '';
}

async function safeFetchText(initialUrl, maxRedirects = 4) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await validatePublicUrl(currentUrl);
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      headers: {
        'User-Agent': 'FlipBridge/1.0 (Blogger RSS Reader)',
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('BLOG_UNREACHABLE');
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (!res.ok) throw new Error('FEED_NOT_FOUND');
    return await res.text();
  }
  throw new Error('BLOG_UNREACHABLE');
}

async function fetchBloggerPosts(blogUrl) {
  const baseUrl = await validatePublicUrl(blogUrl);
  const candidates = [
    `${baseUrl}/feeds/posts/default?alt=rss&max-results=25`,
    `${baseUrl}/feeds/posts/default?max-results=25`,
  ];
  let parsed = null;
  let lastErr = null;
  for (const url of candidates) {
    try {
      const xml = await withNetworkRetry(() => safeFetchText(url), 2, 1200);
      const doc = xmlParser.parse(xml);
      if (doc?.rss?.channel || doc?.feed) {
        parsed = doc;
        break;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (!parsed) throw lastErr || new Error('FEED_NOT_FOUND');

  const hostFallback = new URL(baseUrl).hostname.replace(/^www\./, '');
  let blogName = hostFallback;
  const posts = [];
  const seen = new Set();

  if (parsed.rss?.channel) {
    const ch = parsed.rss.channel;
    blogName = cleanText(decodeHtmlEntities(cleanText(ch.title))) || hostFallback;
    const items = ch.item ? (Array.isArray(ch.item) ? ch.item : [ch.item]) : [];
    for (const item of items) {
      const url = cleanText(item.link);
      const title = cleanText(decodeHtmlEntities(cleanText(item.title))) || 'Untitled Post';
      const publishedAt = cleanText(item.pubDate || item['dc:date']);
      const rawBody = item['content:encoded'] || item.description || '';
      const excerpt = extractPlainExcerpt(rawBody);
      const imageUrl = extractImageFromFeedNode(item, typeof rawBody === 'string' ? rawBody : '');
      if (url && isSafeHttpUrl(url) && !seen.has(url)) {
        seen.add(url);
        posts.push({ url, title, publishedAt, excerpt, imageUrl });
      }
    }
  } else if (parsed.feed) {
    const feed = parsed.feed;
    blogName = cleanText(decodeHtmlEntities(cleanText(feed.title))) || hostFallback;
    const entries = feed.entry ? (Array.isArray(feed.entry) ? feed.entry : [feed.entry]) : [];
    for (const entry of entries) {
      const links = Array.isArray(entry.link) ? entry.link : entry.link ? [entry.link] : [];
      const alt = links.find((l) => l && typeof l === 'object' && l['@_rel'] === 'alternate' && l['@_href']);
      const url = cleanText(alt?.['@_href'] || links[0]?.['@_href'] || '');
      const title = cleanText(decodeHtmlEntities(cleanText(entry.title))) || 'Untitled Post';
      const publishedAt = cleanText(entry.published || entry.updated);
      const rawBody = entry.content || entry.summary || '';
      const bodyStr = typeof rawBody === 'object' ? String(rawBody['#text'] || '') : String(rawBody || '');
      const excerpt = extractPlainExcerpt(rawBody);
      const imageUrl = extractImageFromFeedNode(entry, bodyStr);
      if (url && isSafeHttpUrl(url) && !seen.has(url)) {
        seen.add(url);
        posts.push({ url, title, publishedAt, excerpt, imageUrl });
      }
    }
  }
  return { baseUrl, blogName, posts };
}

function getImageDimensions(buffer) {
  if (!buffer || buffer.length < 10) return { width: 1200, height: 675 };
  try {
    if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (buffer.length >= 10 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let off = 2;
      while (off + 9 < buffer.length) {
        if (buffer[off] !== 0xff) { off += 1; continue; }
        const marker = buffer[off + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) { off += 2; continue; }
        const len = buffer.readUInt16BE(off + 2);
        if (len < 2) break;
        const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
        if (isSof && off + 9 < buffer.length) {
          return { width: buffer.readUInt16BE(off + 7), height: buffer.readUInt16BE(off + 5) };
        }
        off += 2 + len;
      }
    }
  } catch {
    // fallback below
  }
  return { width: 1200, height: 675 };
}

function getExtForMime(mime) {
  const l = String(mime || '').toLowerCase();
  if (l.includes('png')) return 'png';
  if (l.includes('webp')) return 'webp';
  if (l.includes('gif')) return 'gif';
  return 'jpg';
}

async function safeFetchImageBuffer(initialUrl, maxBytes = MAX_BLOG_IMAGE_BYTES) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= 4; hop += 1) {
    await validatePublicUrl(currentUrl);
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return null;
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (!res.ok) return null;
    const rawType = String(res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    if (!rawType.startsWith('image/') || rawType.includes('svg')) return null;
    const mimeType = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > maxBytes) return null;
    const dims = getImageDimensions(buf);
    return { buffer: buf, mimeType, width: dims.width, height: dims.height, url: currentUrl };
  }
  return null;
}

async function resolveVerifiedBlogImage({ imageUrl = '', postUrl = '', maxBytes = MAX_BLOG_IMAGE_BYTES, allowStepDown = false }) {
  const trySizes = async (rawUrl) => {
    if (!rawUrl) return null;
    const sizes = allowStepDown ? [1600, 1200, 800, 600] : [1600];
    const tried = new Set();
    for (const sz of sizes) {
      const cand = upgradeBloggerImageUrl(rawUrl, sz);
      if (!cand || tried.has(cand)) continue;
      tried.add(cand);
      const data = await safeFetchImageBuffer(cand, maxBytes).catch(() => null);
      if (data) return { ...data, sourceUrl: cand };
    }
    return null;
  };
  let img = await trySizes(imageUrl);
  if (!img && postUrl && isSafeHttpUrl(postUrl)) {
    try {
      const html = await safeFetchText(postUrl);
      const m =
        html.match(/<meta\b[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
        html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i) ||
        html.match(/<meta\b[^>]*name=["']twitter:image["'][^>]*content=["']([^"']+)["']/i);
      if (m && m[1]) img = await trySizes(m[1]);
    } catch {
      // non-fatal
    }
  }
  return img;
}

// ---------------------------------------------------------------------------
// Gemini AI Generators (@google/genai Interactions API)
// ---------------------------------------------------------------------------

function getGeminiClient() {
  const key = String(process.env['GEMINI_API_KEY'] || '').trim();
  if (!key) throw new Error('GEMINI_KEY_MISSING');
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

async function callGemini({ systemInstruction, prompt, responseFormat = undefined }) {
  const ai = getGeminiClient();
  const req = {
    model: GEMINI_MODEL,
    input: prompt,
    system_instruction: systemInstruction,
    generation_config: { thinking_level: 'low' },
    store: false,
  };
  if (responseFormat) req.response_format = responseFormat;
  const interaction = await withNetworkRetry(() => ai.interactions.create(req), 2, 1200);
  const text = typeof interaction?.output_text === 'string' ? interaction.output_text.trim() : '';
  if (!text) throw new Error('GEMINI_EMPTY_RESPONSE');
  return text;
}

function normalizeHashtags(raw, minCount = 3, maxCount = 5) {
  const matches = String(raw || '').match(/#[a-zA-Z0-9_]{2,30}/g) || [];
  const seen = new Set();
  const tags = [];
  for (const tag of matches) {
    const l = tag.toLowerCase();
    if (!seen.has(l)) { seen.add(l); tags.push(tag); }
    if (tags.length >= maxCount) break;
  }
  if (tags.length < minCount) {
    for (const w of String(raw || '').split(/[\s,;|]+/).map((s) => s.replace(/[^a-zA-Z0-9]/g, '')).filter((s) => s.length >= 3 && s.length <= 24)) {
      const t = `#${w}`;
      if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); tags.push(t); }
      if (tags.length >= maxCount) break;
    }
  }
  return tags;
}

async function generateFlipboardHashtags({ title, excerpt }) {
  const raw = await callGemini({
    systemInstruction: 'Return ONLY 3 to 5 concise, relevant trending hashtags separated by single spaces. No intro text.',
    prompt: `Post Title: ${title}\nPost Preview: ${excerpt || title}`,
  });
  return normalizeHashtags(raw, 3, 5).join(' ');
}

async function generateSubstackNote({ title, excerpt, postUrl }) {
  const raw = await callGemini({
    systemInstruction: [
      'Write 5 to 6 short, punchy curiosity lines for Substack Notes (one per line).',
      `End the body lines with a hook like: "${DEFAULT_SUBSTACK_HOOK}".`,
      'Add a blank line and 3 to 5 trending hashtags separated by spaces.',
      'STRICT RULE: Do NOT include ANY URLs, website links, domain names, or markdown.',
    ].join(' '),
    prompt: `Blog Post Title: ${title}\nSummary: ${(excerpt || title).slice(0, 1200)}`,
  });
  const lines = raw.replace(/```[\s\S]*?```/g, '').split(/\r?\n/).map((l) => stripUrlsFromText(l.replace(/^\s*[-*]\s+/, '').trim())).filter((l) => l && !l.includes(postUrl));
  const body = [];
  const tags = [];
  for (const l of lines) {
    if (/^#[a-zA-Z0-9_]+(\s+#[a-zA-Z0-9_]+)*$/.test(l)) tags.push(l);
    else body.push(l);
  }
  if (!body.some((l) => /first comment|comment below|reply below/i.test(l))) body.push(DEFAULT_SUBSTACK_HOOK);
  return {
    summaryText: body.slice(0, 7).join('\n').trim() || DEFAULT_SUBSTACK_HOOK,
    hashtags: normalizeHashtags(tags.join(' ') || raw, 3, 5).join(' '),
  };
}

async function generateMediumArticle({ title, excerpt, postUrl, blogName }) {
  const safeName = cleanText(blogName) || 'the original blog';
  const jsonText = await callGemini({
    systemInstruction: [
      'You are an experienced digital journalist writing crisp ~300-word Medium articles.',
      'Return valid JSON matching the schema.',
      'Write 2 to 3 short engaging <p> paragraphs (280-320 words total), optional 1 <h2>.',
      'Do NOT include <h1>, hashtags, or the source URL inside html.',
    ].join(' '),
    prompt: `Source Blog: ${safeName}\nTitle: ${title}\nSummary:\n${(excerpt || title).slice(0, 2500)}`,
    responseFormat: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          headline: { type: 'string' },
          html: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['headline', 'html', 'tags'],
      },
    },
  });
  const parsed = JSON.parse(jsonText);
  const headline = cleanText(parsed.headline || title).slice(0, 100);
  const rawHtml = String(parsed.html || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').trim();
  if (!rawHtml) throw new Error('GEMINI_EMPTY_RESPONSE');
  const seen = new Set();
  const topicTags = [];
  const hashTags = [];
  for (const t of Array.isArray(parsed.tags) ? parsed.tags : []) {
    const c = cleanText(String(t || '')).replace(/^#+/, '').slice(0, 25);
    if (!c || seen.has(c.toLowerCase())) continue;
    seen.add(c.toLowerCase());
    topicTags.push(c);
    const token = c.split(/\s+/).map((p) => p.replace(/[^a-zA-Z0-9]/g, '')).filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join('');
    if (token.length >= 2) hashTags.push(`#${token}`);
    if (topicTags.length >= 5) break;
  }
  const closing = `<p>Read the full original report and updates on <strong>${escapeHtml(safeName)}</strong>: <a href="${escapeHtml(postUrl)}">${escapeHtml(postUrl)}</a></p>`;
  const hashLine = hashTags.length ? `\n<p>${escapeHtml(hashTags.join(' '))}</p>` : '';
  return { headline, html: `${rawHtml}\n${closing}${hashLine}`, tags: topicTags };
}

async function generateBlueskyCaption({ title, excerpt, withLink = false }) {
  const raw = await callGemini({
    systemInstruction: [
      'Write a crisp, engaging 2 to 3 line Bluesky caption.',
      'Final line: exactly 2 relevant hashtags separated by a space.',
      withLink ? 'You may subtly invite readers to view the card below.' : 'Do NOT mention clicking a link.',
      'STRICT RULE: Under 240 chars total. No URLs or domain names.',
    ].join(' '),
    prompt: `Post Title: ${title}\nPost Preview: ${(excerpt || title).slice(0, 900)}`,
  });
  const lines = raw.replace(/```[\s\S]*?```/g, '').split(/\r?\n/).map((l) => stripUrlsFromText(l.trim())).filter(Boolean);
  const body = [];
  const tagLines = [];
  for (const l of lines) {
    if (/^#[a-zA-Z0-9_]+(\s+#[a-zA-Z0-9_]+)*$/.test(l)) tagLines.push(l);
    else body.push(l);
  }
  const tagStr = normalizeHashtags(tagLines.join(' ') || raw, 2, 2).slice(0, 2).join(' ');
  const maxBody = Math.max(80, 275 - (tagStr ? tagStr.length + 2 : 0));
  let bodyStr = stripUrlsFromText(body.join('\n')).replace(/#[a-zA-Z0-9_]+/g, '').trim() || cleanText(title);
  if (bodyStr.length > maxBody) bodyStr = `${bodyStr.slice(0, maxBody - 1).trimEnd()}…`;
  return { text: (tagStr ? `${bodyStr}\n\n${tagStr}` : bodyStr).slice(0, 295) };
}

// ---------------------------------------------------------------------------
// Platform Publishers (Verified Production Endpoints)
// ---------------------------------------------------------------------------

async function publishFlipboard({ session, magazineTarget, postUrl, postTitle, imageUrl, comment }) {
  let cookies = Array.isArray(session.cookies) ? [...session.cookies] : [];
  if (!cookies.length) throw new Error('SESSION_EXPIRED');
  const csrfRes = await fetch('https://flipboard.com/', {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': BROWSER_USER_AGENT, Cookie: buildCookieHeader(cookies) },
  });
  cookies = mergeSetCookieHeaders(cookies, csrfRes.headers, '.flipboard.com', 'flipboard');
  const csrfHtml = await csrfRes.text().catch(() => '');
  const csrfToken =
    getCookieValue(cookies, 'flp_csrf') ||
    getCookieValue(cookies, 'csrftoken') ||
    (csrfHtml.match(/"csrfToken"\s*:\s*"([^"]+)"/)?.[1] || session.csrfToken || '');

  const verifiedImg = await resolveVerifiedBlogImage({ imageUrl, postUrl });
  if (!verifiedImg) throw new Error('NO_BLOG_IMAGE');
  const featured = verifiedImg.sourceUrl || verifiedImg.url || upgradeBloggerImageUrl(imageUrl, 1600);
  const referer = `https://flipboard.com/bookmarklet/popout?v=2&url=${encodeURIComponent(postUrl)}&title=${encodeURIComponent(postTitle)}`;
  const cleanComment = String(comment || '').trim().slice(0, 500);

  const attempts = [
    {
      url: 'https://flipboard.com/api/social/shareWithCustomization',
      body: new URLSearchParams({
        url: postUrl,
        target: magazineTarget,
        _csrf: csrfToken,
        image_url: featured,
        ...(cleanComment ? { comment: cleanComment } : {}),
        customizations: JSON.stringify({
          title: postTitle,
          imageUrl: featured,
          image: { url: featured },
          ...(cleanComment ? { caption: cleanComment } : {}),
        }),
      }).toString(),
    },
    {
      url: 'https://flipboard.com/api/social/shareWithComment',
      body: new URLSearchParams({
        url: postUrl,
        target: magazineTarget,
        _csrf: csrfToken,
        image_url: featured,
        ...(cleanComment ? { comment: cleanComment } : {}),
      }).toString(),
    },
  ];

  for (const att of attempts) {
    const res = await fetch(att.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://flipboard.com',
        Referer: referer,
        'X-Requested-With': 'XMLHttpRequest',
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        Cookie: buildCookieHeader(cookies),
      },
      body: att.body,
    });
    cookies = mergeSetCookieHeaders(cookies, res.headers, '.flipboard.com', 'flipboard');
    if (res.status === 401 || res.status === 403) throw new Error('SESSION_EXPIRED');
    const txt = await res.text().catch(() => '');
    if (res.ok && !/signin|login/i.test(txt.slice(0, 200))) {
      return { session: { ...session, cookies, csrfToken, lastPostedAt: new Date().toISOString() } };
    }
  }
  throw new Error('FLIP_REQUEST_FAILED');
}

function buildSubstackHeaders(cookies, contentType = 'application/json') {
  return {
    'User-Agent': BROWSER_USER_AGENT,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': contentType,
    Origin: 'https://substack.com',
    Referer: 'https://substack.com/notes',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    Cookie: buildCookieHeader(cookies),
  };
}

async function publishSubstack({ session, summaryText, hashtags, postUrl, imageUrl }) {
  let cookies = repairPlatformCookieDomains(session.cookies, 'substack', '.substack.com');
  if (!cookies.length) throw new Error('SUBSTACK_SESSION_EXPIRED');

  const imgData = await resolveVerifiedBlogImage({ imageUrl, postUrl });
  if (!imgData) throw new Error('NO_BLOG_IMAGE');

  // Upload blog image
  const imgRes = await fetch('https://substack.com/api/v1/image', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(25000),
    headers: buildSubstackHeaders(cookies),
    body: JSON.stringify({ image: `data:${imgData.mimeType};base64,${imgData.buffer.toString('base64')}` }),
  });
  cookies = mergeSetCookieHeaders(cookies, imgRes.headers, '.substack.com', 'substack');
  if (imgRes.status === 401 || imgRes.status === 403) throw new Error('SUBSTACK_SESSION_EXPIRED');
  const imgJson = await imgRes.json().catch(() => null);
  if (!imgRes.ok || !imgJson?.url) throw new Error('NO_BLOG_IMAGE');

  const attRes = await fetch('https://substack.com/api/v1/comment/attachment', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: buildSubstackHeaders(cookies),
    body: JSON.stringify({ type: 'image', url: imgJson.url }),
  });
  cookies = mergeSetCookieHeaders(cookies, attRes.headers, '.substack.com', 'substack');
  const attJson = await attRes.json().catch(() => null);
  if (!attRes.ok || !attJson?.id) throw new Error('NO_BLOG_IMAGE');

  const content = String(summaryText || '')
    .split(/\r?\n/)
    .map((l) => stripUrlsFromText(l))
    .filter(Boolean)
    .map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] }));
  if (hashtags) content.push({ type: 'paragraph', content: [{ type: 'text', text: stripUrlsFromText(hashtags) }] });

  // Trailing slash bypasses Cloudflare 403 HTML block
  const noteRes = await fetch('https://substack.com/api/v1/comment/feed/', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: buildSubstackHeaders(cookies),
    body: JSON.stringify({
      bodyJson: { type: 'doc', attrs: { schemaVersion: 'v1' }, content },
      tabId: 'for-you',
      surface: 'feed',
      replyMinimumRole: 'everyone',
      attachmentIds: [String(attJson.id)],
    }),
  });
  cookies = mergeSetCookieHeaders(cookies, noteRes.headers, '.substack.com', 'substack');
  if (noteRes.status === 401 || noteRes.status === 403) throw new Error('SUBSTACK_SESSION_EXPIRED');
  const noteJson = await noteRes.json().catch(() => null);
  const noteId = noteJson?.id ?? noteJson?.comment?.id ?? noteJson?.feedItem?.id ?? null;
  if (!noteRes.ok || !noteId) throw new Error('SUBSTACK_POST_FAILED');

  // Post URL as first comment reply
  let replyPosted = false;
  const replyRes = await fetch('https://substack.com/api/v1/comment/feed/', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: buildSubstackHeaders(cookies),
    body: JSON.stringify({
      parent_id: typeof noteId === 'string' && /^\d+$/.test(noteId) ? Number(noteId) : noteId,
      bodyJson: {
        type: 'doc',
        attrs: { schemaVersion: 'v1' },
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Read the full story here: ' },
              { type: 'text', text: postUrl, marks: [{ type: 'link', attrs: { href: postUrl } }] },
            ],
          },
        ],
      },
      tabId: 'for-you',
      replyMinimumRole: 'everyone',
    }),
  });
  cookies = mergeSetCookieHeaders(cookies, replyRes.headers, '.substack.com', 'substack');
  replyPosted = replyRes.ok;

  return {
    id: String(noteId),
    replyPosted,
    session: { ...session, cookies, lastPostedAt: new Date().toISOString() },
  };
}

function parseMediumJson(text) {
  let cleaned = String(text || '').replace(MEDIUM_XSSI_PREFIX_RE, '');
  if (cleaned.startsWith('])}')) {
    const nl = cleaned.indexOf('\n');
    if (nl !== -1) cleaned = cleaned.slice(nl + 1);
  }
  try { return JSON.parse(cleaned.trim()); } catch { return null; }
}

function htmlToMediumBlocks(html, title, canonicalUrl) {
  const blocks = [{ type: 'H3', text: cleanText(title).slice(0, 120), markups: [] }];
  const norm = String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(h[1-6]|p|li|blockquote)>/gi, '\n</$1>');
  const re = /<(h[1-6]|p|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(norm)) !== null) {
    const tag = m[1].toLowerCase();
    const inner = m[2];
    const markups = [];
    const aRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let plain = '';
    let last = 0;
    let a;
    while ((a = aRe.exec(inner)) !== null) {
      plain += decodeHtmlEntities(inner.slice(last, a.index).replace(/<[^>]+>/g, ''));
      const href = a[1].trim();
      const label = decodeHtmlEntities(a[2].replace(/<[^>]+>/g, ''));
      const start = plain.length;
      plain += label;
      if (isSafeHttpUrl(href) && plain.length > start) {
        markups.push({ type: 'A', start, end: plain.length, href, anchorType: 'LINK' });
      }
      last = aRe.lastIndex;
    }
    plain = (plain + decodeHtmlEntities(inner.slice(last).replace(/<[^>]+>/g, ''))).replace(/\s+/g, ' ').trim();
    if (!plain) continue;
    const type = tag === 'h1' || tag === 'h2' ? 'H3' : tag === 'li' ? 'ULI' : tag === 'blockquote' ? 'BQ' : 'P';
    blocks.push({ type, text: plain, markups });
  }
  if (canonicalUrl && isSafeHttpUrl(canonicalUrl) && !blocks.map((b) => b.text).join(' ').includes(canonicalUrl)) {
    const prefix = 'Read the full story here: ';
    const text = `${prefix}${canonicalUrl}`;
    blocks.push({ type: 'P', text, markups: [{ type: 'A', start: prefix.length, end: text.length, href: canonicalUrl, anchorType: 'LINK' }] });
  }
  return blocks;
}

async function publishMedium({ session, title, html, canonicalUrl, imageUrl, tags }) {
  let cookies = repairPlatformCookieDomains(session.cookies, 'medium', '.medium.com');
  if (!getCookieValue(cookies, 'sid') || !getCookieValue(cookies, 'uid')) throw new Error('MEDIUM_SESSION_EXPIRED');

  const imgData = await resolveVerifiedBlogImage({ imageUrl, postUrl: canonicalUrl });
  if (!imgData) throw new Error('NO_BLOG_IMAGE');

  let xsrf = getCookieValue(cookies, 'xsrf') || session.xsrf || '';
  let clientVersion = session.clientVersion || MEDIUM_DEFAULT_CLIENT_VERSION;
  const headersFor = (route, opName = '', contentType = '') => ({
    'User-Agent': BROWSER_USER_AGENT,
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    Origin: 'https://medium.com',
    Referer: `https://medium.com${route}`,
    Cookie: buildCookieHeader(cookies),
    ...(contentType ? { 'Content-Type': contentType } : {}),
    ...(xsrf ? { 'X-Xsrf-Token': xsrf } : {}),
    ...(opName
      ? {
          'apollographql-client-name': 'lite',
          'apollographql-client-version': clientVersion,
          'graphql-operation': opName,
          'medium-frontend-app': `lite/${clientVersion}`,
          'medium-frontend-route': route,
          'x-obvious-cid': 'web',
          'x-client-date': String(Date.now()),
        }
      : {}),
  });

  const gql = async (opName, query, variables, route = '/new-story') => {
    const res = await fetch('https://medium.com/_/graphql', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: headersFor(route, opName, 'application/json'),
      body: JSON.stringify({ operationName: opName, query, variables }),
    });
    cookies = mergeSetCookieHeaders(cookies, res.headers, '.medium.com', 'medium');
    xsrf = getCookieValue(cookies, 'xsrf') || xsrf;
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) throw new Error('MEDIUM_SESSION_EXPIRED');
    const json = parseMediumJson(text);
    const unauth =
      (json?.data && Object.values(json.data).some((v) => v && v.__typename === 'Unauthorized')) ||
      (Array.isArray(json?.errors) && json.errors.some((e) => /unauthenticated|unauthorized|must be logged in|not logged in|\b401\b/i.test(String(e?.message || ''))));
    if (unauth) throw new Error('MEDIUM_SESSION_EXPIRED');
    return { ok: res.ok, json };
  };

  // Upload featured image
  const form = new FormData();
  form.append('uploadedFile', new Blob([imgData.buffer], { type: imgData.mimeType }), `featured.${getExtForMime(imgData.mimeType)}`);
  const upRes = await fetch('https://medium.com/_/upload', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(25000),
    headers: headersFor('/new-story'),
    body: form,
  });
  cookies = mergeSetCookieHeaders(cookies, upRes.headers, '.medium.com', 'medium');
  const upJson = parseMediumJson(await upRes.text().catch(() => ''));
  const fileId = upJson?.payload?.value?.fileId ? String(upJson.payload.value.fileId) : '';
  if (!fileId) throw new Error('NO_BLOG_IMAGE');

  // Create draft
  const createRes = await gql(
    'CreatePostMutation',
    'mutation CreatePostMutation($input: CreatePostInput!) { createPost(input: $input) { id latestRev uniqueSlug mediumUrl } }',
    { input: {} }
  );
  const created = createRes.json?.data?.createPost;
  const postId = created?.id ? String(created.id) : '';
  if (!postId) throw new Error('MEDIUM_POST_FAILED');
  const editRoute = `/p/${encodeURIComponent(postId)}/edit`;

  try {
    const blocks = htmlToMediumBlocks(html, title, canonicalUrl);
    const buildDeltas = (withFeatured) => {
      const deltas = [{ type: 'INSERT_SECTION_AT', index: 0, section: { name: `s_${crypto.randomBytes(2).toString('hex')}`, startIndex: 0 } }];
      let idx = 0;
      deltas.push({ type: 'INSERT_PARAGRAPH_AT', index: idx, paragraph: { name: `p_${idx}_${crypto.randomBytes(2).toString('hex')}`, ...blocks[0] } });
      idx += 1;
      const meta = { id: fileId, originalWidth: imgData.width || 1200, originalHeight: imgData.height || 675, alt: cleanText(title).slice(0, 180) };
      if (withFeatured) meta.isFeatured = true;
      deltas.push({ type: 'INSERT_PARAGRAPH_AT', index: idx, paragraph: { name: `img_${crypto.randomBytes(2).toString('hex')}`, type: 'IMG', text: '', layout: 'INSET_CENTER', markups: [], metadata: meta } });
      idx += 1;
      for (const b of blocks.slice(1)) {
        deltas.push({ type: 'INSERT_PARAGRAPH_AT', index: idx, paragraph: { name: `p_${idx}_${crypto.randomBytes(2).toString('hex')}`, ...b } });
        idx += 1;
      }
      return deltas;
    };

    const saveQ = 'mutation SavePostDeltasMutation($input: SavePostDeltasInput!) { savePostDeltas(input: $input) { __typename ... on SavePostDeltasSuccess { latestRev } } }';
    const baseRev = typeof created.latestRev === 'number' ? created.latestRev : -1;
    let saveRes = await gql('SavePostDeltasMutation', saveQ, { input: { postId, baseRev, deltas: buildDeltas(true) } }, editRoute);
    let savedRev = saveRes.json?.data?.savePostDeltas?.latestRev;
    if (typeof savedRev !== 'number') {
      saveRes = await gql('SavePostDeltasMutation', saveQ, { input: { postId, baseRev, deltas: buildDeltas(false) } }, editRoute);
      savedRev = saveRes.json?.data?.savePostDeltas?.latestRev;
    }
    if (typeof savedRev !== 'number') throw new Error('MEDIUM_POST_FAILED');

    if (Array.isArray(tags) && tags.length > 0) {
      await gql('SetPostTagsMutation', 'mutation SetPostTagsMutation($targetPostId: ID!, $tagNames: [String!]!) { setPostTags(targetPostId: $targetPostId, tagNames: $tagNames) { id } }', { targetPostId: postId, tagNames: tags.slice(0, 5) }, editRoute).catch(() => {});
    }
    if (canonicalUrl && isSafeHttpUrl(canonicalUrl)) {
      await gql('UpdateCanonicalUrlMutation', 'mutation UpdateCanonicalUrlMutation($input: UpdateCanonicalUrlInput!) { updateCanonicalUrl(input: $input) { __typename } }', { input: { postId, url: canonicalUrl } }, editRoute).catch(() => {});
    }

    const pubQ = 'mutation PublishPostMutation($postId: ID!, $latestRev: Int, $title: String) { publishPost(postId: $postId, latestRev: $latestRev, title: $title) { id mediumUrl uniqueSlug } }';
    let pubRes = await gql('PublishPostMutation', pubQ, { postId, latestRev: savedRev, title: cleanText(title).slice(0, 100) }, editRoute);
    let pub = pubRes.json?.data?.publishPost;
    if (!pub?.id) {
      const revRes = await gql('GetDraftRevisionQuery', 'query GetDraftRevisionQuery($id: ID!) { post(id: $id) { id latestRev } }', { id: postId }, editRoute).catch(() => null);
      const retryRev = typeof revRes?.json?.data?.post?.latestRev === 'number' ? revRes.json.data.post.latestRev : savedRev;
      pubRes = await gql('PublishPostMutation', pubQ, { postId, latestRev: retryRev, title: cleanText(title).slice(0, 100) }, editRoute);
      pub = pubRes.json?.data?.publishPost;
    }
    if (!pub?.id) throw new Error('MEDIUM_POST_FAILED');

    const url = pub.mediumUrl && isSafeHttpUrl(pub.mediumUrl) ? pub.mediumUrl : canonicalUrl;
    return { id: String(pub.id), url, session: { ...session, cookies, xsrf, clientVersion, lastPostedAt: new Date().toISOString() } };
  } catch (err) {
    await gql('DeletePostMutation', 'mutation DeletePostMutation($targetPostId: ID!) { deletePost(targetPostId: $targetPostId) }', { targetPostId: postId }, editRoute).catch(() => {});
    throw err;
  }
}

function getBlueskyWarmup(account, posted, nowMs = Date.now()) {
  const todayKey = getTodayDateKey(new Date(nowMs));
  const startKey = extractDateKeyFromRaw(account?.warmupStartedAt || account?.createdAt || '') || todayKey;
  const dayNumber = Math.max(1, Math.floor((getStartOfDayMs(todayKey) - getStartOfDayMs(startKey)) / 86400000) + 1);
  const dailyMax = dayNumber <= 2 ? 2 : dayNumber <= 7 ? 3 : dayNumber <= 20 ? 5 : 6;
  const allowLinks = dayNumber > 20 && account?.linkModeEnabled !== false;
  let todayCount = 0;
  let todayImage = 0;
  let todayLink = 0;
  let lastMs = 0;
  for (const [k, r] of Object.entries(posted || {})) {
    if (!k.startsWith('bluesky::') || !r || r.accountId !== account.id) continue;
    const ts = Number(r.publishedAt || 0);
    if (ts > lastMs) lastMs = ts;
    if (r.dayKey === todayKey) {
      todayCount += 1;
      if (r.mode === 'link') todayLink += 1;
      else todayImage += 1;
    }
  }
  const mode = !allowLinks ? 'image' : todayImage <= todayLink && todayImage < 3 ? 'image' : todayLink < 3 ? 'link' : 'image';
  return { dayNumber, dailyMax, allowLinks, todayCount, lastMs, mode };
}

async function publishBluesky({ session, authData, text, mode, imageUrl, postUrl, postTitle, excerpt }) {
  const pdsUrl = (session.pdsUrl || 'https://bsky.social').replace(/\/+$/, '');
  const identifier = session.identifier || authData.handle || session.handle || '';
  const password = authData.app_password || session.password || session.app_password || '';
  let accessJwt = session.accessJwt || '';
  let refreshJwt = session.refreshJwt || '';
  let did = session.did || '';

  const createFreshSession = async () => {
    if (!identifier || !password) throw new Error('BLUESKY_SESSION_EXPIRED');
    const r = await fetch(`${pdsUrl}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d?.accessJwt || !d?.did) throw new Error('BLUESKY_AUTH_FAILED');
    accessJwt = d.accessJwt;
    refreshJwt = d.refreshJwt || '';
    did = d.did;
  };

  if (accessJwt) {
    const chk = await fetch(`${pdsUrl}/xrpc/com.atproto.server.getSession`, {
      headers: { Authorization: `Bearer ${accessJwt}` },
      signal: AbortSignal.timeout(12000),
    }).catch(() => null);
    if (!chk || !chk.ok) await createFreshSession();
  } else {
    await createFreshSession();
  }

  const imgData = await resolveVerifiedBlogImage({ imageUrl, postUrl, maxBytes: BLUESKY_MAX_IMAGE_BYTES, allowStepDown: true });
  if (!imgData) throw new Error('NO_BLOG_IMAGE');

  const blobRes = await fetch(`${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${accessJwt}`, 'Content-Type': imgData.mimeType },
    body: imgData.buffer,
  });
  const blobJson = await blobRes.json().catch(() => null);
  if (!blobRes.ok || !blobJson?.blob) throw new Error('NO_BLOG_IMAGE');

  const safeText = (mode === 'image' ? stripUrlsFromText(text) : String(text || '').trim()).slice(0, 295);
  const facets = [];
  const tagRe = /(^|\s)(#[a-zA-Z0-9_]{2,40})/g;
  let tm;
  while ((tm = tagRe.exec(safeText)) !== null) {
    const byteStart = Buffer.byteLength(safeText.slice(0, tm.index + tm[1].length), 'utf8');
    const byteEnd = byteStart + Buffer.byteLength(tm[2], 'utf8');
    facets.push({ index: { byteStart, byteEnd }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: tm[2].slice(1) }] });
  }

  const embed =
    mode === 'link' && postUrl && isSafeHttpUrl(postUrl)
      ? {
          $type: 'app.bsky.embed.external',
          external: { uri: postUrl, title: cleanText(postTitle || safeText).slice(0, 120), description: cleanText(excerpt || '').slice(0, 220), thumb: blobJson.blob },
        }
      : {
          $type: 'app.bsky.embed.images',
          images: [{ image: blobJson.blob, alt: cleanText(postTitle || 'Blog update').slice(0, 150) }],
        };

  const recRes = await fetch(`${pdsUrl}/xrpc/com.atproto.repo.createRecord`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${accessJwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repo: did,
      collection: 'app.bsky.feed.post',
      record: { $type: 'app.bsky.feed.post', text: safeText, createdAt: new Date().toISOString(), ...(facets.length ? { facets } : {}), embed },
    }),
  });
  const recJson = await recRes.json().catch(() => null);
  if (!recRes.ok || !recJson?.uri) throw new Error('BLUESKY_POST_FAILED');
  return {
    uri: String(recJson.uri),
    mode,
    session: { ...session, pdsUrl, did, accessJwt, refreshJwt, identifier, password, lastPostedAt: new Date().toISOString() },
  };
}

// ---------------------------------------------------------------------------
// Main Single-Cycle Execution
// ---------------------------------------------------------------------------

async function main() {
  console.log(`[FlipBridge run-once] Starting cycle at ${new Date().toISOString()}`);

  // 1. Validate required secrets strictly from environment variables
  const missing = [];
  if (!isSupabaseConfigured()) missing.push('SUPABASE_URL / SUPABASE_KEY');
  if (!String(process.env['GEMINI_API_KEY'] || '').trim()) missing.push('GEMINI_API_KEY');
  if (missing.length > 0) {
    console.error(`[FATAL] Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  // 2. Load accounts & runner state from Supabase
  console.log('[1/5] Loading connected accounts and state from Supabase...');
  const res = await listConnectedAccounts();
  if (!res.ok) {
    console.error(`[FATAL] Failed to read connected_accounts from Supabase (status=${res.status || 'network'}).`);
    process.exit(1);
  }

  const accounts = { flipboard: [], substack: [], medium: [], bluesky: [] };
  let stateRow = null;
  for (const row of res.rows) {
    const plat = String(row?.platform || '').toLowerCase();
    if (plat === RUNNER_STATE_PLATFORM && row?.handle === RUNNER_STATE_HANDLE && isPlainObject(row?.auth_data)) {
      stateRow = row.auth_data;
      continue;
    }
   if (accounts[plat] && (isPlainObject(row?.auth_data) || Array.isArray(row?.auth_data))) {
      const rawAuth = row.auth_data;
      const isArr = Array.isArray(rawAuth);
      const baseAuth = isArr ? { cookies: rawAuth } : rawAuth;
      const normalizedAuthData = isPlainObject(baseAuth.account)
        ? {
            ...baseAuth,
            session: baseAuth.session || (isArr ? { cookies: rawAuth } : baseAuth),
          }
        : {
            ...baseAuth,
            account: {
              id: baseAuth.id || row.handle || `${plat}-account`,
              name: baseAuth.name || row.handle || plat,
            },
            session: baseAuth.session || (isArr ? { cookies: rawAuth } : baseAuth),
          };
      accounts[plat].push({ handle: row.handle, authData: normalizedAuthData });
    }
  }

  // Seed missing state fields from local repo JSON files on first run
  const state = {
    settings: isPlainObject(stateRow?.settings) ? stateRow.settings : readLocalJson('settings.json', { startDate: null, lastFlipCompletedAt: 0, lastSubstackPostedAt: 0, lastBlueskyPostedAt: 0, geminiFlipboardHashtags: true, geminiSubstackSummaries: true, geminiMediumArticles: true, geminiBlueskyCaptions: true }),
    posted: isPlainObject(stateRow?.posted) ? stateRow.posted : readLocalJson('posted.json', {}),
    blogs: Array.isArray(stateRow?.blogs) ? stateRow.blogs : readLocalJson('config.json', []),
    substackBlogs: Array.isArray(stateRow?.substackBlogs) ? stateRow.substackBlogs : readLocalJson('substack_blogs.json', []),
    mediumBlogs: Array.isArray(stateRow?.mediumBlogs) ? stateRow.mediumBlogs : readLocalJson('medium_blogs.json', []),
    blueskyBlogs: Array.isArray(stateRow?.blueskyBlogs) ? stateRow.blueskyBlogs : readLocalJson('bluesky_blogs.json', []),
    activity: Array.isArray(stateRow?.activity) ? stateRow.activity : readLocalJson('activity.json', []),
  };

  const logActivity = (type, message) => {
    const entry = { id: crypto.randomUUID(), type, message, timestamp: new Date().toISOString() };
    state.activity = [entry, ...state.activity].slice(0, MAX_ACTIVITY_ITEMS);
    console.log(`[${type.toUpperCase()}] ${message}`);
  };

  const saveAccount = async (platform, entry, updatedSession) => {
    const nextAuthData = { ...entry.authData, session: updatedSession };
    entry.authData = nextAuthData;
    await upsertConnectedAccount({ platform, handle: entry.handle, authData: nextAuthData });
  };

  const totalAccounts = Object.values(accounts).reduce((sum, arr) => sum + arr.length, 0);
  console.log(`[2/5] Loaded ${totalAccounts} account(s) (Flipboard: ${accounts.flipboard.length}, Substack: ${accounts.substack.length}, Medium: ${accounts.medium.length}, Bluesky: ${accounts.bluesky.length}).`);

  const now = Date.now();
  const todayKey = getTodayDateKey(new Date(now));
  let publishedCount = 0;

  // 3. Flipboard (1 due post per cycle, 20-min gap)
  if (accounts.flipboard.length > 0 && state.blogs.some((b) => b.enabled)) {
    const lastFlip = Number(state.settings.lastFlipCompletedAt || 0);
    if (now - lastFlip >= FLIP_COOLDOWN_MS) {
      for (const blog of state.blogs.filter((b) => b.enabled)) {
        const entry = accounts.flipboard.find((a) => a.authData.account.id === blog.accountId);
        if (!entry) continue;
        const acc = entry.authData.account;
        const mag = (acc.magazineDetails || []).find((m) => m.name === blog.magazineName);
        if (!mag?.magazineTarget && !mag?.id) continue;
        try {
          const feed = await fetchBloggerPosts(blog.blogUrl);
          const candidate = feed.posts
            .map((p) => ({ p, ms: parsePostPublishedMs(p.publishedAt) || 0 }))
            .filter(({ p, ms }) => isPostOnOrAfterStartDate(p.publishedAt, ms, state.settings.startDate))
            .filter(({ p }) => !state.posted[`${blog.id}::${p.url}`] && !state.posted[p.url])
            .sort((a, b) => a.ms - b.ms)[0];
          if (!candidate) continue;
          console.log(`[3/5] Flipboard publishing "${candidate.p.title}"...`);
          const comment = state.settings.geminiFlipboardHashtags !== false ? await generateFlipboardHashtags(candidate.p) : '';
          const resFlip = await withNetworkRetry(() => publishFlipboard({
            session: entry.authData.session || {},
            magazineTarget: mag.magazineTarget || mag.id,
            postUrl: candidate.p.url,
            postTitle: candidate.p.title,
            imageUrl: candidate.p.imageUrl,
            comment,
          }), 2);
          state.posted[`${blog.id}::${candidate.p.url}`] = { blogId: blog.id, postUrl: candidate.p.url, postTitle: candidate.p.title, accountId: acc.id, lastFlippedAt: Date.now() };
          state.settings.lastFlipCompletedAt = Date.now();
          await saveAccount('flipboard', entry, resFlip.session);
          logActivity('uploaded', `Flipped to ${acc.name}: "${candidate.p.title}"`);
          publishedCount += 1;
          break;
        } catch (err) {
          logActivity('notice', `Flipboard skipped/failed for ${blog.blogName}: ${err.message}`);
        }
      }
    }
  }

  // 4. Substack Notes (1 due post per cycle, 2-hour gap, first-comment link)
  if (accounts.substack.length > 0 && state.substackBlogs.some((b) => b.enabled)) {
    const lastSub = Number(state.settings.lastSubstackPostedAt || 0);
    if (now - lastSub >= SUBSTACK_COOLDOWN_MS) {
      for (const blog of state.substackBlogs.filter((b) => b.enabled)) {
        const entry = accounts.substack.find((a) => a.authData.account.id === blog.accountId);
        if (!entry) continue;
        const acc = entry.authData.account;
        try {
          const feed = await fetchBloggerPosts(blog.blogUrl);
          const candidate = feed.posts
            .map((p) => ({ p, ms: parsePostPublishedMs(p.publishedAt) || 0 }))
            .filter(({ p, ms }) => isPostOnOrAfterStartDate(p.publishedAt, ms, blog.startDate))
            .filter(({ p }) => !state.posted[`substack::${blog.id}::${p.url}`])
            .sort((a, b) => a.ms - b.ms)[0];
          if (!candidate) continue;
          console.log(`[3/5] Substack Notes publishing "${candidate.p.title}"...`);
          const note = state.settings.geminiSubstackSummaries !== false
            ? await generateSubstackNote({ title: candidate.p.title, excerpt: candidate.p.excerpt, postUrl: candidate.p.url })
            : { summaryText: `${candidate.p.title}\n\n${DEFAULT_SUBSTACK_HOOK}`, hashtags: '' };
          const resSub = await withNetworkRetry(() => publishSubstack({
            session: entry.authData.session || {},
            summaryText: note.summaryText,
            hashtags: note.hashtags,
            postUrl: candidate.p.url,
            imageUrl: candidate.p.imageUrl,
          }), 2);
          state.posted[`substack::${blog.id}::${candidate.p.url}`] = { platform: 'substack', blogId: blog.id, postUrl: candidate.p.url, postTitle: candidate.p.title, accountId: acc.id, noteId: resSub.id, replyPosted: resSub.replyPosted, publishedAt: Date.now() };
          state.settings.lastSubstackPostedAt = Date.now();
          await saveAccount('substack', entry, resSub.session);
          logActivity('uploaded', `Posted Note to Substack (${acc.name}): "${candidate.p.title}"`);
          publishedCount += 1;
          break;
        } catch (err) {
          logActivity('notice', `Substack skipped/failed for ${blog.blogName}: ${err.message}`);
        }
      }
    }
  }

  // 5. Medium (max 1 latest post published today per blog, 6-hour account gap, ~300 words)
  for (const blog of state.mediumBlogs.filter((b) => b.enabled)) {
    const entry = accounts.medium.find((a) => a.authData.account.id === blog.accountId);
    if (!entry) continue;
    const acc = entry.authData.account;
    const dailyKey = `medium::${blog.id}::${todayKey}`;
    if (state.posted[dailyKey]) continue;
    const lastAccMs = Object.entries(state.posted)
      .filter(([k, v]) => k.startsWith('medium::') && v?.accountId === acc.id)
      .reduce((max, [, v]) => Math.max(max, Number(v?.publishedAt || 0)), 0);
    if (lastAccMs > 0 && now - lastAccMs < MEDIUM_ACCOUNT_COOLDOWN_MS) continue;
    const lastBlogMs = Object.entries(state.posted)
      .filter(([k, v]) => k.startsWith('medium::') && v?.blogId === blog.id)
      .reduce((max, [, v]) => Math.max(max, Number(v?.publishedAt || 0)), 0);
    if (lastBlogMs > 0 && now - lastBlogMs < MEDIUM_BLOG_COOLDOWN_MS) continue;
    try {
      const feed = await fetchBloggerPosts(blog.blogUrl);
      const candidate = feed.posts
        .map((p) => ({ p, ms: parsePostPublishedMs(p.publishedAt) }))
        .filter(({ p, ms }) => ms && isPostOnOrAfterStartDate(p.publishedAt, ms, blog.startDate))
        .filter(({ p, ms }) => (extractDateKeyFromRaw(p.publishedAt) || getTodayDateKey(new Date(ms))) === todayKey)
        .filter(({ p }) => !state.posted[`mediumUrl::${blog.id}::${p.url}`] && !state.posted[`mediumUrl::${p.url}`])
        .sort((a, b) => (b.ms || 0) - (a.ms || 0))[0];
      if (!candidate) continue;
      console.log(`[3/5] Medium publishing 300-word article for "${candidate.p.title}"...`);
      const art = await generateMediumArticle({ title: candidate.p.title, excerpt: candidate.p.excerpt, postUrl: candidate.p.url, blogName: blog.blogName });
      const resMed = await withNetworkRetry(() => publishMedium({
        session: entry.authData.session || {},
        title: art.headline,
        html: art.html,
        canonicalUrl: candidate.p.url,
        imageUrl: candidate.p.imageUrl,
        tags: art.tags,
      }), 2);
      const ts = Date.now();
      state.posted[dailyKey] = { platform: 'medium', blogId: blog.id, postUrl: candidate.p.url, publishedUrl: resMed.url, postTitle: art.headline, accountId: acc.id, publishedAt: ts, dayKey: todayKey };
      state.posted[`mediumUrl::${blog.id}::${candidate.p.url}`] = { platform: 'medium', publishedAt: ts };
      state.posted[`mediumUrl::${candidate.p.url}`] = { platform: 'medium', publishedAt: ts };
      await saveAccount('medium', entry, resMed.session);
      logActivity('uploaded', `Published 300-word article to Medium (${acc.name}): "${art.headline}"`);
      publishedCount += 1;
    } catch (err) {
      logActivity('notice', `Medium skipped/failed for ${blog.blogName}: ${err.message}`);
    }
  }

  // 6. Bluesky (30-day warm-up + Day 21+ balanced mode, 2.5-hour gap)
  for (const blog of state.blueskyBlogs.filter((b) => b.enabled)) {
    const entry = accounts.bluesky.find((a) => a.authData.account.id === blog.accountId);
    if (!entry) continue;
    const acc = entry.authData.account;
    const wu = getBlueskyWarmup(acc, state.posted, now);
    if (wu.todayCount >= wu.dailyMax) continue;
    if (wu.lastMs > 0 && now - wu.lastMs < BLUESKY_COOLDOWN_MS) continue;
    try {
      const feed = await fetchBloggerPosts(blog.blogUrl);
      const candidate = feed.posts
        .map((p) => ({ p, ms: parsePostPublishedMs(p.publishedAt) || 0 }))
        .filter(({ p, ms }) => isPostOnOrAfterStartDate(p.publishedAt, ms, blog.startDate))
        .filter(({ p }) => !state.posted[`bluesky::${blog.id}::${p.url}`])
        .sort((a, b) => a.ms - b.ms)[0];
      if (!candidate) continue;
      console.log(`[3/5] Bluesky publishing "${candidate.p.title}" (Day ${wu.dayNumber}, mode=${wu.mode})...`);
      const cap = state.settings.geminiBlueskyCaptions !== false
        ? await generateBlueskyCaption({ title: candidate.p.title, excerpt: candidate.p.excerpt, withLink: wu.mode === 'link' })
        : { text: cleanText(candidate.p.title) };
      const resBsky = await withNetworkRetry(() => publishBluesky({
        session: entry.authData.session || {},
        authData: entry.authData,
        text: cap.text,
        mode: wu.mode,
        imageUrl: candidate.p.imageUrl,
        postUrl: candidate.p.url,
        postTitle: candidate.p.title,
        excerpt: candidate.p.excerpt,
      }), 2);
      state.posted[`bluesky::${blog.id}::${candidate.p.url}`] = { platform: 'bluesky', blogId: blog.id, accountId: acc.id, postUrl: candidate.p.url, postTitle: candidate.p.title, mode: resBsky.mode, postUri: resBsky.uri, publishedAt: Date.now(), dayKey: todayKey };
      state.settings.lastBlueskyPostedAt = Date.now();
      await saveAccount('bluesky', entry, resBsky.session);
      logActivity('uploaded', `Posted to Bluesky (${acc.name}, Day ${wu.dayNumber}, ${resBsky.mode}): "${candidate.p.title}"`);
      publishedCount += 1;
    } catch (err) {
      logActivity('notice', `Bluesky skipped/failed for ${blog.blogName}: ${err.message}`);
    }
  }

  // 7. Save updated state back to Supabase
  console.log('[4/5] Saving updated state and activity log to Supabase...');
  const saved = await upsertConnectedAccount({
    platform: RUNNER_STATE_PLATFORM,
    handle: RUNNER_STATE_HANDLE,
    authData: state,
  });
  if (!saved.ok) {
    console.warn(`[WARN] Could not persist runner_state to Supabase (status=${saved.status || 'network'}).`);
  }

  if (publishedCount === 0) {
    console.log('[5/5] No pending posts found');
  } else {
    console.log(`[5/5] Done. Published ${publishedCount} post(s) this cycle.`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('[FATAL] run-once.js crashed:', err instanceof Error ? err.message : 'Unknown error');
  process.exit(1);
});

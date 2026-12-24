import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { XMLParser } from 'fast-xml-parser';
import multer from 'multer';
import cron from 'node-cron';
import {
  clearActivityLogs,
  clearAllConnectedAccounts,
  clearAllRunnerState,
  clearPublishQueue,
  deleteConnectedAccount,
  getAllRunnerState,
  insertActivityLog,
  isSupabaseConfigured,
  listActivityLogs,
  listConnectedAccounts,
  listPublishQueue,
  patchConnectedAccountStatus,
  pruneOldActivityLogs,
  replacePlatformPendingQueue,
  setRunnerState,
  upsertConnectedAccount,
} from './supabaseSync.js';
import {
  callGeminiWithRotation,
  GEMINI_MODEL,
  getGeminiPoolStatus,
  hasAnyGeminiKey,
  loadGeminiCooldowns,
  setGeminiPoolHooks,
} from './geminiKeyPool.js';
import {
  cookiesToStorageState,
  isPlaywrightStorageStateValid,
  publishToFlipboardPlaywright,
  publishToSubstackPlaywright,
  storageStateToCookies,
} from './playwrightPublisher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env['PORT']) || 3000;
const DEFAULT_START_DATE = (() => {
  const raw = String(process.env['DEFAULT_START_DATE'] || '2026-12-23T00:00:00.000Z').trim();
  return !Number.isNaN(Date.parse(raw)) ? new Date(raw).toISOString() : '2026-12-23T00:00:00.000Z';
})();
const DEFAULT_FALLBACK_HASHTAGS = ['#News', '#Updates', '#Trending'];
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const FLIP_COOLDOWN_MS = 20 * 60 * 1000;
const SUBSTACK_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const MEDIUM_ACCOUNT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MEDIUM_BLOG_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const BLUESKY_COOLDOWN_MS = 150 * 60 * 1000; // 2.5 hours natural spacing (2-3 hrs apart)
const BLUESKY_MAX_IMAGE_BYTES = 950 * 1024;
const QUEUE_POLL_MS = 30 * 1000;
const RETRY_DELAY_MS = 10 * 60 * 1000;
const MAX_ACTIVITY_ITEMS = 100;

const FLIPBOARD_ACCOUNTS_FILE = path.join(__dirname, 'flipboard_accounts.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const SUBSTACK_ACCOUNTS_FILE = path.join(__dirname, 'substack_accounts.json');
const SUBSTACK_BLOGS_FILE = path.join(__dirname, 'substack_blogs.json');
const SUBSTACK_QUEUE_FILE = path.join(__dirname, 'substack_queue.json');
const MEDIUM_ACCOUNTS_FILE = path.join(__dirname, 'medium_accounts.json');
const MEDIUM_BLOGS_FILE = path.join(__dirname, 'medium_blogs.json');
const BLUESKY_ACCOUNTS_FILE = path.join(__dirname, 'bluesky_accounts.json');
const BLUESKY_BLOGS_FILE = path.join(__dirname, 'bluesky_blogs.json');
const POSTED_FILE = path.join(__dirname, 'posted.json');
const ACTIVITY_FILE = path.join(__dirname, 'activity.json');
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const QUEUE_FILE = path.join(__dirname, 'queue.json');
const SESSIONS_DIR = path.resolve(__dirname, 'sessions');
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const DIST_DIR = path.resolve(__dirname, 'dist');
const LAST_FLIP_PATH = path.join(PUBLIC_DIR, 'last-flip.png');

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_SESSION_FILE_RE = /^[a-zA-Z0-9_-]{1,80}\.json$/;

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const UI_CHROME_LABELS = new Set([
  'flip',
  'add',
  'next',
  'cancel',
  'close',
  'done',
  'save',
  'create',
  'create magazine',
  'create a magazine',
  'create new magazine',
  'new magazine',
  'sign in',
  'log in',
  'sign up',
  'continue',
  'back',
  'skip',
  'magazines',
  'your magazines',
  'select a magazine',
  'choose a magazine',
  'flipboard',
  'following',
  'followers',
  'likes',
  'activity',
  'settings',
  'edit profile',
  'share profile',
  'for you',
  'home',
  'explore',
  'search',
  'profile',
  'notifications',
]);

let isCycleRunning = false;
let isFlipProcessing = false;
let isSubstackProcessing = false;
let isKeepAliveRunning = false;
let lastKeepAliveAt = null;
let serverInstance = null;
let lastFlipUpdatedAt = null;

// ---------------------------------------------------------------------------
// 100% Stateless In-Memory Store Backed Exclusively by Supabase
// ZERO local disk writes (no JSON files, no sessions/ folder, no screenshots).
// ---------------------------------------------------------------------------
const MEMORY_STORE = new Map();
const SESSION_STORE = new Map(); // sessionFile -> session JSON object (memory + Supabase storage_state)
const ACCOUNT_STATUS_STORE = new Map(); // accountId -> { status, lastError, storageState }

const RUNNER_STATE_KEYS = {
  [FLIPBOARD_ACCOUNTS_FILE]: 'flipboard_accounts',
  [CONFIG_FILE]: 'flipboard_blogs',
  [SUBSTACK_ACCOUNTS_FILE]: 'substack_accounts',
  [SUBSTACK_BLOGS_FILE]: 'substack_blogs',
  [MEDIUM_ACCOUNTS_FILE]: 'medium_accounts',
  [MEDIUM_BLOGS_FILE]: 'medium_blogs',
  [BLUESKY_ACCOUNTS_FILE]: 'bluesky_accounts',
  [BLUESKY_BLOGS_FILE]: 'bluesky_blogs',
  [POSTED_FILE]: 'posted',
  [SETTINGS_FILE]: 'settings',
};

function defaultSettingsObject() {
  return {
    startDate: DEFAULT_START_DATE,
    lastFlipCompletedAt: 0,
    lastSubstackPostedAt: 0,
    lastBlueskyPostedAt: 0,
    geminiFlipboardHashtags: true,
    geminiSubstackSummaries: true,
    geminiMediumArticles: true,
    geminiBlueskyCaptions: true,
  };
}

function ensureStorage() {
  // Pure in-memory initialization — zero local filesystem writes or folders created.
  if (!MEMORY_STORE.has(FLIPBOARD_ACCOUNTS_FILE)) MEMORY_STORE.set(FLIPBOARD_ACCOUNTS_FILE, []);
  if (!MEMORY_STORE.has(CONFIG_FILE)) MEMORY_STORE.set(CONFIG_FILE, []);
  if (!MEMORY_STORE.has(SUBSTACK_ACCOUNTS_FILE)) MEMORY_STORE.set(SUBSTACK_ACCOUNTS_FILE, []);
  if (!MEMORY_STORE.has(SUBSTACK_BLOGS_FILE)) MEMORY_STORE.set(SUBSTACK_BLOGS_FILE, []);
  if (!MEMORY_STORE.has(SUBSTACK_QUEUE_FILE)) MEMORY_STORE.set(SUBSTACK_QUEUE_FILE, []);
  if (!MEMORY_STORE.has(MEDIUM_ACCOUNTS_FILE)) MEMORY_STORE.set(MEDIUM_ACCOUNTS_FILE, []);
  if (!MEMORY_STORE.has(MEDIUM_BLOGS_FILE)) MEMORY_STORE.set(MEDIUM_BLOGS_FILE, []);
  if (!MEMORY_STORE.has(BLUESKY_ACCOUNTS_FILE)) MEMORY_STORE.set(BLUESKY_ACCOUNTS_FILE, []);
  if (!MEMORY_STORE.has(BLUESKY_BLOGS_FILE)) MEMORY_STORE.set(BLUESKY_BLOGS_FILE, []);
  if (!MEMORY_STORE.has(POSTED_FILE)) MEMORY_STORE.set(POSTED_FILE, {});
  if (!MEMORY_STORE.has(QUEUE_FILE)) MEMORY_STORE.set(QUEUE_FILE, []);
  if (!MEMORY_STORE.has(SETTINGS_FILE)) MEMORY_STORE.set(SETTINGS_FILE, defaultSettingsObject());
  if (!MEMORY_STORE.has(ACTIVITY_FILE)) {
    MEMORY_STORE.set(ACTIVITY_FILE, [
      {
        id: crypto.randomUUID(),
        type: 'waiting',
        platform: 'system',
        level: 'info',
        httpStatus: null,
        message: 'Waiting for next 10-minute check...',
        timestamp: new Date().toISOString(),
      },
    ]);
  }
}

function cloneValue(val) {
  if (val === undefined) return undefined;
  try {
    return structuredClone(val);
  } catch {
    return JSON.parse(JSON.stringify(val));
  }
}

function isSessionStoreKey(keyPath) {
  return typeof keyPath === 'string' && keyPath.startsWith('session://');
}

function sessionFileNameFromKey(keyPath) {
  return isSessionStoreKey(keyPath) ? keyPath.slice('session://'.length) : '';
}

function hasSessionInMemory(sessionKey) {
  if (!isSessionStoreKey(sessionKey)) return false;
  const data = SESSION_STORE.get(sessionFileNameFromKey(sessionKey));
  return Boolean(data && typeof data === 'object');
}

function deleteSessionInMemory(sessionKey) {
  if (!isSessionStoreKey(sessionKey)) return;
  SESSION_STORE.delete(sessionFileNameFromKey(sessionKey));
}

function readJson(filePath, fallback) {
  if (isSessionStoreKey(filePath)) {
    const fileName = sessionFileNameFromKey(filePath);
    const entry = SESSION_STORE.get(fileName);
    return entry !== undefined ? cloneValue(entry) : fallback;
  }
  const entry = MEMORY_STORE.get(filePath);
  if (entry === undefined) return fallback;
  if (Array.isArray(fallback) && !Array.isArray(entry)) return fallback;
  if (
    fallback !== null &&
    typeof fallback === 'object' &&
    !Array.isArray(fallback) &&
    (entry === null || typeof entry !== 'object' || Array.isArray(entry))
  ) {
    return fallback;
  }
  return cloneValue(entry);
}

function writeJsonAtomic(filePath, data) {
  // Zero local disk writes — store strictly in memory and sync asynchronously to Supabase.
  if (isSessionStoreKey(filePath)) {
    const fileName = sessionFileNameFromKey(filePath);
    SESSION_STORE.set(fileName, cloneValue(data));
    return;
  }
  const copy = cloneValue(data);
  MEMORY_STORE.set(filePath, copy);

  if (!isSupabaseConfigured()) return;
  const runnerKey = RUNNER_STATE_KEYS[filePath];
  if (runnerKey) {
    void setRunnerState(runnerKey, copy);
  } else if (filePath === QUEUE_FILE) {
    void replacePlatformPendingQueue('flipboard', Array.isArray(copy) ? copy : []);
  } else if (filePath === SUBSTACK_QUEUE_FILE) {
    void replacePlatformPendingQueue('substack', Array.isArray(copy) ? copy : []);
  }
}

function resolveSessionPath(fileName) {
  if (typeof fileName !== 'string' || !SAFE_SESSION_FILE_RE.test(fileName)) {
    throw new Error('INVALID_SESSION_PATH');
  }
  // Virtual in-memory key backed by Supabase connected_accounts.storage_state / auth_data
  return `session://${fileName}`;
}

function addActivity(type, message, options = {}) {
  const platform = String(options.platform || 'system').trim().toLowerCase();
  const level =
    options.level ||
    (type === 'notice' ? 'warning' : type === 'uploaded' ? 'info' : 'info');
  const httpStatus = Number.isFinite(Number(options.httpStatus)) && Number(options.httpStatus) > 0
    ? Number(options.httpStatus)
    : null;
  const meta = options.meta && typeof options.meta === 'object' ? options.meta : {};

  const list = readJson(ACTIVITY_FILE, []);
  const entry = {
    id: crypto.randomUUID(),
    type,
    platform,
    level,
    httpStatus,
    message: String(message || '').slice(0, 600),
    timestamp: new Date().toISOString(),
  };
  const updated = [entry, ...(Array.isArray(list) ? list : [])].slice(0, MAX_ACTIVITY_ITEMS);
  MEMORY_STORE.set(ACTIVITY_FILE, updated);

  if (isSupabaseConfigured()) {
    void insertActivityLog({ platform, level, httpStatus, message: entry.message, meta });
  }

  // Keep hosting stdout minimal so server log quotas stay clean
  if (level === 'error' || type === 'uploaded') {
    const statusTag = httpStatus ? ` [HTTP ${httpStatus}]` : '';
    console.log(`[${platform.toUpperCase()}]${statusTag} ${entry.message}`);
  }
  return entry;
}

function getPlatformStorageState(platform, account, sessionObj = null) {
  const tracked = account?.id ? ACCOUNT_STATUS_STORE.get(account.id) : null;
  if (tracked?.storageState && isPlaywrightStorageStateValid(tracked.storageState)) {
    return tracked.storageState;
  }
  if (isPlaywrightStorageStateValid(sessionObj?.storageState)) {
    return sessionObj.storageState;
  }
  const fallbackDomain =
    platform === 'flipboard'
      ? '.flipboard.com'
      : platform === 'substack'
        ? '.substack.com'
        : platform === 'medium'
          ? '.medium.com'
          : '';
  if (fallbackDomain && Array.isArray(sessionObj?.cookies) && sessionObj.cookies.length > 0) {
    return cookiesToStorageState(sessionObj.cookies, fallbackDomain);
  }
  return null;
}

async function markAccountNeedsReauth(platform, account, httpStatus = null, reason = 'Session expired or blocked') {
  if (!account || !account.id) return;
  const cleanReason = String(reason || 'Session expired').slice(0, 240);
  const prevTracked = ACCOUNT_STATUS_STORE.get(account.id) || {};
  ACCOUNT_STATUS_STORE.set(account.id, {
    ...prevTracked,
    status: 'needs_reauth',
    lastError: cleanReason,
  });

  const file = getPlatformAccountsFile(platform);
  if (file) {
    const list = readJson(file, []);
    const idx = list.findIndex((a) => a && a.id === account.id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], status: 'needs_reauth', lastError: cleanReason };
      writeJsonAtomic(file, list);
    }
  }

  const handle = getAccountSupabaseHandle(account);
  if (isSupabaseConfigured() && handle) {
    await patchConnectedAccountStatus({
      platform,
      handle,
      status: 'needs_reauth',
      lastError: cleanReason,
    }).catch(() => {});
  }

  addActivity(
    'notice',
    `${account.name || handle} marked needs_reauth: ${cleanReason}`,
    { platform, level: 'error', httpStatus: httpStatus || 401, meta: { accountId: account.id, status: 'needs_reauth' } }
  );
}

function isAccountNeedsReauth(account) {
  if (!account) return false;
  const tracked = ACCOUNT_STATUS_STORE.get(account.id);
  const status = String(tracked?.status || account.status || '').toLowerCase();
  return status === 'needs_reauth';
}

const NON_RETRYABLE_CODES = new Set([
  'INVALID_COOKIE_INPUT',
  'INVALID_COOKIE_JSON',
  'NO_FLIPBOARD_COOKIES',
  'SESSION_EXPIRED',
  'NO_SUBSTACK_COOKIES',
  'SUBSTACK_SESSION_EXPIRED',
  'SUBSTACK_BLOCKED',
  'NO_MEDIUM_COOKIES',
  'MEDIUM_MISSING_SID_UID',
  'MEDIUM_SESSION_EXPIRED',
  'MEDIUM_BLOCKED',
  'MEDIUM_RATE_LIMIT',
  'BLUESKY_EMPTY_CREDENTIALS',
  'BLUESKY_INVALID_JSON',
  'BLUESKY_INVALID_CREDENTIALS',
  'BLUESKY_AUTH_FAILED',
  'BLUESKY_SESSION_EXPIRED',
  'GEMINI_KEY_MISSING',
  'GEMINI_AUTH_ERROR',
  'NO_BLOG_IMAGE',
  'INVALID_URL',
  'BLOCKED_URL',
  'FEED_NOT_FOUND',
  'INVALID_MAGAZINE_URL',
  'INVALID_MAGAZINE_INPUT',
  'MAGAZINE_NOT_FOUND',
]);

function isTransientNetworkError(err) {
  const msg = String(err?.message || '').trim();
  if (NON_RETRYABLE_CODES.has(msg)) return false;
  if (
    msg === 'FLIPBOARD_UNREACHABLE' ||
    msg === 'SUBSTACK_UNREACHABLE' ||
    msg === 'MEDIUM_UNREACHABLE' ||
    msg === 'BLUESKY_UNREACHABLE' ||
    msg === 'BLOG_UNREACHABLE'
  ) {
    return true;
  }
  const lower = msg.toLowerCase();
  return (
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('eai_again') ||
    lower.includes('enotfound') ||
    lower.includes('socket hang up') ||
    lower.includes('timed out')
  );
}

async function withNetworkRetry(fn, { maxRetries = 3, baseDelayMs = 2000 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !isTransientNetworkError(err)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastErr;
}

function getPlatformAccountsFile(platform) {
  if (platform === 'flipboard') return FLIPBOARD_ACCOUNTS_FILE;
  if (platform === 'substack') return SUBSTACK_ACCOUNTS_FILE;
  if (platform === 'medium') return MEDIUM_ACCOUNTS_FILE;
  if (platform === 'bluesky') return BLUESKY_ACCOUNTS_FILE;
  return null;
}

function getAccountSupabaseHandle(account) {
  return (
    cleanText(account?.handle || account?.username || '') ||
    cleanText(account?.id || '') ||
    cleanText(account?.name || '')
  );
}

async function syncAccountToSupabase(platform, account, sessionObj = null, extraStorageState = undefined) {
  if (!isSupabaseConfigured() || !account || !account.id) return;
  try {
    let session = sessionObj;
    if (!session && account.sessionFile) {
      try {
        const sessionPath = resolveSessionPath(account.sessionFile);
        session = readJson(sessionPath, null);
      } catch {
        session = null;
      }
    }
    const handle = getAccountSupabaseHandle(account);
    const authData = { account, session };
    if (platform === 'bluesky' && session && typeof session === 'object') {
      authData.handle = session.handle || session.identifier || account.handle || '';
      if (session.password || session.app_password) {
        authData.app_password = session.password || session.app_password;
      }
    }

    const storageState =
      extraStorageState !== undefined
        ? extraStorageState
        : getPlatformStorageState(platform, account, session);

    const status = String(account.status || 'connected').toLowerCase() === 'needs_reauth'
      ? 'needs_reauth'
      : 'connected';

    ACCOUNT_STATUS_STORE.set(account.id, {
      status,
      lastError: account.lastError || null,
      storageState: storageState || null,
    });

    await upsertConnectedAccount({
      platform,
      handle,
      authData,
      storageState: storageState || null,
      status,
      lastError: account.lastError || null,
      lastCheckedAt: new Date().toISOString(),
    });
  } catch {
    // Non-fatal
  }
}

async function removeAccountFromSupabase(platform, account) {
  if (!isSupabaseConfigured() || !account) return;
  try {
    ACCOUNT_STATUS_STORE.delete(account.id);
    const handle = getAccountSupabaseHandle(account);
    if (!handle) return;
    await deleteConnectedAccount({ platform, handle });
  } catch {
    // Non-fatal
  }
}

async function syncAllLocalAccountsToSupabase() {
  if (!isSupabaseConfigured()) return;
  const platforms = ['flipboard', 'substack', 'medium', 'bluesky'];
  for (const platform of platforms) {
    const file = getPlatformAccountsFile(platform);
    const accounts = file ? readJson(file, []) : [];
    for (const acc of Array.isArray(accounts) ? accounts : []) {
      await syncAccountToSupabase(platform, acc);
    }
  }
}

async function hydrateAccountsFromSupabase() {
  if (!isSupabaseConfigured()) return;

  // 1. Load runner_state (settings, blogs, posted history, Gemini key cooldowns)
  const stateRes = await getAllRunnerState();
  if (stateRes.ok && stateRes.map && typeof stateRes.map === 'object') {
    for (const [filePath, runnerKey] of Object.entries(RUNNER_STATE_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(stateRes.map, runnerKey)) {
        MEMORY_STORE.set(filePath, stateRes.map[runnerKey]);
      }
    }
    if (stateRes.map.gemini_key_cooldowns) {
      loadGeminiCooldowns(stateRes.map.gemini_key_cooldowns);
    }
  }

  // Ensure default December 23, 2026 startDate cutoff is always present
  const currentSettings = readSettings();
  if (!currentSettings.startDate) {
    MEMORY_STORE.set(SETTINGS_FILE, { ...currentSettings, startDate: DEFAULT_START_DATE });
  }

  // 2. Load connected_accounts (credentials + Playwright storage_state JSONB + status)
  const result = await listConnectedAccounts();
  let restoredCount = 0;
  if (result.ok && Array.isArray(result.rows)) {
    for (const row of result.rows) {
      const platform = String(row?.platform || '').trim().toLowerCase();
      const accountsFile = getPlatformAccountsFile(platform);
      const authData = isPlainObject(row?.auth_data) ? row.auth_data : {};
      if (!accountsFile) continue;

      const rowStorageState = isPlaywrightStorageStateValid(row?.storage_state)
        ? row.storage_state
        : null;
      const storedAcc = isPlainObject(authData.account)
        ? { ...authData.account }
        : rowStorageState
          ? {
              id: `${platform}_${crypto.createHash('sha1').update(String(row.handle || platform)).digest('hex').slice(0, 10)}`,
              name: String(row.handle || platform),
              handle: String(row.handle || ''),
              sessionFile: `${platform}_${String(row.handle || 'main').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`,
              createdAt: row.updated_at || new Date().toISOString(),
            }
          : null;
      if (!storedAcc || !storedAcc.id || !SAFE_ID_RE.test(String(storedAcc.id))) continue;

      if (row.status) {
        storedAcc.status = String(row.status).toLowerCase() === 'needs_reauth' ? 'needs_reauth' : (storedAcc.status || 'Connected');
      }
      if (row.last_error) storedAcc.lastError = String(row.last_error);

      let hydratedSession = isPlainObject(authData.session) ? { ...authData.session } : {};
      if (rowStorageState) {
        hydratedSession.storageState = rowStorageState;
        if (!Array.isArray(hydratedSession.cookies) || hydratedSession.cookies.length === 0) {
          hydratedSession.cookies = storageStateToCookies(rowStorageState);
        }
      }
      if (platform === 'bluesky') {
        const appPass =
          typeof authData.app_password === 'string' && authData.app_password.trim()
            ? authData.app_password.trim()
            : typeof hydratedSession.password === 'string'
              ? hydratedSession.password.trim()
              : '';
        if (appPass) {
          hydratedSession.password = appPass;
          if (!hydratedSession.identifier) {
            hydratedSession.identifier = authData.handle || storedAcc.handle || row.handle || '';
          }
        }
      }

      if (storedAcc.sessionFile && SAFE_SESSION_FILE_RE.test(storedAcc.sessionFile)) {
        SESSION_STORE.set(storedAcc.sessionFile, hydratedSession);
      }

      ACCOUNT_STATUS_STORE.set(storedAcc.id, {
        status: String(row.status || 'connected').toLowerCase(),
        lastError: row.last_error || null,
        storageState: rowStorageState,
      });

      const list = readJson(accountsFile, []);
      const idx = list.findIndex((a) => a && a.id === storedAcc.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...storedAcc };
      else list.push(storedAcc);
      MEMORY_STORE.set(accountsFile, list);
      restoredCount += 1;
    }
  }

  // 3. Load publish_queue (pending Flipboard & Substack items)
  const queueRes = await listPublishQueue({ status: 'pending' });
  if (queueRes.ok && Array.isArray(queueRes.rows)) {
    const flipQ = [];
    const subQ = [];
    for (const row of queueRes.rows) {
      const payload = isPlainObject(row?.payload) ? row.payload : null;
      if (!payload) continue;
      if (row.platform === 'flipboard') flipQ.push(payload);
      else if (row.platform === 'substack') subQ.push(payload);
    }
    if (flipQ.length > 0) MEMORY_STORE.set(QUEUE_FILE, flipQ);
    if (subQ.length > 0) MEMORY_STORE.set(SUBSTACK_QUEUE_FILE, subQ);
  }

  // 4. Load latest activity_logs
  const logsRes = await listActivityLogs(MAX_ACTIVITY_ITEMS);
  if (logsRes.ok && Array.isArray(logsRes.rows) && logsRes.rows.length > 0) {
    MEMORY_STORE.set(
      ACTIVITY_FILE,
      logsRes.rows.map((r) => ({
        id: String(r.id),
        type: r.level === 'error' || r.level === 'warning' ? 'notice' : 'uploaded',
        platform: r.platform || 'system',
        level: r.level || 'info',
        httpStatus: r.http_status || null,
        message: r.message || '',
        timestamp: r.created_at || new Date().toISOString(),
      }))
    );
  }

  // 5. Prune old logs on boot (keep latest 500)
  void pruneOldActivityLogs(500);

  if (restoredCount > 0) {
    addActivity('connected', `Loaded ${restoredCount} saved account(s) from Supabase.`, {
      platform: 'system',
      level: 'info',
    });
  }
}

async function runKeepAlivePing() {
  if (isKeepAliveRunning) return;
  isKeepAliveRunning = true;
  let refreshedCount = 0;
  let failedCount = 0;

  try {
    // 1. Flipboard 6-hour keep-alive ping
    const flipAccounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
    for (const acc of Array.isArray(flipAccounts) ? flipAccounts : []) {
      try {
        const sessionPath = resolveSessionPath(acc.sessionFile);
        const session = readJson(sessionPath, null);
        if (!session || !Array.isArray(session.cookies) || session.cookies.length === 0) continue;
        const info = await withNetworkRetry(
          () => fetchFlipboardUserInfo(session.cookies, session.csrfToken || ''),
          { maxRetries: 3, baseDelayMs: 2000 }
        );
        if (info?.cookies) {
          const updatedSession = {
            ...session,
            cookies: info.cookies,
            csrfToken: info.csrfToken || session.csrfToken || '',
            username: info.username || session.username || '',
            lastKeepAliveAt: new Date().toISOString(),
          };
          writeJsonAtomic(sessionPath, updatedSession);
          await syncAccountToSupabase('flipboard', acc, updatedSession);
          refreshedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
    }

    // 2. Medium 6-hour keep-alive ping
    const mediumAccounts = readJson(MEDIUM_ACCOUNTS_FILE, []);
    for (const acc of Array.isArray(mediumAccounts) ? mediumAccounts : []) {
      try {
        const sessionPath = resolveSessionPath(acc.sessionFile);
        const session = readJson(sessionPath, null);
        if (!session || !Array.isArray(session.cookies) || session.cookies.length === 0) continue;
        const verified = await withNetworkRetry(() => verifyMediumCookies(session.cookies), {
          maxRetries: 3,
          baseDelayMs: 2000,
        });
        const updatedSession = {
          ...session,
          cookies: verified.cookies,
          xsrf: verified.xsrf || session.xsrf || '',
          authorId: verified.authorId || session.authorId || '',
          username: verified.username || session.username || '',
          name: verified.name || session.name || '',
          lastKeepAliveAt: new Date().toISOString(),
        };
        writeJsonAtomic(sessionPath, updatedSession);
        await syncAccountToSupabase('medium', acc, updatedSession);
        refreshedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    // 3. Substack 6-hour keep-alive ping
    const substackAccounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
    for (const acc of Array.isArray(substackAccounts) ? substackAccounts : []) {
      try {
        const sessionPath = resolveSessionPath(acc.sessionFile);
        const session = readJson(sessionPath, null);
        if (!session || !Array.isArray(session.cookies) || session.cookies.length === 0) continue;
        const verified = await withNetworkRetry(() => verifySubstackCookies(session.cookies), {
          maxRetries: 3,
          baseDelayMs: 2000,
        });
        const updatedSession = {
          ...session,
          cookies: verified.cookies,
          handle: verified.handle || session.handle || '',
          lastKeepAliveAt: new Date().toISOString(),
        };
        writeJsonAtomic(sessionPath, updatedSession);
        await syncAccountToSupabase('substack', acc, updatedSession);
        refreshedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    lastKeepAliveAt = new Date().toISOString();
    if (refreshedCount > 0 || failedCount > 0) {
      console.log(
        `[${lastKeepAliveAt}] [KEEP-ALIVE] Refreshed ${refreshedCount} session(s), ${failedCount} need attention.`
      );
    }
  } finally {
    isKeepAliveRunning = false;
  }
}

function addActivityOnce(type, message, options = {}) {
  const list = readJson(ACTIVITY_FILE, []);
  const latest = list[0];
  if (latest && latest.type === type && latest.message === message) {
    return latest;
  }
  return addActivity(type, message, options);
}

function readSettings() {
  const raw = readJson(SETTINGS_FILE, null);
  const startDate =
    raw && typeof raw.startDate === 'string' && !Number.isNaN(Date.parse(raw.startDate))
      ? new Date(raw.startDate).toISOString()
      : DEFAULT_START_DATE;
  const lastFlipCompletedAt =
    raw && Number.isFinite(Number(raw.lastFlipCompletedAt)) && Number(raw.lastFlipCompletedAt) > 0
      ? Number(raw.lastFlipCompletedAt)
      : 0;
  const lastSubstackPostedAt =
    raw && Number.isFinite(Number(raw.lastSubstackPostedAt)) && Number(raw.lastSubstackPostedAt) > 0
      ? Number(raw.lastSubstackPostedAt)
      : 0;
  const lastBlueskyPostedAt =
    raw && Number.isFinite(Number(raw.lastBlueskyPostedAt)) && Number(raw.lastBlueskyPostedAt) > 0
      ? Number(raw.lastBlueskyPostedAt)
      : 0;
  return {
    startDate: normalizeStartDateValue(startDate) || DEFAULT_START_DATE,
    lastFlipCompletedAt,
    lastSubstackPostedAt,
    lastBlueskyPostedAt,
    geminiFlipboardHashtags: raw?.geminiFlipboardHashtags !== false,
    geminiSubstackSummaries: raw?.geminiSubstackSummaries !== false,
    geminiMediumArticles: raw?.geminiMediumArticles !== false,
    geminiBlueskyCaptions: raw?.geminiBlueskyCaptions !== false,
  };
}

function extractDateKeyFromRaw(rawDate) {
  if (!rawDate || typeof rawDate !== 'string') return null;
  const trimmed = rawDate.trim();
  if (!trimmed) return null;

  // 1. ISO-style YYYY-MM-DD (handles plain dates, datetime-local, and ISO timestamps with offsets)
  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    const checkMs = Date.parse(`${y}-${m}-${d}T00:00:00.000Z`);
    if (!Number.isNaN(checkMs)) {
      const checkDate = new Date(checkMs);
      if (
        checkDate.getUTCFullYear() === Number(y) &&
        checkDate.getUTCMonth() + 1 === Number(m) &&
        checkDate.getUTCDate() === Number(d)
      ) {
        return `${y}-${m}-${d}`;
      }
    }
    return null;
  }

  // 2. RFC 2822 RSS pubDate (e.g., "Sat, 19 Dec 2026 06:15:00 +0000" or "19 Dec 2026 06:15:00 -0800")
  const rfcMatch = trimmed.match(
    /(?:^|[,\s])(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i
  );
  if (rfcMatch) {
    const monthNames = {
      jan: '01',
      feb: '02',
      mar: '03',
      apr: '04',
      may: '05',
      jun: '06',
      jul: '07',
      aug: '08',
      sep: '09',
      oct: '10',
      nov: '11',
      dec: '12',
    };
    const day = String(Number(rfcMatch[1])).padStart(2, '0');
    const month = monthNames[rfcMatch[2].slice(0, 3).toLowerCase()];
    const year = rfcMatch[3];
    if (month) {
      const checkMs = Date.parse(`${year}-${month}-${day}T00:00:00.000Z`);
      if (!Number.isNaN(checkMs)) {
        return `${year}-${month}-${day}`;
      }
    }
  }

  // 3. Fallback: parse timestamp and use UTC calendar date
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeStartDateValue(rawDate) {
  const key = extractDateKeyFromRaw(rawDate);
  if (!key) return null;
  return `${key}T00:00:00.000Z`;
}

function getStartOfDayMs(rawDate) {
  const key = extractDateKeyFromRaw(rawDate);
  if (!key) return null;
  const ms = Date.parse(`${key}T00:00:00.000Z`);
  return Number.isNaN(ms) ? null : ms;
}

function getStartDateMs(settings) {
  if (!settings || !settings.startDate) return null;
  return getStartOfDayMs(settings.startDate);
}

function parseDateMs(rawDate) {
  if (!rawDate || typeof rawDate !== 'string') return null;
  const ms = Date.parse(rawDate.trim());
  return Number.isNaN(ms) ? null : ms;
}

function parsePostPublishedMs(publishedAt) {
  return parseDateMs(publishedAt);
}

// Strict pubDate filter: ONLY accept posts published on or after 00:00:00 of the selected Start Date
function isPostOnOrAfterStartDate(publishedAt, publishedMs, startDateRaw) {
  const startKey = extractDateKeyFromRaw(startDateRaw);
  if (!startKey) return true; // No start date filter configured

  const startMs = Date.parse(`${startKey}T00:00:00.000Z`);
  const postKey = extractDateKeyFromRaw(publishedAt);

  // Reject any post without a valid publish date when a Start Date is set
  if (!postKey && (publishedMs === null || !Number.isFinite(publishedMs))) {
    return false;
  }

  // Strictly compare the post's exact calendar publish date from RSS pubDate first
  // (ensures a post dated "18 Dec 2026 23:30 -0800" is still treated as Dec 18, never Dec 19,
  // and "19 Dec 2026 00:30 +0530" is treated as Dec 19, on or after 00:00:00)
  if (postKey) {
    return postKey >= startKey;
  }

  return publishedMs >= startMs;
}

function getTodayDateKey(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDateKeyFromMs(ms) {
  if (!ms || !Number.isFinite(ms)) return '';
  return getTodayDateKey(new Date(ms));
}

function formatHumanDate(rawDate) {
  const key = extractDateKeyFromRaw(rawDate);
  if (!key) return '';
  const date = new Date(`${key}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function formatHumanDateTime(iso) {
  const key = extractDateKeyFromRaw(iso);
  if (key && iso && String(iso).endsWith('T00:00:00.000Z')) {
    return `${formatHumanDate(iso)} (00:00)`;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function isFlipboardPostedKey(key) {
  return (
    typeof key === 'string' &&
    !key.startsWith('substack::') &&
    !key.startsWith('medium::') &&
    !key.startsWith('mediumUrl::') &&
    !key.startsWith('bluesky::')
  );
}

function getLatestFlipTimestampFromPosted(posted) {
  let latest = 0;
  for (const [key, record] of Object.entries(posted || {})) {
    if (!isFlipboardPostedKey(key) || !record || typeof record !== 'object') continue;
    const ts = Number(record.lastFlippedAt || 0);
    if (ts > latest) latest = ts;
  }
  return latest;
}

function getLatestSubstackTimestampFromPosted(posted) {
  let latest = 0;
  for (const [key, record] of Object.entries(posted || {})) {
    if (!key.startsWith('substack::') || !record || typeof record !== 'object') continue;
    const ts = Number(record.publishedAt || record.lastPostedAt || 0);
    if (ts > latest) latest = ts;
  }
  return latest;
}

function getEffectiveLastFlipMs(settings, posted) {
  return Math.max(
    Number(settings?.lastFlipCompletedAt || 0),
    getLatestFlipTimestampFromPosted(posted)
  );
}

function getEffectiveLastSubstackMs(settings, posted) {
  return Math.max(
    Number(settings?.lastSubstackPostedAt || 0),
    getLatestSubstackTimestampFromPosted(posted)
  );
}

function pruneQueue(queue, { blogs, accountsById, posted, startDateMs, startDate = null }) {
  const enabledBlogsById = new Map(
    (Array.isArray(blogs) ? blogs : []).filter((b) => b && b.enabled).map((b) => [b.id, b])
  );
  const seen = new Set();
  const kept = [];
  const effectiveStartRaw =
    startDate || (startDateMs !== null ? new Date(startDateMs).toISOString() : null);

  for (const item of Array.isArray(queue) ? queue : []) {
    if (!item || typeof item !== 'object') continue;
    const blog = enabledBlogsById.get(item.blogId);
    if (!blog) continue;
    if (!accountsById.has(item.accountId)) continue;
    if (blog.accountId !== item.accountId || blog.magazineName !== item.magazineName) continue;

    const recordKey = item.recordKey || `${item.blogId}::${item.postUrl}`;
    const nextCount = Number(item.nextCount || 1);
    const dedupeKey = `${recordKey}::${nextCount}`;
    if (seen.has(dedupeKey)) continue;

    const existingPosted = posted?.[recordKey];
    if (existingPosted && Number(existingPosted.flipCount || 0) >= nextCount) continue;

    const publishedMs =
      typeof item.publishedMs === 'number' && Number.isFinite(item.publishedMs)
        ? item.publishedMs
        : parsePostPublishedMs(item.publishedAt);
    if (!isPostOnOrAfterStartDate(item.publishedAt, publishedMs, effectiveStartRaw)) {
      continue;
    }

    seen.add(dedupeKey);
    kept.push({
      ...item,
      recordKey,
      nextCount,
      publishedMs,
    });
  }

  return kept;
}

function computeNextFlipMs(settings, posted, queue) {
  if (!Array.isArray(queue) || queue.length === 0) return null;
  const now = Date.now();
  const startDateMs = getStartDateMs(settings);
  const lastFlipMs = getEffectiveLastFlipMs(settings, posted);
  const cooldownTarget = lastFlipMs > 0 ? lastFlipMs + FLIP_COOLDOWN_MS : 0;

  let earliestRetry = Infinity;
  for (const item of queue) {
    const retryAt = Number(item.retryAfter || 0);
    if (retryAt < earliestRetry) earliestRetry = retryAt;
  }
  const retryTarget = Number.isFinite(earliestRetry) && earliestRetry > now ? earliestRetry : 0;

  const target = Math.max(
    cooldownTarget,
    startDateMs !== null && startDateMs > now ? startDateMs : 0,
    retryTarget
  );
  return target > now ? target : now;
}

function getNextTenMinuteCheckIso() {
  const now = new Date();
  const next = new Date(now.getTime());
  const remainder = 10 - (next.getMinutes() % 10);
  next.setMinutes(next.getMinutes() + remainder, 0, 0);
  return next.toISOString();
}

function getLatestFlippedPost() {
  const posted = readJson(POSTED_FILE, {});
  let latest = null;
  for (const [key, record] of Object.entries(posted)) {
    if (!isFlipboardPostedKey(key) || !record || typeof record !== 'object') continue;
    const ts = Number(record.lastFlippedAt || 0);
    if (!latest || ts > latest.lastFlippedAt) {
      latest = {
        platform: 'Flipboard',
        postTitle: record.postTitle || 'Untitled Post',
        postUrl: record.postUrl || '',
        magazineName: record.magazineName || '',
        accountName: record.accountName || '',
        flipCount: record.flipCount || 1,
        maxFlips: record.maxFlips || 1,
        lastFlippedAt: ts,
      };
    }
  }
  return latest;
}

function getLatestPublishedAcrossPlatforms() {
  const posted = readJson(POSTED_FILE, {});
  let latest = null;
  for (const [key, record] of Object.entries(posted)) {
    if (!record || typeof record !== 'object' || key.startsWith('mediumUrl::')) continue;
    const ts = Number(record.lastFlippedAt || record.publishedAt || record.lastPostedAt || 0);
    if (!ts) continue;
    if (!latest || ts > latest.lastFlippedAt) {
      const platform = key.startsWith('substack::')
        ? 'Substack Notes'
        : key.startsWith('medium::')
          ? 'Medium'
          : key.startsWith('bluesky::')
            ? 'Bluesky'
            : 'Flipboard';
      latest = {
        platform,
        postTitle: record.postTitle || 'Untitled Post',
        postUrl: record.publishedUrl || record.postUrl || '',
        magazineName: record.magazineName || record.blogName || '',
        accountName: record.accountName || '',
        flipCount: record.flipCount || 1,
        maxFlips: record.maxFlips || 1,
        lastFlippedAt: ts,
      };
    }
  }
  return latest;
}

function isPrivateIpAddress(address) {
  if (!address) return true;
  let ip = address.trim().toLowerCase();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (ip === '::1' || ip === '::') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true;
    }
    return false;
  }
  return true;
}

async function validatePublicBlogUrl(rawInput) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error('INVALID_URL');
  }
  let candidate = rawInput.trim();
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('INVALID_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('INVALID_URL');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('BLOCKED_URL');
  }
  if (net.isIP(host) && isPrivateIpAddress(host)) {
    throw new Error('BLOCKED_URL');
  }

  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw new Error('BLOG_UNREACHABLE');
  }
  if (!records || records.length === 0) {
    throw new Error('BLOG_UNREACHABLE');
  }
  for (const record of records) {
    if (isPrivateIpAddress(record.address)) {
      throw new Error('BLOCKED_URL');
    }
  }

  return `${parsed.protocol}//${parsed.host}`;
}

async function safeFetchText(initialUrl, maxRedirects = 4) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await validatePublicBlogUrl(currentUrl);
    const response = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      headers: {
        'User-Agent': 'FlipBridge/1.0 (Blogger RSS Reader)',
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9',
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('BLOG_UNREACHABLE');
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!response.ok) {
      throw new Error('FEED_NOT_FOUND');
    }

    return await response.text();
  }
  throw new Error('BLOG_UNREACHABLE');
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (typeof value['#text'] === 'string') return value['#text'].replace(/\s+/g, ' ').trim();
    return '';
  }
  return String(value).replace(/\s+/g, ' ').trim();
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeBlogOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function extractAtomLink(links) {
  if (!links) return '';
  const list = Array.isArray(links) ? links : [links];
  const alternate = list.find(
    (item) => item && typeof item === 'object' && item['@_rel'] === 'alternate' && item['@_href']
  );
  if (alternate) return String(alternate['@_href']);
  const firstWithHref = list.find((item) => item && typeof item === 'object' && item['@_href']);
  return firstWithHref ? String(firstWithHref['@_href']) : '';
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: true,
  trimValues: true,
});

function extractPlainExcerpt(rawHtmlOrObj, maxLen = 2500) {
  const raw = cleanText(rawHtmlOrObj);
  if (!raw) return '';
  const stripped = decodeHtmlEntities(raw.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' '));
  return stripped.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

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

function extractImageFromFeedNode(node, htmlBody = '') {
  const tryMediaUrl = (media) => {
    if (!media) return '';
    const list = Array.isArray(media) ? media : [media];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const url = typeof entry['@_url'] === 'string' ? entry['@_url'] : '';
      const type = String(entry['@_type'] || '').toLowerCase();
      if (url && (!type || type.startsWith('image/'))) {
        const upgraded = upgradeBloggerImageUrl(url);
        if (upgraded) return upgraded;
      }
    }
    return '';
  };

  const fromMedia =
    tryMediaUrl(node?.['media:content']) ||
    tryMediaUrl(node?.['media:thumbnail']) ||
    tryMediaUrl(node?.enclosure);
  if (fromMedia) return fromMedia;

  if (node?.link) {
    const links = Array.isArray(node.link) ? node.link : [node.link];
    const enc = links.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        String(item['@_rel'] || '').toLowerCase() === 'enclosure' &&
        String(item['@_type'] || '').toLowerCase().startsWith('image/') &&
        item['@_href']
    );
    if (enc) {
      const upgraded = upgradeBloggerImageUrl(String(enc['@_href']));
      if (upgraded) return upgraded;
    }
  }

  const htmlStr = typeof htmlBody === 'string' ? htmlBody : cleanText(htmlBody);
  const imgMatch = htmlStr.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i);
  if (imgMatch && imgMatch[1]) {
    const upgraded = upgradeBloggerImageUrl(imgMatch[1]);
    if (upgraded) return upgraded;
  }

  return '';
}

async function fetchBloggerPosts(blogUrl) {
  const baseUrl = await validatePublicBlogUrl(blogUrl);
  const feedCandidates = [
    `${baseUrl}/feeds/posts/default?alt=rss&max-results=25`,
    `${baseUrl}/feeds/posts/default?max-results=25`,
  ];

  let parsed = null;
  let lastError = null;

  for (const feedUrl of feedCandidates) {
    try {
      const xml = await safeFetchText(feedUrl);
      const doc = xmlParser.parse(xml);
      if (doc?.rss?.channel || doc?.feed) {
        parsed = doc;
        break;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (!parsed) {
    throw lastError || new Error('FEED_NOT_FOUND');
  }

  const hostFallback = new URL(baseUrl).hostname.replace(/^www\./, '');
  let blogName = hostFallback;
  const posts = [];
  const seenUrls = new Set();

  if (parsed.rss?.channel) {
    const channel = parsed.rss.channel;
    blogName = cleanText(decodeHtmlEntities(cleanText(channel.title))) || hostFallback;
    const rawItems = channel.item ? (Array.isArray(channel.item) ? channel.item : [channel.item]) : [];
    for (const item of rawItems) {
      const url = cleanText(item.link);
      const title = cleanText(decodeHtmlEntities(cleanText(item.title))) || 'Untitled Post';
      const publishedAt = cleanText(item.pubDate || item['dc:date']);
      const rawBody = item['content:encoded'] || item.description || '';
      const excerpt = extractPlainExcerpt(rawBody);
      const imageUrl = extractImageFromFeedNode(item, typeof rawBody === 'string' ? rawBody : '');
      if (url && isSafeHttpUrl(url) && !seenUrls.has(url)) {
        seenUrls.add(url);
        posts.push({ url, title, publishedAt, excerpt, imageUrl });
      }
    }
  } else if (parsed.feed) {
    const feed = parsed.feed;
    blogName = cleanText(decodeHtmlEntities(cleanText(feed.title))) || hostFallback;
    const rawEntries = feed.entry ? (Array.isArray(feed.entry) ? feed.entry : [feed.entry]) : [];
    for (const entry of rawEntries) {
      const url = extractAtomLink(entry.link);
      const title = cleanText(decodeHtmlEntities(cleanText(entry.title))) || 'Untitled Post';
      const publishedAt = cleanText(entry.published || entry.updated);
      const rawBody = entry.content || entry.summary || '';
      const bodyStr = typeof rawBody === 'object' ? String(rawBody['#text'] || '') : String(rawBody || '');
      const excerpt = extractPlainExcerpt(rawBody);
      const imageUrl = extractImageFromFeedNode(entry, bodyStr);
      if (url && isSafeHttpUrl(url) && !seenUrls.has(url)) {
        seenUrls.add(url);
        posts.push({ url, title, publishedAt, excerpt, imageUrl });
      }
    }
  }

  return { baseUrl, blogName, posts };
}

// ---------------------------------------------------------------------------
// Gemini AI Multi-Key Rotation Pool (@google/genai Interactions API)
// ---------------------------------------------------------------------------

setGeminiPoolHooks({
  onCooldownChange: async (cooldowns) => {
    if (isSupabaseConfigured()) {
      await setRunnerState('gemini_key_cooldowns', cooldowns);
    }
  },
  onLog: ({ platform, level, httpStatus, message }) => {
    addActivity('notice', message, { platform, level, httpStatus });
  },
});

async function callGeminiInteraction({ systemInstruction, prompt, responseFormat = undefined }) {
  const result = await callGeminiWithRotation({
    systemInstruction,
    prompt,
    responseFormat,
    model: GEMINI_MODEL,
  });
  return result.text;
}

function normalizeHashtags(rawText, minCount = 3, maxCount = 4) {
  const matches = String(rawText || '').match(/#[a-zA-Z0-9_]{2,30}/g) || [];
  const seen = new Set();
  const tags = [];
  for (const raw of matches) {
    const lower = raw.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tags.push(raw);
    }
    if (tags.length >= maxCount) break;
  }
  if (tags.length < minCount) {
    const fallbackWords = String(rawText || '')
      .split(/[\s,;|]+/)
      .map((w) => w.replace(/[^a-zA-Z0-9]/g, ''))
      .filter((w) => w.length >= 3 && w.length <= 24);
    for (const word of fallbackWords) {
      const tag = `#${word}`;
      if (!seen.has(tag.toLowerCase())) {
        seen.add(tag.toLowerCase());
        tags.push(tag);
      }
      if (tags.length >= maxCount) break;
    }
  }
  return tags;
}

async function generateFlipboardHashtags({ title, excerpt }) {
  try {
    const raw = await callGeminiInteraction({
      systemInstruction:
        'You are a social media strategist. Return ONLY 3 to 5 concise, relevant trending hashtags separated by single spaces. No intro text, no punctuation other than #.',
      prompt: `Post Title: ${title}\nPost Preview: ${excerpt || title}`,
    });
    const tags = normalizeHashtags(raw, 3, 5);
    if (tags.length > 0) return tags.join(' ');
  } catch (err) {
    addActivity('notice', `Gemini hashtags unavailable (${err?.message || 'error'}); using default hashtags.`, {
      platform: 'flipboard',
      level: 'warning',
      httpStatus: err?.httpStatus || null,
    });
  }
  // Never block a post when all Gemini keys fail or are on cooldown
  return DEFAULT_FALLBACK_HASHTAGS.join(' ');
}

const DEFAULT_SUBSTACK_HOOK =
  'Want to know what happened next? Read the full story in the first comment 👇';

function stripUrlsFromText(text) {
  return String(text || '')
    .replace(/https?:\/\/[^\s)>\]]+/gi, '')
    .replace(/\bwww\.[^\s)>\]]+/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function generateSubstackNoteContent({ title, excerpt, postUrl }) {
  const raw = await callGeminiInteraction({
    systemInstruction: [
      'You write viral, high-curiosity Substack Notes.',
      'Write 5 to 6 short, punchy lines (each line on its own line) that grab attention and build suspense without giving away the ending.',
      'End the body lines with a strong curiosity hook inviting readers to check the first comment, such as: "Want to know what happened next? Read the full story in the first comment 👇".',
      'After the hook line, add a blank line and 3 to 5 relevant trending hashtags separated by spaces.',
      'STRICT RULE: Do NOT include ANY URLs, website links, domain names, markdown bolding, quotes around the whole note, or intro commentary.',
    ].join(' '),
    prompt: `Blog Post Title: ${title}\nSummary Snippet: ${(excerpt || title).slice(0, 1200)}`,
  });

  const cleanedLines = raw
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((line) => stripUrlsFromText(line.replace(/^\s*[-*]\s+/, '').trim()))
    .filter((line) => line && !line.includes(postUrl));

  const bodyLines = [];
  const tagParts = [];
  for (const line of cleanedLines) {
    if (/^#[a-zA-Z0-9_]+(\s+#[a-zA-Z0-9_]+)*$/.test(line)) {
      tagParts.push(line);
    } else {
      bodyLines.push(line);
    }
  }

  // Strip any stray inline hashtags from the end of bodyLines if no separate tag line was found
  const hasCommentHook = bodyLines.some((line) => /first comment|comment below|reply below/i.test(line));
  if (!hasCommentHook) {
    bodyLines.push(DEFAULT_SUBSTACK_HOOK);
  }

  const trimmedBody = bodyLines.slice(0, 7).join('\n').trim();
  const hashtags = normalizeHashtags(tagParts.join(' ') || raw, 3, 5).join(' ');
  return {
    summaryText: trimmedBody || DEFAULT_SUBSTACK_HOOK,
    hashtags,
    postUrl,
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeMediumHtml(rawHtml) {
  const allowedTags = new Set(['h2', 'h3', 'p', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'br', 'b', 'i']);
  let safe = String(rawHtml || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  safe = safe.replace(/<\/?([a-zA-Z0-9]+)(?:\s[^>]*)?>/g, (full, tagName) => {
    const tag = String(tagName).toLowerCase();
    if (!allowedTags.has(tag)) return '';
    if (full.startsWith('</')) return `</${tag}>`;
    if (tag === 'br') return '<br />';
    return `<${tag}>`;
  });
  return safe.trim();
}

function normalizeMediumHashtags(rawTags) {
  const seen = new Set();
  const hashtags = [];
  const topicTags = [];

  for (const item of Array.isArray(rawTags) ? rawTags : []) {
    const cleaned = cleanText(String(item || '')).replace(/^#+/, '').trim();
    if (!cleaned || cleaned.length < 2) continue;

    // Topic tag for Medium (human-readable, max 25 chars)
    const topic = cleaned.slice(0, 25);
    const key = topic.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    topicTags.push(topic);

    // Hashtag for bottom of article (single token, alphanumeric)
    const hashToken = cleaned
      .split(/\s+/)
      .map((part) => part.replace(/[^a-zA-Z0-9]/g, ''))
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('');
    if (hashToken.length >= 2) {
      hashtags.push(`#${hashToken}`);
    }
    if (hashtags.length >= 5) break;
  }

  return { hashtags: hashtags.slice(0, 5), topicTags: topicTags.slice(0, 5) };
}

async function generateMediumArticleContent({ title, excerpt, postUrl, blogName = '' }) {
  const safeBlogName = cleanText(blogName || '') || 'the original blog';
  const jsonText = await callGeminiInteraction({
    systemInstruction: [
      'You are an experienced digital journalist writing crisp, engaging articles for Medium.',
      'Return valid JSON matching the schema.',
      'Write a sharp, 100% unique ~300-word article in a natural, human journalistic tone based on the source post context.',
      'Do NOT copy sentences verbatim. Do NOT mention AI or sound robotic.',
      'Structure the html field exactly as follows:',
      '1. Write 2 to 3 short, well-structured, engaging paragraphs (<p>). Keep total length tightly around 280 to 320 words.',
      '2. Optionally include at most 1 concise subheading (<h2>) if it improves readability.',
      'Use ONLY simple HTML tags (<h2>, <p>, <strong>, <em>).',
      'Do NOT include an <h1> tag, do NOT include scripts, do NOT include hashtags, and do NOT include the source URL inside html (we append the closing link and hashtags automatically).',
      'Provide a catchy, SEO-friendly headline (under 95 characters) in the headline field.',
      'Provide 4 to 5 relevant topic tags in the tags field (each max 25 characters, no # prefix).',
    ].join(' '),
    prompt: `Source Blog: ${safeBlogName}\nOriginal Title: ${title}\nPost Content / Summary:\n${(excerpt || title).slice(0, 2500)}`,
    responseFormat: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          headline: {
            type: 'string',
            description: 'Catchy, SEO-friendly Medium headline (max 95 characters).',
          },
          html: {
            type: 'string',
            description:
              'Unique ~300-word journalistic HTML article with 2-3 short, engaging <p> paragraphs.',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '4 to 5 concise relevant topic tags (max 25 chars each, no # prefix).',
          },
        },
        required: ['headline', 'html', 'tags'],
      },
    },
  });

  let parsed = null;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('GEMINI_FAILED');
  }

  const bodyHtml = sanitizeMediumHtml(parsed?.html || '');
  if (!bodyHtml) {
    throw new Error('GEMINI_FAILED');
  }

  const headline = cleanText(parsed?.headline || title).slice(0, 100) || cleanText(title).slice(0, 100);
  const { hashtags, topicTags } = normalizeMediumHashtags(parsed?.tags);
  const escapedUrl = escapeHtml(postUrl);
  const escapedBlogName = escapeHtml(safeBlogName);
  const closingLine = `<p>Read the full original report and updates on <strong>${escapedBlogName}</strong>: <a href="${escapedUrl}">${escapedUrl}</a></p>`;
  const hashtagLine = hashtags.length > 0 ? `\n<p>${escapeHtml(hashtags.join(' '))}</p>` : '';
  const finalHtml = `${bodyHtml}\n${closingLine}${hashtagLine}`;

  return { headline, html: finalHtml, tags: topicTags, hashtags };
}

async function generateBlueskyCaption({ title, excerpt, withLink = false }) {
  const raw = await callGeminiInteraction({
    systemInstruction: [
      'You write crisp, high-engagement Bluesky news captions.',
      'Write a short, engaging 2 to 3 line update about the story in a natural, conversational tone.',
      'On the final line, include exactly 2 relevant hashtags separated by a space.',
      withLink
        ? 'Invite readers to check the link card below if it feels natural.'
        : 'Keep it self-contained so readers engage directly (do NOT mention clicking a link).',
      'STRICT RULE: Total length MUST be under 240 characters. Do NOT include ANY URLs, website links, domain names, quotes around the post, or intro commentary.',
    ].join(' '),
    prompt: `Post Title: ${title}\nPost Preview: ${(excerpt || title).slice(0, 900)}`,
  });

  const cleanedLines = raw
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((line) => stripUrlsFromText(line.trim()))
    .filter(Boolean);

  const bodyLines = [];
  const tagLines = [];
  for (const line of cleanedLines) {
    if (/^#[a-zA-Z0-9_]+(\s+#[a-zA-Z0-9_]+)*$/.test(line)) {
      tagLines.push(line);
    } else {
      bodyLines.push(line);
    }
  }

  const tags = normalizeHashtags(tagLines.join(' ') || raw, 2, 2).slice(0, 2);
  const tagLine = tags.join(' ');
  const maxBodyLen = Math.max(80, 275 - (tagLine ? tagLine.length + 2 : 0));
  let body = stripUrlsFromText(bodyLines.join('\n')).replace(/#[a-zA-Z0-9_]+/g, '').trim();
  if (!body) body = cleanText(title);
  if (body.length > maxBodyLen) {
    body = `${body.slice(0, maxBodyLen - 1).trimEnd()}…`;
  }

  const text = tagLine ? `${body}\n\n${tagLine}` : body;
  return { text: text.slice(0, 295), tags };
}

// ---------------------------------------------------------------------------
// Bluesky AT Protocol Client (App Password / Session JSON, Zero Browser)
// ---------------------------------------------------------------------------

async function validateBlueskyPdsUrl(rawPds) {
  const fallback = 'https://bsky.social';
  if (!rawPds || typeof rawPds !== 'string' || !rawPds.trim()) return fallback;
  let candidate = rawPds.trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(candidate)) {
    throw new Error('BLUESKY_INVALID_CREDENTIALS');
  }
  const normalized = await validatePublicBlogUrl(candidate);
  if (!normalized.startsWith('https://')) {
    throw new Error('BLUESKY_INVALID_CREDENTIALS');
  }
  return normalized.replace(/\/+$/, '');
}

function parseBlueskyCredentialsInput(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) throw new Error('BLUESKY_EMPTY_CREDENTIALS');

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('BLUESKY_INVALID_JSON');
  }
  if (!isPlainObject(parsed)) {
    throw new Error('BLUESKY_INVALID_CREDENTIALS');
  }

  const identifier = cleanText(
    parsed.identifier || parsed.handle || parsed.username || parsed.email || ''
  ).replace(/^@/, '');
  const password =
    typeof parsed.password === 'string'
      ? parsed.password.trim()
      : typeof parsed.appPassword === 'string'
        ? parsed.appPassword.trim()
        : typeof parsed.app_password === 'string'
          ? parsed.app_password.trim()
          : '';
  const accessJwt = typeof parsed.accessJwt === 'string' ? parsed.accessJwt.trim() : '';
  const refreshJwt = typeof parsed.refreshJwt === 'string' ? parsed.refreshJwt.trim() : '';
  const did = typeof parsed.did === 'string' ? parsed.did.trim() : '';
  const pdsUrl =
    typeof parsed.service === 'string'
      ? parsed.service.trim()
      : typeof parsed.pdsUrl === 'string'
        ? parsed.pdsUrl.trim()
        : 'https://bsky.social';

  if ((!identifier || !password) && !accessJwt && !refreshJwt) {
    throw new Error('BLUESKY_INVALID_CREDENTIALS');
  }

  return { identifier, password, accessJwt, refreshJwt, did, pdsUrl };
}

async function verifyOrCreateBlueskySession(creds) {
  const pdsUrl = await validateBlueskyPdsUrl(creds.pdsUrl);

  // 1. Try existing accessJwt if provided
  if (creds.accessJwt) {
    try {
      const res = await fetch(`${pdsUrl}/xrpc/com.atproto.server.getSession`, {
        method: 'GET',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Bearer ${creds.accessJwt}`,
          Accept: 'application/json',
        },
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.did) {
          return {
            pdsUrl,
            did: String(data.did),
            handle: cleanText(data.handle || creds.identifier || ''),
            accessJwt: creds.accessJwt,
            refreshJwt: creds.refreshJwt || '',
            identifier: creds.identifier || cleanText(data.handle || ''),
            password: creds.password || '',
          };
        }
      }
    } catch {
      // Fallback to refreshJwt or password login
    }
  }

  // 2. Try refreshJwt if available
  if (creds.refreshJwt) {
    try {
      const res = await fetch(`${pdsUrl}/xrpc/com.atproto.server.refreshSession`, {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Bearer ${creds.refreshJwt}`,
          Accept: 'application/json',
        },
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.did && data?.accessJwt) {
          return {
            pdsUrl,
            did: String(data.did),
            handle: cleanText(data.handle || creds.identifier || ''),
            accessJwt: String(data.accessJwt),
            refreshJwt: String(data.refreshJwt || creds.refreshJwt),
            identifier: creds.identifier || cleanText(data.handle || ''),
            password: creds.password || '',
          };
        }
      }
    } catch {
      // Fallback to createSession
    }
  }

  // 3. Create fresh session with identifier + app password
  if (creds.identifier && creds.password) {
    const res = await fetch(`${pdsUrl}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        identifier: creds.identifier,
        password: creds.password,
      }),
    });
    if (res.status === 401 || res.status === 400) {
      throw new Error('BLUESKY_AUTH_FAILED');
    }
    if (!res.ok) {
      throw new Error('BLUESKY_UNREACHABLE');
    }
    const data = await res.json().catch(() => null);
    if (!data?.did || !data?.accessJwt) {
      throw new Error('BLUESKY_AUTH_FAILED');
    }
    return {
      pdsUrl,
      did: String(data.did),
      handle: cleanText(data.handle || creds.identifier),
      accessJwt: String(data.accessJwt),
      refreshJwt: String(data.refreshJwt || ''),
      identifier: creds.identifier,
      password: creds.password,
    };
  }

  throw new Error('BLUESKY_SESSION_EXPIRED');
}

const MAX_BLOG_IMAGE_BYTES = 8 * 1024 * 1024;

function getImageDimensions(buffer, mimeType = '') {
  if (!buffer || buffer.length < 10) return { width: 1200, height: 675 };
  try {
    // PNG IHDR
    if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    // GIF header
    if (buffer.length >= 10 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
      const width = buffer.readUInt16LE(6);
      const height = buffer.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }
    // WebP (VP8X / VP8L / VP8)
    if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buffer.toString('ascii', 12, 16);
      if (chunk === 'VP8X' && buffer.length >= 30) {
        const width = 1 + buffer.readUIntLE(24, 3);
        const height = 1 + buffer.readUIntLE(27, 3);
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === 'VP8L' && buffer.length >= 25) {
        const bits = buffer.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === 'VP8 ' && buffer.length >= 30) {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
    }
    // JPEG SOF markers
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) {
          offset += 2;
          continue;
        }
        const segLen = buffer.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 9 < buffer.length) {
          const height = buffer.readUInt16BE(offset + 5);
          const width = buffer.readUInt16BE(offset + 7);
          if (width > 0 && height > 0) return { width, height };
        }
        offset += 2 + segLen;
      }
    }
  } catch {
    // Fallback below
  }
  return mimeType.includes('png') || mimeType.includes('jpeg') || mimeType.includes('webp')
    ? { width: 1200, height: 675 }
    : { width: 1200, height: 675 };
}

function getFileExtensionForMime(mimeType) {
  const lower = String(mimeType || '').toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  return 'jpg';
}

async function safeFetchImageBuffer(initialUrl, maxRedirects = 4, maxBytes = MAX_BLOG_IMAGE_BYTES) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await validatePublicBlogUrl(currentUrl);
    const response = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8',
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return null;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!response.ok) return null;
    const rawType = String(response.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    if (!rawType.startsWith('image/') || rawType.includes('svg')) {
      return null;
    }
    const mimeType = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
    const arrBuf = await response.arrayBuffer();
    if (!arrBuf || arrBuf.byteLength === 0 || arrBuf.byteLength > maxBytes) {
      return null;
    }
    const buffer = Buffer.from(arrBuf);
    const dims = getImageDimensions(buffer, mimeType);
    return { buffer, mimeType, width: dims.width, height: dims.height, url: currentUrl };
  }
  return null;
}

async function fetchOgImageFromPost(postUrl) {
  try {
    const html = await safeFetchText(postUrl);
    const ogMatch =
      html.match(/<meta\b[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
      html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i) ||
      html.match(/<meta\b[^>]*name=["']twitter:image["'][^>]*content=["']([^"']+)["']/i);
    if (ogMatch && ogMatch[1]) {
      return upgradeBloggerImageUrl(ogMatch[1], 1600);
    }
  } catch {
    // Non-fatal fallback
  }
  return '';
}

async function resolveVerifiedBlogImage({
  imageUrl = '',
  postUrl = '',
  maxBytes = MAX_BLOG_IMAGE_BYTES,
  allowStepDown = false,
} = {}) {
  const tryUrlWithSizes = async (rawUrl) => {
    if (!rawUrl) return null;
    const sizes = allowStepDown ? [1600, 1200, 800, 600] : [1600];
    const tried = new Set();
    for (const sz of sizes) {
      const candidate = upgradeBloggerImageUrl(rawUrl, sz);
      if (!candidate || tried.has(candidate)) continue;
      tried.add(candidate);
      const data = await safeFetchImageBuffer(candidate, 4, maxBytes).catch(() => null);
      if (data) return { ...data, sourceUrl: candidate };
    }
    return null;
  };

  let imgData = await tryUrlWithSizes(imageUrl);
  if (!imgData && postUrl && isSafeHttpUrl(postUrl)) {
    const ogUrl = await fetchOgImageFromPost(postUrl);
    if (ogUrl) {
      imgData = await tryUrlWithSizes(ogUrl);
    }
  }
  return imgData;
}

async function uploadBlueskyBlob({ pdsUrl, accessJwt, imageUrl, postUrl, verifiedImage = null }) {
  const imgData =
    verifiedImage && verifiedImage.buffer?.length <= BLUESKY_MAX_IMAGE_BYTES
      ? verifiedImage
      : await resolveVerifiedBlogImage({
          imageUrl,
          postUrl,
          maxBytes: BLUESKY_MAX_IMAGE_BYTES,
          allowStepDown: true,
        });
  if (!imgData) return null;

  const res = await fetch(`${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: `Bearer ${accessJwt}`,
      'Content-Type': imgData.mimeType,
      Accept: 'application/json',
    },
    body: imgData.buffer,
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  return json?.blob || null;
}

function buildBlueskyTagFacets(text) {
  const facets = [];
  const source = String(text || '');
  const tagRe = /(^|\s)(#[a-zA-Z0-9_]{2,40})/g;
  let match;
  while ((match = tagRe.exec(source)) !== null) {
    const prefixLen = match[1].length;
    const fullTag = match[2];
    const tagValue = fullTag.slice(1);
    const charStart = match.index + prefixLen;
    const byteStart = Buffer.byteLength(source.slice(0, charStart), 'utf8');
    const byteEnd = byteStart + Buffer.byteLength(fullTag, 'utf8');
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag: tagValue }],
    });
  }
  return facets;
}

async function postToBluesky({
  sessionPath,
  text,
  mode = 'image',
  imageUrl = '',
  postUrl = '',
  postTitle = '',
  excerpt = '',
}) {
  const sessionData = readJson(sessionPath, null);
  if (!sessionData) throw new Error('BLUESKY_SESSION_EXPIRED');

  let session = await verifyOrCreateBlueskySession(sessionData);
  writeJsonAtomic(sessionPath, session);

  // Strict safety guarantee: image-only posts NEVER contain any URLs
  const finalText = mode === 'image' ? stripUrlsFromText(text) : String(text || '').trim();
  const safeText = finalText.slice(0, 295);
  const facets = buildBlueskyTagFacets(safeText);

  // Graceful image fallback: NEVER skip a Bluesky post if image is missing or fails to upload
  let blob = null;
  try {
    blob = await uploadBlueskyBlob({
      pdsUrl: session.pdsUrl,
      accessJwt: session.accessJwt,
      imageUrl,
      postUrl,
    });
  } catch {
    blob = null;
  }
  if (!blob) {
    addActivity('notice', `Bluesky image missing/failed for "${postTitle || 'post'}"; publishing text/link-only.`, {
      platform: 'bluesky',
      level: 'warning',
    });
  }

  let embed;
  if (mode === 'link' && postUrl && isSafeHttpUrl(postUrl)) {
    embed = {
      $type: 'app.bsky.embed.external',
      external: {
        uri: postUrl,
        title: cleanText(postTitle || safeText).slice(0, 120) || 'Read More',
        description: cleanText(excerpt || postTitle || '').slice(0, 220),
        ...(blob ? { thumb: blob } : {}),
      },
    };
  } else if (blob) {
    embed = {
      $type: 'app.bsky.embed.images',
      images: [
        {
          image: blob,
          alt: cleanText(postTitle || 'Blog update').slice(0, 150),
        },
      ],
    };
  }

  const record = {
    $type: 'app.bsky.feed.post',
    text: safeText,
    createdAt: new Date().toISOString(),
    ...(facets.length > 0 ? { facets } : {}),
    ...(embed ? { embed } : {}),
  };

  const sendRecord = async (accessJwt) =>
    fetch(`${session.pdsUrl}/xrpc/com.atproto.repo.createRecord`, {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: `Bearer ${accessJwt}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        repo: session.did,
        collection: 'app.bsky.feed.post',
        record,
      }),
    });

  let res = await sendRecord(session.accessJwt);
  if (res.status === 401) {
    session = await verifyOrCreateBlueskySession({ ...session, accessJwt: '' });
    writeJsonAtomic(sessionPath, session);
    res = await sendRecord(session.accessJwt);
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error('BLUESKY_SESSION_EXPIRED');
  }
  if (!res.ok) {
    throw new Error('BLUESKY_POST_FAILED');
  }
  const result = await res.json().catch(() => null);
  if (!result?.uri) {
    throw new Error('BLUESKY_POST_FAILED');
  }
  return {
    uri: String(result.uri),
    cid: result.cid ? String(result.cid) : '',
    hasImage: Boolean(blob),
    mode,
  };
}

// ---------------------------------------------------------------------------
// Substack Notes HTTP Client (Cookie-Editor JSON / substack.sid)
// ---------------------------------------------------------------------------

function repairPlatformCookieDomains(cookies, domainKeyword, defaultDomain) {
  if (!Array.isArray(cookies)) return [];
  const keyword = String(domainKeyword || '').toLowerCase();
  return cookies
    .filter((c) => c && typeof c.name === 'string' && c.name.trim() && c.value !== undefined && c.value !== null && String(c.value).trim())
    .map((c) => {
      const name = c.name.trim();
      const value = String(c.value).trim();
      const rawDomain = typeof c.domain === 'string' ? c.domain.trim() : '';
      const domain =
        rawDomain && (!keyword || rawDomain.toLowerCase().includes(keyword))
          ? rawDomain
          : defaultDomain;
      return {
        name,
        value,
        domain,
        path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
      };
    });
}

function normalizeDomainCookies(rawInput, domainKeyword, defaultDomain, defaultCookieName) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) throw new Error('INVALID_COOKIE_INPUT');

  let parsed = null;
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('INVALID_COOKIE_JSON');
    }
  }

  const byName = new Map();
  const addCookie = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const value = raw.value !== undefined && raw.value !== null ? String(raw.value).trim() : '';
    if (!name || !value || /[\r\n;]/.test(name) || /[\r\n]/.test(value)) return;
    const rawDomain = typeof raw.domain === 'string' && raw.domain.trim() ? raw.domain.trim() : '';
    const domain = rawDomain || defaultDomain;
    if (rawDomain && !domain.toLowerCase().includes(domainKeyword)) return;
    byName.set(name, {
      name,
      value,
      domain,
      path: typeof raw.path === 'string' && raw.path.startsWith('/') ? raw.path : '/',
    });
  };

  if (parsed !== null) {
    if (Array.isArray(parsed)) {
      for (const item of parsed) addCookie(item);
    } else if (typeof parsed === 'object') {
      if (Array.isArray(parsed.cookies)) {
        for (const item of parsed.cookies) addCookie(item);
      } else if (typeof parsed.name === 'string' && parsed.value !== undefined) {
        addCookie(parsed);
      } else {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            addCookie({ name: k, value: v.trim(), domain: defaultDomain, path: '/' });
          }
        }
      }
    }
  } else {
    const cleanLine = text.replace(/^cookie:\s*/i, '').trim();
    if (cleanLine.includes('=')) {
      for (const pair of cleanLine.split(';')) {
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1).trim();
        if (name && value && !/\s/.test(name)) {
          addCookie({ name, value, domain: defaultDomain, path: '/' });
        }
      }
    } else if (!/\s/.test(cleanLine) && cleanLine.length >= 8) {
      addCookie({ name: defaultCookieName, value: cleanLine, domain: defaultDomain, path: '/' });
    }
  }

  const cookies = Array.from(byName.values());
  if (cookies.length === 0) {
    if (domainKeyword === 'substack') throw new Error('NO_SUBSTACK_COOKIES');
    if (domainKeyword === 'medium') throw new Error('NO_MEDIUM_COOKIES');
    throw new Error('NO_FLIPBOARD_COOKIES');
  }
  return cookies;
}

function isSubstackHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'substack.com' || host.endsWith('.substack.com');
  } catch {
    return false;
  }
}

function buildSubstackHeaders(
  cookies,
  { accept = 'application/json', contentType = '', referer = 'https://substack.com/notes' } = {}
) {
  const headers = {
    'User-Agent': BROWSER_USER_AGENT,
    Accept: accept,
    'Accept-Language': 'en-US,en;q=0.9',
    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    Origin: 'https://substack.com',
    Referer: referer,
    Cookie: buildCookieHeader(cookies),
  };
  if (contentType) headers['Content-Type'] = contentType;
  return headers;
}

function isSubstackBlockedResponse(response, bodyText) {
  const mitigated = response.headers.get('cf-mitigated') || '';
  if (mitigated.toLowerCase().includes('challenge')) return true;
  if (response.status === 403 || response.status === 503) {
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    const sample = String(bodyText || '').slice(0, 1500).toLowerCase();
    if (
      ct.includes('text/html') ||
      sample.includes('something has gone terribly wrong') ||
      sample.includes('just a moment') ||
      sample.includes('cf-browser-verification') ||
      sample.includes('__cf_chl_') ||
      sample.includes('attention required')
    ) {
      return true;
    }
  }
  return false;
}

async function verifySubstackCookies(initialCookies) {
  let cookies = repairPlatformCookieDomains(initialCookies, 'substack', '.substack.com');
  const url = 'https://substack.com/api/v1/user/profile/self';
  if (!isSubstackHost(url)) throw new Error('SUBSTACK_UNREACHABLE');

  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: buildSubstackHeaders(cookies, { referer: 'https://substack.com/' }),
  });
  const text = await response.text().catch(() => '');
  if (response.status < 500 && !isSubstackBlockedResponse(response, text)) {
    cookies = mergeSetCookieHeaders(cookies, response.headers, '.substack.com', 'substack');
  }

  if (isSubstackBlockedResponse(response, text)) {
    throw new Error('SUBSTACK_BLOCKED');
  }
  if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
    throw new Error('SUBSTACK_SESSION_EXPIRED');
  }
  if (response.status === 403) {
    throw new Error('SUBSTACK_SESSION_EXPIRED');
  }
  if (!response.ok) {
    throw new Error('SUBSTACK_UNREACHABLE');
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!data || (!data.id && !data.handle && !data.name)) {
    throw new Error('SUBSTACK_SESSION_EXPIRED');
  }
  const handle = cleanText(data.handle || data.slug || data.name || '');
  return { cookies, handle };
}

function buildSubstackNotePayload({ summaryText, hashtags, attachmentIds = [] }) {
  const content = [];
  const lines = String(summaryText || '')
    .split(/\r?\n/)
    .map((line) => stripUrlsFromText(line))
    .filter(Boolean);

  for (const line of lines) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    });
  }
  if (content.length === 0) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: DEFAULT_SUBSTACK_HOOK }],
    });
  }
  if (hashtags) {
    const cleanTags = stripUrlsFromText(hashtags);
    if (cleanTags) {
      content.push({
        type: 'paragraph',
        content: [{ type: 'text', text: cleanTags }],
      });
    }
  }
  return {
    bodyJson: {
      type: 'doc',
      attrs: { schemaVersion: 'v1' },
      content,
    },
    tabId: 'for-you',
    surface: 'feed',
    replyMinimumRole: 'everyone',
    ...(Array.isArray(attachmentIds) && attachmentIds.length > 0 ? { attachmentIds } : {}),
  };
}

function buildSubstackReplyPayload({ parentId, postUrl }) {
  const normalizedParentId =
    typeof parentId === 'string' && /^\d+$/.test(parentId.trim())
      ? Number(parentId.trim())
      : parentId;

  return {
    parent_id: normalizedParentId,
    bodyJson: {
      type: 'doc',
      attrs: { schemaVersion: 'v1' },
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Read the full story here: ' },
            {
              type: 'text',
              text: postUrl,
              marks: [{ type: 'link', attrs: { href: postUrl } }],
            },
          ],
        },
      ],
    },
    tabId: 'for-you',
    replyMinimumRole: 'everyone',
  };
}

function extractSubstackNoteId(result) {
  if (!result || typeof result !== 'object') return null;
  const candidate =
    result.id ??
    result.comment?.id ??
    result.feedItem?.id ??
    result.item?.comment?.id ??
    null;
  if (candidate === null || candidate === undefined || candidate === '') return null;
  return candidate;
}

async function postSubstackReplyComment({ cookies, parentId, postUrl }) {
  // Trailing slash bypasses Cloudflare HTML 403 block on POST /api/v1/comment/feed
  const endpoint = 'https://substack.com/api/v1/comment/feed/';
  if (!isSubstackHost(endpoint)) throw new Error('SUBSTACK_UNREACHABLE');

  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: buildSubstackHeaders(cookies, {
      contentType: 'application/json',
      referer: 'https://substack.com/notes',
    }),
    body: JSON.stringify(buildSubstackReplyPayload({ parentId, postUrl })),
  });
  const text = await response.text().catch(() => '');
  const blocked = isSubstackBlockedResponse(response, text);
  const nextCookies =
    response.status < 500 && !blocked
      ? mergeSetCookieHeaders(cookies, response.headers, '.substack.com', 'substack')
      : cookies;

  if (blocked) {
    return { ok: false, authError: false, blocked: true, cookies: nextCookies, replyId: null };
  }
  if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
    return { ok: false, authError: true, blocked: false, cookies: nextCookies, replyId: null };
  }
  if (response.status === 403) {
    return { ok: false, authError: true, blocked: false, cookies: nextCookies, replyId: null };
  }
  if (!response.ok) {
    return { ok: false, authError: false, blocked: false, cookies: nextCookies, replyId: null };
  }
  let replyJson = null;
  try {
    replyJson = JSON.parse(text);
  } catch {
    replyJson = null;
  }
  const replyId = extractSubstackNoteId(replyJson);
  if (!replyJson || replyJson.error || (!replyId && !replyJson.bodyJson)) {
    return { ok: false, authError: false, blocked: false, cookies: nextCookies, replyId: null };
  }
  return { ok: true, authError: false, blocked: false, cookies: nextCookies, replyId };
}

async function uploadSubstackNoteImageAttachment({ cookies, imgData }) {
  if (!imgData || !imgData.buffer) return { ok: false, cookies, attachmentId: '' };

  // Step 1: Upload verified original blog image via /api/v1/image
  const dataUri = `data:${imgData.mimeType};base64,${imgData.buffer.toString('base64')}`;
  const imgRes = await fetch('https://substack.com/api/v1/image', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(25000),
    headers: buildSubstackHeaders(cookies, {
      contentType: 'application/json',
      referer: 'https://substack.com/notes',
    }),
    body: JSON.stringify({ image: dataUri }),
  });
  const imgText = await imgRes.text().catch(() => '');
  const imgBlocked = isSubstackBlockedResponse(imgRes, imgText);
  let nextCookies =
    imgRes.status < 500 && !imgBlocked
      ? mergeSetCookieHeaders(cookies, imgRes.headers, '.substack.com', 'substack')
      : cookies;

  if (imgBlocked) return { ok: false, blocked: true, cookies: nextCookies, attachmentId: '' };
  if (imgRes.status === 401 || imgRes.status === 403) {
    return { ok: false, authError: true, cookies: nextCookies, attachmentId: '' };
  }
  if (!imgRes.ok) return { ok: false, cookies: nextCookies, attachmentId: '' };

  let imgJson = null;
  try {
    imgJson = JSON.parse(imgText);
  } catch {
    imgJson = null;
  }
  const uploadedUrl = typeof imgJson?.url === 'string' && isSafeHttpUrl(imgJson.url) ? imgJson.url : '';
  if (!uploadedUrl) return { ok: false, cookies: nextCookies, attachmentId: '' };

  // Step 2: Register image attachment ID via /api/v1/comment/attachment
  const attRes = await fetch('https://substack.com/api/v1/comment/attachment', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: buildSubstackHeaders(nextCookies, {
      contentType: 'application/json',
      referer: 'https://substack.com/notes',
    }),
    body: JSON.stringify({ type: 'image', url: uploadedUrl }),
  });
  const attText = await attRes.text().catch(() => '');
  const attBlocked = isSubstackBlockedResponse(attRes, attText);
  if (attRes.status < 500 && !attBlocked) {
    nextCookies = mergeSetCookieHeaders(nextCookies, attRes.headers, '.substack.com', 'substack');
  }
  if (attBlocked) return { ok: false, blocked: true, cookies: nextCookies, attachmentId: '' };
  if (attRes.status === 401 || attRes.status === 403) {
    return { ok: false, authError: true, cookies: nextCookies, attachmentId: '' };
  }
  if (!attRes.ok) return { ok: false, cookies: nextCookies, attachmentId: '' };

  let attJson = null;
  try {
    attJson = JSON.parse(attText);
  } catch {
    attJson = null;
  }
  const attachmentId = attJson?.id ? String(attJson.id) : '';
  if (!attachmentId) return { ok: false, cookies: nextCookies, attachmentId: '' };
  return { ok: true, cookies: nextCookies, attachmentId, imageUrl: uploadedUrl };
}

async function postToSubstackNotes({ sessionPath, summaryText, hashtags, postUrl, imageUrl = '' }) {
  const sessionData = readJson(sessionPath, null);
  if (!sessionData || !Array.isArray(sessionData.cookies) || sessionData.cookies.length === 0) {
    throw new Error('SUBSTACK_SESSION_EXPIRED');
  }

  // Graceful image fallback: NEVER block a Substack Note if image is missing or fails to upload
  let imgData = null;
  try {
    imgData = await resolveVerifiedBlogImage({ imageUrl, postUrl, maxBytes: MAX_BLOG_IMAGE_BYTES });
  } catch {
    imgData = null;
  }

  // Prefer in-memory Playwright storageState when available
  const storageState = isPlaywrightStorageStateValid(sessionData.storageState)
    ? sessionData.storageState
    : cookiesToStorageState(sessionData.cookies, '.substack.com');

  if (storageState) {
    try {
      const pwRes = await publishToSubstackPlaywright({
        storageState,
        summaryText,
        hashtags: String(hashtags || '').split(/\s+/).filter(Boolean),
        postUrl,
        imageBuffer: imgData?.buffer || null,
        imageMimeType: imgData?.mimeType || 'image/jpeg',
        onImageWarning: (status, msg) => {
          addActivity('notice', msg, { platform: 'substack', level: 'warning', httpStatus: status });
        },
      });
      if (pwRes.storageState) {
        writeJsonAtomic(sessionPath, {
          ...sessionData,
          storageState: pwRes.storageState,
          cookies: storageStateToCookies(pwRes.storageState),
        });
      }
      return {
        id: pwRes.result?.noteId || null,
        replyId: null,
        replyPosted: Boolean(pwRes.result?.replied),
        hasImage: Boolean(pwRes.result?.hasImage),
        usedPlaywright: true,
      };
    } catch (pwErr) {
      if (pwErr?.code === 'NEEDS_REAUTH') {
        const err = new Error('SUBSTACK_SESSION_EXPIRED');
        err.httpStatus = pwErr.httpStatus || 401;
        err.reason = pwErr.reason;
        throw err;
      }
      // If Playwright/Chromium binary isn't installed in this host, continue via in-memory cookie HTTP
      if (pwErr?.message !== 'PLAYWRIGHT_UNAVAILABLE' && pwErr?.message !== 'PLAYWRIGHT_CHROMIUM_MISSING') {
        throw pwErr;
      }
    }
  }

  let cookies = repairPlatformCookieDomains(sessionData.cookies, 'substack', '.substack.com');
  let uploadedAttachmentId = null;

  if (imgData) {
    const imgUpload = await uploadSubstackNoteImageAttachment({ cookies, imgData }).catch(() => ({
      ok: false,
      cookies,
      attachmentId: '',
    }));
    cookies = imgUpload.cookies || cookies;
    writeJsonAtomic(sessionPath, { ...sessionData, cookies });
    if (imgUpload.blocked) throw new Error('SUBSTACK_BLOCKED');
    if (imgUpload.authError) throw new Error('SUBSTACK_SESSION_EXPIRED');
    if (imgUpload.ok && imgUpload.attachmentId) {
      uploadedAttachmentId = imgUpload.attachmentId;
    } else {
      addActivity('notice', 'Substack image upload failed; publishing Note text-only.', {
        platform: 'substack',
        level: 'warning',
      });
    }
  } else {
    addActivity('notice', 'No Substack blog image found; publishing Note text-only.', {
      platform: 'substack',
      level: 'warning',
    });
  }

  // Trailing slash bypasses Cloudflare HTML 403 block on POST /api/v1/comment/feed
  const endpoint = 'https://substack.com/api/v1/comment/feed/';
  if (!isSubstackHost(endpoint)) throw new Error('SUBSTACK_UNREACHABLE');

  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
    headers: buildSubstackHeaders(cookies, {
      contentType: 'application/json',
      referer: 'https://substack.com/notes',
    }),
    body: JSON.stringify(
      buildSubstackNotePayload({
        summaryText,
        hashtags,
        attachmentIds: uploadedAttachmentId ? [uploadedAttachmentId] : [],
      })
    ),
  });
  const text = await response.text().catch(() => '');
  const blocked = isSubstackBlockedResponse(response, text);

  if (response.status < 500 && !blocked) {
    cookies = mergeSetCookieHeaders(cookies, response.headers, '.substack.com', 'substack');
  }

  writeJsonAtomic(sessionPath, {
    ...sessionData,
    cookies,
  });

  if (blocked) {
    throw new Error('SUBSTACK_BLOCKED');
  }
  if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
    throw new Error('SUBSTACK_SESSION_EXPIRED');
  }
  if (response.status === 403) {
    throw new Error('SUBSTACK_SESSION_EXPIRED');
  }
  if (!response.ok) {
    throw new Error('SUBSTACK_POST_FAILED');
  }
  let result = null;
  try {
    result = JSON.parse(text);
  } catch {
    result = null;
  }
  if (!result || (!result.id && !result.comment?.id && !result.bodyJson && result.error)) {
    throw new Error('SUBSTACK_POST_FAILED');
  }

  const noteId = extractSubstackNoteId(result);
  let replyPosted = false;
  let replyId = null;

  // Immediately post the first reply/comment containing the direct blog post URL
  if (noteId !== null && postUrl && isSafeHttpUrl(postUrl)) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const replyRes = await postSubstackReplyComment({ cookies, parentId: noteId, postUrl });
    cookies = replyRes.cookies;
    writeJsonAtomic(sessionPath, {
      ...sessionData,
      cookies,
    });
    if (replyRes.ok) {
      replyPosted = true;
      replyId = replyRes.replyId;
    }
  }

  return { id: noteId, replyId, replyPosted, hasImage: Boolean(uploadedAttachmentId), raw: result };
}

// ---------------------------------------------------------------------------
// Medium Web Session Client (Cookie-Editor JSON: sid & uid, Zero Browser)
// ---------------------------------------------------------------------------

const MEDIUM_XSSI_PREFIX_RE = /^\s*\]\)\}\s*while\s*\(\s*1\s*\)\s*;?\s*(?:<\/x>)?\s*/i;

function isMediumHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'medium.com' || host.endsWith('.medium.com');
  } catch {
    return false;
  }
}

function getCookieValueByName(cookies, name) {
  const target = String(name || '').toLowerCase();
  const match = (Array.isArray(cookies) ? cookies : []).find(
    (c) => String(c?.name || '').toLowerCase() === target && c?.value
  );
  return match ? String(match.value).trim() : '';
}

function extractMediumXsrf(cookies) {
  return getCookieValueByName(cookies, 'xsrf') || getCookieValueByName(cookies, 'x-xsrf-token');
}

function hasRequiredMediumAuthCookies(cookies) {
  const sid = getCookieValueByName(cookies, 'sid');
  const uid = getCookieValueByName(cookies, 'uid');
  return Boolean(sid && uid);
}

function stripMediumJsonPrefix(text) {
  if (typeof text !== 'string') return '';
  let cleaned = text.replace(MEDIUM_XSSI_PREFIX_RE, '');
  if (cleaned.startsWith('])}')) {
    const nlIdx = cleaned.indexOf('\n');
    if (nlIdx !== -1) cleaned = cleaned.slice(nlIdx + 1);
  }
  return cleaned.trim();
}

function parseMediumJsonResponse(text) {
  const cleaned = stripMediumJsonPrefix(text);
  if (!cleaned || (!cleaned.startsWith('{') && !cleaned.startsWith('['))) {
    return null;
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function isMediumCloudflareChallenge(response, bodyText) {
  const mitigated = response.headers.get('cf-mitigated') || '';
  if (mitigated.toLowerCase().includes('challenge')) return true;
  if (response.status === 403 || response.status === 503) {
    const sample = String(bodyText || '').slice(0, 1200).toLowerCase();
    if (
      sample.includes('just a moment') ||
      sample.includes('cf-browser-verification') ||
      sample.includes('__cf_chl_') ||
      sample.includes('attention required') ||
      sample.includes('sorry, you have been blocked') ||
      sample.includes('cf-error-details') ||
      sample.includes('enable javascript and cookies')
    ) {
      return true;
    }
  }
  return false;
}

const MEDIUM_DEFAULT_CLIENT_VERSION = 'main-20261218-221755-b72e90f9b7';

function extractMediumXsrfFromHtml(html) {
  const match = String(html || '').match(/"xsrfToken"\s*:\s*"([^"]+)"/);
  return match ? match[1].trim() : '';
}

function extractMediumClientVersionFromHtml(html) {
  const match = String(html || '').match(/lite\/(main-[a-zA-Z0-9-]+)/);
  return match ? match[1].trim() : '';
}

function buildMediumHeaders(
  cookies,
  {
    accept = 'application/json',
    contentType = '',
    xsrf = '',
    route = '/',
    operationName = '',
    clientVersion = '',
  } = {}
) {
  const safeRoute = route && String(route).startsWith('/') ? String(route) : '/';
  const headers = {
    'User-Agent': BROWSER_USER_AGENT,
    Accept: accept,
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    Origin: 'https://medium.com',
    Referer: `https://medium.com${safeRoute}`,
    Cookie: buildCookieHeader(cookies),
  };
  if (contentType) headers['Content-Type'] = contentType;
  const token = xsrf || extractMediumXsrf(cookies);
  if (token) headers['X-Xsrf-Token'] = token;
  if (operationName) {
    const version = clientVersion || MEDIUM_DEFAULT_CLIENT_VERSION;
    headers['apollographql-client-name'] = 'lite';
    headers['apollographql-client-version'] = version;
    headers['graphql-operation'] = operationName;
    headers['medium-frontend-app'] = `lite/${version}`;
    headers['medium-frontend-route'] = safeRoute;
    headers['x-obvious-cid'] = 'web';
    headers['x-client-date'] = String(Date.now());
  }
  return headers;
}

async function fetchMediumWithCookies(
  url,
  { method = 'GET', cookies, body, accept, contentType, xsrf, route, operationName, clientVersion } = {}
) {
  if (!isMediumHost(url)) {
    throw new Error('MEDIUM_UNREACHABLE');
  }
  const response = await fetch(url, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(18000),
    headers: buildMediumHeaders(cookies, {
      accept,
      contentType,
      xsrf,
      route,
      operationName,
      clientVersion,
    }),
    ...(body !== undefined ? { body } : {}),
  });
  const text = await response.text().catch(() => '');
  const nextCookies =
    response.status < 500 && !isMediumCloudflareChallenge(response, text)
      ? mergeSetCookieHeaders(cookies, response.headers, '.medium.com', 'medium')
      : cookies;
  return { response, text, cookies: nextCookies };
}

async function verifyMediumCookies(initialCookies) {
  let cookies = repairPlatformCookieDomains(initialCookies, 'medium', '.medium.com');
  if (!hasRequiredMediumAuthCookies(cookies)) {
    throw new Error('MEDIUM_MISSING_SID_UID');
  }

  let sawAuthError = false;
  let sawBlocked = false;
  const uidCookie = getCookieValueByName(cookies, 'uid');

  // 1. Primary verification via Medium's authenticated /me?format=json endpoint
  try {
    const meRes = await fetchMediumWithCookies('https://medium.com/me?format=json', {
      method: 'GET',
      cookies,
      accept: 'application/json',
    });
    cookies = meRes.cookies;

    if (isMediumCloudflareChallenge(meRes.response, meRes.text)) {
      sawBlocked = true;
    } else if (
      meRes.response.status === 401 ||
      meRes.response.status === 403 ||
      (meRes.response.status >= 300 && meRes.response.status < 400)
    ) {
      const loc = (meRes.response.headers.get('location') || '').toLowerCase();
      if (loc.includes('signin') || loc.includes('login') || meRes.response.status !== 302) {
        sawAuthError = true;
      }
    } else if (meRes.response.ok) {
      const json = parseMediumJsonResponse(meRes.text);
      const userObj = json?.payload?.value || json?.payload?.user || json?.data || null;
      const authorId = cleanText(
        userObj?.id || userObj?.userId || json?.payload?.userId || uidCookie || ''
      );
      const username = cleanText(userObj?.username || '');
      const name = cleanText(userObj?.name || username || '');
      if (json && json.success !== false && (username || (authorId && userObj))) {
        return {
          cookies,
          xsrf: extractMediumXsrf(cookies),
          authorId: authorId || uidCookie,
          username,
          name,
        };
      }
      if (json && json.success === false) {
        sawAuthError = true;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'MEDIUM_UNREACHABLE') throw err;
  }

  // 2. Fallback verification via Medium's internal GraphQL viewer query
  try {
    const gqlRes = await fetchMediumWithCookies('https://medium.com/_/graphql', {
      method: 'POST',
      cookies,
      accept: 'application/json',
      contentType: 'application/json',
      body: JSON.stringify({
        operationName: 'Viewer',
        query: 'query Viewer { viewer { id username name } }',
        variables: {},
      }),
    });
    cookies = gqlRes.cookies;

    if (isMediumCloudflareChallenge(gqlRes.response, gqlRes.text)) {
      sawBlocked = true;
    } else if (gqlRes.response.status === 401 || gqlRes.response.status === 403) {
      sawAuthError = true;
    } else if (gqlRes.response.ok) {
      const json = parseMediumJsonResponse(gqlRes.text);
      const viewer = json?.data?.viewer || null;
      if (viewer && viewer.id) {
        return {
          cookies,
          xsrf: extractMediumXsrf(cookies),
          authorId: String(viewer.id),
          username: cleanText(viewer.username || ''),
          name: cleanText(viewer.name || viewer.username || ''),
        };
      }
      if (json && 'data' in json && json.data?.viewer === null) {
        sawAuthError = true;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'MEDIUM_UNREACHABLE') throw err;
  }

  if (sawBlocked) {
    throw new Error('MEDIUM_BLOCKED');
  }
  if (sawAuthError) {
    throw new Error('MEDIUM_SESSION_EXPIRED');
  }
  throw new Error('MEDIUM_UNREACHABLE');
}

function convertArticleHtmlToMediumTextBlocks(html, title, canonicalUrl) {
  const blocks = [];
  const safeTitle = cleanText(title || '').slice(0, 120);
  if (safeTitle) {
    blocks.push({ type: 3, text: safeTitle, markups: [] });
  }

  const normalized = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(h[1-6]|p|li|blockquote)>/gi, '\n</$1>');
  const blockRe = /<(h[1-6]|p|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;

  while ((match = blockRe.exec(normalized)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = match[2];
    const linkMatches = [];
    const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let plain = '';
    let lastIndex = 0;
    let aMatch;
    while ((aMatch = anchorRe.exec(inner)) !== null) {
      const before = decodeHtmlEntities(inner.slice(lastIndex, aMatch.index).replace(/<[^>]+>/g, ''));
      plain += before;
      const href = aMatch[1].trim();
      const label = decodeHtmlEntities(aMatch[2].replace(/<[^>]+>/g, ''));
      const start = plain.length;
      plain += label;
      const end = plain.length;
      if (isSafeHttpUrl(href) && end > start) {
        linkMatches.push({ type: 3, start, end, href, anchorType: 0 });
      }
      lastIndex = anchorRe.lastIndex;
    }
    plain += decodeHtmlEntities(inner.slice(lastIndex).replace(/<[^>]+>/g, ''));
    plain = plain.replace(/\s+/g, ' ').trim();
    if (!plain) continue;

    let type = 1; // Normal paragraph
    if (tag === 'h1' || tag === 'h2') type = 3; // Heading
    else if (tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') type = 13; // Subheading
    else if (tag === 'li') type = 9; // Bullet item
    else if (tag === 'blockquote') type = 6; // Quote

    blocks.push({ type, text: plain, markups: linkMatches });
  }

  // Ensure the direct blog link is always included at the end
  const plainJoined = blocks.map((b) => b.text).join(' ');
  if (canonicalUrl && isSafeHttpUrl(canonicalUrl) && !plainJoined.includes(canonicalUrl)) {
    const prefix = 'Read the full story here: ';
    const fullText = `${prefix}${canonicalUrl}`;
    blocks.push({
      type: 1,
      text: fullText,
      markups: [
        {
          type: 3,
          start: prefix.length,
          end: fullText.length,
          href: canonicalUrl,
          anchorType: 0,
        },
      ],
    });
  }

  return blocks;
}

function mapMediumBlockTypeToEnum(numericType) {
  if (numericType === 3) return 'H3';
  if (numericType === 13) return 'H4';
  if (numericType === 9) return 'ULI';
  if (numericType === 6) return 'BQ';
  return 'P';
}

function buildMediumGraphqlDeltas(blocks, uploadedImage = null, altText = '', options = {}) {
  const includeFeaturedFlag = options.includeFeaturedFlag !== false;
  const deltas = [
    {
      type: 'INSERT_SECTION_AT',
      index: 0,
      section: {
        name: `s_${crypto.randomBytes(2).toString('hex')}`,
        startIndex: 0,
      },
    },
  ];

  let nextIdx = 0;
  // Insert headline first (index 0)
  if (blocks.length > 0) {
    const first = blocks[0];
    const markups = (Array.isArray(first.markups) ? first.markups : [])
      .filter((m) => m && m.href && isSafeHttpUrl(m.href) && m.end > m.start)
      .map((m) => ({
        type: 'A',
        start: Number(m.start),
        end: Number(m.end),
        href: String(m.href),
        anchorType: 'LINK',
      }));
    deltas.push({
      type: 'INSERT_PARAGRAPH_AT',
      index: nextIdx,
      paragraph: {
        name: `p_${nextIdx}_${crypto.randomBytes(2).toString('hex')}`,
        type: mapMediumBlockTypeToEnum(first.type),
        text: String(first.text || ''),
        markups,
      },
    });
    nextIdx += 1;
  }

  // Embed exact uploaded blog featured image right at the top of the article
  if (uploadedImage && uploadedImage.fileId) {
    const metadata = {
      id: uploadedImage.fileId,
      originalWidth: Number(uploadedImage.width) || 1200,
      originalHeight: Number(uploadedImage.height) || 675,
      alt: cleanText(altText || 'Featured article image').slice(0, 180),
    };
    if (includeFeaturedFlag) {
      metadata.isFeatured = true;
    }
    deltas.push({
      type: 'INSERT_PARAGRAPH_AT',
      index: nextIdx,
      paragraph: {
        name: `img_${crypto.randomBytes(2).toString('hex')}`,
        type: 'IMG',
        text: '',
        layout: 'INSET_CENTER',
        markups: [],
        metadata,
      },
    });
    nextIdx += 1;
  }

  blocks.slice(1).forEach((b) => {
    const markups = (Array.isArray(b.markups) ? b.markups : [])
      .filter((m) => m && m.href && isSafeHttpUrl(m.href) && m.end > m.start)
      .map((m) => ({
        type: 'A',
        start: Number(m.start),
        end: Number(m.end),
        href: String(m.href),
        anchorType: 'LINK',
      }));
    deltas.push({
      type: 'INSERT_PARAGRAPH_AT',
      index: nextIdx,
      paragraph: {
        name: `p_${nextIdx}_${crypto.randomBytes(2).toString('hex')}`,
        type: mapMediumBlockTypeToEnum(b.type),
        text: String(b.text || ''),
        markups,
      },
    });
    nextIdx += 1;
  });

  if (!uploadedImage || !uploadedImage.fileId) {
    deltas.push({
      type: 'UPDATE_POST_DISPLAY',
      postDisplay: { coverless: true },
    });
  }
  return deltas;
}

async function uploadMediumImage({ cookies, xsrf, clientVersion, imgData }) {
  const form = new FormData();
  const ext = getFileExtensionForMime(imgData.mimeType);
  form.append(
    'uploadedFile',
    new Blob([imgData.buffer], { type: imgData.mimeType }),
    `featured.${ext}`
  );
  const res = await fetch('https://medium.com/_/upload', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(25000),
    headers: buildMediumHeaders(cookies, {
      accept: 'application/json',
      xsrf,
      route: '/new-story',
      clientVersion,
    }),
    body: form,
  });
  const text = await res.text().catch(() => '');
  const nextCookies =
    res.status < 500 && !isMediumCloudflareChallenge(res, text)
      ? mergeSetCookieHeaders(cookies, res.headers, '.medium.com', 'medium')
      : cookies;
  if (isMediumCloudflareChallenge(res, text)) {
    return { ok: false, blocked: true, cookies: nextCookies, fileId: '' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, authError: true, cookies: nextCookies, fileId: '' };
  }
  if (!res.ok) {
    return { ok: false, cookies: nextCookies, fileId: '' };
  }
  const json = parseMediumJsonResponse(text);
  const fileId = json?.success !== false && json?.payload?.value?.fileId
    ? String(json.payload.value.fileId)
    : '';
  if (!fileId) {
    return { ok: false, cookies: nextCookies, fileId: '' };
  }
  return {
    ok: true,
    cookies: nextCookies,
    fileId,
    width: imgData.width,
    height: imgData.height,
  };
}

async function publishToMedium({ sessionPath, title, html, canonicalUrl, imageUrl = '', tags = [] }) {
  const sessionData = readJson(sessionPath, null);
  if (!sessionData || !Array.isArray(sessionData.cookies) || sessionData.cookies.length === 0) {
    throw new Error('MEDIUM_SESSION_EXPIRED');
  }

  // Graceful image fallback: NEVER block a Medium article if image is missing or fails
  let imgData = null;
  try {
    imgData = await resolveVerifiedBlogImage({
      imageUrl,
      postUrl: canonicalUrl,
      maxBytes: MAX_BLOG_IMAGE_BYTES,
    });
  } catch {
    imgData = null;
  }
  if (!imgData) {
    addActivity('notice', `Medium image missing for "${title}"; publishing text/link-only.`, {
      platform: 'medium',
      level: 'warning',
    });
  }

  let cookies = repairPlatformCookieDomains(sessionData.cookies, 'medium', '.medium.com');
  if (!hasRequiredMediumAuthCookies(cookies)) {
    throw new Error('MEDIUM_SESSION_EXPIRED');
  }

  let xsrf = extractMediumXsrf(cookies) || sessionData.xsrf || '';
  let authorId = sessionData.authorId || getCookieValueByName(cookies, 'uid');
  let clientVersion = sessionData.clientVersion || MEDIUM_DEFAULT_CLIENT_VERSION;
  const cleanTitle = cleanText(title).slice(0, 100);
  const cleanTags = (Array.isArray(tags) ? tags : [])
    .map((t) => cleanText(t).slice(0, 25))
    .filter(Boolean)
    .slice(0, 5);

  const persistSession = () => {
    writeJsonAtomic(sessionPath, {
      ...sessionData,
      cookies,
      xsrf: xsrf || extractMediumXsrf(cookies),
      authorId,
      clientVersion,
    });
  };

  const refreshMediumEditorContext = async () => {
    try {
      const storyPageRes = await fetchMediumWithCookies('https://medium.com/new-story', {
        method: 'GET',
        cookies,
        accept: 'text/html,application/xhtml+xml',
        route: '/new-story',
      });
      cookies = storyPageRes.cookies;
      xsrf = extractMediumXsrf(cookies) || extractMediumXsrfFromHtml(storyPageRes.text) || xsrf;
      const detectedVersion = extractMediumClientVersionFromHtml(storyPageRes.text);
      if (detectedVersion) clientVersion = detectedVersion;
      if (isMediumCloudflareChallenge(storyPageRes.response, storyPageRes.text)) {
        persistSession();
        throw new Error('MEDIUM_BLOCKED');
      }
      if (storyPageRes.response.status >= 300 && storyPageRes.response.status < 400) {
        const loc = (storyPageRes.response.headers.get('location') || '').toLowerCase();
        if (loc.includes('signin') || loc.includes('login')) {
          persistSession();
          throw new Error('MEDIUM_SESSION_EXPIRED');
        }
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message === 'MEDIUM_BLOCKED' || err.message === 'MEDIUM_SESSION_EXPIRED')
      ) {
        throw err;
      }
    }
  };

  // Refresh XSRF token and current Medium client version via /new-story when needed
  if (!xsrf || !sessionData.clientVersion) {
    await refreshMediumEditorContext();
  }

  let sawAuthError = false;
  let sawBlocked = false;
  let sawRateLimit = false;

  const isRateLimitText = (msg) =>
    /too many|rate.?limit|daily.?limit|limit reached|quota|try again later|spam/i.test(String(msg || ''));
  const isAuthErrorText = (msg) =>
    /unauthenticated|unauthorized|must be logged in|not logged in|\b401\b|invalid.?xsrf|invalid.?csrf|session expired/i.test(
      String(msg || '')
    );

  const callMediumGraphql = async (operationName, query, variables, route = '/new-story') => {
    const res = await fetchMediumWithCookies('https://medium.com/_/graphql', {
      method: 'POST',
      cookies,
      xsrf,
      accept: 'application/json',
      contentType: 'application/json',
      route,
      operationName,
      clientVersion,
      body: JSON.stringify({ operationName, query, variables }),
    });
    cookies = res.cookies;
    xsrf = extractMediumXsrf(cookies) || xsrf;
    if (isMediumCloudflareChallenge(res.response, res.text)) {
      sawBlocked = true;
      return { ok: false, json: null, response: res.response };
    }
    if (res.response.status === 429) {
      sawRateLimit = true;
      return { ok: false, json: null, response: res.response };
    }
    if (res.response.status === 401 || res.response.status === 403) {
      sawAuthError = true;
      return { ok: false, json: null, response: res.response };
    }
    const json = parseMediumJsonResponse(res.text);
    const dataObj = json?.data && typeof json.data === 'object' ? json.data : null;
    const hasUnauthTypename = dataObj
      ? Object.values(dataObj).some(
          (val) => val && typeof val === 'object' && val.__typename === 'Unauthorized'
        )
      : false;
    const hasUnauthError =
      hasUnauthTypename ||
      (Array.isArray(json?.errors) &&
        json.errors.some((e) => {
          const msg = String(e?.message || '');
          const code = String(e?.extensions?.code || '').toUpperCase();
          return code === 'UNAUTHENTICATED' || isAuthErrorText(msg);
        }));
    if (hasUnauthError) {
      sawAuthError = true;
      return { ok: false, json, response: res.response };
    }
    const hasRateLimitError =
      Array.isArray(json?.errors) &&
      json.errors.some((e) => {
        const msg = String(e?.message || '');
        const code = String(e?.extensions?.code || '').toUpperCase();
        return code === 'TOO_MANY_REQUESTS' || code === 'RATE_LIMITED' || isRateLimitText(msg);
      });
    if (hasRateLimitError) {
      sawRateLimit = true;
      return { ok: false, json, response: res.response };
    }
    return { ok: res.response.ok, json, response: res.response };
  };

  let createdPostId = '';
  try {
    const blocks = convertArticleHtmlToMediumTextBlocks(html, cleanTitle, canonicalUrl);
    const subtitleBlock = blocks.find((b, i) => i > 0 && b.type === 1 && b.text);
    const subtitle = subtitleBlock ? cleanText(subtitleBlock.text).slice(0, 140) : '';
    const metaDescription = subtitleBlock ? cleanText(subtitleBlock.text).slice(0, 200) : cleanTitle;

    // 0. Upload blog image in memory when available (gracefully publish text-only if upload fails)
    let uploadedImg = null;
    if (imgData) {
      let attemptImg = await uploadMediumImage({ cookies, xsrf, clientVersion, imgData }).catch(() => ({
        ok: false,
        cookies,
      }));
      cookies = attemptImg.cookies || cookies;
      xsrf = extractMediumXsrf(cookies) || xsrf;
      if (!attemptImg.ok && !attemptImg.blocked && attemptImg.authError) {
        await refreshMediumEditorContext().catch(() => {});
        attemptImg = await uploadMediumImage({ cookies, xsrf, clientVersion, imgData }).catch(() => ({
          ok: false,
          cookies,
        }));
        cookies = attemptImg.cookies || cookies;
        xsrf = extractMediumXsrf(cookies) || xsrf;
      }
      persistSession();
      if (attemptImg.blocked) throw new Error('MEDIUM_BLOCKED');
      if (attemptImg.authError) throw new Error('MEDIUM_SESSION_EXPIRED');
      if (attemptImg.ok && attemptImg.fileId) {
        uploadedImg = attemptImg;
      } else {
        addActivity('notice', `Medium image upload failed for "${cleanTitle}"; publishing text/link-only.`, {
          platform: 'medium',
          level: 'warning',
        });
      }
    }

    // 1. Create blank draft via Medium's internal GraphQL CreatePostMutation
    const createPostQuery = `mutation CreatePostMutation($input: CreatePostInput!) {
        createPost(input: $input) {
          id
          latestRev
          uniqueSlug
          mediumUrl
        }
      }`;
    let createRes = await callMediumGraphql('CreatePostMutation', createPostQuery, { input: {} }, '/new-story');
    let createdPost = createRes.json?.data?.createPost;
    createdPostId = createdPost?.id ? String(createdPost.id) : '';
    if (!createdPostId && !sawBlocked && !sawRateLimit) {
      await refreshMediumEditorContext().catch(() => {});
      sawAuthError = false;
      createRes = await callMediumGraphql('CreatePostMutation', createPostQuery, { input: {} }, '/new-story');
      createdPost = createRes.json?.data?.createPost;
      createdPostId = createdPost?.id ? String(createdPost.id) : '';
    }
    if (!createdPostId) {
      persistSession();
      if (sawBlocked) throw new Error('MEDIUM_BLOCKED');
      if (sawRateLimit) throw new Error('MEDIUM_RATE_LIMIT');
      if (sawAuthError) throw new Error('MEDIUM_SESSION_EXPIRED');
      throw new Error('MEDIUM_POST_FAILED');
    }

    const editRoute = `/p/${encodeURIComponent(createdPostId)}/edit`;
    const baseRev = typeof createdPost.latestRev === 'number' ? createdPost.latestRev : -1;

    // 2. Save article structure, featured image right at the top, and clickable link markups
    const saveDeltasQuery = `mutation SavePostDeltasMutation($input: SavePostDeltasInput!) {
        savePostDeltas(input: $input) {
          __typename
          ... on SavePostDeltasSuccess {
            latestRev
          }
        }
      }`;
    let saveRes = await callMediumGraphql(
      'SavePostDeltasMutation',
      saveDeltasQuery,
      {
        input: {
          postId: createdPostId,
          baseRev,
          deltas: buildMediumGraphqlDeltas(blocks, uploadedImg, cleanTitle, { includeFeaturedFlag: true }),
        },
      },
      editRoute
    );
    let saveResult = saveRes.json?.data?.savePostDeltas;
    let savedRev =
      saveResult && saveResult.__typename === 'SavePostDeltasSuccess' && typeof saveResult.latestRev === 'number'
        ? saveResult.latestRev
        : null;

    // Retry once with clean IMG metadata (still keeping the exact blog image at the top)
    if (savedRev === null && !sawBlocked && !sawAuthError && !sawRateLimit) {
      saveRes = await callMediumGraphql(
        'SavePostDeltasMutation',
        saveDeltasQuery,
        {
          input: {
            postId: createdPostId,
            baseRev,
            deltas: buildMediumGraphqlDeltas(blocks, uploadedImg, cleanTitle, { includeFeaturedFlag: false }),
          },
        },
        editRoute
      );
      saveResult = saveRes.json?.data?.savePostDeltas;
      savedRev =
        saveResult && saveResult.__typename === 'SavePostDeltasSuccess' && typeof saveResult.latestRev === 'number'
          ? saveResult.latestRev
          : null;
    }

    if (savedRev === null) {
      await callMediumGraphql(
        'DeletePostMutation',
        'mutation DeletePostMutation($targetPostId: ID!) { deletePost(targetPostId: $targetPostId) }',
        { targetPostId: createdPostId },
        editRoute
      ).catch(() => {});
      persistSession();
      if (sawBlocked) throw new Error('MEDIUM_BLOCKED');
      if (sawRateLimit) throw new Error('MEDIUM_RATE_LIMIT');
      if (sawAuthError) throw new Error('MEDIUM_SESSION_EXPIRED');
      throw new Error('MEDIUM_POST_FAILED');
    }

    // 3. Apply tags (best-effort)
    if (cleanTags.length > 0) {
      await callMediumGraphql(
        'SetPostTagsMutation',
        `mutation SetPostTagsMutation($targetPostId: ID!, $tagNames: [String!]!) {
          setPostTags(targetPostId: $targetPostId, tagNames: $tagNames) {
            id
          }
        }`,
        { targetPostId: createdPostId, tagNames: cleanTags },
        editRoute
      ).catch(() => {});
    }

    // 4. Set canonical URL back to original blog post (best-effort)
    if (canonicalUrl && isSafeHttpUrl(canonicalUrl)) {
      await callMediumGraphql(
        'UpdateCanonicalUrlMutation',
        `mutation UpdateCanonicalUrlMutation($input: UpdateCanonicalUrlInput!) {
          updateCanonicalUrl(input: $input) {
            __typename
          }
        }`,
        { input: { postId: createdPostId, url: canonicalUrl } },
        editRoute
      ).catch(() => {});
    }

    // 5. Publish the saved draft live to the user's Medium profile
    const publishQuery = `mutation PublishPostMutation($postId: ID!, $latestRev: Int, $title: String, $subtitle: String, $metaDescription: String) {
        publishPost(postId: $postId, latestRev: $latestRev, title: $title, subtitle: $subtitle, metaDescription: $metaDescription) {
          id
          title
          uniqueSlug
          mediumUrl
          latestRev
          firstPublishedAt
        }
      }`;
    let pubRes = await callMediumGraphql(
      'PublishPostMutation',
      publishQuery,
      {
        postId: createdPostId,
        latestRev: savedRev,
        title: cleanTitle,
        subtitle,
        metaDescription,
      },
      editRoute
    );
    let publishedPost = pubRes.json?.data?.publishPost;

    // If publish failed due to a stale revision after tags/canonical update, re-read latestRev and retry once
    if ((!publishedPost || !publishedPost.id) && !sawBlocked && !sawAuthError && !sawRateLimit) {
      let retryRev = savedRev;
      const revRes = await callMediumGraphql(
        'GetDraftRevisionQuery',
        'query GetDraftRevisionQuery($id: ID!) { post(id: $id) { id latestRev } }',
        { id: createdPostId },
        editRoute
      ).catch(() => null);
      const queriedRev = revRes?.json?.data?.post?.latestRev;
      if (typeof queriedRev === 'number') {
        retryRev = queriedRev;
      }
      pubRes = await callMediumGraphql(
        'PublishPostMutation',
        publishQuery,
        {
          postId: createdPostId,
          latestRev: retryRev,
          title: cleanTitle,
        },
        editRoute
      );
      publishedPost = pubRes.json?.data?.publishPost;
    }

    persistSession();

    if (publishedPost && publishedPost.id) {
      const url =
        typeof publishedPost.mediumUrl === 'string' && isSafeHttpUrl(publishedPost.mediumUrl)
          ? publishedPost.mediumUrl
          : typeof publishedPost.uniqueSlug === 'string' && publishedPost.uniqueSlug
            ? `https://medium.com/p/${encodeURIComponent(publishedPost.uniqueSlug)}`
            : typeof createdPost.mediumUrl === 'string' && isSafeHttpUrl(createdPost.mediumUrl)
              ? createdPost.mediumUrl
              : canonicalUrl;
      return { id: String(publishedPost.id), url };
    }

    // Clean up unpublished draft so failed attempts don't leave clutter
    await callMediumGraphql(
      'DeletePostMutation',
      'mutation DeletePostMutation($targetPostId: ID!) { deletePost(targetPostId: $targetPostId) }',
      { targetPostId: createdPostId },
      editRoute
    ).catch(() => {});
    persistSession();
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message === 'MEDIUM_BLOCKED' ||
        err.message === 'MEDIUM_SESSION_EXPIRED' ||
        err.message === 'MEDIUM_RATE_LIMIT' ||
        err.message === 'MEDIUM_POST_FAILED' ||
        err.message === 'MEDIUM_UNREACHABLE' ||
        err.message === 'NO_BLOG_IMAGE')
    ) {
      persistSession();
      throw err;
    }
    if (createdPostId) {
      await callMediumGraphql(
        'DeletePostMutation',
        'mutation DeletePostMutation($targetPostId: ID!) { deletePost(targetPostId: $targetPostId) }',
        { targetPostId: createdPostId },
        `/p/${encodeURIComponent(createdPostId)}/edit`
      ).catch(() => {});
    }
    persistSession();
    throw new Error('MEDIUM_POST_FAILED');
  }

  persistSession();
  if (sawBlocked) {
    throw new Error('MEDIUM_BLOCKED');
  }
  if (sawRateLimit) {
    throw new Error('MEDIUM_RATE_LIMIT');
  }
  if (sawAuthError) {
    throw new Error('MEDIUM_SESSION_EXPIRED');
  }
  throw new Error('MEDIUM_POST_FAILED');
}

// ---------------------------------------------------------------------------
// Direct Native Node.js HTTP Flipboard Client (Zero Playwright / Zero Browser)
// ---------------------------------------------------------------------------

function sanitizeCookieObject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const value = raw.value !== undefined && raw.value !== null ? String(raw.value).trim() : '';
  if (!name || !value) return null;
  if (/[\r\n;]/.test(name) || /[\r\n]/.test(value)) return null;

  const domain =
    typeof raw.domain === 'string' && raw.domain.trim() ? raw.domain.trim() : '.flipboard.com';
  if (!domain.toLowerCase().includes('flipboard')) {
    return null;
  }

  return {
    name,
    value,
    domain,
    path: typeof raw.path === 'string' && raw.path.startsWith('/') ? raw.path : '/',
  };
}

/**
 * Normalizes any uploaded/pasted Flipboard cookie format:
 * 1. Chrome Cookie-Editor / EditThisCookie JSON array
 * 2. Object with { cookies: [...] }
 * 3. Single cookie JSON object ({ name: 'flp_session', value: '...' } or { flp_session: '...' })
 * 4. Raw pasted cookie header ("flp_session=...; flp_csrf=...")
 * 5. Raw pasted flp_session token string
 */
function normalizeFlipboardCookies(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) {
    throw new Error('INVALID_COOKIE_INPUT');
  }

  let parsed = null;
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('INVALID_COOKIE_JSON');
    }
  }

  const byName = new Map();
  const addCookie = (cookie) => {
    const clean = sanitizeCookieObject(cookie);
    if (clean) {
      byName.set(clean.name, clean);
    }
  };

  if (parsed !== null) {
    if (Array.isArray(parsed)) {
      for (const item of parsed) addCookie(item);
    } else if (typeof parsed === 'object') {
      if (Array.isArray(parsed.cookies)) {
        for (const item of parsed.cookies) addCookie(item);
      } else if (typeof parsed.name === 'string' && parsed.value !== undefined) {
        addCookie(parsed);
      } else {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            addCookie({ name: k, value: v.trim(), domain: '.flipboard.com', path: '/' });
          }
        }
      }
    }
  } else {
    const cleanLine = text.replace(/^cookie:\s*/i, '').trim();
    if (cleanLine.includes('=')) {
      const pairs = cleanLine.split(';');
      for (const pair of pairs) {
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1).trim();
        if (name && value && !/\s/.test(name)) {
          addCookie({ name, value, domain: '.flipboard.com', path: '/' });
        }
      }
    } else if (!/\s/.test(cleanLine) && cleanLine.length >= 8) {
      addCookie({
        name: 'flp_session',
        value: cleanLine,
        domain: '.flipboard.com',
        path: '/',
      });
    }
  }

  const cookies = Array.from(byName.values());
  if (cookies.length === 0) {
    throw new Error('NO_FLIPBOARD_COOKIES');
  }
  return cookies;
}

function buildCookieHeader(cookies) {
  return cookies
    .filter((c) => c && c.name && c.value && !/[\r\n;]/.test(c.name) && !/[\r\n]/.test(c.value))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function mergeSetCookieHeaders(
  cookies,
  headers,
  defaultDomain = '.flipboard.com',
  expectedKeyword = ''
) {
  const setCookies =
    typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  if (!setCookies || setCookies.length === 0) return cookies;

  const keyword = String(expectedKeyword || '').toLowerCase();
  const map = new Map(cookies.map((c) => [c.name, c]));
  const nowMs = Date.now();

  for (const headerLine of setCookies) {
    const parts = String(headerLine || '').split(';');
    const firstPart = parts[0] || '';
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    if (!name || /[\r\n;]/.test(name) || /[\r\n]/.test(value)) continue;

    // Never overwrite or wipe a valid session cookie with empty/expired/deleted Set-Cookie responses
    if (!value || value.toLowerCase() === 'deleted' || value === '""') {
      continue;
    }

    let isExpired = false;
    let parsedDomain = '';
    let parsedPath = '/';
    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      const lower = attr.toLowerCase();
      if (lower.startsWith('max-age=')) {
        const secs = Number(attr.slice(8).trim());
        if (!Number.isNaN(secs) && secs <= 0) {
          isExpired = true;
          break;
        }
      } else if (lower.startsWith('expires=')) {
        const expMs = Date.parse(attr.slice(8).trim());
        if (!Number.isNaN(expMs) && expMs <= nowMs) {
          isExpired = true;
          break;
        }
      } else if (lower.startsWith('domain=')) {
        const d = attr.slice(7).trim();
        if (d) parsedDomain = d;
      } else if (lower.startsWith('path=')) {
        const p = attr.slice(5).trim();
        if (p.startsWith('/')) parsedPath = p;
      }
    }
    if (isExpired) continue;

    const existing = map.get(name);
    const domain =
      parsedDomain && (!keyword || parsedDomain.toLowerCase().includes(keyword))
        ? parsedDomain
        : existing?.domain && (!keyword || existing.domain.toLowerCase().includes(keyword))
          ? existing.domain
          : defaultDomain;

    map.set(name, { name, value, domain, path: parsedPath });
  }
  return Array.from(map.values());
}

function extractCsrfToken(cookies, bodyText = '') {
  const csrfCookieNames = ['flp_csrf', '_csrf', 'csrf', 'csrf_token', 'xsrf-token', 'csrftoken'];
  for (const cookie of cookies) {
    if (csrfCookieNames.includes(cookie.name.toLowerCase()) && cookie.value) {
      return cookie.value;
    }
  }

  if (bodyText) {
    const patterns = [
      /<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i,
      /<input[^>]+name=["'](?:_csrf|csrf|csrf_token)["'][^>]+value=["']([^"']+)["']/i,
      /"csrfToken"\s*:\s*"([^"]+)"/i,
      /"csrf_token"\s*:\s*"([^"]+)"/i,
      /"csrf"\s*:\s*"([^"]+)"/i,
    ];
    for (const pattern of patterns) {
      const match = bodyText.match(pattern);
      if (match && match[1]) {
        return match[1].trim();
      }
    }
  }

  return '';
}

function isFlipboardHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'flipboard.com' || host.endsWith('.flipboard.com');
  } catch {
    return false;
  }
}

async function flipboardFetch(
  initialUrl,
  {
    method = 'GET',
    cookies = [],
    csrfToken = '',
    accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    contentType = '',
    body = undefined,
    referer = 'https://flipboard.com/',
    xhr = false,
    maxRedirects = 5,
  } = {}
) {
  let currentUrl = initialUrl;
  let activeCookies = [...cookies];

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isFlipboardHost(currentUrl)) {
      throw new Error('FLIPBOARD_UNREACHABLE');
    }

    const headers = {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: accept,
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: referer,
      Cookie: buildCookieHeader(activeCookies),
    };

    if (method !== 'GET') {
      headers.Origin = 'https://flipboard.com';
    }
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    if (xhr) {
      headers['X-Requested-With'] = 'XMLHttpRequest';
    }
    if (csrfToken) {
      headers['X-CSRF-Token'] = csrfToken;
      headers['X-XSRF-Token'] = csrfToken;
    }

    const response = await fetch(currentUrl, {
      method: hop === 0 ? method : 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers,
      body: hop === 0 ? body : undefined,
    });

    activeCookies = mergeSetCookieHeaders(activeCookies, response.headers, '.flipboard.com', 'flipboard');

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        return {
          ok: false,
          status: response.status,
          finalUrl: currentUrl,
          text: '',
          contentType: response.headers.get('content-type') || '',
          cookies: activeCookies,
          isSignedOut: false,
        };
      }
      const nextUrl = new URL(location, currentUrl).toString();
      const lowerNext = nextUrl.toLowerCase();
      if (lowerNext.includes('/signin') || lowerNext.includes('/login')) {
        return {
          ok: false,
          status: 401,
          finalUrl: nextUrl,
          text: '',
          contentType: 'text/html',
          cookies: activeCookies,
          isSignedOut: true,
        };
      }
      currentUrl = nextUrl;
      continue;
    }

    const text = await response.text().catch(() => '');
    const lowerUrl = currentUrl.toLowerCase();
    const isSignedOut =
      response.status === 401 ||
      response.status === 403 ||
      lowerUrl.includes('/signin') ||
      lowerUrl.includes('/login');

    return {
      ok: response.ok,
      status: response.status,
      finalUrl: currentUrl,
      text,
      contentType: response.headers.get('content-type') || '',
      cookies: activeCookies,
      isSignedOut,
    };
  }

  throw new Error('FLIPBOARD_UNREACHABLE');
}

function isRealMagazineTarget(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.startsWith('flipboard/mag-') &&
    (trimmed.includes('%3Am%3A') || trimmed.includes(':m:'))
  );
}

function encodeFlipboardFormBody(params) {
  const parts = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) {
          parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`);
        }
      }
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  return parts.join('&');
}

function extractShortIdFromRemoteId(remoteid) {
  if (typeof remoteid !== 'string') return '';
  const match = remoteid.match(/^sid\/([a-z0-9]+)\//i);
  return match && match[1] ? match[1].toLowerCase() : '';
}

function extractUsernameFromRemoteId(remoteid) {
  if (typeof remoteid !== 'string') return '';
  const match = remoteid.match(/^sid\/[a-z0-9]+\/([a-zA-Z0-9._-]+)/i);
  return match && match[1] ? match[1] : '';
}

function addMagazineEntry(
  magMap,
  { id = '', magazineTarget = '', remoteid = '', name = '', slug = '', url = '' }
) {
  const cleanedName = cleanText(decodeHtmlEntities(name));
  if (
    !cleanedName ||
    cleanedName.length < 2 ||
    cleanedName.length > 120 ||
    UI_CHROME_LABELS.has(cleanedName.toLowerCase())
  ) {
    return;
  }
  const key = cleanedName.toLowerCase();
  const normalizedTarget = cleanText(magazineTarget) || (isRealMagazineTarget(id) ? cleanText(id) : '');
  const normalizedId = normalizedTarget || cleanText(id);
  const normalizedRemoteId = cleanText(remoteid);
  const normalizedSlug = cleanText(slug);
  const normalizedUrl =
    url && isFlipboardHost(url)
      ? url.trim()
      : normalizedSlug.startsWith('/@')
        ? `https://flipboard.com${normalizedSlug}`
        : '';
  const existing = magMap.get(key);
  if (!existing) {
    magMap.set(key, {
      id: normalizedId,
      magazineTarget: normalizedTarget,
      remoteid: normalizedRemoteId,
      name: cleanedName,
      slug: normalizedSlug,
      url: normalizedUrl,
    });
  } else {
    if (normalizedTarget && !isRealMagazineTarget(existing.magazineTarget)) {
      existing.magazineTarget = normalizedTarget;
      existing.id = normalizedTarget;
    } else if (!existing.id && normalizedId) {
      existing.id = normalizedId;
    }
    if (!existing.remoteid && normalizedRemoteId) existing.remoteid = normalizedRemoteId;
    if (!existing.slug && normalizedSlug) existing.slug = normalizedSlug;
    if (!existing.url && normalizedUrl) existing.url = normalizedUrl;
  }
}

function humanizeMagazineSlug(slugSegment) {
  const stripped = (slugSegment || '')
    .replace(/-[a-z0-9]{6,24}$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!stripped) return '';
  return stripped.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function parseFlipboardMagazineUrl(rawInput) {
  let candidate = (rawInput || '').trim();
  if (!candidate) return null;
  if (/^(?:www\.)?flipboard\.com\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  if (!/^https?:\/\//i.test(candidate)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('INVALID_MAGAZINE_URL');
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'flipboard.com' && !host.endsWith('.flipboard.com')) {
    throw new Error('INVALID_MAGAZINE_URL');
  }

  const canonicalUrl = `https://flipboard.com${parsed.pathname.replace(/\/+$/, '')}`;
  const pathParts = parsed.pathname.split('/').filter(Boolean);

  let owner = '';
  let slugSegment = '';
  if (pathParts.length >= 2 && pathParts[0].startsWith('@')) {
    owner = pathParts[0].slice(1);
    slugSegment = decodeURIComponent(pathParts[1]);
  } else if (pathParts.length >= 2 && pathParts[0].toLowerCase() === 'section') {
    slugSegment = decodeURIComponent(pathParts[1]);
  } else if (pathParts.length === 1 && !pathParts[0].startsWith('@')) {
    slugSegment = decodeURIComponent(pathParts[0]);
  } else {
    throw new Error('INVALID_MAGAZINE_URL');
  }

  const shortIdMatch = slugSegment.match(/-([a-z0-9]{6,24})$/i);
  const shortId = shortIdMatch ? shortIdMatch[1] : '';
  const id = shortId ? `flipboard/mag%2F${shortId}` : '';
  const slug = owner ? `/@${owner}/${slugSegment}` : `/${slugSegment}`;
  const fallbackName = humanizeMagazineSlug(slugSegment) || slugSegment;

  return {
    id,
    shortId,
    name: fallbackName,
    slug,
    url: canonicalUrl,
    owner,
  };
}

function extractSingleMagazineMetaFromHtml(html, expectedSlug = '') {
  if (!html || typeof html !== 'string') return { id: '', name: '' };

  let resolvedId = '';
  let resolvedName = '';

  const magMap = new Map();
  extractMagazinesFromHtml(html, magMap);
  if (expectedSlug) {
    const lowerSlug = expectedSlug.toLowerCase();
    for (const entry of magMap.values()) {
      if (entry.slug && entry.slug.toLowerCase().includes(lowerSlug)) {
        resolvedId = entry.id || resolvedId;
        resolvedName = entry.name || resolvedName;
        break;
      }
    }
  }

  if (!resolvedId) {
    const idPatterns = [
      /"(?:sectionId|remoteKey|magazineId|id)"\s*:\s*"(flipboard\/mag(?:%2F|\/)[^"]+)"/i,
      /"(?:sectionId|remoteKey)"\s*:\s*"([^"]*mag[^"]*)"/i,
    ];
    for (const pat of idPatterns) {
      const m = html.match(pat);
      if (m && m[1]) {
        resolvedId = cleanText(m[1]);
        break;
      }
    }
  }

  if (!resolvedName) {
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i) ||
      html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (ogMatch && ogMatch[1]) {
      const candidate = cleanText(decodeHtmlEntities(ogMatch[1]))
        .replace(/\s*\|\s*Flipboard.*$/i, '')
        .replace(/\s*on Flipboard.*$/i, '')
        .replace(/\s*by\s+@[^\s]+.*$/i, '')
        .trim();
      if (candidate && candidate.length >= 2 && !UI_CHROME_LABELS.has(candidate.toLowerCase())) {
        resolvedName = candidate;
      }
    }
  }

  return { id: resolvedId, name: resolvedName };
}

function matchMagazineInList(details, { magazineTarget = '', magazineId = '', magazineSlug = '', magazineUrl = '', magazineName = '' }) {
  if (!Array.isArray(details) || details.length === 0) return null;

  // 1. Exact real magazineTarget match
  const targetCandidate = isRealMagazineTarget(magazineTarget)
    ? magazineTarget.trim()
    : isRealMagazineTarget(magazineId)
      ? magazineId.trim()
      : '';
  if (targetCandidate) {
    const exactTarget = details.find(
      (m) => m.magazineTarget === targetCandidate || m.id === targetCandidate
    );
    if (exactTarget) return exactTarget;
  }

  // 2. Match by shortId embedded in URL/slug/id against remoteid (sid/<shortId>/<username>)
  const shortIdCandidates = [];
  for (const raw of [magazineUrl, magazineSlug, magazineId]) {
    if (!raw || typeof raw !== 'string') continue;
    const encodedMatch = raw.match(/mag(?:%2F|\/)([a-z0-9]{6,24})/i);
    if (encodedMatch && encodedMatch[1]) shortIdCandidates.push(encodedMatch[1].toLowerCase());
    const slugMatch = raw.match(/-([a-z0-9]{6,24})(?:[/?#]|$)/i);
    if (slugMatch && slugMatch[1]) shortIdCandidates.push(slugMatch[1].toLowerCase());
  }
  for (const shortId of shortIdCandidates) {
    const byShortId = details.find(
      (m) =>
        extractShortIdFromRemoteId(m.remoteid) === shortId ||
        (m.slug && m.slug.toLowerCase().includes(shortId)) ||
        (m.url && m.url.toLowerCase().includes(shortId))
    );
    if (byShortId) return byShortId;
  }

  // 3. Case-insensitive trimmed name match (also allow stripping trailing " | @user")
  const rawName = cleanText(magazineName).toLowerCase();
  const strippedName = rawName.replace(/\s*\|\s*@[^\s]+.*$/i, '').trim();
  if (rawName) {
    const byName = details.find((m) => {
      const candidate = cleanText(m.name).toLowerCase();
      return candidate === rawName || (strippedName && candidate === strippedName);
    });
    if (byName) return byName;
  }

  return null;
}

async function resolveManualMagazineInput(rawInput, sessionData = null) {
  const trimmed = cleanText(rawInput);
  if (!trimmed || trimmed.length > 300) {
    throw new Error('INVALID_MAGAZINE_INPUT');
  }

  let parsedUrl = null;
  try {
    parsedUrl = parseFlipboardMagazineUrl(trimmed);
  } catch (err) {
    throw err;
  }

  let finalId = parsedUrl ? parsedUrl.id : '';
  let finalTarget = '';
  let finalRemoteId = '';
  let finalName = parsedUrl ? parsedUrl.name : trimmed;
  let finalSlug = parsedUrl ? parsedUrl.slug : '';
  let finalUrl = parsedUrl ? parsedUrl.url : '';

  if (!parsedUrl && trimmed.length > 120) {
    throw new Error('INVALID_MAGAZINE_INPUT');
  }

  // First try resolving via Flipboard's real authenticated userInfo API for exact magazineTarget
  if (Array.isArray(sessionData?.cookies) && sessionData.cookies.length > 0) {
    try {
      const tokenRes = await fetchFlipboardCsrfToken(sessionData.cookies);
      const userInfoRes = await fetchFlipboardUserInfo(tokenRes.cookies, tokenRes.token);
      if (userInfoRes.authenticated && userInfoRes.magazineDetails.length > 0) {
        const matched = matchMagazineInList(userInfoRes.magazineDetails, {
          magazineId: finalId,
          magazineSlug: finalSlug,
          magazineUrl: finalUrl,
          magazineName: finalName,
        });
        if (matched) {
          return {
            id: matched.magazineTarget || matched.id || finalId,
            magazineTarget: matched.magazineTarget || '',
            remoteid: matched.remoteid || '',
            name: matched.name || finalName,
            slug: finalSlug || matched.slug || '',
            url: finalUrl || matched.url || '',
          };
        }
      }
    } catch {
      // Fall back to page lookup below
    }
  }

  // Best-effort lookup of the magazine page if a Flipboard URL was provided
  if (parsedUrl && isFlipboardHost(parsedUrl.url)) {
    try {
      const pageRes = await flipboardFetch(parsedUrl.url, {
        cookies: Array.isArray(sessionData?.cookies) ? sessionData.cookies : [],
        csrfToken: sessionData?.csrfToken || '',
        referer: 'https://flipboard.com/profile',
      });
      if (pageRes.ok && pageRes.text) {
        const meta = extractSingleMagazineMetaFromHtml(pageRes.text, parsedUrl.slug);
        if (meta.id && !finalTarget) finalId = meta.id;
        if (meta.name) finalName = meta.name;
      }
    } catch {
      // Fall back cleanly to URL-extracted slug/ID and readable name
    }
  }

  return {
    id: finalTarget || finalId,
    magazineTarget: finalTarget,
    remoteid: finalRemoteId,
    name: finalName,
    slug: finalSlug,
    url: finalUrl,
  };
}

function collectMagazinesFromJsonPayload(node, magMap, depth = 0) {
  if (!node || depth > 12) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectMagazinesFromJsonPayload(item, magMap, depth + 1);
    }
    return;
  }
  if (typeof node !== 'object') return;

  const rawId =
    (typeof node.id === 'string' && node.id) ||
    (typeof node.sectionId === 'string' && node.sectionId) ||
    (typeof node.magazineId === 'string' && node.magazineId) ||
    (typeof node.remoteKey === 'string' && node.remoteKey) ||
    '';
  const rawUrl =
    (typeof node.url === 'string' && node.url) ||
    (typeof node.permalink === 'string' && node.permalink) ||
    (typeof node.slug === 'string' && node.slug) ||
    '';
  const rawTitle = cleanText(node.title || node.name || node.sectionTitle || node.displayName);
  const typeLabel = String(
    node.__typename || node.type || node.itemType || node.sectionType || ''
  ).toLowerCase();

  const isMagazineObject =
    typeLabel.includes('magazine') ||
    rawId.includes('flipboard/mag') ||
    rawId.includes('mag%2F') ||
    (typeof node.rssUrl === 'string' && node.rssUrl.includes('flipboard')) ||
    /\/@[^/]+\/[^/?#]+/.test(rawUrl);

  if (isMagazineObject && rawTitle) {
    let normalizedSlug = rawUrl;
    let normalizedUrl = '';
    if (/^https?:\/\//i.test(rawUrl) && isFlipboardHost(rawUrl)) {
      normalizedUrl = rawUrl;
      try {
        normalizedSlug = new URL(rawUrl).pathname;
      } catch {
        normalizedSlug = '';
      }
    }
    addMagazineEntry(magMap, {
      id: rawId,
      name: rawTitle,
      slug: normalizedSlug,
      url: normalizedUrl,
    });
  }

  for (const key of Object.keys(node)) {
    const value = node[key];
    if (key.toLowerCase().includes('magazine') && Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          addMagazineEntry(magMap, { name: item });
        } else if (item && typeof item === 'object') {
          addMagazineEntry(magMap, {
            id: item.id || item.sectionId || item.magazineId || item.remoteKey || '',
            name: item.title || item.name || item.sectionTitle || '',
            slug: item.slug || item.url || '',
            url: typeof item.url === 'string' && isFlipboardHost(item.url) ? item.url : '',
          });
        }
      }
    }
    if (value && typeof value === 'object') {
      collectMagazinesFromJsonPayload(value, magMap, depth + 1);
    }
  }
}

function extractMagazinesFromHtml(html, magMap, knownUsername = '') {
  if (!html || typeof html !== 'string') return;

  // 1. Explicitly parse __NEXT_DATA__ JSON payload if present
  const nextDataMatch = html.match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (nextDataMatch && nextDataMatch[1]) {
    try {
      collectMagazinesFromJsonPayload(JSON.parse(nextDataMatch[1].trim()), magMap);
    } catch {
      // Continue with generic script parsing
    }
  }

  // 2. Parse embedded JSON script blocks (application/json, __INITIAL_STATE__, Apollo/GraphQL cache)
  const scriptTagRe = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptTagRe.exec(html)) !== null) {
    const scriptBody = (match[1] || '').trim();
    if (!scriptBody) continue;

    if (scriptBody.startsWith('{') || scriptBody.startsWith('[')) {
      try {
        const parsed = JSON.parse(scriptBody);
        collectMagazinesFromJsonPayload(parsed, magMap);
        continue;
      } catch {
        // Fall through to inline JSON extraction
      }
    }

    const stateAssignPatterns = [
      /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/,
      /window\.__PRELOADED_STATE__\s*=\s*(\{[\s\S]*?\});/,
      /window\.__APOLLO_STATE__\s*=\s*(\{[\s\S]*?\});/,
      /window\.__DATA__\s*=\s*(\{[\s\S]*?\});/,
    ];
    for (const pat of stateAssignPatterns) {
      const m = scriptBody.match(pat);
      if (m && m[1]) {
        try {
          collectMagazinesFromJsonPayload(JSON.parse(m[1]), magMap);
        } catch {
          // Ignore malformed inline script
        }
      }
    }

    // Also scan for Flipboard magazine JSON fragments ("id":"flipboard/mag..." ... "title":"...")
    const magIdPairs = scriptBody.matchAll(
      /"(?:id|sectionId|remoteKey|magazineId)"\s*:\s*"([^"]*mag[^"]*)"[^{}]{0,500}?"(?:title|name)"\s*:\s*"([^"]{2,120})"/gi
    );
    for (const pair of magIdPairs) {
      addMagazineEntry(magMap, { id: pair[1], name: pair[2] });
    }
    const titleFirstPairs = scriptBody.matchAll(
      /"(?:title|name)"\s*:\s*"([^"]{2,120})"[^{}]{0,500}?"(?:id|sectionId|remoteKey|magazineId)"\s*:\s*"([^"]*mag[^"]*)"/gi
    );
    for (const pair of titleFirstPairs) {
      addMagazineEntry(magMap, { id: pair[2], name: pair[1] });
    }
  }

  // 3. Parse logged-in Flipboard profile magazine links: <a href="/@username/mag-slug-id">Title</a>
  const anchorRe = /<a[^>]+href=["'](?:https?:\/\/flipboard\.com)?(\/@([^/"']+)\/([^/"'?#]+))["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((match = anchorRe.exec(html)) !== null) {
    const fullHref = match[1];
    const owner = match[2];
    const slug = match[3];
    if (knownUsername && owner.toLowerCase() !== knownUsername.toLowerCase()) continue;
    const rawInner = (match[4] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const idFromSlug = slug.match(/-([a-z0-9]{6,24})$/i)?.[1] || '';
    const candidateName = rawInner || humanizeMagazineSlug(slug);
    addMagazineEntry(magMap, {
      id: idFromSlug ? `flipboard/mag%2F${idFromSlug}` : '',
      name: candidateName,
      slug: fullHref,
      url: `https://flipboard.com${fullHref}`,
    });
  }
}

function extractFlipboardUsername(finalUrl, html) {
  const invalidNames = new Set(['username', 'null', 'undefined', 'true', 'false', 'me', 'profile']);
  const urlMatch = (finalUrl || '').match(/flipboard\.com\/@([a-zA-Z0-9._-]+)/i);
  if (urlMatch && urlMatch[1] && !invalidNames.has(urlMatch[1].toLowerCase())) {
    return urlMatch[1];
  }

  if (html) {
    const htmlPatterns = [
      /"screenName"\s*:\s*"([a-zA-Z0-9._-]+)"/i,
      /"userHandle"\s*:\s*"@?([a-zA-Z0-9._-]+)"/i,
      /flipboard\.com\/@([a-zA-Z0-9._-]+)(?:\/|["'])/i,
      /"username"\s*:\s*"([a-zA-Z0-9._-]+)"/i,
    ];
    for (const pat of htmlPatterns) {
      const m = html.match(pat);
      if (m && m[1] && !invalidNames.has(m[1].toLowerCase())) {
        return m[1];
      }
    }
  }
  return '';
}

async function fetchFlipboardCsrfToken(initialCookies) {
  let cookies = [...initialCookies];
  let token = extractCsrfToken(cookies);
  let isSignedOut = false;

  const tokenRes = await flipboardFetch('https://flipboard.com/api/token', {
    cookies,
    accept: 'application/json, text/plain, */*',
    xhr: true,
    referer: 'https://flipboard.com/',
  });
  cookies = tokenRes.cookies;
  isSignedOut = tokenRes.isSignedOut;

  if (tokenRes.ok && tokenRes.text) {
    try {
      const parsed = JSON.parse(tokenRes.text);
      if (parsed && parsed.success === true && typeof parsed.token === 'string' && parsed.token.trim()) {
        token = parsed.token.trim();
      }
    } catch {
      // Keep cookie-derived token fallback
    }
  }

  return { token, cookies, isSignedOut };
}

function buildMagazineUrlFromRemoteId(remoteid, title) {
  const shortId = extractShortIdFromRemoteId(remoteid);
  const owner = extractUsernameFromRemoteId(remoteid);
  if (!shortId || !owner) return { slug: '', url: '' };
  const slugBase = cleanText(decodeHtmlEntities(title || ''))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const slug = slugBase ? `/@${owner}/${slugBase}-${shortId}` : `/@${owner}/${shortId}`;
  return { slug, url: `https://flipboard.com${slug}` };
}

async function fetchFlipboardUserInfo(initialCookies, csrfToken = '') {
  let cookies = [...initialCookies];
  const res = await flipboardFetch('https://flipboard.com/api/flipboard/userInfo', {
    cookies,
    csrfToken,
    accept: 'application/json, text/plain, */*',
    xhr: true,
    referer: 'https://flipboard.com/',
  });
  cookies = res.cookies;

  if (res.isSignedOut) {
    return {
      authenticated: false,
      isSignedOut: true,
      cookies,
      username: '',
      magazineDetails: [],
    };
  }

  if (!res.ok || !res.text) {
    return {
      authenticated: false,
      isSignedOut: false,
      cookies,
      username: '',
      magazineDetails: [],
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    return {
      authenticated: false,
      isSignedOut: false,
      cookies,
      username: '',
      magazineDetails: [],
    };
  }

  const userInfo = parsed?.userInfo;
  if (!parsed || parsed.success !== true || !userInfo || typeof userInfo !== 'object') {
    return {
      authenticated: false,
      isSignedOut: false,
      cookies,
      username: '',
      magazineDetails: [],
    };
  }

  const magMap = new Map();
  let username = '';
  const allMags = [
    ...(Array.isArray(userInfo.magazines) ? userInfo.magazines : []),
    ...(Array.isArray(userInfo.contributorMagazines) ? userInfo.contributorMagazines : []),
  ];

  for (const mag of allMags) {
    if (!mag || typeof mag !== 'object') continue;
    const remoteid = typeof mag.remoteid === 'string' ? mag.remoteid.trim() : '';
    const magazineTarget =
      typeof mag.magazineTarget === 'string' && mag.magazineTarget.trim()
        ? mag.magazineTarget.trim()
        : typeof mag.joinTarget === 'string' && mag.joinTarget.trim()
          ? mag.joinTarget.trim()
          : '';
    const title = cleanText(decodeHtmlEntities(cleanText(mag.title || mag.name || '')));
    if (!username && remoteid) {
      username = extractUsernameFromRemoteId(remoteid);
    }
    const { slug, url } = buildMagazineUrlFromRemoteId(remoteid, title);
    addMagazineEntry(magMap, {
      id: magazineTarget || remoteid,
      magazineTarget,
      remoteid,
      name: title,
      slug,
      url,
    });
  }

  if (!username) {
    const candidate =
      (typeof userInfo.username === 'string' && userInfo.username.trim()) ||
      (typeof userInfo.screenName === 'string' && userInfo.screenName.trim()) ||
      '';
    if (candidate && candidate.toLowerCase() !== 'username') {
      username = candidate;
    }
  }

  return {
    authenticated: true,
    isSignedOut: false,
    cookies,
    username,
    magazineDetails: Array.from(magMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

async function verifyAndFetchFlipboardMagazines(initialCookies) {
  let cookies = [...initialCookies];
  let csrfToken = extractCsrfToken(cookies);
  let username = '';
  let authenticated = false;
  const magMap = new Map();

  // 1. Fetch real CSRF token from Flipboard
  const tokenRes = await fetchFlipboardCsrfToken(cookies);
  cookies = tokenRes.cookies;
  if (tokenRes.token) csrfToken = tokenRes.token;
  if (tokenRes.isSignedOut) {
    throw new Error('SESSION_EXPIRED');
  }

  // 2. Verify session & load ALL magazines with exact magazineTarget via real userInfo API
  const userInfoRes = await fetchFlipboardUserInfo(cookies, csrfToken);
  cookies = userInfoRes.cookies;
  if (userInfoRes.isSignedOut) {
    throw new Error('SESSION_EXPIRED');
  }
  if (userInfoRes.authenticated) {
    authenticated = true;
    username = userInfoRes.username || username;
    for (const mag of userInfoRes.magazineDetails) {
      addMagazineEntry(magMap, mag);
    }
  }

  // 3. Fallback to profile/popout HTML only if userInfo didn't confirm or returned 0 magazines
  if (!authenticated || magMap.size === 0) {
    try {
      const profileRes = await flipboardFetch('https://flipboard.com/profile', {
        cookies,
        csrfToken,
      });
      cookies = profileRes.cookies;
      if (profileRes.isSignedOut && !authenticated) {
        throw new Error('SESSION_EXPIRED');
      }
      if (profileRes.ok) {
        csrfToken = extractCsrfToken(cookies, profileRes.text) || csrfToken;
        if (!username) {
          username = extractFlipboardUsername(profileRes.finalUrl, profileRes.text);
        }
        const hasLoggedOutMarkers =
          /Log in to Flipboard|Sign in to Flipboard/i.test(profileRes.text) && !username;
        if (hasLoggedOutMarkers && !authenticated) {
          throw new Error('SESSION_EXPIRED');
        }
        if (username || profileRes.finalUrl.includes('/@')) {
          authenticated = true;
        }
        extractMagazinesFromHtml(profileRes.text, magMap, username);
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'SESSION_EXPIRED' && !authenticated) {
        throw err;
      }
    }
  }

  if (!authenticated) {
    throw new Error('SESSION_EXPIRED');
  }

  const magazineDetails = Array.from(magMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const magazines = magazineDetails.map((m) => m.name);

  return {
    username,
    csrfToken,
    cookies,
    magazines,
    magazineDetails,
  };
}

function persistResolvedMagazineTarget(accountId, magazineName, resolvedMag) {
  if (!accountId || !resolvedMag || !isRealMagazineTarget(resolvedMag.magazineTarget)) {
    return;
  }
  try {
    const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
    const account = accounts.find((acc) => acc.id === accountId);
    if (!account) return;
    const details = Array.isArray(account.magazineDetails) ? account.magazineDetails : [];
    const targetName = cleanText(magazineName).toLowerCase();
    let updated = false;
    for (const item of details) {
      const itemName = cleanText(item.name).toLowerCase();
      if (
        itemName === targetName ||
        (resolvedMag.remoteid && item.remoteid === resolvedMag.remoteid)
      ) {
        item.id = resolvedMag.magazineTarget;
        item.magazineTarget = resolvedMag.magazineTarget;
        if (resolvedMag.remoteid) item.remoteid = resolvedMag.remoteid;
        if (!item.slug && resolvedMag.slug) item.slug = resolvedMag.slug;
        if (!item.url && resolvedMag.url) item.url = resolvedMag.url;
        updated = true;
      }
    }
    if (updated) {
      account.magazineDetails = details;
      writeJsonAtomic(FLIPBOARD_ACCOUNTS_FILE, accounts);
    }
  } catch {
    // Non-fatal cache refresh
  }
}

function isFlipboardShareSuccess(response, targetMagazineTarget) {
  if (!response || !response.ok || !response.text) {
    return { ok: false, authError: Boolean(response?.isSignedOut) };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    return { ok: false, authError: false };
  }
  if (!parsed || parsed.success !== true) {
    const errMsg = String(parsed?.errormessage || parsed?.error || '').toLowerCase();
    const isAuth =
      parsed?.code === 401 ||
      parsed?.code === 403 ||
      errMsg.includes('unauth') ||
      errMsg.includes('login') ||
      errMsg.includes('sign in') ||
      errMsg.includes('csrf');
    return { ok: false, authError: isAuth };
  }
  const targetMap = parsed.targetResponses;
  if (targetMap && typeof targetMap === 'object' && targetMagazineTarget in targetMap) {
    const entry = targetMap[targetMagazineTarget];
    if (entry && typeof entry === 'object' && entry.success === false) {
      return { ok: false, authError: false };
    }
  }
  return { ok: true, authError: false };
}

async function flipPostToFlipboard({
  sessionPath,
  accountId = '',
  magazineName,
  magazineId = '',
  magazineTarget = '',
  magazineSlug = '',
  magazineUrl = '',
  postUrl,
  postTitle,
  imageUrl = '',
  comment = '',
}) {
  const sessionData = readJson(sessionPath, null);
  if (!sessionData || !Array.isArray(sessionData.cookies) || sessionData.cookies.length === 0) {
    throw new Error('SESSION_EXPIRED');
  }

  let cookies = sessionData.cookies;
  let username = sessionData.username || '';

  // 1. Always fetch a fresh live CSRF token from Flipboard
  const tokenRes = await fetchFlipboardCsrfToken(cookies);
  cookies = tokenRes.cookies;
  const csrfToken = tokenRes.token || sessionData.csrfToken || extractCsrfToken(cookies);
  if (tokenRes.isSignedOut) {
    throw new Error('SESSION_EXPIRED');
  }

  // 2. Ensure we have a real Flipboard magazineTarget (flipboard/mag-...%3Am%3A<id>)
  let targetMagazineTarget = isRealMagazineTarget(magazineTarget)
    ? magazineTarget.trim()
    : isRealMagazineTarget(magazineId)
      ? magazineId.trim()
      : '';

  if (!targetMagazineTarget) {
    const userInfoRes = await fetchFlipboardUserInfo(cookies, csrfToken);
    cookies = userInfoRes.cookies;
    if (userInfoRes.isSignedOut) {
      throw new Error('SESSION_EXPIRED');
    }
    if (userInfoRes.username) {
      username = userInfoRes.username;
    }
    const matched = matchMagazineInList(userInfoRes.magazineDetails, {
      magazineTarget,
      magazineId,
      magazineSlug,
      magazineUrl,
      magazineName,
    });
    if (matched && isRealMagazineTarget(matched.magazineTarget)) {
      targetMagazineTarget = matched.magazineTarget;
      persistResolvedMagazineTarget(accountId, magazineName, matched);
    }
  }

  if (!targetMagazineTarget) {
    writeJsonAtomic(sessionPath, {
      ...sessionData,
      cookies,
      csrfToken,
      username,
    });
    throw new Error('MAGAZINE_NOT_FOUND');
  }

  const refererUrl = `https://flipboard.com/bookmarklet/popout?v=2&url=${encodeURIComponent(
    postUrl
  )}&title=${encodeURIComponent(postTitle)}`;

  // Graceful image fallback: NEVER skip a Flipboard post if image is missing or fails
  let verifiedImg = null;
  try {
    verifiedImg = await resolveVerifiedBlogImage({
      imageUrl,
      postUrl,
      maxBytes: MAX_BLOG_IMAGE_BYTES,
    });
  } catch {
    verifiedImg = null;
  }
  const featuredImageUrl = verifiedImg
    ? verifiedImg.sourceUrl || verifiedImg.url || upgradeBloggerImageUrl(imageUrl, 1600)
    : '';
  if (!featuredImageUrl) {
    addActivity('notice', `Flipboard image missing for "${postTitle}"; flipping link-only.`, {
      platform: 'flipboard',
      level: 'warning',
    });
  }

  // Prefer in-memory Playwright storageState when available
  const storageState = isPlaywrightStorageStateValid(sessionData.storageState)
    ? sessionData.storageState
    : cookiesToStorageState(cookies, '.flipboard.com');

  if (storageState) {
    try {
      const pwRes = await publishToFlipboardPlaywright({
        storageState,
        postUrl,
        title: postTitle,
        comment: typeof comment === 'string' ? comment.trim().slice(0, 500) : '',
        magazineId: targetMagazineTarget,
        magazineUrl,
      });
      if (pwRes.storageState) {
        writeJsonAtomic(sessionPath, {
          ...sessionData,
          storageState: pwRes.storageState,
          cookies: storageStateToCookies(pwRes.storageState),
          csrfToken,
          username,
        });
      }
      return { ok: true, usedPlaywright: true };
    } catch (pwErr) {
      if (pwErr?.code === 'NEEDS_REAUTH') {
        const err = new Error('SESSION_EXPIRED');
        err.httpStatus = pwErr.httpStatus || 401;
        err.reason = pwErr.reason;
        throw err;
      }
      if (pwErr?.message !== 'PLAYWRIGHT_UNAVAILABLE' && pwErr?.message !== 'PLAYWRIGHT_CHROMIUM_MISSING') {
        // Fall through to HTTP share endpoints below on non-auth Playwright glitches
      }
    }
  }

  const cleanComment = typeof comment === 'string' ? comment.trim().slice(0, 500) : '';

  // 3. Flip via Flipboard's real production endpoints, passing the exact high-res featured image
  const attempts = [
    {
      url: 'https://flipboard.com/api/social/shareWithCustomization',
      body: encodeFlipboardFormBody({
        url: postUrl,
        target: targetMagazineTarget,
        _csrf: csrfToken,
        image_url: featuredImageUrl,
        ...(cleanComment ? { comment: cleanComment } : {}),
        customizations: JSON.stringify({
          title: postTitle,
          imageUrl: featuredImageUrl,
          image: { url: featuredImageUrl },
          ...(cleanComment ? { caption: cleanComment } : {}),
        }),
      }),
    },
    {
      url: 'https://flipboard.com/api/social/shareWithComment',
      body: encodeFlipboardFormBody({
        url: postUrl,
        target: targetMagazineTarget,
        _csrf: csrfToken,
        image_url: featuredImageUrl,
        ...(cleanComment ? { comment: cleanComment } : {}),
      }),
    },
  ];

  let uploaded = false;
  let sawAuthError = false;

  for (const attempt of attempts) {
    try {
      const postRes = await flipboardFetch(attempt.url, {
        method: 'POST',
        cookies,
        csrfToken,
        accept: 'application/json, text/plain, */*',
        contentType: 'application/x-www-form-urlencoded',
        body: attempt.body,
        referer: refererUrl,
        xhr: true,
      });
      cookies = postRes.cookies;

      const check = isFlipboardShareSuccess(postRes, targetMagazineTarget);
      if (check.ok) {
        uploaded = true;
        break;
      }
      if (check.authError) {
        sawAuthError = true;
      }
    } catch {
      // Try next endpoint candidate
    }
  }

  // Persist refreshed cookies, CSRF token, and verified username back to session file
  writeJsonAtomic(sessionPath, {
    ...sessionData,
    cookies,
    csrfToken,
    username,
  });

  if (!uploaded) {
    if (sawAuthError) {
      throw new Error('SESSION_EXPIRED');
    }
    throw new Error('FLIP_REQUEST_FAILED');
  }
}

function toFriendlyErrorMessage(err) {
  const code = err instanceof Error ? err.message : '';
  if (code === 'INVALID_COOKIE_INPUT') {
    return 'Please paste your Flipboard session cookie or drop a cookie JSON file.';
  }
  if (code === 'INVALID_COOKIE_JSON') {
    return 'That JSON could not be read. Export cookies as JSON from Chrome Cookie Editor and try again.';
  }
  if (code === 'NO_FLIPBOARD_COOKIES') {
    return 'No Flipboard cookies were found in the data you provided. Export cookies while logged in on flipboard.com.';
  }
  if (code === 'SESSION_EXPIRED') {
    return 'This Flipboard cookie is signed out or expired. Copy a fresh cookie from flipboard.com and try again.';
  }
  if (code === 'INVALID_MAGAZINE_URL') {
    return 'Please enter a valid Flipboard magazine URL (for example, https://flipboard.com/@username/magazine-name) or just type the magazine name.';
  }
  if (code === 'INVALID_MAGAZINE_INPUT') {
    return 'Please enter a Flipboard magazine URL or magazine name.';
  }
  if (code === 'MAGAZINE_NOT_FOUND') {
    return 'Could not match that magazine on Flipboard. Add the full Flipboard magazine URL in Setup.';
  }
  if (code === 'FLIPBOARD_UNREACHABLE') {
    return 'Could not reach Flipboard right now. Please try again in a moment.';
  }
  if (code === 'FLIP_REQUEST_FAILED') {
    return 'Flipboard did not accept the upload request right now. Will try again on the next check.';
  }
  if (code === 'NO_SUBSTACK_COOKIES') {
    return 'No Substack cookies were found. Export your cookies as JSON while logged in on substack.com.';
  }
  if (code === 'SUBSTACK_SESSION_EXPIRED') {
    return 'This Substack cookie is signed out or expired. Copy a fresh Cookie-Editor JSON from substack.com.';
  }
  if (code === 'SUBSTACK_BLOCKED') {
    return 'Substack temporarily blocked the automated Note request. Will try again on the next check.';
  }
  if (code === 'SUBSTACK_POST_FAILED') {
    return 'Substack did not accept the Note right now. Check your session cookie and try again.';
  }
  if (code === 'SUBSTACK_UNREACHABLE') {
    return 'Could not reach Substack right now. Please try again in a moment.';
  }
  if (code === 'NO_MEDIUM_COOKIES') {
    return 'No Medium cookies were found. Export your cookies as JSON while logged in on medium.com.';
  }
  if (code === 'MEDIUM_MISSING_SID_UID') {
    return 'Your Medium cookie export must include both "sid" and "uid". Export a fresh Cookie-Editor JSON while signed in on medium.com.';
  }
  if (code === 'MEDIUM_SESSION_EXPIRED') {
    return 'This Medium cookie is signed out or expired. Export a fresh Cookie-Editor JSON from medium.com.';
  }
  if (code === 'MEDIUM_BLOCKED') {
    return 'Medium blocked the automated request right now. Please try again in a moment.';
  }
  if (code === 'MEDIUM_RATE_LIMIT') {
    return 'Medium asked us to slow down (daily or rate limit reached). Will retry automatically later.';
  }
  if (code === 'MEDIUM_POST_FAILED') {
    return 'Medium did not accept the published article right now. Will retry on the next check.';
  }
  if (code === 'MEDIUM_UNREACHABLE') {
    return 'Could not reach Medium right now. Please try again in a moment.';
  }
  if (code === 'BLUESKY_EMPTY_CREDENTIALS') {
    return 'Please paste your Bluesky JSON credentials or upload a JSON file.';
  }
  if (code === 'BLUESKY_INVALID_JSON') {
    return 'That Bluesky JSON could not be read. Check the JSON format and try again.';
  }
  if (code === 'BLUESKY_INVALID_CREDENTIALS') {
    return 'Include {"identifier": "handle.bsky.social", "password": "app-password"} or a valid Bluesky session JSON.';
  }
  if (code === 'BLUESKY_AUTH_FAILED' || code === 'BLUESKY_SESSION_EXPIRED') {
    return 'Bluesky could not sign in with those credentials. Check your handle and App Password.';
  }
  if (code === 'BLUESKY_POST_FAILED') {
    return 'Bluesky did not accept the post right now. Please try again in a moment.';
  }
  if (code === 'BLUESKY_UNREACHABLE') {
    return 'Could not reach Bluesky right now. Please try again in a moment.';
  }
  if (code === 'GEMINI_KEY_MISSING' || code === 'GEMINI_AUTH_ERROR') {
    return 'Gemini AI is not ready yet. Please check your Gemini API key in Settings > Secrets.';
  }
  if (code === 'GEMINI_RATE_LIMIT') {
    return 'Gemini AI is temporarily busy. Please try again in a moment.';
  }
  if (code === 'GEMINI_FAILED' || code === 'GEMINI_EMPTY_RESPONSE') {
    return 'Gemini AI could not write the post text right now. Please try again in a moment.';
  }
  if (code === 'NO_BLOG_IMAGE') {
    return 'Skipped — no blog image found for this post.';
  }
  if (code === 'INVALID_URL' || code === 'BLOCKED_URL') {
    return 'Please enter a valid public Blogger blog web address.';
  }
  if (code === 'BLOG_UNREACHABLE' || code === 'FEED_NOT_FOUND') {
    return 'Could not read posts from this Blogger URL. Make sure the blog is public.';
  }
  return 'Could not complete that step right now. Please try again.';
}

async function processFlipQueue({ triggeredByCheck = false } = {}) {
  if (isFlipProcessing) return;
  isFlipProcessing = true;

  try {
    const settings = readSettings();
    const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
    const blogs = readJson(CONFIG_FILE, []);
    const posted = readJson(POSTED_FILE, {});
    const rawQueue = readJson(QUEUE_FILE, []);
    const accountsById = new Map(accounts.map((acc) => [acc.id, acc]));
    const startDateMs = getStartDateMs(settings);

    const queue = pruneQueue(rawQueue, {
      blogs,
      accountsById,
      posted,
      startDateMs,
      startDate: settings.startDate,
    });
    if (queue.length !== rawQueue.length) {
      writeJsonAtomic(QUEUE_FILE, queue);
    }

    if (queue.length === 0) {
      return;
    }

    const now = Date.now();
    // Rule 1: Do NOT start flipping until current time reaches 00:00:00 of the chosen Start Date
    if (startDateMs !== null && now < startDateMs) {
      if (triggeredByCheck) {
        addActivityOnce(
          'waiting',
          `Waiting until ${formatHumanDate(settings.startDate)} before starting automation...`
        );
      }
      return;
    }

    // Rule 2: Enforce a strict 20-minute cooldown between every post flip
    const lastFlipMs = getEffectiveLastFlipMs(settings, posted);
    const nextAllowedAt = lastFlipMs > 0 ? lastFlipMs + FLIP_COOLDOWN_MS : 0;
    if (nextAllowedAt > now) {
      if (triggeredByCheck) {
        const remainingMins = Math.max(1, Math.ceil((nextAllowedAt - now) / 60000));
        addActivityOnce(
          'waiting',
          `Waiting ${remainingMins} ${
            remainingMins === 1 ? 'minute' : 'minutes'
          } before flipping the next post to keep account safe... (${queue.length} queued)`
        );
      }
      return;
    }

    const nextIndex = queue.findIndex((entry) => !entry.retryAfter || now >= Number(entry.retryAfter));
    if (nextIndex === -1) {
      return;
    }

    const item = queue[nextIndex];
    const account = accountsById.get(item.accountId);
    if (!account) {
      queue.splice(nextIndex, 1);
      writeJsonAtomic(QUEUE_FILE, queue);
      return;
    }

    if (isAccountNeedsReauth(account)) {
      return;
    }

    let sessionPath;
    try {
      sessionPath = resolveSessionPath(account.sessionFile);
      if (!hasSessionInMemory(sessionPath)) {
        addActivity(
          'notice',
          `Session missing in Supabase for ${account.name}. Please reconnect this account.`,
          { platform: 'flipboard', level: 'warning' }
        );
        const filtered = queue.filter((q) => q.accountId !== account.id);
        writeJsonAtomic(QUEUE_FILE, filtered);
        return;
      }
    } catch {
      queue.splice(nextIndex, 1);
      writeJsonAtomic(QUEUE_FILE, queue);
      return;
    }

    const magazineDetail = Array.isArray(account.magazineDetails)
      ? account.magazineDetails.find(
          (m) => m.name && m.name.toLowerCase() === item.magazineName.toLowerCase()
        )
      : null;

    try {
      let captionComment = '';
      if (settings.geminiFlipboardHashtags) {
        captionComment = await generateFlipboardHashtags({
          title: item.postTitle,
          excerpt: item.excerpt || item.postTitle,
        });
      }

      await withNetworkRetry(
        () =>
          flipPostToFlipboard({
            sessionPath,
            accountId: account.id,
            magazineName: item.magazineName,
            magazineId: magazineDetail?.id || '',
            magazineTarget: magazineDetail?.magazineTarget || magazineDetail?.id || '',
            magazineSlug: magazineDetail?.slug || '',
            magazineUrl: magazineDetail?.url || '',
            postUrl: item.postUrl,
            postTitle: item.postTitle,
            imageUrl: item.imageUrl || '',
            comment: captionComment,
          }),
        { maxRetries: 3, baseDelayMs: 2000 }
      );
      void syncAccountToSupabase('flipboard', account);

      const completedAt = Date.now();
      const prev = posted[item.recordKey];
      posted[item.recordKey] = {
        blogId: item.blogId,
        postUrl: item.postUrl,
        postTitle: item.postTitle,
        accountId: account.id,
        accountName: account.name,
        magazineName: item.magazineName,
        flipCount: item.nextCount,
        maxFlips: item.maxFlips,
        lastFlippedAt: completedAt,
        timestamps: [
          ...(Array.isArray(prev?.timestamps) ? prev.timestamps : []),
          new Date(completedAt).toISOString(),
        ],
      };
      writeJsonAtomic(POSTED_FILE, posted);

      // Persist cooldown timestamp so restarts strictly keep the 20-minute gap
      writeJsonAtomic(SETTINGS_FILE, {
        ...settings,
        lastFlipCompletedAt: completedAt,
      });

      queue.splice(nextIndex, 1);
      writeJsonAtomic(QUEUE_FILE, queue);

      addActivity(
        'uploaded',
        `Uploaded to "${item.magazineName}" on ${account.name} (${item.nextCount}/${item.maxFlips})`
      );

      if (queue.length > 0) {
        addActivity(
          'waiting',
          `Waiting 20 minutes before flipping the next post to keep account safe... (${queue.length} queued)`
        );
      } else {
        addActivityOnce('waiting', 'Waiting for next 10-minute check...');
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'SESSION_EXPIRED') {
        await markAccountNeedsReauth('flipboard', account, err?.httpStatus || 401, err?.reason || 'Flipboard session expired');
        const filtered = queue.filter((q) => q.accountId !== account.id);
        writeJsonAtomic(QUEUE_FILE, filtered);
        return;
      }
      if (code === 'NO_BLOG_IMAGE') {
        addActivity('notice', `Skipped "${item.postTitle}" — no blog image found`);
        queue.splice(nextIndex, 1);
        writeJsonAtomic(QUEUE_FILE, queue);
        return;
      }
      if (code === 'MAGAZINE_NOT_FOUND') {
        addActivity(
          'notice',
          `Could not find "${item.magazineName}" on ${account.name}. Add the magazine URL in Setup.`
        );
        const filtered = queue.filter(
          (q) => !(q.accountId === account.id && q.magazineName === item.magazineName)
        );
        writeJsonAtomic(QUEUE_FILE, filtered);
        return;
      }

      // Defer failed item to back of queue so we never hammer Flipboard
      queue.splice(nextIndex, 1);
      queue.push({
        ...item,
        retryAfter: Date.now() + RETRY_DELAY_MS,
      });
      writeJsonAtomic(QUEUE_FILE, queue);

      addActivity(
        'notice',
        `Could not upload "${item.postTitle}" to "${item.magazineName}". Will try again next check.`
      );
    }
  } finally {
    isFlipProcessing = false;
  }
}

async function runAutomationCycle() {
  if (isCycleRunning) return;
  isCycleRunning = true;

  try {
    const settings = readSettings();
    const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
    const blogs = readJson(CONFIG_FILE, []);
    const posted = readJson(POSTED_FILE, {});
    const accountsById = new Map(accounts.map((acc) => [acc.id, acc]));
    const startDateMs = getStartDateMs(settings);
    let queue = pruneQueue(readJson(QUEUE_FILE, []), {
      blogs,
      accountsById,
      posted,
      startDateMs,
      startDate: settings.startDate,
    });

    const enabledBlogs = blogs.filter((b) => b.enabled);
    const now = Date.now();
    let skipFlipboardSection = enabledBlogs.length === 0;
    if (enabledBlogs.length === 0) {
      writeJsonAtomic(QUEUE_FILE, []);
    } else if (startDateMs !== null && now < startDateMs) {
      writeJsonAtomic(QUEUE_FILE, queue);
      addActivityOnce(
        'waiting',
        `Waiting until ${formatHumanDate(settings.startDate)} before starting Flipboard automation...`
      );
      skipFlipboardSection = true;
    }

    let configChanged = false;
    let newlyQueuedCount = 0;
    const queuedKeys = new Set(queue.map((q) => `${q.recordKey}::${q.nextCount}`));

    if (!skipFlipboardSection) {

    for (const blog of enabledBlogs) {
      const account = accountsById.get(blog.accountId);
      if (!account) {
        addActivity('notice', `Skipped ${blog.blogName} because its Flipboard account was removed.`);
        continue;
      }

      try {
        const sessionPath = resolveSessionPath(account.sessionFile);
        if (!hasSessionInMemory(sessionPath)) {
          addActivity(
            'notice',
            `Session missing in Supabase for ${account.name}. Please reconnect this account.`,
            { platform: 'flipboard', level: 'warning' }
          );
          continue;
        }
      } catch {
        continue;
      }

      addActivity('checking', `Checking ${blog.blogName} for new posts...`);

      let feed;
      try {
        feed = await fetchBloggerPosts(blog.blogUrl);
        if (feed.blogName && feed.blogName !== blog.blogName) {
          blog.blogName = feed.blogName;
          configChanged = true;
        }
      } catch {
        addActivity('notice', `Could not reach ${blog.blogName} right now. Will retry on the next check.`);
        continue;
      }

      const maxFlips = blog.flipMode === 3 ? 3 : 1;
      const eligiblePosts = [];
      let skippedOlderCount = 0;

      for (const post of feed.posts) {
        const publishedMs = parsePostPublishedMs(post.publishedAt);
        // Rule 1: Strictly ignore all posts published BEFORE 00:00:00 of the chosen Start Date
        if (!isPostOnOrAfterStartDate(post.publishedAt, publishedMs, settings.startDate)) {
          skippedOlderCount += 1;
          continue;
        }

        const recordKey = `${blog.id}::${post.url}`;
        const existing = posted[recordKey];

        if (!existing) {
          eligiblePosts.push({ post, publishedMs, recordKey, nextCount: 1, isNew: true });
        } else if (
          existing.flipCount < maxFlips &&
          now - Number(existing.lastFlippedAt || 0) >= FIVE_HOURS_MS
        ) {
          eligiblePosts.push({
            post,
            publishedMs,
            recordKey,
            nextCount: existing.flipCount + 1,
            isNew: false,
          });
        }
      }

      if (skippedOlderCount > 0 && settings.startDate) {
        addActivityOnce(
          'notice',
          `Skipped ${skippedOlderCount} older ${
            skippedOlderCount === 1 ? 'post' : 'posts'
          } from ${blog.blogName} published before ${formatHumanDate(settings.startDate)}.`
        );
      }

      // Queue oldest eligible posts first so chronological order is preserved
      eligiblePosts.sort((a, b) => (a.publishedMs || 0) - (b.publishedMs || 0));

      for (const item of eligiblePosts) {
        const dedupeKey = `${item.recordKey}::${item.nextCount}`;
        if (queuedKeys.has(dedupeKey)) continue;

        queuedKeys.add(dedupeKey);
        queue.push({
          recordKey: item.recordKey,
          blogId: blog.id,
          blogName: blog.blogName,
          accountId: account.id,
          accountName: account.name,
          magazineName: blog.magazineName,
          postUrl: item.post.url,
          postTitle: item.post.title,
          imageUrl: item.post.imageUrl || '',
          excerpt: item.post.excerpt || '',
          publishedAt: item.post.publishedAt || '',
          publishedMs: item.publishedMs,
          nextCount: item.nextCount,
          maxFlips,
          isNew: item.isNew,
          queuedAt: Date.now(),
        });
        newlyQueuedCount += 1;

        if (item.isNew) {
          addActivity('found', `New post found for Flipboard: "${item.post.title}"`);
        } else {
          addActivity('found', `Next scheduled Flipboard upload ready: "${item.post.title}"`);
        }
      }
    }
    }

    if (configChanged) {
      writeJsonAtomic(CONFIG_FILE, blogs);
    }

    if (!skipFlipboardSection) {
      queue = pruneQueue(queue, {
        blogs,
        accountsById,
        posted,
        startDateMs,
        startDate: settings.startDate,
      });
      writeJsonAtomic(QUEUE_FILE, queue);

      if (newlyQueuedCount > 1) {
        addActivity(
          'waiting',
          `Queued ${newlyQueuedCount} Flipboard posts to flip 1 at a time with a 20-minute safety gap.`
        );
      }

      // Attempt to flip AT MOST ONE post if the 20-minute cooldown has elapsed
      try {
        await processFlipQueue({ triggeredByCheck: true });
      } catch {
        addActivity('notice', 'Flipboard check hit a temporary error and will retry next cycle.');
      }
    }

    // -----------------------------------------------------------------
    // Substack Notes RSS check (2-hour spacing queue + Gemini summary)
    // -----------------------------------------------------------------
    try {
      await checkSubstackBlogsForNewPosts();
      await processSubstackQueue({ triggeredByCheck: true });
    } catch {
      addActivity('notice', 'Substack check hit a temporary error and will retry next cycle.');
    }

    // -----------------------------------------------------------------
    // Medium RSS check (1 latest post published today per blog, 6h gap)
    // -----------------------------------------------------------------
    try {
      await processMediumDailyPosts();
    } catch {
      addActivity('notice', 'Medium check hit a temporary error and will retry next cycle.');
    }

    // -----------------------------------------------------------------
    // Bluesky 30-Day Warm-Up & Day 21+ Balanced RSS Engine
    // -----------------------------------------------------------------
    try {
      await processBlueskyPosts();
    } catch {
      addActivity('notice', 'Bluesky check hit a temporary error and will retry next cycle.');
    }

    const remainingFlipQueue = readJson(QUEUE_FILE, []);
    const remainingSubstackQueue = readJson(SUBSTACK_QUEUE_FILE, []);
    if (remainingFlipQueue.length === 0 && remainingSubstackQueue.length === 0) {
      addActivityOnce('waiting', 'Waiting for next 10-minute check...');
    }
  } catch {
    addActivity('notice', 'Scheduler hit a temporary error and will retry on the next 10-minute check.');
  } finally {
    isCycleRunning = false;
  }
}

function pruneSubstackQueue(queue, { blogs, accountsById, posted }) {
  const enabledBlogsById = new Map(
    (Array.isArray(blogs) ? blogs : []).filter((b) => b && b.enabled).map((b) => [b.id, b])
  );
  const seen = new Set();
  const kept = [];

  for (const item of Array.isArray(queue) ? queue : []) {
    if (!item || typeof item !== 'object') continue;
    const blog = enabledBlogsById.get(item.blogId);
    if (!blog) continue;
    if (!accountsById.has(item.accountId)) continue;
    if (blog.accountId !== item.accountId) continue;
    const recordKey = item.recordKey || `substack::${item.blogId}::${item.postUrl}`;
    if (seen.has(recordKey)) continue;
    if (posted?.[recordKey]) continue;

    const publishedMs =
      typeof item.publishedMs === 'number' && Number.isFinite(item.publishedMs)
        ? item.publishedMs
        : parsePostPublishedMs(item.publishedAt);
    if (!isPostOnOrAfterStartDate(item.publishedAt, publishedMs, blog.startDate)) {
      continue;
    }

    seen.add(recordKey);
    kept.push({ ...item, recordKey, publishedMs });
  }
  return kept;
}

async function checkSubstackBlogsForNewPosts() {
  const accounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
  const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
  const posted = readJson(POSTED_FILE, {});
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  let queue = pruneSubstackQueue(readJson(SUBSTACK_QUEUE_FILE, []), { blogs, accountsById, posted });

  const enabledBlogs = blogs.filter((b) => b.enabled);
  if (enabledBlogs.length === 0) {
    if (queue.length > 0) writeJsonAtomic(SUBSTACK_QUEUE_FILE, []);
    return;
  }

  const now = Date.now();
  let blogsChanged = false;
  const queuedKeys = new Set(queue.map((q) => q.recordKey));

  for (const blog of enabledBlogs) {
    const account = accountsById.get(blog.accountId);
    if (!account) continue;
    const blogStartMs = getStartOfDayMs(blog.startDate);
    if (blogStartMs !== null && now < blogStartMs) {
      addActivityOnce(
        'waiting',
        `Substack Notes for ${blog.blogName} paused until ${formatHumanDate(blog.startDate)}.`
      );
      continue;
    }

    addActivity('checking', `Checking ${blog.blogName} for Substack Notes...`);
    let feed;
    try {
      feed = await fetchBloggerPosts(blog.blogUrl);
      if (feed.blogName && feed.blogName !== blog.blogName) {
        blog.blogName = feed.blogName;
        blogsChanged = true;
      }
    } catch {
      addActivity('notice', `Could not reach ${blog.blogName} for Substack Notes right now.`);
      continue;
    }

    let skippedOlderCount = 0;
    const candidates = feed.posts
      .map((post) => ({ post, publishedMs: parsePostPublishedMs(post.publishedAt) }))
      .filter(({ post, publishedMs }) => {
        if (!isPostOnOrAfterStartDate(post.publishedAt, publishedMs, blog.startDate)) {
          skippedOlderCount += 1;
          return false;
        }
        const recordKey = `substack::${blog.id}::${post.url}`;
        return !posted[recordKey] && !queuedKeys.has(recordKey);
      })
      .sort((a, b) => (a.publishedMs || 0) - (b.publishedMs || 0));

    if (skippedOlderCount > 0 && blog.startDate) {
      addActivityOnce(
        'notice',
        `Skipped ${skippedOlderCount} older ${
          skippedOlderCount === 1 ? 'post' : 'posts'
        } for Substack Notes from ${blog.blogName} published before ${formatHumanDate(blog.startDate)}.`
      );
    }

    for (const { post, publishedMs } of candidates) {
      const recordKey = `substack::${blog.id}::${post.url}`;
      queuedKeys.add(recordKey);
      queue.push({
        recordKey,
        blogId: blog.id,
        blogName: blog.blogName,
        accountId: account.id,
        accountName: account.name,
        postUrl: post.url,
        postTitle: post.title,
        imageUrl: post.imageUrl || '',
        excerpt: post.excerpt || '',
        publishedAt: post.publishedAt || '',
        publishedMs,
        queuedAt: Date.now(),
      });
      addActivity('found', `Queued for Substack Notes: "${post.title}"`);
    }
  }

  if (blogsChanged) {
    writeJsonAtomic(SUBSTACK_BLOGS_FILE, blogs);
  }
  queue = pruneSubstackQueue(queue, { blogs, accountsById, posted });
  writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);
}

async function processSubstackQueue({ triggeredByCheck = false } = {}) {
  if (isSubstackProcessing) return;
  isSubstackProcessing = true;

  try {
    const settings = readSettings();
    const accounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
    const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
    const posted = readJson(POSTED_FILE, {});
    const accountsById = new Map(accounts.map((a) => [a.id, a]));
    const rawQueue = readJson(SUBSTACK_QUEUE_FILE, []);
    const queue = pruneSubstackQueue(rawQueue, { blogs, accountsById, posted });
    if (queue.length !== rawQueue.length) {
      writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);
    }
    if (queue.length === 0) return;

    const now = Date.now();
    const lastMs = getEffectiveLastSubstackMs(settings, posted);
    const nextAllowedAt = lastMs > 0 ? lastMs + SUBSTACK_COOLDOWN_MS : 0;
    if (nextAllowedAt > now) {
      if (triggeredByCheck) {
        const minsLeft = Math.max(1, Math.ceil((nextAllowedAt - now) / 60000));
        addActivityOnce(
          'waiting',
          `Waiting ${minsLeft} ${
            minsLeft === 1 ? 'minute' : 'minutes'
          } before posting the next Substack Note... (${queue.length} queued)`
        );
      }
      return;
    }

    const blogsById = new Map(blogs.map((b) => [b.id, b]));
    const nextIndex = queue.findIndex((entry) => {
      if (entry.retryAfter && now < Number(entry.retryAfter)) return false;
      const blog = blogsById.get(entry.blogId);
      const startMs = getStartOfDayMs(blog?.startDate);
      return startMs === null || now >= startMs;
    });
    if (nextIndex === -1) return;

    const item = queue[nextIndex];
    const account = accountsById.get(item.accountId);
    if (!account) {
      queue.splice(nextIndex, 1);
      writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);
      return;
    }

    if (isAccountNeedsReauth(account)) {
      return;
    }

    let sessionPath;
    try {
      sessionPath = resolveSessionPath(account.sessionFile);
      if (!hasSessionInMemory(sessionPath)) {
        addActivity('notice', `Please reconnect Substack account ${account.name}.`, {
          platform: 'substack',
          level: 'warning',
        });
        writeJsonAtomic(
          SUBSTACK_QUEUE_FILE,
          queue.filter((q) => q.accountId !== account.id)
        );
        return;
      }
    } catch {
      queue.splice(nextIndex, 1);
      writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);
      return;
    }

    try {
      let noteContent;
      if (settings.geminiSubstackSummaries) {
        try {
          noteContent = await generateSubstackNoteContent({
            title: item.postTitle,
            excerpt: item.excerpt || item.postTitle,
            postUrl: item.postUrl,
          });
        } catch (aiErr) {
          addActivity('notice', `Gemini unavailable (${aiErr?.message || 'error'}); posting Substack Note with fallback summary & hashtags.`, {
            platform: 'substack',
            level: 'warning',
            httpStatus: aiErr?.httpStatus || null,
          });
          const cleanExcerpt = stripUrlsFromText(item.excerpt || '').slice(0, 240);
          noteContent = {
            summaryText: cleanExcerpt
              ? `${item.postTitle}\n\n${cleanExcerpt}\n\n${DEFAULT_SUBSTACK_HOOK}`
              : `${item.postTitle}\n\n${DEFAULT_SUBSTACK_HOOK}`,
            hashtags: DEFAULT_FALLBACK_HASHTAGS.join(' '),
            postUrl: item.postUrl,
          };
        }
      } else {
        const cleanExcerpt = stripUrlsFromText(item.excerpt || '').slice(0, 240);
        noteContent = {
          summaryText: cleanExcerpt
            ? `${item.postTitle}\n\n${cleanExcerpt}\n\n${DEFAULT_SUBSTACK_HOOK}`
            : `${item.postTitle}\n\n${DEFAULT_SUBSTACK_HOOK}`,
          hashtags: '',
          postUrl: item.postUrl,
        };
      }

      const postedRes = await withNetworkRetry(
        () =>
          postToSubstackNotes({
            sessionPath,
            summaryText: noteContent.summaryText,
            hashtags: noteContent.hashtags,
            postUrl: item.postUrl,
            imageUrl: item.imageUrl || '',
          }),
        { maxRetries: 3, baseDelayMs: 2000 }
      );
      void syncAccountToSupabase('substack', account);

      const completedAt = Date.now();
      posted[item.recordKey] = {
        platform: 'substack',
        blogId: item.blogId,
        blogName: item.blogName,
        postUrl: item.postUrl,
        postTitle: item.postTitle,
        accountId: account.id,
        accountName: account.name,
        publishedAt: completedAt,
        noteId: postedRes.id || null,
        replyPosted: Boolean(postedRes.replyPosted),
      };
      writeJsonAtomic(POSTED_FILE, posted);

      writeJsonAtomic(SETTINGS_FILE, {
        ...settings,
        lastSubstackPostedAt: completedAt,
      });

      queue.splice(nextIndex, 1);
      writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);

      if (postedRes.replyPosted) {
        addActivity(
          'uploaded',
          `Posted Note to Substack (${account.name}) with first comment link: "${item.postTitle}"`
        );
      } else {
        addActivity(
          'uploaded',
          `Posted Note to Substack (${account.name}): "${item.postTitle}" (could not add the first comment link automatically)`
        );
      }
      if (queue.length > 0) {
        addActivity(
          'waiting',
          `Waiting 2 hours before posting the next Substack Note... (${queue.length} queued)`
        );
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'NO_BLOG_IMAGE') {
        addActivity('notice', `Skipped "${item.postTitle}" — no blog image found`);
        queue.splice(nextIndex, 1);
        writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);
        return;
      }
      if (code === 'SUBSTACK_SESSION_EXPIRED' || code === 'SUBSTACK_BLOCKED') {
        await markAccountNeedsReauth(
          'substack',
          account,
          err?.httpStatus || (code === 'SUBSTACK_BLOCKED' ? 403 : 401),
          err?.reason || (code === 'SUBSTACK_BLOCKED' ? 'CAPTCHA/Cloudflare challenge detected' : 'Substack session expired')
        );
        writeJsonAtomic(
          SUBSTACK_QUEUE_FILE,
          queue.filter((q) => q.accountId !== account.id)
        );
        return;
      }
      addActivity(
        'notice',
        `Could not post "${item.postTitle}" to Substack Notes. Will retry on the next check.`,
        { platform: 'substack', level: 'error', httpStatus: err?.httpStatus || null }
      );
      queue.splice(nextIndex, 1);
      queue.push({ ...item, retryAfter: Date.now() + RETRY_DELAY_MS });
      writeJsonAtomic(SUBSTACK_QUEUE_FILE, queue);
    }
  } finally {
    isSubstackProcessing = false;
  }
}

function getLastMediumTimestampForBlog(posted, blogId) {
  let latest = 0;
  const prefix = `medium::${blogId}::`;
  for (const [key, record] of Object.entries(posted || {})) {
    if (!key.startsWith(prefix) || !record || typeof record !== 'object') continue;
    const ts = Number(record.publishedAt || 0);
    if (ts > latest) latest = ts;
  }
  return latest;
}

function getLastMediumTimestampForAccount(posted, accountId) {
  let latest = 0;
  for (const [key, record] of Object.entries(posted || {})) {
    if (!key.startsWith('medium::') || !record || typeof record !== 'object') continue;
    if (record.accountId !== accountId) continue;
    const ts = Number(record.publishedAt || 0);
    if (ts > latest) latest = ts;
  }
  return latest;
}

function isUrlAlreadyPostedOnMedium(posted, blogId, postUrl) {
  if (posted?.[`mediumUrl::${blogId}::${postUrl}`]) return true;
  if (posted?.[`mediumUrl::${postUrl}`]) return true;
  return false;
}

async function processMediumDailyPosts() {
  const settings = readSettings();
  const accounts = readJson(MEDIUM_ACCOUNTS_FILE, []);
  const blogs = readJson(MEDIUM_BLOGS_FILE, []);
  const posted = readJson(POSTED_FILE, {});
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const enabledBlogs = blogs.filter((b) => b.enabled);
  if (enabledBlogs.length === 0) return;

  const now = Date.now();
  const todayKey = getTodayDateKey(new Date(now));
  let blogsChanged = false;

  for (const blog of enabledBlogs) {
    const account = accountsById.get(blog.accountId);
    if (!account) continue;

    const blogStartMs = getStartOfDayMs(blog.startDate);
    if (blogStartMs !== null && now < blogStartMs) {
      addActivityOnce(
        'waiting',
        `Medium automation for ${blog.blogName} paused until ${formatHumanDate(blog.startDate)}.`
      );
      continue;
    }

    // Rule 1: Strictly 1 latest post per blog per 24 hours (and max 1 per calendar day)
    const dailyKey = `medium::${blog.id}::${todayKey}`;
    const lastBlogMs = getLastMediumTimestampForBlog(posted, blog.id);
    if (posted[dailyKey] || (lastBlogMs > 0 && now - lastBlogMs < MEDIUM_BLOG_COOLDOWN_MS)) {
      continue;
    }

    // Rule 3: Safe 6-hour spacing between Medium posts sharing the same account
    const lastAccountMs = getLastMediumTimestampForAccount(posted, account.id);
    if (lastAccountMs > 0 && now - lastAccountMs < MEDIUM_ACCOUNT_COOLDOWN_MS) {
      const minsLeft = Math.max(
        1,
        Math.ceil((lastAccountMs + MEDIUM_ACCOUNT_COOLDOWN_MS - now) / 60000)
      );
      addActivityOnce(
        'waiting',
        `Waiting ${
          minsLeft >= 60
            ? `${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m`
            : `${minsLeft} ${minsLeft === 1 ? 'minute' : 'minutes'}`
        } before publishing the next Medium article for ${account.name} (6-hour safety gap)...`
      );
      continue;
    }

    if (isAccountNeedsReauth(account)) {
      continue;
    }

    let sessionPath;
    try {
      sessionPath = resolveSessionPath(account.sessionFile);
      if (!hasSessionInMemory(sessionPath)) {
        addActivityOnce('notice', `Please reconnect Medium account ${account.name} (missing in Supabase).`, {
          platform: 'medium',
          level: 'warning',
        });
        continue;
      }
    } catch {
      continue;
    }

    addActivity('checking', `Checking ${blog.blogName} for today's latest Medium article...`);
    let feed;
    try {
      feed = await fetchBloggerPosts(blog.blogUrl);
      if (feed.blogName && feed.blogName !== blog.blogName) {
        blog.blogName = feed.blogName;
        blogsChanged = true;
      }
    } catch {
      addActivity('notice', `Could not reach ${blog.blogName} for Medium right now.`);
      continue;
    }

    let skippedOlderCount = 0;
    const eligibleToday = feed.posts
      .map((post) => ({ post, pubMs: parsePostPublishedMs(post.publishedAt) }))
      .filter(({ post, pubMs }) => {
        if (!isPostOnOrAfterStartDate(post.publishedAt, pubMs, blog.startDate)) {
          skippedOlderCount += 1;
          return false;
        }
        if (pubMs === null) return false;
        const postDayKey = extractDateKeyFromRaw(post.publishedAt) || getDateKeyFromMs(pubMs);
        if (postDayKey !== todayKey) return false;
        return !isUrlAlreadyPostedOnMedium(posted, blog.id, post.url);
      })
      .sort((a, b) => (b.pubMs || 0) - (a.pubMs || 0));

    if (skippedOlderCount > 0 && blog.startDate) {
      addActivityOnce(
        'notice',
        `Skipped ${skippedOlderCount} older ${
          skippedOlderCount === 1 ? 'post' : 'posts'
        } for Medium from ${blog.blogName} published before ${formatHumanDate(blog.startDate)}.`
      );
    }

    if (eligibleToday.length === 0) {
      continue;
    }

    for (const candidate of eligibleToday) {
      const chosen = candidate.post;

      addActivity('found', `Picked today's latest Medium story from ${blog.blogName}: "${chosen.title}"`, {
        platform: 'medium',
        level: 'info',
      });

      try {
        let article;
        if (settings.geminiMediumArticles) {
          try {
            article = await generateMediumArticleContent({
              title: chosen.title,
              excerpt: chosen.excerpt || chosen.title,
              postUrl: chosen.url,
              blogName: blog.blogName,
            });
          } catch (aiErr) {
            addActivity('notice', `Gemini unavailable (${aiErr?.message || 'error'}); publishing Medium article with fallback text & tags.`, {
              platform: 'medium',
              level: 'warning',
              httpStatus: aiErr?.httpStatus || null,
            });
            const escapedUrl = escapeHtml(chosen.url);
            const escapedBlogName = escapeHtml(blog.blogName || 'the original blog');
            const body = escapeHtml(chosen.excerpt || chosen.title);
            article = {
              headline: cleanText(chosen.title).slice(0, 100),
              html: `<p>${body}</p>\n<p>Read the full original report on <strong>${escapedBlogName}</strong>: <a href="${escapedUrl}">${escapedUrl}</a></p>\n<p>${DEFAULT_FALLBACK_HASHTAGS.join(' ')}</p>`,
              tags: DEFAULT_FALLBACK_HASHTAGS.map((t) => t.replace(/^#/, '')),
              hashtags: DEFAULT_FALLBACK_HASHTAGS,
            };
          }
        } else {
          const escapedUrl = escapeHtml(chosen.url);
          const escapedBlogName = escapeHtml(blog.blogName || 'the original blog');
          const body = escapeHtml(chosen.excerpt || chosen.title);
          article = {
            headline: cleanText(chosen.title).slice(0, 100),
            html: `<p>${body}</p>\n<p>Read the full original report and updates on <strong>${escapedBlogName}</strong>: <a href="${escapedUrl}">${escapedUrl}</a></p>`,
            tags: [],
            hashtags: [],
          };
        }

        const published = await withNetworkRetry(
          () =>
            publishToMedium({
              sessionPath,
              title: article.headline || chosen.title,
              html: article.html,
              canonicalUrl: chosen.url,
              imageUrl: chosen.imageUrl || '',
              tags: article.tags,
            }),
          { maxRetries: 3, baseDelayMs: 2000 }
        );
        void syncAccountToSupabase('medium', account);

        const completedAt = Date.now();
        posted[dailyKey] = {
          platform: 'medium',
          blogId: blog.id,
          blogName: blog.blogName,
          postUrl: chosen.url,
          publishedUrl: published.url,
          postTitle: article.headline || chosen.title,
          accountId: account.id,
          accountName: account.name,
          publishedAt: completedAt,
          dayKey: todayKey,
        };
        posted[`mediumUrl::${blog.id}::${chosen.url}`] = {
          platform: 'medium',
          publishedAt: completedAt,
        };
        posted[`mediumUrl::${chosen.url}`] = {
          platform: 'medium',
          publishedAt: completedAt,
        };
        writeJsonAtomic(POSTED_FILE, posted);

        if (settings.geminiMediumArticles) {
          addActivity(
            'uploaded',
            `Generated 300-word article with featured image and published to Medium for ${blog.blogName} (${account.name}).`
          );
        } else {
          addActivity('uploaded', `Published to Medium with featured image for ${blog.blogName} (${account.name}).`);
        }
        break;
      } catch (err) {
        const code = err instanceof Error ? err.message : '';
        if (code === 'NO_BLOG_IMAGE') {
          addActivityOnce('notice', `Skipped "${chosen.title}" — no blog image found`);
          continue;
        }
        if (code === 'MEDIUM_SESSION_EXPIRED' || code === 'MEDIUM_MISSING_SID_UID' || code === 'MEDIUM_BLOCKED') {
          await markAccountNeedsReauth(
            'medium',
            account,
            err?.httpStatus || (code === 'MEDIUM_BLOCKED' ? 403 : 401),
            err?.reason || (code === 'MEDIUM_BLOCKED' ? 'CAPTCHA/Cloudflare challenge detected' : 'Medium session expired')
          );
        } else {
          addActivity(
            'notice',
            `Could not publish "${chosen.title}" to Medium right now. Will retry next check.`,
            { platform: 'medium', level: 'error', httpStatus: err?.httpStatus || null }
          );
        }
        break;
      }
    }
  }

  if (blogsChanged) {
    writeJsonAtomic(MEDIUM_BLOGS_FILE, blogs);
  }
}

// ---------------------------------------------------------------------------
// Bluesky 30-Day Smart Warm-Up & Day 21+ Balanced Engine
// ---------------------------------------------------------------------------

function getBlueskyWarmupStatus(account, posted = {}, nowMs = Date.now()) {
  const todayKey = getTodayDateKey(new Date(nowMs));
  const rawStartKey =
    extractDateKeyFromRaw(account?.warmupStartedAt || account?.createdAt || '') || todayKey;
  const startDayMs = getStartOfDayMs(rawStartKey) || getStartOfDayMs(todayKey);
  const todayDayMs = getStartOfDayMs(todayKey) || nowMs;
  const dayNumber = Math.max(1, Math.floor((todayDayMs - startDayMs) / 86400000) + 1);

  let dailyMax = 2;
  let linkUnlocked = false;
  let phaseLabel = 'Warm-Up (No Links)';
  if (dayNumber <= 2) {
    dailyMax = 2;
    linkUnlocked = false;
    phaseLabel = 'Days 1–2 Warm-Up (No Links)';
  } else if (dayNumber <= 7) {
    dailyMax = 3;
    linkUnlocked = false;
    phaseLabel = 'Days 3–7 Growing (No Links)';
  } else if (dayNumber <= 20) {
    dailyMax = 5;
    linkUnlocked = false;
    phaseLabel = 'Days 8–20 Scaling (No Links)';
  } else {
    dailyMax = 6;
    linkUnlocked = true;
    const linkEnabled = account?.linkModeEnabled !== false;
    phaseLabel = linkEnabled
      ? 'Day 21+ Balanced (Image + Link)'
      : 'Day 21+ (No-Link Mode)';
  }

  let todayCount = 0;
  let todayImageCount = 0;
  let todayLinkCount = 0;
  let lastAccountMs = 0;

  for (const [key, record] of Object.entries(posted || {})) {
    if (!key.startsWith('bluesky::') || !record || typeof record !== 'object') continue;
    if (record.accountId !== account?.id) continue;
    const ts = Number(record.publishedAt || 0);
    if (ts > lastAccountMs) lastAccountMs = ts;
    if (record.dayKey === todayKey) {
      todayCount += 1;
      if (record.mode === 'link') todayLinkCount += 1;
      else todayImageCount += 1;
    }
  }

  const allowLinks = linkUnlocked && account?.linkModeEnabled !== false;
  return {
    dayNumber,
    warmupStartedAt: rawStartKey,
    dailyMax,
    linkUnlocked,
    allowLinks,
    phaseLabel,
    todayCount,
    todayImageCount,
    todayLinkCount,
    lastAccountMs,
  };
}

function chooseBlueskyNextPostMode(warmupStatus) {
  if (!warmupStatus.allowLinks) return 'image';
  // Balanced Day 21+ mode: 2-3 Image-Only posts + 2-3 With-Link posts
  if (warmupStatus.todayImageCount <= warmupStatus.todayLinkCount && warmupStatus.todayImageCount < 3) {
    return 'image';
  }
  if (warmupStatus.todayLinkCount < 3) {
    return 'link';
  }
  return 'image';
}

async function processBlueskyPosts() {
  const settings = readSettings();
  const accounts = readJson(BLUESKY_ACCOUNTS_FILE, []);
  const blogs = readJson(BLUESKY_BLOGS_FILE, []);
  const posted = readJson(POSTED_FILE, {});
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const enabledBlogs = blogs.filter((b) => b.enabled);
  if (enabledBlogs.length === 0) return;

  const now = Date.now();
  const todayKey = getTodayDateKey(new Date(now));
  let blogsChanged = false;
  const accountsPostedThisCycle = new Set();

  for (const blog of enabledBlogs) {
    const account = accountsById.get(blog.accountId);
    if (!account || accountsPostedThisCycle.has(account.id)) continue;

    const blogStartMs = getStartOfDayMs(blog.startDate);
    if (blogStartMs !== null && now < blogStartMs) {
      addActivityOnce(
        'waiting',
        `Bluesky automation for ${blog.blogName} paused until ${formatHumanDate(blog.startDate)}.`
      );
      continue;
    }

    const warmup = getBlueskyWarmupStatus(account, posted, now);
    if (warmup.todayCount >= warmup.dailyMax) {
      continue;
    }

    if (warmup.lastAccountMs > 0 && now - warmup.lastAccountMs < BLUESKY_COOLDOWN_MS) {
      const minsLeft = Math.max(1, Math.ceil((warmup.lastAccountMs + BLUESKY_COOLDOWN_MS - now) / 60000));
      addActivityOnce(
        'waiting',
        `Waiting ${
          minsLeft >= 60
            ? `${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m`
            : `${minsLeft} ${minsLeft === 1 ? 'minute' : 'minutes'}`
        } before the next Bluesky post for ${account.name} (Day ${warmup.dayNumber} warm-up)...`
      );
      continue;
    }

    if (isAccountNeedsReauth(account)) {
      continue;
    }

    let sessionPath;
    try {
      sessionPath = resolveSessionPath(account.sessionFile);
      if (!hasSessionInMemory(sessionPath)) {
        addActivity('notice', `Please reconnect Bluesky account ${account.name}.`, {
          platform: 'bluesky',
          level: 'warning',
        });
        continue;
      }
    } catch {
      continue;
    }

    addActivity('checking', `Checking ${blog.blogName} for Bluesky (Day ${warmup.dayNumber})...`);
    let feed;
    try {
      feed = await fetchBloggerPosts(blog.blogUrl);
      if (feed.blogName && feed.blogName !== blog.blogName) {
        blog.blogName = feed.blogName;
        blogsChanged = true;
      }
    } catch {
      addActivity('notice', `Could not reach ${blog.blogName} for Bluesky right now.`);
      continue;
    }

    let skippedOlderCount = 0;
    const candidates = feed.posts
      .map((post) => ({ post, pubMs: parsePostPublishedMs(post.publishedAt) }))
      .filter(({ post, pubMs }) => {
        if (!isPostOnOrAfterStartDate(post.publishedAt, pubMs, blog.startDate)) {
          skippedOlderCount += 1;
          return false;
        }
        const recordKey = `bluesky::${blog.id}::${post.url}`;
        return !posted[recordKey];
      })
      .sort((a, b) => (b.pubMs || 0) - (a.pubMs || 0));

    if (skippedOlderCount > 0 && blog.startDate) {
      addActivityOnce(
        'notice',
        `Skipped ${skippedOlderCount} older ${
          skippedOlderCount === 1 ? 'post' : 'posts'
        } for Bluesky from ${blog.blogName} published before ${formatHumanDate(blog.startDate)}.`
      );
    }

    if (candidates.length === 0) continue;

    const mode = chooseBlueskyNextPostMode(warmup);

    for (const candidate of candidates) {
      const chosen = candidate.post;

      try {
        let captionText = '';
        if (settings.geminiBlueskyCaptions) {
          try {
            const aiCap = await generateBlueskyCaption({
              title: chosen.title,
              excerpt: chosen.excerpt || chosen.title,
              withLink: mode === 'link',
            });
            captionText = aiCap.text;
          } catch (aiErr) {
            addActivity('notice', `Gemini unavailable (${aiErr?.message || 'error'}); posting Bluesky with fallback caption & hashtags.`, {
              platform: 'bluesky',
              level: 'warning',
              httpStatus: aiErr?.httpStatus || null,
            });
            const cleanExcerpt = stripUrlsFromText(chosen.excerpt || '').slice(0, 150);
            const baseText = cleanExcerpt ? `${chosen.title}\n\n${cleanExcerpt}` : chosen.title;
            captionText = `${baseText.slice(0, 250)}\n\n${DEFAULT_FALLBACK_HASHTAGS.slice(0, 2).join(' ')}`;
          }
        } else {
          const cleanExcerpt = stripUrlsFromText(chosen.excerpt || '').slice(0, 180);
          captionText = cleanExcerpt ? `${chosen.title}\n\n${cleanExcerpt}` : chosen.title;
        }

        const published = await withNetworkRetry(
          () =>
            postToBluesky({
              sessionPath,
              text: captionText,
              mode,
              imageUrl: chosen.imageUrl || '',
              postUrl: chosen.url,
              postTitle: chosen.title,
              excerpt: chosen.excerpt || '',
            }),
          { maxRetries: 3, baseDelayMs: 2000 }
        );
        void syncAccountToSupabase('bluesky', account);

        const completedAt = Date.now();
        const recordKey = `bluesky::${blog.id}::${chosen.url}`;
        posted[recordKey] = {
          platform: 'bluesky',
          blogId: blog.id,
          blogName: blog.blogName,
          accountId: account.id,
          accountName: account.name,
          postUrl: chosen.url,
          postTitle: chosen.title,
          mode: published.mode,
          hasImage: published.hasImage,
          postUri: published.uri,
          publishedAt: completedAt,
          dayKey: todayKey,
        };
        writeJsonAtomic(POSTED_FILE, posted);
        writeJsonAtomic(SETTINGS_FILE, { ...settings, lastBlueskyPostedAt: completedAt });
        accountsPostedThisCycle.add(account.id);

        const modeDesc =
          published.mode === 'link'
            ? 'with blog link card & image'
            : 'image-only (no link)';
        addActivity(
          'uploaded',
          `Posted to Bluesky (${account.name}, Day ${warmup.dayNumber}, ${modeDesc}): "${chosen.title}" (${warmup.todayCount + 1}/${warmup.dailyMax} today)`
        );
        break;
      } catch (err) {
        const code = err instanceof Error ? err.message : '';
        if (code === 'NO_BLOG_IMAGE') {
          addActivityOnce('notice', `Skipped "${chosen.title}" — no blog image found`);
          continue;
        }
        if (code === 'BLUESKY_SESSION_EXPIRED' || code === 'BLUESKY_AUTH_FAILED') {
          await markAccountNeedsReauth('bluesky', account, err?.httpStatus || 401, 'Bluesky App Password auth failed');
        } else {
          addActivity('notice', `Could not post "${chosen.title}" to Bluesky right now. Will retry next check.`, {
            platform: 'bluesky',
            level: 'error',
            httpStatus: err?.httpStatus || null,
          });
        }
        break;
      }
    }
  }

  if (blogsChanged) {
    writeJsonAtomic(BLUESKY_BLOGS_FILE, blogs);
  }
}

ensureStorage();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

const backupUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

function getLiveAccountStatus(acc) {
  if (isAccountNeedsReauth(acc)) return 'needs_reauth';
  try {
    if (!acc?.sessionFile) return 'Needs Reconnect';
    const sessionPath = resolveSessionPath(acc.sessionFile);
    if (!hasSessionInMemory(sessionPath)) return 'Needs Reconnect';
  } catch {
    return 'Needs Reconnect';
  }
  return acc.status || 'Connected';
}

function toPublicFlipboardAccount(acc) {
  return {
    id: acc.id,
    name: acc.name,
    status: getLiveAccountStatus(acc),
    magazines: Array.isArray(acc.magazines) ? acc.magazines : [],
    magazineDetails: Array.isArray(acc.magazineDetails)
      ? acc.magazineDetails.map((m) => ({
          id: m.id || '',
          name: m.name || '',
          slug: m.slug || '',
          url: m.url || '',
        }))
      : [],
    createdAt: acc.createdAt,
  };
}

function toPublicSubstackAccount(acc) {
  return {
    id: acc.id,
    name: acc.name,
    handle: acc.handle || '',
    status: getLiveAccountStatus(acc),
    createdAt: acc.createdAt,
  };
}

function toPublicMediumAccount(acc) {
  return {
    id: acc.id,
    name: acc.name,
    username: acc.username || '',
    status: getLiveAccountStatus(acc),
    createdAt: acc.createdAt,
  };
}

function toPublicBlueskyAccount(acc, posted = {}) {
  const warmup = getBlueskyWarmupStatus(acc, posted);
  return {
    id: acc.id,
    name: acc.name,
    handle: acc.handle || '',
    status: getLiveAccountStatus(acc),
    warmupStartedAt: warmup.warmupStartedAt,
    warmupDay: warmup.dayNumber,
    dailyMax: warmup.dailyMax,
    todayCount: warmup.todayCount,
    todayImageCount: warmup.todayImageCount,
    todayLinkCount: warmup.todayLinkCount,
    linkUnlocked: warmup.linkUnlocked,
    linkModeEnabled: warmup.linkUnlocked ? acc.linkModeEnabled !== false : false,
    phaseLabel: warmup.phaseLabel,
    createdAt: acc.createdAt,
  };
}

function computeNextSubstackMs(settings, posted, queue) {
  if (!Array.isArray(queue) || queue.length === 0) return null;
  const now = Date.now();
  const lastMs = getEffectiveLastSubstackMs(settings, posted);
  const cooldownTarget = lastMs > 0 ? lastMs + SUBSTACK_COOLDOWN_MS : 0;
  let earliestRetry = Infinity;
  for (const item of queue) {
    const r = Number(item.retryAfter || 0);
    if (r < earliestRetry) earliestRetry = r;
  }
  const retryTarget = Number.isFinite(earliestRetry) && earliestRetry > now ? earliestRetry : 0;
  const target = Math.max(cooldownTarget, retryTarget);
  return target > now ? target : now;
}

app.get('/api/state', (_req, res) => {
  const settings = readSettings();
  const rawAccounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const accountsById = new Map(rawAccounts.map((acc) => [acc.id, acc]));
  const accounts = rawAccounts.map(toPublicFlipboardAccount);
  const blogs = readJson(CONFIG_FILE, []);

  const rawSubstackAccounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
  const substackAccountsById = new Map(rawSubstackAccounts.map((acc) => [acc.id, acc]));
  const substackAccounts = rawSubstackAccounts.map(toPublicSubstackAccount);
  const substackBlogs = readJson(SUBSTACK_BLOGS_FILE, []);

  const mediumAccounts = readJson(MEDIUM_ACCOUNTS_FILE, []).map(toPublicMediumAccount);
  const mediumBlogs = readJson(MEDIUM_BLOGS_FILE, []);

  const posted = readJson(POSTED_FILE, {});
  const blueskyAccounts = readJson(BLUESKY_ACCOUNTS_FILE, []).map((acc) =>
    toPublicBlueskyAccount(acc, posted)
  );
  const blueskyBlogs = readJson(BLUESKY_BLOGS_FILE, []);
  const activity = readJson(ACTIVITY_FILE, []);
  const startDateMs = getStartDateMs(settings);
  const queue = pruneQueue(readJson(QUEUE_FILE, []), {
    blogs,
    accountsById,
    posted,
    startDateMs,
    startDate: settings.startDate,
  });
  const substackQueue = pruneSubstackQueue(readJson(SUBSTACK_QUEUE_FILE, []), {
    blogs: substackBlogs,
    accountsById: substackAccountsById,
    posted,
  });
  const effectiveLastFlipMs = getEffectiveLastFlipMs(settings, posted);
  const nextFlipMs = computeNextFlipMs(settings, posted, queue);
  const nextSubstackMs = computeNextSubstackMs(settings, posted, substackQueue);
  const hasLastFlip = false;

  res.json({
    accounts,
    blogs,
    substackAccounts,
    substackBlogs,
    substackQueueCount: substackQueue.length,
    nextSubstackAt: nextSubstackMs ? new Date(nextSubstackMs).toISOString() : null,
    mediumAccounts,
    mediumBlogs,
    blueskyAccounts,
    blueskyBlogs,
    activity,
    startDate: settings.startDate,
    geminiReady: hasAnyGeminiKey(),
    geminiPool: getGeminiPoolStatus(),
    geminiFlipboardHashtags: settings.geminiFlipboardHashtags,
    geminiSubstackSummaries: settings.geminiSubstackSummaries,
    geminiMediumArticles: settings.geminiMediumArticles,
    geminiBlueskyCaptions: settings.geminiBlueskyCaptions,
    queueCount: queue.length,
    nextFlipAt: nextFlipMs ? new Date(nextFlipMs).toISOString() : null,
    lastFlipCompletedAt: effectiveLastFlipMs > 0 ? effectiveLastFlipMs : null,
    hasLastFlip,
    lastFlipUpdatedAt: null,
    lastFlippedPost: getLatestPublishedAcrossPlatforms() || getLatestFlippedPost(),
    isChecking: isCycleRunning || isFlipProcessing || isSubstackProcessing,
    nextCheckAt: getNextTenMinuteCheckIso(),
  });
});

app.get('/api/settings', (_req, res) => {
  const settings = readSettings();
  res.json({
    startDate: settings.startDate,
    geminiReady: hasAnyGeminiKey(),
    geminiPool: getGeminiPoolStatus(),
    geminiFlipboardHashtags: settings.geminiFlipboardHashtags,
    geminiSubstackSummaries: settings.geminiSubstackSummaries,
    geminiMediumArticles: settings.geminiMediumArticles,
    geminiBlueskyCaptions: settings.geminiBlueskyCaptions,
  });
});

function handleUpdateSettings(req, res) {
  const current = readSettings();
  const hasStartDate = Object.prototype.hasOwnProperty.call(req.body || {}, 'startDate');
  let nextStartDate = current.startDate;

  if (hasStartDate) {
    const rawStartDate = req.body?.startDate;
    if (rawStartDate === null || rawStartDate === '') {
      nextStartDate = null;
    } else if (typeof rawStartDate === 'string') {
      const normalized = normalizeStartDateValue(rawStartDate);
      if (!normalized) {
        return res.status(400).json({ error: 'Please choose a valid start date.' });
      }
      nextStartDate = normalized;
    } else {
      return res.status(400).json({ error: 'Please choose a valid start date.' });
    }
  }

  const updated = {
    ...current,
    startDate: nextStartDate,
    geminiFlipboardHashtags:
      typeof req.body?.geminiFlipboardHashtags === 'boolean'
        ? req.body.geminiFlipboardHashtags
        : current.geminiFlipboardHashtags,
    geminiSubstackSummaries:
      typeof req.body?.geminiSubstackSummaries === 'boolean'
        ? req.body.geminiSubstackSummaries
        : current.geminiSubstackSummaries,
    geminiMediumArticles:
      typeof req.body?.geminiMediumArticles === 'boolean'
        ? req.body.geminiMediumArticles
        : current.geminiMediumArticles,
    geminiBlueskyCaptions:
      typeof req.body?.geminiBlueskyCaptions === 'boolean'
        ? req.body.geminiBlueskyCaptions
        : current.geminiBlueskyCaptions,
  };
  writeJsonAtomic(SETTINGS_FILE, updated);

  // Prune Flipboard queue if start date changed
  const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const accountsById = new Map(accounts.map((acc) => [acc.id, acc]));
  const blogs = readJson(CONFIG_FILE, []);
  const posted = readJson(POSTED_FILE, {});
  const startDateMs = getStartDateMs(updated);
  const existingQueue = readJson(QUEUE_FILE, []);
  const pruned = pruneQueue(existingQueue, {
    blogs,
    accountsById,
    posted,
    startDateMs,
    startDate: updated.startDate,
  });
  const removedCount = existingQueue.length - pruned.length;
  if (removedCount > 0) {
    writeJsonAtomic(QUEUE_FILE, pruned);
  }

  if (hasStartDate) {
    if (nextStartDate) {
      const label = formatHumanDate(nextStartDate);
      if (startDateMs !== null && startDateMs > Date.now()) {
        addActivity(
          'waiting',
          `Flipboard scheduled to start on ${label} (00:00). Older posts published before ${label} will be skipped.`
        );
      } else {
        addActivity(
          'notice',
          `Flipboard start date set to ${label}. Older posts published before ${label} will be skipped.`
        );
      }
      if (removedCount > 0) {
        addActivity(
          'notice',
          `Skipped ${removedCount} queued older ${
            removedCount === 1 ? 'post' : 'posts'
          } published before ${label}.`
        );
      }
    } else {
      addActivity('notice', 'Flipboard start date filter cleared.');
    }
  }

  return res.json({
    startDate: updated.startDate,
    geminiFlipboardHashtags: updated.geminiFlipboardHashtags,
    geminiSubstackSummaries: updated.geminiSubstackSummaries,
    geminiMediumArticles: updated.geminiMediumArticles,
    queueCount: pruned.length,
  });
}

app.put('/api/settings', handleUpdateSettings);
app.post('/api/settings', handleUpdateSettings);

app.post('/api/gemini/test', async (_req, res) => {
  try {
    const result = await callGeminiWithRotation({
      systemInstruction: 'Respond with a single short sentence confirming you are ready.',
      prompt: 'Say ready in 5 words or fewer.',
      model: GEMINI_MODEL,
    });
    const pool = getGeminiPoolStatus();
    return res.json({
      ok: true,
      usedKeyIndex: result.keyIndex,
      pool,
      message: `Gemini AI is connected and ready (Key #${result.keyIndex} responded · ${pool.availableKeys}/${pool.totalKeys} active).`,
      sample: result.text,
    });
  } catch (err) {
    return res.status(503).json({
      ok: false,
      pool: getGeminiPoolStatus(),
      error: toFriendlyErrorMessage(err),
    });
  }
});

// ---------------------------------------------------------------------------
// Substack Notes Accounts & Blog Connection Endpoints
// ---------------------------------------------------------------------------

app.post('/api/substack/accounts', upload.single('cookieFile'), async (req, res) => {
  const rawName = typeof req.body?.accountName === 'string' ? req.body.accountName.trim() : '';
  if (!rawName || rawName.length > 100) {
    return res.status(400).json({ error: 'Please enter a Substack account name.' });
  }
  let rawCookieText = '';
  if (req.file?.buffer) {
    rawCookieText = req.file.buffer.toString('utf8');
  } else if (typeof req.body?.cookieInput === 'string') {
    rawCookieText = req.body.cookieInput;
  }
  if (!rawCookieText.trim()) {
    return res
      .status(400)
      .json({ error: 'Please paste your Substack Cookie-Editor JSON or drop an exported file.' });
  }

  let cookies;
  try {
    cookies = normalizeDomainCookies(rawCookieText, 'substack', '.substack.com', 'substack.sid');
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }

  try {
    const verified = await verifySubstackCookies(cookies);
    const accountId = crypto.randomBytes(6).toString('hex');
    const sessionFile = `substack_${accountId}.json`;
    const sessionPath = resolveSessionPath(sessionFile);

    writeJsonAtomic(sessionPath, {
      cookies: verified.cookies,
      handle: verified.handle,
    });

    const accounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
    const newAccount = {
      id: accountId,
      name: rawName,
      handle: verified.handle,
      status: 'Connected',
      sessionFile,
      createdAt: new Date().toISOString(),
    };
    accounts.push(newAccount);
    writeJsonAtomic(SUBSTACK_ACCOUNTS_FILE, accounts);
    void syncAccountToSupabase('substack', newAccount, {
      cookies: verified.cookies,
      handle: verified.handle,
    });

    addActivity('notice', `Connected Substack account "${rawName}".`);
    return res.status(201).json({
      account: toPublicSubstackAccount(newAccount),
      substackAccounts: accounts.map(toPublicSubstackAccount),
    });
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }
});

app.delete('/api/substack/accounts/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid Substack account selected.' });
  }
  const accounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
  const target = accounts.find((a) => a.id === id);
  if (!target) {
    return res.status(404).json({ error: 'Substack account not found.' });
  }
  writeJsonAtomic(
    SUBSTACK_ACCOUNTS_FILE,
    accounts.filter((a) => a.id !== id)
  );
  void removeAccountFromSupabase('substack', target);
  try {
    deleteSessionInMemory(resolveSessionPath(target.sessionFile));
  } catch {
    // Already removed
  }
  const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
  writeJsonAtomic(
    SUBSTACK_BLOGS_FILE,
    blogs.filter((b) => b.accountId !== id)
  );
  const queue = readJson(SUBSTACK_QUEUE_FILE, []);
  writeJsonAtomic(
    SUBSTACK_QUEUE_FILE,
    queue.filter((q) => q.accountId !== id)
  );
  return res.json({ deleted: true });
});

app.post('/api/substack/blogs', async (req, res) => {
  const rawUrl = typeof req.body?.blogUrl === 'string' ? req.body.blogUrl.trim() : '';
  const accountId = typeof req.body?.accountId === 'string' ? req.body.accountId.trim() : '';
  const rawStartDate = req.body?.startDate;

  if (!rawUrl) {
    return res.status(400).json({ error: 'Please enter a Blogger blog URL.' });
  }
  if (!SAFE_ID_RE.test(accountId)) {
    return res.status(400).json({ error: 'Please select a Substack account.' });
  }

  let startDate = null;
  if (typeof rawStartDate === 'string' && rawStartDate.trim()) {
    const normalized = normalizeStartDateValue(rawStartDate);
    if (!normalized) {
      return res.status(400).json({ error: 'Please choose a valid start date.' });
    }
    startDate = normalized;
  }

  const accounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === accountId);
  if (!account) {
    return res.status(400).json({ error: 'Selected Substack account was not found.' });
  }

  let feed;
  try {
    feed = await fetchBloggerPosts(rawUrl);
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }

  const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
  if (blogs.some((b) => b.blogUrl.toLowerCase() === feed.baseUrl.toLowerCase() && b.accountId === accountId)) {
    return res.status(400).json({ error: 'This blog is already connected to that Substack account.' });
  }

  const newBlog = {
    id: crypto.randomUUID(),
    blogUrl: feed.baseUrl,
    blogName: feed.blogName,
    accountId: account.id,
    startDate,
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  blogs.push(newBlog);
  writeJsonAtomic(SUBSTACK_BLOGS_FILE, blogs);

  addActivity('notice', `Connected "${newBlog.blogName}" to Substack Notes (${account.name}).`);
  return res.status(201).json(newBlog);
});

app.patch('/api/substack/blogs/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id) || typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'Invalid request.' });
  }
  const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
  const target = blogs.find((b) => b.id === id);
  if (!target) return res.status(404).json({ error: 'Blog connection not found.' });
  target.enabled = req.body.enabled;
  writeJsonAtomic(SUBSTACK_BLOGS_FILE, blogs);
  if (!req.body.enabled) {
    const queue = readJson(SUBSTACK_QUEUE_FILE, []);
    writeJsonAtomic(
      SUBSTACK_QUEUE_FILE,
      queue.filter((q) => q.blogId !== id)
    );
  }
  return res.json(target);
});

app.delete('/api/substack/blogs/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid blog selected.' });
  }
  const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
  const remaining = blogs.filter((b) => b.id !== id);
  if (remaining.length === blogs.length) {
    return res.status(404).json({ error: 'Blog connection not found.' });
  }
  writeJsonAtomic(SUBSTACK_BLOGS_FILE, remaining);
  const queue = readJson(SUBSTACK_QUEUE_FILE, []);
  writeJsonAtomic(
    SUBSTACK_QUEUE_FILE,
    queue.filter((q) => q.blogId !== id)
  );
  return res.json({ deleted: true });
});

// ---------------------------------------------------------------------------
// Medium Accounts & Blog Connection Endpoints
// ---------------------------------------------------------------------------

app.post('/api/medium/accounts', upload.single('cookieFile'), async (req, res) => {
  const rawName = typeof req.body?.accountName === 'string' ? req.body.accountName.trim() : '';
  if (!rawName || rawName.length > 100) {
    return res.status(400).json({ error: 'Please enter a Medium account name.' });
  }

  let rawCookieText = '';
  if (req.file?.buffer) {
    rawCookieText = req.file.buffer.toString('utf8');
  } else if (typeof req.body?.cookieInput === 'string') {
    rawCookieText = req.body.cookieInput;
  }
  if (!rawCookieText.trim()) {
    return res.status(400).json({
      error: 'Please paste your Medium Cookie-Editor JSON (sid & uid) or drop an exported file.',
    });
  }

  let cookies;
  try {
    cookies = normalizeDomainCookies(rawCookieText, 'medium', '.medium.com', 'sid');
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }

  if (!hasRequiredMediumAuthCookies(cookies)) {
    return res.status(400).json({ error: toFriendlyErrorMessage(new Error('MEDIUM_MISSING_SID_UID')) });
  }

  try {
    const verified = await verifyMediumCookies(cookies);
    const accountId = crypto.randomBytes(6).toString('hex');
    const sessionFile = `medium_${accountId}.json`;
    const sessionPath = resolveSessionPath(sessionFile);

    writeJsonAtomic(sessionPath, {
      cookies: verified.cookies,
      xsrf: verified.xsrf,
      authorId: verified.authorId,
      username: verified.username,
      name: verified.name,
    });

    const accounts = readJson(MEDIUM_ACCOUNTS_FILE, []);
    const newAccount = {
      id: accountId,
      name: rawName,
      username: verified.username,
      status: 'Connected',
      sessionFile,
      createdAt: new Date().toISOString(),
    };
    accounts.push(newAccount);
    writeJsonAtomic(MEDIUM_ACCOUNTS_FILE, accounts);
    void syncAccountToSupabase('medium', newAccount, {
      cookies: verified.cookies,
      xsrf: verified.xsrf,
      authorId: verified.authorId,
      username: verified.username,
      name: verified.name,
    });

    addActivity('notice', `Connected Medium account "${rawName}".`);
    return res.status(201).json({
      account: toPublicMediumAccount(newAccount),
      mediumAccounts: accounts.map(toPublicMediumAccount),
    });
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }
});

app.delete('/api/medium/accounts/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid Medium account selected.' });
  }
  const accounts = readJson(MEDIUM_ACCOUNTS_FILE, []);
  const target = accounts.find((a) => a.id === id);
  if (!target) {
    return res.status(404).json({ error: 'Medium account not found.' });
  }
  writeJsonAtomic(
    MEDIUM_ACCOUNTS_FILE,
    accounts.filter((a) => a.id !== id)
  );
  void removeAccountFromSupabase('medium', target);
  try {
    deleteSessionInMemory(resolveSessionPath(target.sessionFile));
  } catch {
    // Already removed
  }
  const blogs = readJson(MEDIUM_BLOGS_FILE, []);
  writeJsonAtomic(
    MEDIUM_BLOGS_FILE,
    blogs.filter((b) => b.accountId !== id)
  );
  return res.json({ deleted: true });
});

app.post('/api/medium/blogs', async (req, res) => {
  const rawUrl = typeof req.body?.blogUrl === 'string' ? req.body.blogUrl.trim() : '';
  const accountId = typeof req.body?.accountId === 'string' ? req.body.accountId.trim() : '';
  const rawStartDate = req.body?.startDate;

  if (!rawUrl) {
    return res.status(400).json({ error: 'Please enter a Blogger blog URL.' });
  }
  if (!SAFE_ID_RE.test(accountId)) {
    return res.status(400).json({ error: 'Please select a Medium account.' });
  }

  let startDate = null;
  if (typeof rawStartDate === 'string' && rawStartDate.trim()) {
    const normalized = normalizeStartDateValue(rawStartDate);
    if (!normalized) {
      return res.status(400).json({ error: 'Please choose a valid start date.' });
    }
    startDate = normalized;
  }

  const accounts = readJson(MEDIUM_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === accountId);
  if (!account) {
    return res.status(400).json({ error: 'Selected Medium account was not found.' });
  }

  let feed;
  try {
    feed = await fetchBloggerPosts(rawUrl);
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }

  const blogs = readJson(MEDIUM_BLOGS_FILE, []);
  if (blogs.some((b) => b.blogUrl.toLowerCase() === feed.baseUrl.toLowerCase() && b.accountId === accountId)) {
    return res.status(400).json({ error: 'This blog is already connected to that Medium account.' });
  }

  const newBlog = {
    id: crypto.randomUUID(),
    blogUrl: feed.baseUrl,
    blogName: feed.blogName,
    accountId: account.id,
    startDate,
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  blogs.push(newBlog);
  writeJsonAtomic(MEDIUM_BLOGS_FILE, blogs);

  addActivity('notice', `Connected "${newBlog.blogName}" to Medium (${account.name}).`);
  return res.status(201).json(newBlog);
});

app.patch('/api/medium/blogs/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id) || typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'Invalid request.' });
  }
  const blogs = readJson(MEDIUM_BLOGS_FILE, []);
  const target = blogs.find((b) => b.id === id);
  if (!target) return res.status(404).json({ error: 'Blog connection not found.' });
  target.enabled = req.body.enabled;
  writeJsonAtomic(MEDIUM_BLOGS_FILE, blogs);
  return res.json(target);
});

app.delete('/api/medium/blogs/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid blog selected.' });
  }
  const blogs = readJson(MEDIUM_BLOGS_FILE, []);
  const remaining = blogs.filter((b) => b.id !== id);
  if (remaining.length === blogs.length) {
    return res.status(404).json({ error: 'Blog connection not found.' });
  }
  writeJsonAtomic(MEDIUM_BLOGS_FILE, remaining);
  return res.json({ deleted: true });
});

// ---------------------------------------------------------------------------
// Bluesky Accounts & Blogs Routes (30-Day Warm-Up + Day 21+ Link Mode)
// ---------------------------------------------------------------------------

app.post('/api/bluesky/accounts', upload.single('cookieFile'), async (req, res) => {
  const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const name = rawName || 'Bluesky Account';
  const rawText = req.file?.buffer
    ? req.file.buffer.toString('utf8')
    : typeof req.body?.credentials === 'string'
      ? req.body.credentials
      : '';

  if (!rawText.trim()) {
    return res
      .status(400)
      .json({ error: 'Please paste your Bluesky JSON credentials or upload a JSON file.' });
  }

  try {
    const creds = parseBlueskyCredentialsInput(rawText);
    const session = await verifyOrCreateBlueskySession(creds);
    const id = `bsky_${crypto.randomBytes(6).toString('hex')}`;
    const sessionFile = `${id}.json`;
    const sessionPath = resolveSessionPath(sessionFile);
    writeJsonAtomic(sessionPath, session);

    const accounts = readJson(BLUESKY_ACCOUNTS_FILE, []);
    const account = {
      id,
      name: name.slice(0, 80),
      handle: session.handle || creds.identifier,
      status: 'Connected',
      sessionFile,
      warmupStartedAt: getTodayDateKey(new Date()),
      linkModeEnabled: false,
      createdAt: new Date().toISOString(),
    };
    accounts.push(account);
    writeJsonAtomic(BLUESKY_ACCOUNTS_FILE, accounts);
    void syncAccountToSupabase('bluesky', account, session);

    addActivity(
      'connected',
      `Connected Bluesky account "${account.name}" (@${account.handle}) — starting Day 1 warm-up (No Links for 20 days).`
    );

    const posted = readJson(POSTED_FILE, {});
    return res.status(201).json({ ok: true, account: toPublicBlueskyAccount(account, posted) });
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }
});

app.patch('/api/bluesky/accounts/:id/link-mode', (req, res) => {
  const id = String(req.params.id || '');
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid account ID.' });
  }
  const accounts = readJson(BLUESKY_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === id);
  if (!account) {
    return res.status(404).json({ error: 'Bluesky account not found.' });
  }
  const posted = readJson(POSTED_FILE, {});
  const warmup = getBlueskyWarmupStatus(account, posted);
  if (!warmup.linkUnlocked) {
    return res.status(400).json({
      error: `Sending with Link unlocks on Day 21 to keep your account safe (currently Day ${warmup.dayNumber} of 20).`,
    });
  }
  account.linkModeEnabled = req.body?.enabled !== false;
  writeJsonAtomic(BLUESKY_ACCOUNTS_FILE, accounts);
  void syncAccountToSupabase('bluesky', account);
  addActivity(
    'notice',
    `Bluesky "${account.name}" switched to ${
      account.linkModeEnabled ? 'Day 21+ Balanced Mode (Image + Link)' : 'No-Link Mode'
    }.`
  );
  return res.json({ ok: true, account: toPublicBlueskyAccount(account, posted) });
});

app.delete('/api/bluesky/accounts/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid account ID.' });
  }
  const accounts = readJson(BLUESKY_ACCOUNTS_FILE, []);
  const target = accounts.find((a) => a.id === id);
  if (!target) {
    return res.status(404).json({ error: 'Bluesky account not found.' });
  }

  try {
    deleteSessionInMemory(resolveSessionPath(target.sessionFile));
  } catch {
    // Ignore missing session
  }

  writeJsonAtomic(
    BLUESKY_ACCOUNTS_FILE,
    accounts.filter((a) => a.id !== id)
  );
  void removeAccountFromSupabase('bluesky', target);
  const blogs = readJson(BLUESKY_BLOGS_FILE, []);
  writeJsonAtomic(
    BLUESKY_BLOGS_FILE,
    blogs.filter((b) => b.accountId !== id)
  );
  addActivity('notice', `Removed Bluesky account "${target.name}".`);
  return res.json({ ok: true });
});

app.post('/api/bluesky/blogs', async (req, res) => {
  const rawUrl = typeof req.body?.blogUrl === 'string' ? req.body.blogUrl.trim() : '';
  const accountId = typeof req.body?.accountId === 'string' ? req.body.accountId.trim() : '';
  const rawStartDate = typeof req.body?.startDate === 'string' ? req.body.startDate.trim() : '';

  const accounts = readJson(BLUESKY_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === accountId);
  if (!account) {
    return res.status(400).json({ error: 'Please select a connected Bluesky account.' });
  }

  let normalizedStartDate = null;
  if (rawStartDate) {
    normalizedStartDate = normalizeStartDateValue(rawStartDate);
    if (!normalizedStartDate) {
      return res.status(400).json({ error: 'Please select a valid start date.' });
    }
  }

  try {
    const feed = await fetchBloggerPosts(rawUrl);
    const blogs = readJson(BLUESKY_BLOGS_FILE, []);
    const duplicate = blogs.find(
      (b) => b.blogUrl.toLowerCase() === feed.baseUrl.toLowerCase() && b.accountId === account.id
    );
    if (duplicate) {
      return res
        .status(400)
        .json({ error: 'This blog is already connected to that Bluesky account.' });
    }
    const blog = {
      id: `bskyb_${crypto.randomBytes(6).toString('hex')}`,
      blogUrl: feed.baseUrl,
      blogName: feed.blogName,
      accountId: account.id,
      startDate: normalizedStartDate,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    blogs.push(blog);
    writeJsonAtomic(BLUESKY_BLOGS_FILE, blogs);

    const posted = readJson(POSTED_FILE, {});
    const warmup = getBlueskyWarmupStatus(account, posted);
    addActivity(
      'connected',
      `Connected ${blog.blogName} to Bluesky (${account.name}, Day ${warmup.dayNumber} — ${warmup.phaseLabel}).`
    );
    return res.status(201).json({ ok: true, blog });
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }
});

app.patch('/api/bluesky/blogs/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid blog ID.' });
  }
  const blogs = readJson(BLUESKY_BLOGS_FILE, []);
  const blog = blogs.find((b) => b.id === id);
  if (!blog) {
    return res.status(404).json({ error: 'Bluesky blog not found.' });
  }
  blog.enabled = Boolean(req.body?.enabled);
  writeJsonAtomic(BLUESKY_BLOGS_FILE, blogs);
  return res.json({ ok: true, blog });
});

app.delete('/api/bluesky/blogs/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid blog ID.' });
  }
  const blogs = readJson(BLUESKY_BLOGS_FILE, []);
  writeJsonAtomic(
    BLUESKY_BLOGS_FILE,
    blogs.filter((b) => b.id !== id)
  );
  return res.json({ ok: true });
});

// Flipboard Direct HTTP Cloud Connection (Zero Playwright / Zero Browser)
app.post('/api/connect-flipboard', upload.single('cookieFile'), async (req, res) => {
  const rawName = typeof req.body?.accountName === 'string' ? req.body.accountName.trim() : '';
  if (!rawName || rawName.length > 100) {
    return res.status(400).json({ error: 'Please enter a Flipboard account name.' });
  }

  const optionalMagazineInput =
    typeof req.body?.magazineInput === 'string' ? req.body.magazineInput.trim() : '';

  let rawCookieText = '';
  if (req.file?.buffer) {
    rawCookieText = req.file.buffer.toString('utf8');
  } else if (typeof req.body?.cookieInput === 'string') {
    rawCookieText = req.body.cookieInput;
  }

  let cookies;
  try {
    cookies = normalizeFlipboardCookies(rawCookieText);
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }

  try {
    const verified = await verifyAndFetchFlipboardMagazines(cookies);
    const magMap = new Map();
    for (const detail of verified.magazineDetails) {
      addMagazineEntry(magMap, detail);
    }

    // Optional manual magazine URL or name entered right inside the modal
    if (optionalMagazineInput) {
      const resolvedManual = await resolveManualMagazineInput(optionalMagazineInput, {
        cookies: verified.cookies,
        csrfToken: verified.csrfToken,
      });
      addMagazineEntry(magMap, resolvedManual);
    }

    const magazineDetails = Array.from(magMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const magazines = magazineDetails.map((m) => m.name);

    const accountId = crypto.randomBytes(6).toString('hex');
    const sessionFile = `flipboard_${accountId}.json`;
    const sessionPath = resolveSessionPath(sessionFile);

    writeJsonAtomic(sessionPath, {
      cookies: verified.cookies,
      csrfToken: verified.csrfToken,
      username: verified.username,
    });

    const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
    const newAccount = {
      id: accountId,
      name: rawName,
      status: 'Connected',
      sessionFile,
      magazines,
      magazineDetails,
      createdAt: new Date().toISOString(),
    };
    accounts.push(newAccount);
    writeJsonAtomic(FLIPBOARD_ACCOUNTS_FILE, accounts);
    void syncAccountToSupabase('flipboard', newAccount, {
      cookies: verified.cookies,
      csrfToken: verified.csrfToken,
      username: verified.username,
    });

    addActivity(
      'notice',
      magazines.length > 0
        ? `Connected Flipboard account "${rawName}" with ${magazines.length} ${
            magazines.length === 1 ? 'magazine' : 'magazines'
          }.`
        : `Connected Flipboard account "${rawName}". Add a magazine URL or name to start flipping.`
    );

    return res.status(201).json({
      account: toPublicFlipboardAccount(newAccount),
      accounts: accounts.map(toPublicFlipboardAccount),
    });
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }
});

// Add a Flipboard magazine by Magazine URL or Name to an existing connected account
app.post('/api/accounts/:id/magazines', async (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid account selected.' });
  }

  const magazineInput =
    typeof req.body?.magazineInput === 'string' ? req.body.magazineInput.trim() : '';
  if (!magazineInput) {
    return res.status(400).json({
      error: 'Please enter a Flipboard magazine URL or magazine name.',
    });
  }

  const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const account = accounts.find((acc) => acc.id === id);
  if (!account) {
    return res.status(404).json({ error: 'Flipboard account not found.' });
  }

  let sessionData = null;
  try {
    const sessionPath = resolveSessionPath(account.sessionFile);
    sessionData = readJson(sessionPath, null);
  } catch {
    sessionData = null;
  }

  try {
    const resolved = await resolveManualMagazineInput(magazineInput, sessionData);
    const existingDetails = Array.isArray(account.magazineDetails) ? account.magazineDetails : [];
    const magMap = new Map();
    for (const item of existingDetails) {
      addMagazineEntry(magMap, item);
    }
    for (const magName of Array.isArray(account.magazines) ? account.magazines : []) {
      addMagazineEntry(magMap, { name: magName });
    }

    const key = resolved.name.toLowerCase();
    const prev = magMap.get(key);
    const resolvedTarget = resolved.magazineTarget || prev?.magazineTarget || '';
    magMap.set(key, {
      id: resolvedTarget || resolved.id || prev?.id || '',
      magazineTarget: resolvedTarget,
      remoteid: resolved.remoteid || prev?.remoteid || '',
      name: resolved.name,
      slug: resolved.slug || prev?.slug || '',
      url: resolved.url || prev?.url || '',
    });

    account.magazineDetails = Array.from(magMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    account.magazines = account.magazineDetails.map((m) => m.name);

    writeJsonAtomic(FLIPBOARD_ACCOUNTS_FILE, accounts);
    void syncAccountToSupabase('flipboard', account);

    addActivity('notice', `Added magazine "${resolved.name}" to ${account.name}.`);

    return res.status(201).json({
      magazine: magMap.get(key),
      account: toPublicFlipboardAccount(account),
      accounts: accounts.map(toPublicFlipboardAccount),
    });
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }
});

app.delete('/api/accounts/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid account selected.' });
  }

  const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const target = accounts.find((acc) => acc.id === id);
  if (!target) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  const remainingAccounts = accounts.filter((acc) => acc.id !== id);
  writeJsonAtomic(FLIPBOARD_ACCOUNTS_FILE, remainingAccounts);
  void removeAccountFromSupabase('flipboard', target);

  try {
    deleteSessionInMemory(resolveSessionPath(target.sessionFile));
  } catch {
    // Already removed
  }

  const blogs = readJson(CONFIG_FILE, []);
  const remainingBlogs = blogs.filter((b) => b.accountId !== id);
  if (remainingBlogs.length !== blogs.length) {
    writeJsonAtomic(CONFIG_FILE, remainingBlogs);
  }

  const queue = readJson(QUEUE_FILE, []);
  const remainingQueue = queue.filter((q) => q.accountId !== id);
  if (remainingQueue.length !== queue.length) {
    writeJsonAtomic(QUEUE_FILE, remainingQueue);
  }

  return res.json({ deleted: true });
});

app.post('/api/blogs', async (req, res) => {
  const rawUrl = typeof req.body?.blogUrl === 'string' ? req.body.blogUrl.trim() : '';
  const providedName = typeof req.body?.blogName === 'string' ? req.body.blogName.trim() : '';
  const accountId = typeof req.body?.accountId === 'string' ? req.body.accountId.trim() : '';
  const magazineName = typeof req.body?.magazineName === 'string' ? req.body.magazineName.trim() : '';
  const flipMode = Number(req.body?.flipMode) === 3 ? 3 : 1;

  if (!rawUrl) {
    return res.status(400).json({ error: 'Please select or enter a Blogger blog URL.' });
  }
  if (!SAFE_ID_RE.test(accountId)) {
    return res.status(400).json({ error: 'Please select a Flipboard account.' });
  }
  if (!magazineName) {
    return res.status(400).json({ error: 'Please select a Flipboard magazine.' });
  }

  const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const account = accounts.find((acc) => acc.id === accountId);
  if (!account) {
    return res.status(400).json({ error: 'The selected Flipboard account was not found.' });
  }
  if (!Array.isArray(account.magazines) || !account.magazines.includes(magazineName)) {
    return res.status(400).json({ error: 'Please choose one of the account magazines.' });
  }

  let feed;
  try {
    feed = await fetchBloggerPosts(rawUrl);
  } catch (err) {
    return res.status(400).json({ error: toFriendlyErrorMessage(err) });
  }

  const blogs = readJson(CONFIG_FILE, []);
  const duplicate = blogs.find(
    (b) =>
      b.blogUrl.toLowerCase() === feed.baseUrl.toLowerCase() &&
      b.accountId === accountId &&
      b.magazineName === magazineName
  );
  if (duplicate) {
    return res.status(400).json({
      error: 'This blog is already connected to that Flipboard magazine.',
    });
  }

  const newBlog = {
    id: crypto.randomUUID(),
    blogUrl: feed.baseUrl,
    blogName: providedName || feed.blogName,
    accountId: account.id,
    magazineName,
    flipMode,
    enabled: true,
    createdAt: new Date().toISOString(),
  };

  blogs.push(newBlog);
  writeJsonAtomic(CONFIG_FILE, blogs);

  addActivity('notice', `Connected "${newBlog.blogName}" to "${magazineName}" on ${account.name}.`);

  return res.status(201).json(newBlog);
});

app.patch('/api/blogs/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid blog selected.' });
  }
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'Please specify On or Off.' });
  }

  const blogs = readJson(CONFIG_FILE, []);
  const target = blogs.find((b) => b.id === id);
  if (!target) {
    return res.status(404).json({ error: 'Blog connection not found.' });
  }

  target.enabled = req.body.enabled;
  writeJsonAtomic(CONFIG_FILE, blogs);

  if (!req.body.enabled) {
    const queue = readJson(QUEUE_FILE, []);
    const remainingQueue = queue.filter((q) => q.blogId !== id);
    if (remainingQueue.length !== queue.length) {
      writeJsonAtomic(QUEUE_FILE, remainingQueue);
    }
  }

  return res.json(target);
});

app.delete('/api/blogs/:id', (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid blog selected.' });
  }

  const blogs = readJson(CONFIG_FILE, []);
  const remaining = blogs.filter((b) => b.id !== id);
  if (remaining.length === blogs.length) {
    return res.status(404).json({ error: 'Blog connection not found.' });
  }

  writeJsonAtomic(CONFIG_FILE, remaining);

  const queue = readJson(QUEUE_FILE, []);
  const remainingQueue = queue.filter((q) => q.blogId !== id);
  if (remainingQueue.length !== queue.length) {
    writeJsonAtomic(QUEUE_FILE, remainingQueue);
  }

  return res.json({ deleted: true });
});

// ---------------------------------------------------------------------------
// Backup, Restore & Reset All Data Endpoints
// ---------------------------------------------------------------------------

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function collectSessionFilesForBackup() {
  const sessions = {};
  for (const [fileName, data] of SESSION_STORE.entries()) {
    if (!SAFE_SESSION_FILE_RE.test(fileName)) continue;
    if (isPlainObject(data)) {
      sessions[fileName] = cloneValue(data);
    }
  }
  return sessions;
}

app.get('/api/backup/download', (_req, res) => {
  const dateKey = getTodayDateKey(new Date());
  const settings = readSettings();
  const payload = {
    format: 'flipbridge-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    data: {
      flipboardAccounts: readJson(FLIPBOARD_ACCOUNTS_FILE, []),
      blogs: readJson(CONFIG_FILE, []),
      substackAccounts: readJson(SUBSTACK_ACCOUNTS_FILE, []),
      substackBlogs: readJson(SUBSTACK_BLOGS_FILE, []),
      substackQueue: readJson(SUBSTACK_QUEUE_FILE, []),
      mediumAccounts: readJson(MEDIUM_ACCOUNTS_FILE, []),
      mediumBlogs: readJson(MEDIUM_BLOGS_FILE, []),
      blueskyAccounts: readJson(BLUESKY_ACCOUNTS_FILE, []),
      blueskyBlogs: readJson(BLUESKY_BLOGS_FILE, []),
      posted: readJson(POSTED_FILE, {}),
      queue: readJson(QUEUE_FILE, []),
      activity: readJson(ACTIVITY_FILE, []),
      settings: {
        startDate: settings.startDate,
        lastFlipCompletedAt: settings.lastFlipCompletedAt,
        lastSubstackPostedAt: settings.lastSubstackPostedAt,
        lastBlueskyPostedAt: settings.lastBlueskyPostedAt,
        geminiFlipboardHashtags: settings.geminiFlipboardHashtags,
        geminiSubstackSummaries: settings.geminiSubstackSummaries,
        geminiMediumArticles: settings.geminiMediumArticles,
        geminiBlueskyCaptions: settings.geminiBlueskyCaptions,
      },
      sessions: collectSessionFilesForBackup(),
    },
  };

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="flipbridge-backup-${dateKey}.json"`);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  return res.send(JSON.stringify(payload, null, 2));
});

app.post('/api/backup/restore', backupUpload.single('backupFile'), (req, res) => {
  let rawText = '';
  if (req.file?.buffer) {
    rawText = req.file.buffer.toString('utf8');
  } else if (isPlainObject(req.body)) {
    rawText = JSON.stringify(req.body);
  }

  if (!rawText.trim()) {
    return res.status(400).json({ error: 'Please select a valid FlipBridge backup JSON file.' });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return res.status(400).json({ error: 'Could not read that file. Make sure it is valid JSON.' });
  }

  if (!isPlainObject(parsed)) {
    return res.status(400).json({ error: 'Invalid backup file format.' });
  }

  const root =
    parsed.format === 'flipbridge-backup' && isPlainObject(parsed.data) ? parsed.data : parsed;

  const hasKnownSection = [
    'flipboardAccounts',
    'blogs',
    'substackAccounts',
    'substackBlogs',
    'mediumAccounts',
    'mediumBlogs',
    'blueskyAccounts',
    'blueskyBlogs',
    'posted',
    'settings',
  ].some((k) => Object.prototype.hasOwnProperty.call(root, k));

  if (!hasKnownSection) {
    return res
      .status(400)
      .json({ error: 'This file does not look like a FlipBridge backup JSON.' });
  }

  const sanitizeArray = (arr) =>
    Array.isArray(arr) ? arr.filter((item) => isPlainObject(item)) : [];

  const flipboardAccounts = Object.prototype.hasOwnProperty.call(root, 'flipboardAccounts')
    ? sanitizeArray(root.flipboardAccounts)
    : readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const blogs = Object.prototype.hasOwnProperty.call(root, 'blogs')
    ? sanitizeArray(root.blogs)
    : readJson(CONFIG_FILE, []);
  const substackAccounts = Object.prototype.hasOwnProperty.call(root, 'substackAccounts')
    ? sanitizeArray(root.substackAccounts)
    : readJson(SUBSTACK_ACCOUNTS_FILE, []);
  const substackBlogs = Object.prototype.hasOwnProperty.call(root, 'substackBlogs')
    ? sanitizeArray(root.substackBlogs)
    : readJson(SUBSTACK_BLOGS_FILE, []);
  const substackQueue = Object.prototype.hasOwnProperty.call(root, 'substackQueue')
    ? sanitizeArray(root.substackQueue)
    : [];
  const mediumAccounts = Object.prototype.hasOwnProperty.call(root, 'mediumAccounts')
    ? sanitizeArray(root.mediumAccounts)
    : readJson(MEDIUM_ACCOUNTS_FILE, []);
  const mediumBlogs = Object.prototype.hasOwnProperty.call(root, 'mediumBlogs')
    ? sanitizeArray(root.mediumBlogs)
    : readJson(MEDIUM_BLOGS_FILE, []);
  const blueskyAccounts = Object.prototype.hasOwnProperty.call(root, 'blueskyAccounts')
    ? sanitizeArray(root.blueskyAccounts)
    : readJson(BLUESKY_ACCOUNTS_FILE, []);
  const blueskyBlogs = Object.prototype.hasOwnProperty.call(root, 'blueskyBlogs')
    ? sanitizeArray(root.blueskyBlogs)
    : readJson(BLUESKY_BLOGS_FILE, []);
  const posted = isPlainObject(root.posted) ? root.posted : readJson(POSTED_FILE, {});
  const queue = Object.prototype.hasOwnProperty.call(root, 'queue') ? sanitizeArray(root.queue) : [];
  const activity = Object.prototype.hasOwnProperty.call(root, 'activity')
    ? sanitizeArray(root.activity).slice(0, MAX_ACTIVITY_ITEMS)
    : readJson(ACTIVITY_FILE, []);

  if (isPlainObject(root.sessions)) {
    for (const [fileName, sessionObj] of Object.entries(root.sessions)) {
      if (!SAFE_SESSION_FILE_RE.test(fileName) || !isPlainObject(sessionObj)) continue;
      SESSION_STORE.set(fileName, cloneValue(sessionObj));
    }
  }

  writeJsonAtomic(FLIPBOARD_ACCOUNTS_FILE, flipboardAccounts);
  writeJsonAtomic(CONFIG_FILE, blogs);
  writeJsonAtomic(SUBSTACK_ACCOUNTS_FILE, substackAccounts);
  writeJsonAtomic(SUBSTACK_BLOGS_FILE, substackBlogs);
  writeJsonAtomic(SUBSTACK_QUEUE_FILE, substackQueue);
  writeJsonAtomic(MEDIUM_ACCOUNTS_FILE, mediumAccounts);
  writeJsonAtomic(MEDIUM_BLOGS_FILE, mediumBlogs);
  writeJsonAtomic(BLUESKY_ACCOUNTS_FILE, blueskyAccounts);
  writeJsonAtomic(BLUESKY_BLOGS_FILE, blueskyBlogs);
  writeJsonAtomic(POSTED_FILE, posted);
  writeJsonAtomic(QUEUE_FILE, queue);
  writeJsonAtomic(ACTIVITY_FILE, activity);

  if (isPlainObject(root.settings)) {
    const rawSettings = root.settings;
    const restoredSettings = {
      startDate:
        typeof rawSettings.startDate === 'string' && rawSettings.startDate.trim()
          ? normalizeStartDateValue(rawSettings.startDate)
          : null,
      lastFlipCompletedAt:
        Number.isFinite(Number(rawSettings.lastFlipCompletedAt)) &&
        Number(rawSettings.lastFlipCompletedAt) > 0
          ? Number(rawSettings.lastFlipCompletedAt)
          : 0,
      lastSubstackPostedAt:
        Number.isFinite(Number(rawSettings.lastSubstackPostedAt)) &&
        Number(rawSettings.lastSubstackPostedAt) > 0
          ? Number(rawSettings.lastSubstackPostedAt)
          : 0,
      lastBlueskyPostedAt:
        Number.isFinite(Number(rawSettings.lastBlueskyPostedAt)) &&
        Number(rawSettings.lastBlueskyPostedAt) > 0
          ? Number(rawSettings.lastBlueskyPostedAt)
          : 0,
      geminiFlipboardHashtags: rawSettings.geminiFlipboardHashtags !== false,
      geminiSubstackSummaries: rawSettings.geminiSubstackSummaries !== false,
      geminiMediumArticles: rawSettings.geminiMediumArticles !== false,
      geminiBlueskyCaptions: rawSettings.geminiBlueskyCaptions !== false,
    };
    writeJsonAtomic(SETTINGS_FILE, restoredSettings);
  }

  void syncAllLocalAccountsToSupabase();

  addActivity(
    'notice',
    `Restored backup (${flipboardAccounts.length} Flipboard, ${substackAccounts.length} Substack, ${mediumAccounts.length} Medium, ${blueskyAccounts.length} Bluesky accounts).`
  );

  return res.json({
    ok: true,
    restored: {
      flipboardAccounts: flipboardAccounts.length,
      substackAccounts: substackAccounts.length,
      mediumAccounts: mediumAccounts.length,
      blueskyAccounts: blueskyAccounts.length,
      blogs: blogs.length,
      substackBlogs: substackBlogs.length,
      mediumBlogs: mediumBlogs.length,
      blueskyBlogs: blueskyBlogs.length,
    },
  });
});

app.post('/api/backup/reset', (_req, res) => {
  // Pure in-memory + Supabase reset (zero local disk files touched)
  SESSION_STORE.clear();
  ACCOUNT_STATUS_STORE.clear();
  lastFlipUpdatedAt = null;

  writeJsonAtomic(FLIPBOARD_ACCOUNTS_FILE, []);
  writeJsonAtomic(CONFIG_FILE, []);
  writeJsonAtomic(SUBSTACK_ACCOUNTS_FILE, []);
  writeJsonAtomic(SUBSTACK_BLOGS_FILE, []);
  writeJsonAtomic(SUBSTACK_QUEUE_FILE, []);
  writeJsonAtomic(MEDIUM_ACCOUNTS_FILE, []);
  writeJsonAtomic(MEDIUM_BLOGS_FILE, []);
  writeJsonAtomic(BLUESKY_ACCOUNTS_FILE, []);
  writeJsonAtomic(BLUESKY_BLOGS_FILE, []);
  writeJsonAtomic(POSTED_FILE, {});
  writeJsonAtomic(QUEUE_FILE, []);
  writeJsonAtomic(SETTINGS_FILE, {
    ...defaultSettingsObject(),
    geminiFlipboardHashtags: true,
    geminiSubstackSummaries: true,
    geminiMediumArticles: true,
    geminiBlueskyCaptions: true,
  });
  MEMORY_STORE.set(ACTIVITY_FILE, [
    {
      id: crypto.randomUUID(),
      type: 'waiting',
      platform: 'system',
      level: 'info',
      httpStatus: null,
      message: 'All data has been reset. Waiting for new accounts and blogs...',
      timestamp: new Date().toISOString(),
    },
  ]);

  if (isSupabaseConfigured()) {
    void clearAllConnectedAccounts();
    void clearAllRunnerState();
    void clearPublishQueue();
    void clearActivityLogs();
  }

  return res.json({ ok: true });
});

async function pickLatestPostForTest(blogUrl, startDateRaw = null) {
  const feed = await fetchBloggerPosts(blogUrl);
  if (!feed || !Array.isArray(feed.posts) || feed.posts.length === 0) {
    throw new Error('FEED_NOT_FOUND');
  }
  const ranked = feed.posts
    .map((post) => ({ post, pubMs: parsePostPublishedMs(post.publishedAt) || 0 }))
    .sort((a, b) => b.pubMs - a.pubMs);

  const matchingStart = startDateRaw
    ? ranked.find(({ post, pubMs }) => isPostOnOrAfterStartDate(post.publishedAt, pubMs, startDateRaw))
    : ranked[0];

  if (matchingStart) {
    return { blogName: feed.blogName, post: matchingStart.post, usedOlderFallback: false };
  }
  return { blogName: feed.blogName, post: ranked[0].post, usedOlderFallback: true };
}

app.post('/api/blogs/:id/test-post', async (req, res) => {
  const blogId = String(req.params.id || '');
  if (!SAFE_ID_RE.test(blogId)) {
    return res.status(400).json({ error: 'Invalid blog ID.' });
  }
  const blogs = readJson(CONFIG_FILE, []);
  const blog = blogs.find((b) => b.id === blogId);
  if (!blog) {
    return res.status(404).json({ error: 'Flipboard blog not found.' });
  }
  const accounts = readJson(FLIPBOARD_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === blog.accountId);
  if (!account) {
    return res.status(400).json({ error: 'The connected Flipboard account could not be found.' });
  }

  let sessionPath;
  try {
    sessionPath = resolveSessionPath(account.sessionFile);
    if (!hasSessionInMemory(sessionPath)) {
      return res.status(400).json({ error: `Please reconnect Flipboard account ${account.name}.` });
    }
  } catch {
    return res.status(400).json({ error: `Please reconnect Flipboard account ${account.name}.` });
  }

  const settings = readSettings();
  try {
    const { post, usedOlderFallback } = await pickLatestPostForTest(blog.blogUrl, settings.startDate);
    let captionComment = '';
    if (settings.geminiFlipboardHashtags) {
      captionComment = await generateFlipboardHashtags({
        title: post.title,
        excerpt: post.excerpt || post.title,
      });
    }

    const magazineDetail = Array.isArray(account.magazineDetails)
      ? account.magazineDetails.find(
          (m) => m.name && m.name.toLowerCase() === String(blog.magazineName || '').toLowerCase()
        )
      : null;

    await flipPostToFlipboard({
      sessionPath,
      accountId: account.id,
      magazineName: blog.magazineName,
      magazineId: magazineDetail?.id || '',
      magazineTarget: magazineDetail?.magazineTarget || magazineDetail?.id || '',
      magazineSlug: magazineDetail?.slug || '',
      magazineUrl: magazineDetail?.url || '',
      postUrl: post.url,
      postTitle: post.title,
      imageUrl: post.imageUrl || '',
      comment: captionComment,
    });

    const completedAt = Date.now();
    const posted = readJson(POSTED_FILE, {});
    const recordKey = `${blog.id}::${post.url}`;
    const prev = posted[recordKey];
    const maxFlips = blog.flipMode === 3 ? 3 : 1;
    posted[recordKey] = {
      blogId: blog.id,
      postUrl: post.url,
      postTitle: post.title,
      accountId: account.id,
      accountName: account.name,
      magazineName: blog.magazineName,
      flipCount: Math.min(maxFlips, (Number(prev?.flipCount) || 0) + 1),
      maxFlips,
      lastFlippedAt: completedAt,
      timestamps: [...(Array.isArray(prev?.timestamps) ? prev.timestamps : []), new Date(completedAt).toISOString()],
    };
    writeJsonAtomic(POSTED_FILE, posted);
    writeJsonAtomic(SETTINGS_FILE, { ...settings, lastFlipCompletedAt: completedAt });

    const noteSuffix = usedOlderFallback ? ' (latest available post for test)' : '';
    const message = `Test flip succeeded on Flipboard (${account.name} → "${blog.magazineName}"): "${post.title}"${captionComment ? ` ${captionComment}` : ''}${noteSuffix}`;
    addActivity('uploaded', message);
    return res.json({ ok: true, platform: 'Flipboard', postTitle: post.title, postUrl: post.url, message });
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'NO_BLOG_IMAGE') {
      const msg = `Skipped "${blog.blogName}" test post — no blog image found`;
      addActivity('notice', msg);
      return res.status(400).json({ error: msg });
    }
    const friendly = toFriendlyErrorMessage(err);
    addActivity('notice', `Flipboard test post failed for ${blog.blogName}: ${friendly}`);
    return res.status(400).json({ error: friendly });
  }
});

app.post('/api/substack/blogs/:id/test-post', async (req, res) => {
  const blogId = String(req.params.id || '');
  if (!SAFE_ID_RE.test(blogId)) {
    return res.status(400).json({ error: 'Invalid blog ID.' });
  }
  const blogs = readJson(SUBSTACK_BLOGS_FILE, []);
  const blog = blogs.find((b) => b.id === blogId);
  if (!blog) {
    return res.status(404).json({ error: 'Substack Notes blog not found.' });
  }
  const accounts = readJson(SUBSTACK_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === blog.accountId);
  if (!account) {
    return res.status(400).json({ error: 'The connected Substack account could not be found.' });
  }

  let sessionPath;
  try {
    sessionPath = resolveSessionPath(account.sessionFile);
    if (!hasSessionInMemory(sessionPath)) {
      return res.status(400).json({ error: `Please reconnect Substack account ${account.name}.` });
    }
  } catch {
    return res.status(400).json({ error: `Please reconnect Substack account ${account.name}.` });
  }

  const settings = readSettings();
  try {
    const { post, usedOlderFallback } = await pickLatestPostForTest(blog.blogUrl, blog.startDate);
    let noteContent;
    if (settings.geminiSubstackSummaries) {
      noteContent = await generateSubstackNoteContent({
        title: post.title,
        excerpt: post.excerpt || post.title,
        postUrl: post.url,
      });
    } else {
      const cleanExcerpt = stripUrlsFromText(post.excerpt || '').slice(0, 240);
      noteContent = {
        summaryText: cleanExcerpt
          ? `${post.title}\n\n${cleanExcerpt}\n\n${DEFAULT_SUBSTACK_HOOK}`
          : `${post.title}\n\n${DEFAULT_SUBSTACK_HOOK}`,
        hashtags: '',
        postUrl: post.url,
      };
    }

    const postedRes = await postToSubstackNotes({
      sessionPath,
      summaryText: noteContent.summaryText,
      hashtags: noteContent.hashtags,
      postUrl: post.url,
      imageUrl: post.imageUrl || '',
    });

    const completedAt = Date.now();
    const posted = readJson(POSTED_FILE, {});
    const recordKey = `substack::${blog.id}::${post.url}`;
    posted[recordKey] = {
      platform: 'substack',
      blogId: blog.id,
      blogName: blog.blogName,
      postUrl: post.url,
      postTitle: post.title,
      accountId: account.id,
      accountName: account.name,
      publishedAt: completedAt,
      noteId: postedRes.id || null,
      replyPosted: Boolean(postedRes.replyPosted),
    };
    writeJsonAtomic(POSTED_FILE, posted);
    writeJsonAtomic(SETTINGS_FILE, { ...settings, lastSubstackPostedAt: completedAt });

    const noteSuffix = usedOlderFallback ? ' (latest available post for test)' : '';
    const message = postedRes.replyPosted
      ? `Test Note published on Substack (${account.name}) with image & first comment link: "${post.title}"${noteSuffix}`
      : `Test Note published on Substack (${account.name}) with image: "${post.title}" — note was posted, but the first comment link could not be added automatically${noteSuffix}`;
    addActivity('uploaded', message);
    return res.json({
      ok: true,
      platform: 'Substack Notes',
      postTitle: post.title,
      postUrl: post.url,
      replyPosted: Boolean(postedRes.replyPosted),
      message,
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'NO_BLOG_IMAGE') {
      const msg = `Skipped "${blog.blogName}" test post — no blog image found`;
      addActivity('notice', msg);
      return res.status(400).json({ error: msg });
    }
    const friendly = toFriendlyErrorMessage(err);
    addActivity('notice', `Substack Notes test post failed for ${blog.blogName}: ${friendly}`);
    return res.status(400).json({ error: friendly });
  }
});

app.post('/api/medium/blogs/:id/test-post', async (req, res) => {
  const blogId = String(req.params.id || '');
  if (!SAFE_ID_RE.test(blogId)) {
    return res.status(400).json({ error: 'Invalid blog ID.' });
  }
  const blogs = readJson(MEDIUM_BLOGS_FILE, []);
  const blog = blogs.find((b) => b.id === blogId);
  if (!blog) {
    return res.status(404).json({ error: 'Medium blog not found.' });
  }
  const accounts = readJson(MEDIUM_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === blog.accountId);
  if (!account) {
    return res.status(400).json({ error: 'The connected Medium account could not be found.' });
  }

  let sessionPath;
  try {
    sessionPath = resolveSessionPath(account.sessionFile);
    if (!hasSessionInMemory(sessionPath)) {
      return res.status(400).json({ error: `Please reconnect Medium account ${account.name}.` });
    }
  } catch {
    return res.status(400).json({ error: `Please reconnect Medium account ${account.name}.` });
  }

  const settings = readSettings();
  try {
    const { post, usedOlderFallback } = await pickLatestPostForTest(blog.blogUrl, blog.startDate);
    let article;
    if (settings.geminiMediumArticles) {
      article = await generateMediumArticleContent({
        title: post.title,
        excerpt: post.excerpt || post.title,
        postUrl: post.url,
        blogName: blog.blogName,
      });
    } else {
      const escapedUrl = escapeHtml(post.url);
      const escapedBlogName = escapeHtml(blog.blogName || 'the original blog');
      const body = escapeHtml(post.excerpt || post.title);
      article = {
        headline: cleanText(post.title).slice(0, 100),
        html: `<p>${body}</p>\n<p>Read the full original report and updates on <strong>${escapedBlogName}</strong>: <a href="${escapedUrl}">${escapedUrl}</a></p>`,
        tags: [],
        hashtags: [],
      };
    }

    const published = await publishToMedium({
      sessionPath,
      title: article.headline || post.title,
      html: article.html,
      canonicalUrl: post.url,
      imageUrl: post.imageUrl || '',
      tags: article.tags,
    });

    const completedAt = Date.now();
    const todayKey = getTodayDateKey(new Date(completedAt));
    const posted = readJson(POSTED_FILE, {});
    posted[`medium::${blog.id}::${todayKey}`] = {
      platform: 'medium',
      blogId: blog.id,
      blogName: blog.blogName,
      postUrl: post.url,
      publishedUrl: published.url,
      postTitle: article.headline || post.title,
      accountId: account.id,
      accountName: account.name,
      publishedAt: completedAt,
      dayKey: todayKey,
    };
    posted[`mediumUrl::${blog.id}::${post.url}`] = { platform: 'medium', publishedAt: completedAt };
    posted[`mediumUrl::${post.url}`] = { platform: 'medium', publishedAt: completedAt };
    writeJsonAtomic(POSTED_FILE, posted);

    const noteSuffix = usedOlderFallback ? ' (latest available post for test)' : '';
    const message = settings.geminiMediumArticles
      ? `Test 300-word article with featured image published to Medium (${account.name}) for ${blog.blogName}: "${article.headline}"${noteSuffix}`
      : `Test article with featured image published to Medium (${account.name}) for ${blog.blogName}: "${article.headline}"${noteSuffix}`;
    addActivity('uploaded', message);
    return res.json({
      ok: true,
      platform: 'Medium',
      postTitle: article.headline || post.title,
      postUrl: post.url,
      publishedUrl: published.url,
      message,
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'NO_BLOG_IMAGE') {
      const msg = `Skipped "${blog.blogName}" test post — no blog image found`;
      addActivity('notice', msg);
      return res.status(400).json({ error: msg });
    }
    const friendly = toFriendlyErrorMessage(err);
    addActivity('notice', `Medium test post failed for ${blog.blogName}: ${friendly}`);
    return res.status(400).json({ error: friendly });
  }
});

app.post('/api/bluesky/blogs/:id/test-post', async (req, res) => {
  const blogId = String(req.params.id || '');
  if (!SAFE_ID_RE.test(blogId)) {
    return res.status(400).json({ error: 'Invalid blog ID.' });
  }
  const blogs = readJson(BLUESKY_BLOGS_FILE, []);
  const blog = blogs.find((b) => b.id === blogId);
  if (!blog) {
    return res.status(404).json({ error: 'Bluesky blog not found.' });
  }
  const accounts = readJson(BLUESKY_ACCOUNTS_FILE, []);
  const account = accounts.find((a) => a.id === blog.accountId);
  if (!account) {
    return res.status(400).json({ error: 'The connected Bluesky account could not be found.' });
  }

  let sessionPath;
  try {
    sessionPath = resolveSessionPath(account.sessionFile);
    if (!hasSessionInMemory(sessionPath)) {
      return res.status(400).json({ error: `Please reconnect Bluesky account ${account.name}.` });
    }
  } catch {
    return res.status(400).json({ error: `Please reconnect Bluesky account ${account.name}.` });
  }

  const settings = readSettings();
  const posted = readJson(POSTED_FILE, {});
  const warmup = getBlueskyWarmupStatus(account, posted);
  const mode = chooseBlueskyNextPostMode(warmup);

  try {
    const { post, usedOlderFallback } = await pickLatestPostForTest(blog.blogUrl, blog.startDate);
    let captionText = '';
    if (settings.geminiBlueskyCaptions) {
      const aiCap = await generateBlueskyCaption({
        title: post.title,
        excerpt: post.excerpt || post.title,
        withLink: mode === 'link',
      });
      captionText = aiCap.text;
    } else {
      const cleanExcerpt = stripUrlsFromText(post.excerpt || '').slice(0, 180);
      captionText = cleanExcerpt ? `${post.title}\n\n${cleanExcerpt}` : post.title;
    }

    const published = await postToBluesky({
      sessionPath,
      text: captionText,
      mode,
      imageUrl: post.imageUrl || '',
      postUrl: post.url,
      postTitle: post.title,
      excerpt: post.excerpt || '',
    });

    const completedAt = Date.now();
    const todayKey = getTodayDateKey(new Date(completedAt));
    posted[`bluesky::${blog.id}::${post.url}`] = {
      platform: 'bluesky',
      blogId: blog.id,
      blogName: blog.blogName,
      accountId: account.id,
      accountName: account.name,
      postUrl: post.url,
      postTitle: post.title,
      mode: published.mode,
      hasImage: published.hasImage,
      postUri: published.uri,
      publishedAt: completedAt,
      dayKey: todayKey,
    };
    writeJsonAtomic(POSTED_FILE, posted);
    writeJsonAtomic(SETTINGS_FILE, { ...settings, lastBlueskyPostedAt: completedAt });

    const modeDesc =
      published.mode === 'link'
        ? 'with blog link card'
        : published.hasImage
          ? 'image-only (no link)'
          : 'text-only (no link)';
    const noteSuffix = usedOlderFallback ? ' (latest available post for test)' : '';
    const message = `Test Bluesky post published (${account.name}, Day ${warmup.dayNumber}, ${modeDesc}): "${post.title}"${noteSuffix}`;
    addActivity('uploaded', message);
    return res.json({
      ok: true,
      platform: 'Bluesky',
      postTitle: post.title,
      postUrl: post.url,
      mode: published.mode,
      hasImage: published.hasImage,
      message,
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'NO_BLOG_IMAGE') {
      const msg = `Skipped "${blog.blogName}" test post — no blog image found`;
      addActivity('notice', msg);
      return res.status(400).json({ error: msg });
    }
    const friendly = toFriendlyErrorMessage(err);
    addActivity('notice', `Bluesky test post failed for ${blog.blogName}: ${friendly}`);
    return res.status(400).json({ error: friendly });
  }
});

app.post('/api/check-now', (_req, res) => {
  if (isCycleRunning || isFlipProcessing || isSubstackProcessing) {
    return res.json({ started: false, isChecking: true });
  }
  void runAutomationCycle();
  return res.json({ started: true, isChecking: true });
});

function serveLastFlipImage(_req, res) {
  return res.status(404).end();
}

app.get('/last-flip.png', serveLastFlipImage);
app.get('/public/last-flip.png', serveLastFlipImage);

app.get('/health', (_req, res) => {
  return res.status(200).json({
    ok: true,
    status: 'alive',
    storage: 'supabase-stateless',
    zeroLocalWrites: true,
    defaultStartDate: DEFAULT_START_DATE,
    uptimeSeconds: Math.floor(process.uptime()),
    supabaseConfigured: isSupabaseConfigured(),
    geminiPool: getGeminiPoolStatus(),
    schedulerActive: true,
    lastKeepAliveAt,
    timestamp: new Date().toISOString(),
  });
});

app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'The uploaded file is too large (max 2 MB).' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid request format.' });
  }
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// Rule 3: Check all connected Blogger RSS feeds automatically every 10 minutes 24/7
cron.schedule('*/10 * * * *', () => {
  void runAutomationCycle();
});

// Silent Keep-Alive ping every 6 hours for Flipboard, Medium, and Substack sessions
cron.schedule('0 */6 * * *', () => {
  void runKeepAlivePing();
});

// Keep Supabase activity_logs clean by pruning old rows every hour (keep latest 500)
cron.schedule('0 * * * *', () => {
  if (isSupabaseConfigured()) {
    void pruneOldActivityLogs(500);
  }
});

// Rule 2: Process queued posts every 30s (Flipboard: 20-min gap, Substack Notes: 2-hour gap)
setInterval(() => {
  void processFlipQueue({ triggeredByCheck: false });
  void processSubstackQueue({ triggeredByCheck: false });
}, QUEUE_POLL_MS);

// Safety guards so transient async errors never kill the 24/7 cloud server
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled rejection:', reason instanceof Error ? reason.message : 'unknown');
});

function handleGracefulShutdown(signal) {
  console.log(`[Process] Received ${signal}, shutting down gracefully...`);
  if (serverInstance) {
    serverInstance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  } else {
    process.exit(0);
  }
}
process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

async function startServer() {
  if (!hasAnyGeminiKey()) {
    console.warn('[Config] No Gemini API keys set (GEMINI_API_KEYS / GEMINI_API_KEY_1..5 / GEMINI_API_KEY). Fallback hashtags will be used.');
  }
  if (!isSupabaseConfigured()) {
    console.warn('[Config] SUPABASE_URL / SUPABASE_KEY not set. Running in volatile memory-only mode (zero disk writes).');
  }

  await hydrateAccountsFromSupabase().catch(() => {});

  const distIndexPath = path.join(DIST_DIR, 'index.html');
  const publicIndexPath = path.join(PUBLIC_DIR, 'index.html');

  if (process.env['DEV_VITE'] === 'true') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distIndexPath)) {
    app.use(express.static(DIST_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(distIndexPath);
    });
  } else if (fs.existsSync(publicIndexPath)) {
    app.use(express.static(PUBLIC_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(publicIndexPath);
    });
  } else {
    app.get('/', (_req, res) => {
      return res.status(200).json({
        ok: true,
        service: 'FlipBridge API',
        status: 'alive',
        note: 'Frontend build (dist/) not found; API and 24/7 scheduler are running.',
      });
    });
    app.get('*', (_req, res) => {
      return res.status(404).json({ ok: false, error: 'Route not found.' });
    });
  }

  serverInstance = app.listen(PORT, '0.0.0.0', () => {
    console.log(`FlipBridge running on http://0.0.0.0:${PORT}`);
    // Run an initial silent keep-alive check 30s after startup (non-blocking)
    setTimeout(() => {
      void runKeepAlivePing();
    }, 30000).unref();
  });
}

startServer().catch((err) => {
  console.error('Failed to start FlipBridge server:', err);
  process.exit(1);
});

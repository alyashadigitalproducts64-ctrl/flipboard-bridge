// Multi-API Key Rotation / Fallback Pool for Gemini (@google/genai Interactions API).
// Supports:
//   - GEMINI_API_KEYS (comma-separated list)
//   - GEMINI_API_KEY_1 .. GEMINI_API_KEY_5
//   - GEMINI_API_KEY (single key backward-compatible fallback)
// SECURITY: Never prints or returns actual API key values — logs only 1-based key index (#1, #2...).

import { GoogleGenAI } from '@google/genai';

export const GEMINI_MODEL = 'gemini-helium';

const COOLDOWN_429_MS = 20 * 60 * 1000; // 20 minutes on quota/rate-limit
const COOLDOWN_403_MS = 60 * 60 * 1000; // 60 minutes on invalid/forbidden key
const COOLDOWN_5XX_MS = 2 * 60 * 1000;  // 2 minutes on transient upstream error

const cooldownState = new Map(); // index (1-based) -> { cooldownUntil, lastStatus, lastReason }
let cooldownPersistHook = null;
let logHook = null;

function parseConfiguredKeys() {
  const rawList = [];

  const csv = String(process.env['GEMINI_API_KEYS'] || '').trim();
  if (csv) {
    for (const part of csv.split(/[\s,;]+/)) {
      const k = part.trim();
      if (k) rawList.push(k);
    }
  }

  for (let i = 1; i <= 10; i += 1) {
    const val = String(process.env[`GEMINI_API_KEY_${i}`] || '').trim();
    if (val) rawList.push(val);
  }

  const single = String(process.env['GEMINI_API_KEY'] || '').trim();
  if (single) rawList.push(single);

  // Deduplicate while preserving order
  const seen = new Set();
  const keys = [];
  for (const key of rawList) {
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

export function setGeminiPoolHooks({ onCooldownChange = null, onLog = null } = {}) {
  cooldownPersistHook = typeof onCooldownChange === 'function' ? onCooldownChange : null;
  logHook = typeof onLog === 'function' ? onLog : null;
}

export function loadGeminiCooldowns(saved) {
  cooldownState.clear();
  if (!saved || typeof saved !== 'object') return;
  const now = Date.now();
  for (const [k, v] of Object.entries(saved)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 1) continue;
    const until = Number(v?.cooldownUntil || 0);
    if (until > now) {
      cooldownState.set(idx, {
        cooldownUntil: until,
        lastStatus: Number(v?.lastStatus || 0) || null,
        lastReason: String(v?.lastReason || '').slice(0, 160),
      });
    }
  }
}

export function exportGeminiCooldowns() {
  const now = Date.now();
  const out = {};
  for (const [idx, info] of cooldownState.entries()) {
    if (info && Number(info.cooldownUntil || 0) > now) {
      out[String(idx)] = {
        cooldownUntil: Number(info.cooldownUntil),
        lastStatus: info.lastStatus || null,
        lastReason: String(info.lastReason || '').slice(0, 160),
      };
    }
  }
  return out;
}

function persistCooldowns() {
  if (cooldownPersistHook) {
    try {
      void cooldownPersistHook(exportGeminiCooldowns());
    } catch {
      // Non-fatal
    }
  }
}

function emitPoolLog(level, httpStatus, message) {
  if (logHook) {
    try {
      logHook({ platform: 'gemini', level, httpStatus, message });
      return;
    } catch {
      // Fallback below
    }
  }
  if (level === 'error' || level === 'warning') {
    console.warn(`[GeminiPool] ${message}`);
  }
}

export function hasAnyGeminiKey() {
  return parseConfiguredKeys().length > 0;
}

export function getGeminiPoolStatus() {
  const keys = parseConfiguredKeys();
  const now = Date.now();
  let availableCount = 0;
  let coolingCount = 0;
  const slots = keys.map((_key, i) => {
    const idx = i + 1;
    const state = cooldownState.get(idx);
    const activeCooldown = state && state.cooldownUntil > now;
    if (activeCooldown) coolingCount += 1;
    else availableCount += 1;
    return {
      index: idx,
      status: activeCooldown ? 'cooldown' : 'ready',
      cooldownUntil: activeCooldown ? new Date(state.cooldownUntil).toISOString() : null,
      lastStatus: activeCooldown ? state.lastStatus || null : null,
    };
  });

  return {
    totalKeys: keys.length,
    availableKeys: availableCount,
    coolingKeys: coolingCount,
    slots,
  };
}

function extractGeminiHttpInfo(err) {
  const rawMsg = String(err?.message || '');
  const lower = rawMsg.toLowerCase();
  const statusFromErr = Number(err?.status || err?.statusCode || err?.code || 0);

  let httpStatus = Number.isInteger(statusFromErr) && statusFromErr >= 100 && statusFromErr < 600
    ? statusFromErr
    : null;

  if (!httpStatus) {
    const match = rawMsg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
    if (match) httpStatus = Number(match[1]);
  }

  if (httpStatus === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return { code: 'GEMINI_RATE_LIMIT', httpStatus: 429, cooldownMs: COOLDOWN_429_MS, label: '429 quota exceeded' };
  }
  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    lower.includes('permission_denied') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('expired')
  ) {
    return {
      code: 'GEMINI_AUTH_ERROR',
      httpStatus: httpStatus || 403,
      cooldownMs: COOLDOWN_403_MS,
      label: `${httpStatus || 403} invalid/forbidden key`,
    };
  }
  if (httpStatus && httpStatus >= 500) {
    return { code: 'GEMINI_SERVER_ERROR', httpStatus, cooldownMs: COOLDOWN_5XX_MS, label: `HTTP ${httpStatus}` };
  }
  return { code: 'GEMINI_FAILED', httpStatus: httpStatus || null, cooldownMs: 0, label: rawMsg.slice(0, 120) || 'request failed' };
}

/**
 * Execute a Gemini Interactions API call rotating across all configured keys.
 * Automatically puts failing keys (429 / 403 / invalid / 5xx) on cooldown and retries next key.
 * Throws Error('GEMINI_KEY_MISSING' | 'GEMINI_ALL_KEYS_COOLING' | 'GEMINI_RATE_LIMIT' | 'GEMINI_AUTH_ERROR' | 'GEMINI_FAILED').
 */
export async function callGeminiWithRotation({
  systemInstruction,
  prompt,
  responseFormat = undefined,
  model = GEMINI_MODEL,
}) {
  const keys = parseConfiguredKeys();
  if (keys.length === 0) {
    const err = new Error('GEMINI_KEY_MISSING');
    err.httpStatus = null;
    throw err;
  }

  const now = Date.now();
  const candidates = [];
  for (let i = 0; i < keys.length; i += 1) {
    const idx = i + 1;
    const state = cooldownState.get(idx);
    if (!state || state.cooldownUntil <= now) {
      candidates.push({ idx, key: keys[i] });
    }
  }

  if (candidates.length === 0) {
    const nextReadyMs = Math.min(...Array.from(cooldownState.values()).map((s) => s.cooldownUntil || now));
    const waitMin = Math.max(1, Math.ceil((nextReadyMs - now) / 60000));
    emitPoolLog('warning', 429, `All ${keys.length} Gemini key(s) on cooldown (next retry in ~${waitMin}m)`);
    const err = new Error('GEMINI_ALL_KEYS_COOLING');
    err.httpStatus = 429;
    throw err;
  }

  let lastInfo = { code: 'GEMINI_FAILED', httpStatus: null };

  for (let attemptIdx = 0; attemptIdx < candidates.length; attemptIdx += 1) {
    const { idx, key } = candidates[attemptIdx];
    const nextCandidate = candidates[attemptIdx + 1] || null;

    try {
      const ai = new GoogleGenAI({
        apiKey: key,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const params = {
        model,
        system_instruction: systemInstruction,
        input: prompt,
        store: false,
      };
      if (responseFormat) {
        params.response_format = responseFormat;
      }

      const interaction = await ai.interactions.create(params);
      const output = String(interaction?.output_text || '').trim();
      if (!output) {
        lastInfo = { code: 'GEMINI_EMPTY_RESPONSE', httpStatus: null };
        if (nextCandidate) {
          emitPoolLog('warning', null, `Gemini key #${idx} returned empty text, switching to key #${nextCandidate.idx}`);
          continue;
        }
        const err = new Error('GEMINI_EMPTY_RESPONSE');
        err.httpStatus = null;
        throw err;
      }

      // Clear prior cooldown on success
      if (cooldownState.has(idx)) {
        cooldownState.delete(idx);
        persistCooldowns();
      }
      return { text: output, keyIndex: idx };
    } catch (err) {
      if (err instanceof Error && err.message === 'GEMINI_EMPTY_RESPONSE') {
        throw err;
      }
      const info = extractGeminiHttpInfo(err);
      lastInfo = info;

      if (info.cooldownMs > 0) {
        cooldownState.set(idx, {
          cooldownUntil: Date.now() + info.cooldownMs,
          lastStatus: info.httpStatus,
          lastReason: info.label,
        });
        persistCooldowns();
      }

      if (nextCandidate) {
        emitPoolLog(
          'warning',
          info.httpStatus,
          `Gemini key #${idx} hit ${info.label}, switching to key #${nextCandidate.idx}`
        );
        continue;
      }

      emitPoolLog(
        'error',
        info.httpStatus,
        `Gemini key #${idx} hit ${info.label}; no backup key left in pool`
      );
    }
  }

  const finalErr = new Error(lastInfo.code || 'GEMINI_FAILED');
  finalErr.httpStatus = lastInfo.httpStatus || null;
  throw finalErr;
}

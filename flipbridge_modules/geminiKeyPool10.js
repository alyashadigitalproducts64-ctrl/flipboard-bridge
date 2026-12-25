// Standalone 10-Key Round-Robin Gemini API Pool (ESM, lazy-loads @google/genai).
// Zero side effects on import: no SDK load, network call, timer, or throw at load time.
// Reads GEMINI_API_KEY_1 through GEMINI_API_KEY_10 strictly from process.env.
// Rotates round-robin and cools down/falls back on 429/quota/401/403/5xx/empty responses.
// SECURITY: Never prints, logs, or returns actual API key values — only slot numbers (#1..#10).

export const DEFAULT_GEMINI_MODEL = 'gemini-helium';

const COOLDOWN_429_MS = 20 * 60 * 1000; // 20 minutes on quota/rate limit
const COOLDOWN_AUTH_MS = 60 * 60 * 1000; // 60 minutes on 401/403/invalid key
const COOLDOWN_5XX_MS = 2 * 60 * 1000; // 2 minutes on transient 5xx error
const COOLDOWN_DEFAULT_MS = 30 * 1000; // 30 seconds on other errors

let roundRobinCursor = 0;
let cachedGoogleGenAI = null;
const slotCooldowns = new Map(); // slot (1..10) -> { cooldownUntil, lastStatus, lastReason }

/**
 * Lazy-load @google/genai only when a request actually runs.
 * Missing optional SDK will never crash server startup.
 */
async function loadGoogleGenAIClass() {
  if (cachedGoogleGenAI) return cachedGoogleGenAI;
  try {
    const mod = await import('@google/genai');
    const Ctor = mod?.GoogleGenAI;
    if (typeof Ctor !== 'function') {
      throw new Error('GoogleGenAI export not found');
    }
    cachedGoogleGenAI = Ctor;
    return Ctor;
  } catch (err) {
    const wrap = new Error(
      `GEMINI_SDK_UNAVAILABLE: Could not load "@google/genai" (${String(err?.message || 'missing package').slice(0, 100)}).`
    );
    wrap.code = 'GEMINI_SDK_UNAVAILABLE';
    wrap.httpStatus = null;
    throw wrap;
  }
}

function loadKeysFromEnv() {
  const seen = new Set();
  const entries = [];
  for (let slot = 1; slot <= 10; slot += 1) {
    const raw = String(process.env[`GEMINI_API_KEY_${slot}`] || '').trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    entries.push({ slot, key: raw });
  }
  return entries;
}

function classifyError(err) {
  const rawMsg = String(err?.message || '');
  const lower = rawMsg.toLowerCase();
  const statusFromErr = Number(err?.status || err?.statusCode || err?.code || 0);
  let httpStatus =
    Number.isInteger(statusFromErr) && statusFromErr >= 100 && statusFromErr < 600
      ? statusFromErr
      : null;

  if (!httpStatus) {
    const match = rawMsg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
    if (match) httpStatus = Number(match[1]);
  }

  if (httpStatus === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      code: 'GEMINI_RATE_LIMIT',
      httpStatus: 429,
      cooldownMs: COOLDOWN_429_MS,
      reason: '429 quota exceeded',
    };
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
      cooldownMs: COOLDOWN_AUTH_MS,
      reason: `${httpStatus || 403} invalid/forbidden key`,
    };
  }
  if (httpStatus && httpStatus >= 500) {
    return {
      code: 'GEMINI_SERVER_ERROR',
      httpStatus,
      cooldownMs: COOLDOWN_5XX_MS,
      reason: `HTTP ${httpStatus}`,
    };
  }
  return {
    code: 'GEMINI_FAILED',
    httpStatus: httpStatus || null,
    cooldownMs: COOLDOWN_DEFAULT_MS,
    reason: rawMsg.slice(0, 100) || 'request error',
  };
}

export function hasGeminiKeyPool10() {
  return loadKeysFromEnv().length > 0;
}

export function resetKeyPool10Cooldowns() {
  slotCooldowns.clear();
  roundRobinCursor = 0;
}

export function getKeyPool10Status() {
  const entries = loadKeysFromEnv();
  const now = Date.now();
  let availableKeys = 0;
  let coolingKeys = 0;

  const slots = entries.map(({ slot }) => {
    const info = slotCooldowns.get(slot);
    const isCooling = Boolean(info && info.cooldownUntil > now);
    if (isCooling) coolingKeys += 1;
    else availableKeys += 1;
    return {
      slot,
      status: isCooling ? 'cooldown' : 'ready',
      cooldownUntil: isCooling ? new Date(info.cooldownUntil).toISOString() : null,
      lastStatus: isCooling ? info.lastStatus : null,
    };
  });

  return {
    totalKeys: entries.length,
    availableKeys,
    coolingKeys,
    nextCursor: roundRobinCursor,
    slots,
  };
}

/**
 * Call Gemini using round-robin rotation across GEMINI_API_KEY_1..10 with fallback.
 *
 * @param {object} params
 * @param {string} params.prompt
 * @param {string} [params.systemInstruction]
 * @param {object} [params.responseFormat]
 * @param {string} [params.model='gemini-helium']
 * @param {(msg: string) => void} [params.onLog]
 */
export async function callGeminiWithPool10({
  prompt,
  systemInstruction = undefined,
  responseFormat = undefined,
  model = DEFAULT_GEMINI_MODEL,
  onLog = (msg) => console.warn(`[geminiKeyPool10] ${msg}`),
}) {
  const entries = loadKeysFromEnv();
  if (entries.length === 0) {
    const err = new Error('GEMINI_POOL_EMPTY');
    err.httpStatus = null;
    throw err;
  }

  const GoogleGenAI = await loadGoogleGenAIClass();

  const now = Date.now();
  const startOffset = roundRobinCursor % entries.length;
  roundRobinCursor = (roundRobinCursor + 1) % entries.length;

  const ordered = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[(startOffset + i) % entries.length];
    const info = slotCooldowns.get(entry.slot);
    if (!info || info.cooldownUntil <= now) ordered.push(entry);
  }

  if (ordered.length === 0) {
    const earliest = Math.min(
      ...Array.from(slotCooldowns.values()).map((v) => v.cooldownUntil || now)
    );
    const waitMin = Math.max(1, Math.ceil((earliest - now) / 60_000));
    if (typeof onLog === 'function') {
      onLog(`All ${entries.length} Gemini keys cooling down (next retry in ~${waitMin}m).`);
    }
    const err = new Error('GEMINI_ALL_KEYS_COOLING');
    err.httpStatus = 429;
    throw err;
  }

  let lastClassified = { code: 'GEMINI_FAILED', httpStatus: null };

  for (let i = 0; i < ordered.length; i += 1) {
    const current = ordered[i];
    const next = ordered[i + 1] || null;

    try {
      const ai = new GoogleGenAI({
        apiKey: current.key,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const request = {
        model,
        input: prompt,
        store: false,
      };
      if (systemInstruction) request.system_instruction = systemInstruction;
      if (responseFormat) request.response_format = responseFormat;

      const interaction = await ai.interactions.create(request);
      const text = String(interaction?.output_text || '').trim();
      if (!text) {
        lastClassified = { code: 'GEMINI_EMPTY_RESPONSE', httpStatus: null };
        slotCooldowns.set(current.slot, {
          cooldownUntil: Date.now() + COOLDOWN_DEFAULT_MS,
          lastStatus: null,
          lastReason: 'empty response',
        });
        if (typeof onLog === 'function') {
          onLog(
            next
              ? `Key #${current.slot} returned empty output, switching to Key #${next.slot}.`
              : `Key #${current.slot} returned empty output; no remaining fallback key.`
          );
        }
        continue;
      }

      if (slotCooldowns.has(current.slot)) slotCooldowns.delete(current.slot);
      return { text, keySlot: current.slot, model };
    } catch (err) {
      const info = classifyError(err);
      lastClassified = info;
      slotCooldowns.set(current.slot, {
        cooldownUntil: Date.now() + info.cooldownMs,
        lastStatus: info.httpStatus,
        lastReason: info.reason,
      });

      if (typeof onLog === 'function') {
        onLog(
          next
            ? `Key #${current.slot} hit ${info.reason}, switching to Key #${next.slot}.`
            : `Key #${current.slot} hit ${info.reason}; no remaining fallback key.`
        );
      }
    }
  }

  const finalErr = new Error(lastClassified.code);
  finalErr.httpStatus = lastClassified.httpStatus;
  throw finalErr;
}

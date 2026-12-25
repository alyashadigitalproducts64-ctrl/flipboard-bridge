// Standalone 20-day warm-up rules module for Substack and Medium.
// Configurable per platform or globally via `startDate`.
//   - Substack (Days 1–20): max 3 posts per day.
//   - Medium   (Days 1–20): max 2 posts per day + strict link stripping until Day 20 ends.
//   - After Day 20: daily limits and link restrictions automatically lift.

export const WARMUP_DAYS = 20;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const PLATFORM_WARMUP_DEFAULTS = {
  substack: {
    warmupDays: WARMUP_DAYS,
    warmupDailyMax: 3,
    stripLinksDuringWarmup: false,
    maxLinksDuringWarmup: null,
  },
  medium: {
    warmupDays: WARMUP_DAYS,
    warmupDailyMax: 2,
    stripLinksDuringWarmup: true,
    maxLinksDuringWarmup: 0,
  },
};

function toTimestampMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) return parsed;
  }
  return NaN;
}

function normalizePlatform(platform) {
  return String(platform || '').trim().toLowerCase();
}

/**
 * Compute warm-up status for a platform given a configurable start date.
 *
 * @param {object} params
 * @param {'substack'|'medium'|string} params.platform
 * @param {string|number|Date} params.startDate
 * @param {string|number|Date} [params.now=Date.now()]
 * @param {number} [params.warmupDays=20]
 */
export function getWarmupStatus({ platform, startDate, now = Date.now(), warmupDays = WARMUP_DAYS }) {
  const key = normalizePlatform(platform);
  const rules = PLATFORM_WARMUP_DEFAULTS[key] || {
    warmupDays: WARMUP_DAYS,
    warmupDailyMax: Infinity,
    stripLinksDuringWarmup: false,
    maxLinksDuringWarmup: null,
  };
  const totalDays =
    Number.isInteger(Number(warmupDays)) && Number(warmupDays) > 0
      ? Number(warmupDays)
      : rules.warmupDays;

  const startMs = toTimestampMs(startDate);
  const nowMs = toTimestampMs(now);
  if (Number.isNaN(startMs) || Number.isNaN(nowMs)) {
    // Fail safely into warm-up if startDate is missing/invalid.
    return {
      platform: key,
      dayNumber: 1,
      inWarmup: true,
      warmupDays: totalDays,
      dailyMax: rules.warmupDailyMax,
      allowLinks: !rules.stripLinksDuringWarmup,
      maxLinks: rules.stripLinksDuringWarmup ? 0 : rules.maxLinksDuringWarmup,
      warmupEndsAt: null,
    };
  }

  const elapsedMs = Math.max(0, nowMs - startMs);
  const dayNumber = Math.floor(elapsedMs / MS_PER_DAY) + 1;
  const inWarmup = dayNumber <= totalDays;
  const warmupEndsAt = new Date(startMs + totalDays * MS_PER_DAY).toISOString();

  return {
    platform: key,
    dayNumber,
    inWarmup,
    warmupDays: totalDays,
    dailyMax: inWarmup ? rules.warmupDailyMax : Infinity,
    allowLinks: inWarmup ? !rules.stripLinksDuringWarmup : true,
    maxLinks: inWarmup ? (rules.stripLinksDuringWarmup ? 0 : rules.maxLinksDuringWarmup) : null,
    warmupEndsAt,
  };
}

/**
 * Check whether another post is allowed today under the 20-day warm-up limit.
 */
export function canPublishToday({ platform, startDate, postsTodayCount = 0, now = Date.now(), warmupDays = WARMUP_DAYS }) {
  const status = getWarmupStatus({ platform, startDate, now, warmupDays });
  const count = Math.max(0, Number(postsTodayCount) || 0);
  const allowed = count < status.dailyMax;
  return {
    ...status,
    postsTodayCount: count,
    remainingToday: Number.isFinite(status.dailyMax) ? Math.max(0, status.dailyMax - count) : Infinity,
    allowed,
    reason: allowed
      ? 'ok'
      : `Daily warm-up cap reached for ${status.platform} (Day ${status.dayNumber}/${status.warmupDays}: ${count}/${status.dailyMax}).`,
  };
}

/**
 * Strictly strip URLs and HTML anchor links during Medium warm-up (keeps anchor text readable).
 */
export function stripLinksForWarmup(input, { isHtml = false } = {}) {
  let out = String(input || '');
  if (!out) return '';

  if (isHtml) {
    // Unwrap <a ...>label</a> -> label
    out = out.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1');
  }

  // Strip Markdown links [label](https://...) -> label
  out = out.replace(/\[([^\]]+)\]\(\s*https?:\/\/[^)\s]+\s*\)/gi, '$1');

  // Strip raw URLs and bare www. links
  out = out.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '');
  out = out.replace(/\bwww\.[^\s"'<>)\]]+/gi, '');

  // Clean extra whitespace created by removed links
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
  return out;
}

/**
 * One-call helper that applies both daily caps and Medium link stripping rules.
 */
export function applyWarmupRules({
  platform,
  startDate,
  postsTodayCount = 0,
  text = '',
  html = '',
  now = Date.now(),
  warmupDays = WARMUP_DAYS,
}) {
  const decision = canPublishToday({ platform, startDate, postsTodayCount, now, warmupDays });
  const shouldStrip = !decision.allowLinks;

  return {
    ...decision,
    linksStripped: shouldStrip,
    text: shouldStrip ? stripLinksForWarmup(text, { isHtml: false }) : String(text || ''),
    html: shouldStrip ? stripLinksForWarmup(html, { isHtml: true }) : String(html || ''),
  };
}

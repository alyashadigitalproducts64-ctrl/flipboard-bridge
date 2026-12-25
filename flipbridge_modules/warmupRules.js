// Standalone 20-day warm-up rules module for Substack and Medium (ESM, zero dependencies).
// Zero side effects on import: pure synchronous helper functions only.
//   - Substack (Days 1–20): max 3 posts per day.
//   - Medium   (Days 1–20): max 2 posts per day + strict link stripping until Day 20 ends.
//   - After Day 20: daily limits and link restrictions automatically lift.

export const WARMUP_DAYS = 20;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const PLATFORM_WARMUP_DEFAULTS = Object.freeze({
  substack: Object.freeze({
    warmupDays: WARMUP_DAYS,
    warmupDailyMax: 3,
    stripLinksDuringWarmup: false,
    maxLinksDuringWarmup: null,
  }),
  medium: Object.freeze({
    warmupDays: WARMUP_DAYS,
    warmupDailyMax: 2,
    stripLinksDuringWarmup: true,
    maxLinksDuringWarmup: 0,
  }),
});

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
    // Fail safely into warm-up when startDate is missing or invalid.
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
export function canPublishToday({
  platform,
  startDate,
  postsTodayCount = 0,
  now = Date.now(),
  warmupDays = WARMUP_DAYS,
}) {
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
 * Strictly strip HTML <a> links, Markdown links, http(s) URLs, and bare www. links
 * while preserving readable anchor text.
 */
export function stripLinksForWarmup(input, { isHtml = false } = {}) {
  let out = String(input || '');
  if (!out) return '';

  if (isHtml) {
    out = out.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1');
  }

  out = out.replace(/\[([^\]]+)\]\(\s*(?:https?:\/\/|www\.)[^)\s]+\s*\)/gi, '$1');
  out = out.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '');
  out = out.replace(/\bwww\.[^\s"'<>)\]]+/gi, '');
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
  return out;
}

/**
 * One-call helper applying both daily caps and Medium link stripping rules.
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

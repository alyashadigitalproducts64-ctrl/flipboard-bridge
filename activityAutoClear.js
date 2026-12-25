// Standalone 12-hour activity/logs/history auto-clear helper.
// STRICT GUARANTEE: Clears ONLY activity/logs/history.
// Never touches connected_accounts, sessions, publish_queue, or runner_state.

export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

let intervalHandle = null;
let isClearing = false;

function getSupabaseConfig() {
  const rawUrl = String(process.env['SUPABASE_URL'] || '').trim().replace(/\/+$/, '');
  const rawKey = String(process.env['SUPABASE_KEY'] || '').trim();
  if (!rawUrl || !rawKey) return null;

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return {
      baseUrl: `${parsed.protocol}//${parsed.host}`,
      apiKey: rawKey,
    };
  } catch {
    return null;
  }
}

function buildSupabaseHeaders(apiKey) {
  const isNewKeyFormat = /^sb_(secret|publishable)_/i.test(apiKey);
  return {
    apikey: apiKey,
    ...(isNewKeyFormat ? {} : { Authorization: `Bearer ${apiKey}` }),
    Accept: 'application/json',
    Prefer: 'return=minimal',
  };
}

/**
 * Clears ONLY the Supabase `activity_logs` table (if configured) and optional
 * in-memory activity/history callback. Leaves all accounts, sessions, queues,
 * and runner_state completely untouched.
 *
 * @param {object} [options]
 * @param {() => (void | Promise<void>)} [options.clearInMemoryLogs]
 * @param {() => (void | Promise<any>)} [options.clearRemoteLogs]
 * @param {string} [options.supabaseTable='activity_logs']
 * @param {(msg: string) => void} [options.onLog]
 */
export async function clearActivityLogsOnly({
  clearInMemoryLogs = null,
  clearRemoteLogs = null,
  supabaseTable = 'activity_logs',
  onLog = (msg) => console.log(`[activityAutoClear] ${msg}`),
} = {}) {
  if (isClearing) {
    return { ok: false, skipped: true, reason: 'already_running' };
  }

  // Hard safety guard: only permit clearing activity/log/history tables.
  const safeTable = String(supabaseTable || 'activity_logs').trim().toLowerCase();
  const ALLOWED_LOG_TABLES = new Set(['activity_logs', 'activity', 'logs', 'history']);
  if (!ALLOWED_LOG_TABLES.has(safeTable)) {
    throw new Error(`Refusing to clear non-log table "${safeTable}".`);
  }

  isClearing = true;
  const result = {
    ok: true,
    memoryCleared: false,
    supabaseCleared: false,
    httpStatus: null,
    clearedAt: new Date().toISOString(),
  };

  try {
    if (typeof clearInMemoryLogs === 'function') {
      await clearInMemoryLogs();
      result.memoryCleared = true;
    }

    if (typeof clearRemoteLogs === 'function') {
      const remoteRes = await clearRemoteLogs();
      result.supabaseCleared = remoteRes?.ok !== false;
      result.httpStatus = remoteRes?.status ?? null;
    } else {
      const cfg = getSupabaseConfig();
      if (cfg) {
        const url = `${cfg.baseUrl}/rest/v1/${encodeURIComponent(safeTable)}?id=gt.0`;
        const res = await fetch(url, {
          method: 'DELETE',
          headers: buildSupabaseHeaders(cfg.apiKey),
          signal: AbortSignal.timeout(12000),
        });
        result.httpStatus = res.status;
        result.supabaseCleared = res.ok;
        if (!res.ok) {
          result.ok = false;
        }
      }
    }

    if (typeof onLog === 'function') {
      onLog(
        `Cleared activity logs only (memory=${result.memoryCleared}, supabase=${result.supabaseCleared}${
          result.httpStatus ? `, HTTP ${result.httpStatus}` : ''
        }).`
      );
    }
    return result;
  } catch (err) {
    result.ok = false;
    result.error = String(err?.message || 'clear_failed').slice(0, 160);
    if (typeof onLog === 'function') {
      onLog(`Activity clear warning: ${result.error}`);
    }
    return result;
  } finally {
    isClearing = false;
  }
}

/**
 * Starts a non-blocking 12-hour interval that clears ONLY activity/logs/history.
 * Calling again replaces the existing timer safely.
 */
export function startActivityAutoClear(options = {}) {
  stopActivityAutoClear();
  const intervalMs =
    Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) >= 60_000
      ? Number(options.intervalMs)
      : TWELVE_HOURS_MS;

  if (options.runImmediately === true) {
    void clearActivityLogsOnly(options);
  }

  intervalHandle = setInterval(() => {
    void clearActivityLogsOnly(options);
  }, intervalMs);

  // Never keep Node process alive solely for this background cleanup timer.
  if (typeof intervalHandle.unref === 'function') {
    intervalHandle.unref();
  }

  return {
    stop: stopActivityAutoClear,
    intervalMs,
  };
}

export function stopActivityAutoClear() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

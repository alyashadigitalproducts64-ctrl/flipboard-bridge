// Stateless Supabase REST client (Node 20+ native fetch, zero extra dependencies).
// Covers: connected_accounts, runner_state, publish_queue, activity_logs, prune_old_activity_logs().
// Reads SUPABASE_URL and SUPABASE_KEY strictly from server-side environment variables.

const SUPABASE_TIMEOUT_MS = 12000;
const ACCOUNTS_TABLE = 'connected_accounts';
const STATE_TABLE = 'runner_state';
const QUEUE_TABLE = 'publish_queue';
const LOGS_TABLE = 'activity_logs';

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

export function isSupabaseConfigured() {
  return getSupabaseConfig() !== null;
}

function buildSupabaseHeaders(apiKey, extra = {}) {
  const isNewKeyFormat = /^sb_(secret|publishable)_/i.test(apiKey);
  return {
    apikey: apiKey,
    ...(isNewKeyFormat ? {} : { Authorization: `Bearer ${apiKey}` }),
    Accept: 'application/json',
    ...extra,
  };
}

async function supabaseFetchWithRetry(url, options, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
      });
      if (res.status >= 500 && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 700 * attempt));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 700 * attempt));
      }
    }
  }
  throw lastErr || new Error('SUPABASE_UNREACHABLE');
}

function sanitizeLogText(raw, maxLen = 500) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

// ---------------------------------------------------------------------------
// 1. connected_accounts (credentials + Playwright storage_state JSONB)
// ---------------------------------------------------------------------------

export async function listConnectedAccounts() {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: true, rows: [] };

  const url =
    `${cfg.baseUrl}/rest/v1/${ACCOUNTS_TABLE}` +
    `?select=platform,handle,auth_data,storage_state,status,last_error,last_checked_at,updated_at` +
    `&order=updated_at.asc`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'GET',
      headers: buildSupabaseHeaders(cfg.apiKey),
    });
    if (!res.ok) {
      console.error(`[Supabase] connected_accounts GET HTTP ${res.status}`);
      return { configured: true, ok: false, status: res.status, rows: [] };
    }
    const rows = await res.json().catch(() => []);
    return {
      configured: true,
      ok: true,
      rows: Array.isArray(rows) ? rows : [],
    };
  } catch (err) {
    console.error(`[Supabase] connected_accounts GET failed: ${sanitizeLogText(err?.message, 120)}`);
    return { configured: true, ok: false, status: 0, rows: [] };
  }
}

export async function upsertConnectedAccount({
  platform,
  handle,
  authData,
  storageState = undefined,
  status = 'connected',
  lastError = null,
  lastCheckedAt = undefined,
}) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const cleanPlatform = String(platform || '').trim().toLowerCase();
  const cleanHandle = String(handle || '').trim();
  if (!cleanPlatform || !cleanHandle || !authData || typeof authData !== 'object') {
    return { configured: true, ok: false };
  }

  const row = {
    platform: cleanPlatform,
    handle: cleanHandle,
    auth_data: authData,
    status: String(status || 'connected').trim().toLowerCase(),
    last_error: lastError ? sanitizeLogText(lastError, 400) : null,
    updated_at: new Date().toISOString(),
  };
  if (storageState !== undefined) {
    row.storage_state = storageState && typeof storageState === 'object' ? storageState : null;
  }
  if (lastCheckedAt !== undefined) {
    row.last_checked_at = lastCheckedAt;
  }

  const url = `${cfg.baseUrl}/rest/v1/${ACCOUNTS_TABLE}?on_conflict=platform,handle`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'POST',
      headers: buildSupabaseHeaders(cfg.apiKey, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify([row]),
    });
    if (!res.ok) {
      console.error(`[Supabase] connected_accounts UPSERT ${cleanPlatform} HTTP ${res.status}`);
    }
    return { configured: true, ok: res.ok, status: res.status };
  } catch (err) {
    console.error(`[Supabase] connected_accounts UPSERT error: ${sanitizeLogText(err?.message, 120)}`);
    return { configured: true, ok: false, status: 0 };
  }
}

export async function patchConnectedAccountStatus({
  platform,
  handle,
  status,
  lastError = null,
  storageState = undefined,
  authData = undefined,
}) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const cleanPlatform = String(platform || '').trim().toLowerCase();
  const cleanHandle = String(handle || '').trim();
  if (!cleanPlatform || !cleanHandle) return { configured: true, ok: false };

  const patch = {
    status: String(status || 'connected').trim().toLowerCase(),
    last_error: lastError ? sanitizeLogText(lastError, 400) : null,
    last_checked_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (storageState !== undefined) {
    patch.storage_state = storageState && typeof storageState === 'object' ? storageState : null;
  }
  if (authData !== undefined && authData && typeof authData === 'object') {
    patch.auth_data = authData;
  }

  const url =
    `${cfg.baseUrl}/rest/v1/${ACCOUNTS_TABLE}` +
    `?platform=eq.${encodeURIComponent(cleanPlatform)}` +
    `&handle=eq.${encodeURIComponent(cleanHandle)}`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'PATCH',
      headers: buildSupabaseHeaders(cfg.apiKey, {
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      }),
      body: JSON.stringify(patch),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function deleteConnectedAccount({ platform, handle }) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const cleanPlatform = String(platform || '').trim().toLowerCase();
  const cleanHandle = String(handle || '').trim();
  if (!cleanPlatform || !cleanHandle) return { configured: true, ok: false };

  const url =
    `${cfg.baseUrl}/rest/v1/${ACCOUNTS_TABLE}` +
    `?platform=eq.${encodeURIComponent(cleanPlatform)}` +
    `&handle=eq.${encodeURIComponent(cleanHandle)}`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'DELETE',
      headers: buildSupabaseHeaders(cfg.apiKey, { Prefer: 'return=minimal' }),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function clearAllConnectedAccounts() {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const url = `${cfg.baseUrl}/rest/v1/${ACCOUNTS_TABLE}?platform=in.(flipboard,substack,medium,bluesky)`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'DELETE',
      headers: buildSupabaseHeaders(cfg.apiKey, { Prefer: 'return=minimal' }),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

// ---------------------------------------------------------------------------
// 2. runner_state (key/value JSONB for settings, blogs, posted, key cooldowns)
// ---------------------------------------------------------------------------

export async function getAllRunnerState() {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: true, map: {} };

  const url = `${cfg.baseUrl}/rest/v1/${STATE_TABLE}?select=key,value`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'GET',
      headers: buildSupabaseHeaders(cfg.apiKey),
    });
    if (!res.ok) {
      console.error(`[Supabase] runner_state GET HTTP ${res.status}`);
      return { configured: true, ok: false, status: res.status, map: {} };
    }
    const rows = await res.json().catch(() => []);
    const map = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row && typeof row.key === 'string') {
          map[row.key] = row.value;
        }
      }
    }
    return { configured: true, ok: true, map };
  } catch {
    return { configured: true, ok: false, status: 0, map: {} };
  }
}

export async function setRunnerState(key, value) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const cleanKey = String(key || '').trim();
  if (!cleanKey) return { configured: true, ok: false };

  const url = `${cfg.baseUrl}/rest/v1/${STATE_TABLE}?on_conflict=key`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'POST',
      headers: buildSupabaseHeaders(cfg.apiKey, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify([
        {
          key: cleanKey,
          value: value === undefined ? null : value,
          updated_at: new Date().toISOString(),
        },
      ]),
    });
    if (!res.ok) {
      console.error(`[Supabase] runner_state SET ${cleanKey} HTTP ${res.status}`);
    }
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function clearAllRunnerState() {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const url = `${cfg.baseUrl}/rest/v1/${STATE_TABLE}?key=neq.__keep__`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'DELETE',
      headers: buildSupabaseHeaders(cfg.apiKey, { Prefer: 'return=minimal' }),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

// ---------------------------------------------------------------------------
// 3. publish_queue (pending / published / failed items across platforms)
// ---------------------------------------------------------------------------

export async function listPublishQueue({ platform = null, status = null } = {}) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: true, rows: [] };

  const params = ['select=*', 'order=created_at.asc'];
  if (platform) params.push(`platform=eq.${encodeURIComponent(String(platform).toLowerCase())}`);
  if (status) params.push(`status=eq.${encodeURIComponent(String(status).toLowerCase())}`);
  const url = `${cfg.baseUrl}/rest/v1/${QUEUE_TABLE}?${params.join('&')}`;

  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'GET',
      headers: buildSupabaseHeaders(cfg.apiKey),
    });
    if (!res.ok) {
      console.error(`[Supabase] publish_queue GET HTTP ${res.status}`);
      return { configured: true, ok: false, status: res.status, rows: [] };
    }
    const rows = await res.json().catch(() => []);
    return { configured: true, ok: true, rows: Array.isArray(rows) ? rows : [] };
  } catch {
    return { configured: true, ok: false, status: 0, rows: [] };
  }
}

export async function upsertPublishQueueItems(items) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };
  if (!Array.isArray(items) || items.length === 0) return { configured: true, ok: true };

  const nowIso = new Date().toISOString();
  const payload = items
    .filter((item) => item && typeof item.id === 'string' && item.id.trim())
    .map((item) => ({
      id: item.id.trim(),
      platform: String(item.platform || 'flipboard').toLowerCase(),
      blog_id: item.blog_id || item.blogId || null,
      account_id: item.account_id || item.accountId || null,
      post_url: item.post_url || item.postUrl || null,
      status: String(item.status || 'pending').toLowerCase(),
      payload: item.payload && typeof item.payload === 'object' ? item.payload : item,
      attempts: Number.isFinite(Number(item.attempts)) ? Number(item.attempts) : 0,
      last_error: item.last_error ? sanitizeLogText(item.last_error, 400) : null,
      scheduled_for: item.scheduled_for || null,
      published_at: item.published_at || null,
      updated_at: nowIso,
    }));

  if (payload.length === 0) return { configured: true, ok: true };

  const url = `${cfg.baseUrl}/rest/v1/${QUEUE_TABLE}?on_conflict=id`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'POST',
      headers: buildSupabaseHeaders(cfg.apiKey, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify(payload),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function replacePlatformPendingQueue(platform, items) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const cleanPlatform = String(platform || '').trim().toLowerCase();
  if (!cleanPlatform) return { configured: true, ok: false };

  try {
    const keepIds = new Set(
      (Array.isArray(items) ? items : [])
        .map((i) => (i && typeof i.id === 'string' ? i.id.trim() : ''))
        .filter(Boolean)
    );

    // Fetch existing pending ids for this platform to remove stale ones
    const existingRes = await supabaseFetchWithRetry(
      `${cfg.baseUrl}/rest/v1/${QUEUE_TABLE}?select=id&platform=eq.${encodeURIComponent(cleanPlatform)}&status=eq.pending`,
      { method: 'GET', headers: buildSupabaseHeaders(cfg.apiKey) }
    );
    if (existingRes.ok) {
      const existing = await existingRes.json().catch(() => []);
      const toDelete = (Array.isArray(existing) ? existing : [])
        .map((r) => r?.id)
        .filter((id) => typeof id === 'string' && !keepIds.has(id));
      if (toDelete.length > 0) {
        const quoted = toDelete.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
        await supabaseFetchWithRetry(
          `${cfg.baseUrl}/rest/v1/${QUEUE_TABLE}?id=in.(${encodeURIComponent(quoted)})`,
          { method: 'DELETE', headers: buildSupabaseHeaders(cfg.apiKey, { Prefer: 'return=minimal' }) }
        ).catch(() => {});
      }
    }

    if (Array.isArray(items) && items.length > 0) {
      return await upsertPublishQueueItems(
        items.map((item) => ({
          id: item.id,
          platform: cleanPlatform,
          blog_id: item.blogId || null,
          account_id: item.accountId || null,
          post_url: item.postUrl || null,
          status: item.status || 'pending',
          payload: item,
          attempts: Number(item.attempts || 0),
          last_error: item.lastError || null,
          scheduled_for: item.scheduledAt ? new Date(item.scheduledAt).toISOString() : null,
          published_at: item.publishedAt ? new Date(item.publishedAt).toISOString() : null,
        }))
      );
    }
    return { configured: true, ok: true };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function recordQueueItemStatus({ id, platform, blogId, accountId, postUrl, status, attempts = 0, lastError = null, payload = {} }) {
  return upsertPublishQueueItems([
    {
      id,
      platform,
      blog_id: blogId || null,
      account_id: accountId || null,
      post_url: postUrl || null,
      status,
      attempts,
      last_error: lastError,
      published_at: status === 'published' ? new Date().toISOString() : null,
      payload,
    },
  ]);
}

export async function clearPublishQueue() {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const url = `${cfg.baseUrl}/rest/v1/${QUEUE_TABLE}?id=neq.__keep__`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'DELETE',
      headers: buildSupabaseHeaders(cfg.apiKey, { Prefer: 'return=minimal' }),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

// ---------------------------------------------------------------------------
// 4. activity_logs + prune_old_activity_logs() RPC
// ---------------------------------------------------------------------------

export async function insertActivityLog({
  platform = 'system',
  level = 'info',
  httpStatus = null,
  message = '',
  meta = {},
}) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const cleanMessage = sanitizeLogText(message, 600);
  if (!cleanMessage) return { configured: true, ok: false };

  const url = `${cfg.baseUrl}/rest/v1/${LOGS_TABLE}`;
  const numericStatus = Number.isFinite(Number(httpStatus)) && Number(httpStatus) > 0
    ? Number(httpStatus)
    : null;

  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'POST',
      headers: buildSupabaseHeaders(cfg.apiKey, {
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      }),
      body: JSON.stringify([
        {
          platform: String(platform || 'system').trim().toLowerCase().slice(0, 40),
          level: String(level || 'info').trim().toLowerCase().slice(0, 20),
          http_status: numericStatus,
          message: cleanMessage,
          meta: meta && typeof meta === 'object' ? meta : {},
        },
      ]),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function listActivityLogs(limit = 100) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: true, rows: [] };

  const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  const url =
    `${cfg.baseUrl}/rest/v1/${LOGS_TABLE}` +
    `?select=id,platform,level,http_status,message,meta,created_at` +
    `&order=created_at.desc,id.desc&limit=${safeLimit}`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'GET',
      headers: buildSupabaseHeaders(cfg.apiKey),
    });
    if (!res.ok) {
      return { configured: true, ok: false, status: res.status, rows: [] };
    }
    const rows = await res.json().catch(() => []);
    return { configured: true, ok: true, rows: Array.isArray(rows) ? rows : [] };
  } catch {
    return { configured: true, ok: false, status: 0, rows: [] };
  }
}

export async function clearActivityLogs() {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false };

  const url = `${cfg.baseUrl}/rest/v1/${LOGS_TABLE}?id=gt.0`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'DELETE',
      headers: buildSupabaseHeaders(cfg.apiKey, { Prefer: 'return=minimal' }),
    });
    return { configured: true, ok: res.ok, status: res.status };
  } catch {
    return { configured: true, ok: false, status: 0 };
  }
}

export async function pruneOldActivityLogs(keepCount = 500) {
  const cfg = getSupabaseConfig();
  if (!cfg) return { configured: false, ok: false, deleted: 0 };

  const safeKeep = Math.max(50, Math.min(Number(keepCount) || 500, 10000));
  const url = `${cfg.baseUrl}/rest/v1/rpc/prune_old_activity_logs`;
  try {
    const res = await supabaseFetchWithRetry(url, {
      method: 'POST',
      headers: buildSupabaseHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ keep_count: safeKeep }),
    });
    if (!res.ok) {
      return { configured: true, ok: false, status: res.status, deleted: 0 };
    }
    const deleted = await res.json().catch(() => 0);
    return { configured: true, ok: true, status: res.status, deleted: Number(deleted) || 0 };
  } catch {
    return { configured: true, ok: false, status: 0, deleted: 0 };
  }
}

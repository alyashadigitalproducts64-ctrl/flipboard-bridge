// Stateless in-memory Playwright Chromium publisher using Supabase `storage_state` JSONB.
// - ZERO `launchPersistentContext` and ZERO `userDataDir` disk folders.
// - Loads `storageState` purely from memory, returns refreshed `context.storageState()` after success.
// - Always closes `context` and `browser` inside `finally {}` to reclaim RAM immediately.
// - Detects login redirects, HTTP 401/403, and CAPTCHA/Cloudflare challenges and throws NEEDS_REAUTH.

export const REALISTIC_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_PLAYWRIGHT_OPTIONS = {
  viewport: { width: 1366, height: 768 },
  userAgent: REALISTIC_USER_AGENT,
  locale: 'en-US',
  timezoneId: 'America/New_York',
  extraHTTPHeaders: {
    'Accept-Language': 'en-US,en;q=0.9',
  },
};

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-zygote',
];

let cachedChromium = null;
let playwrightUnavailableReason = null;

async function loadPlaywrightChromium() {
  if (cachedChromium) return cachedChromium;
  if (playwrightUnavailableReason) {
    const err = new Error('PLAYWRIGHT_UNAVAILABLE');
    err.reason = playwrightUnavailableReason;
    throw err;
  }
  try {
    const pw = await import('playwright');
    if (!pw?.chromium) {
      playwrightUnavailableReason = 'Playwright chromium export not found.';
      throw new Error('PLAYWRIGHT_UNAVAILABLE');
    }
    cachedChromium = pw.chromium;
    return cachedChromium;
  } catch (err) {
    playwrightUnavailableReason = String(err?.message || 'playwright not installed').slice(0, 160);
    const wrapped = new Error('PLAYWRIGHT_UNAVAILABLE');
    wrapped.reason = playwrightUnavailableReason;
    throw wrapped;
  }
}

export function isPlaywrightStorageStateValid(storageState) {
  return Boolean(
    storageState &&
      typeof storageState === 'object' &&
      Array.isArray(storageState.cookies) &&
      storageState.cookies.length > 0
  );
}

/**
 * Convert a platform cookie array (from Cookie-Editor JSON) into Playwright storageState format in memory.
 */
export function cookiesToStorageState(cookies, fallbackDomain = '') {
  if (!Array.isArray(cookies) || cookies.length === 0) return null;
  const normalized = [];
  for (const c of cookies) {
    if (!c || typeof c !== 'object' || !c.name || c.value === undefined) continue;
    const rawDomain = String(c.domain || fallbackDomain || '').trim();
    if (!rawDomain) continue;
    const sameSiteRaw = String(c.sameSite || '').toLowerCase();
    let sameSite = 'Lax';
    if (sameSiteRaw === 'strict') sameSite = 'Strict';
    else if (sameSiteRaw === 'none' || sameSiteRaw === 'no_restriction') sameSite = 'None';
    normalized.push({
      name: String(c.name),
      value: String(c.value),
      domain: rawDomain,
      path: String(c.path || '/'),
      expires: Number.isFinite(Number(c.expirationDate ?? c.expires))
        ? Number(c.expirationDate ?? c.expires)
        : -1,
      httpOnly: Boolean(c.httpOnly),
      secure: c.secure !== false,
      sameSite,
    });
  }
  if (normalized.length === 0) return null;
  return { cookies: normalized, origins: [] };
}

/**
 * Extract cookies array from a Playwright storageState JSONB object.
 */
export function storageStateToCookies(storageState) {
  if (!isPlaywrightStorageStateValid(storageState)) return [];
  return storageState.cookies
    .filter((c) => c && c.name && c.value !== undefined)
    .map((c) => ({
      name: String(c.name),
      value: String(c.value),
      domain: String(c.domain || ''),
      path: String(c.path || '/'),
      httpOnly: Boolean(c.httpOnly),
      secure: c.secure !== false,
    }));
}

function makeReauthError(platform, httpStatus, reason) {
  const err = new Error('NEEDS_REAUTH');
  err.code = 'NEEDS_REAUTH';
  err.platform = platform;
  err.httpStatus = httpStatus || null;
  err.reason = String(reason || 'Session expired or blocked').slice(0, 240);
  return err;
}

export function detectAuthOrCaptchaIssue({ platform, url = '', status = null, bodyText = '' }) {
  const lowerUrl = String(url || '').toLowerCase();
  const lowerBody = String(bodyText || '').toLowerCase();

  if (status === 401 || status === 403) {
    return makeReauthError(platform, status, `HTTP ${status} rejected session`);
  }
  if (
    lowerBody.includes('just a moment...') ||
    lowerBody.includes('cf-challenge') ||
    lowerBody.includes('cf-turnstile') ||
    lowerBody.includes('verify you are human') ||
    lowerBody.includes('attention required! | cloudflare') ||
    lowerBody.includes('g-recaptcha') ||
    lowerBody.includes('hcaptcha')
  ) {
    return makeReauthError(platform, status || 403, 'CAPTCHA or Cloudflare challenge detected');
  }
  if (
    lowerUrl.includes('/login') ||
    lowerUrl.includes('/signin') ||
    lowerUrl.includes('/sign-in') ||
    lowerUrl.includes('/account/login') ||
    lowerUrl.includes('/m/signin') ||
    lowerUrl.includes('/auth/')
  ) {
    return makeReauthError(platform, status || 401, `Redirected to login page (${url.slice(0, 100)})`);
  }
  return null;
}

/**
 * Run a callback with an isolated in-memory Playwright browser context loaded from `storageState`.
 * Guarantees context + browser cleanup in `finally`.
 * Returns `{ result, storageState }` where `storageState` is the refreshed state snapshot.
 */
export async function withPlaywrightSession({ platform, storageState, fn, timeoutMs = 45000 }) {
  if (!isPlaywrightStorageStateValid(storageState)) {
    throw makeReauthError(platform, 401, 'Missing Playwright storage_state in Supabase');
  }

  const chromium = await loadPlaywrightChromium();
  let browser = null;
  let context = null;

  try {
    browser = await chromium.launch({
      headless: true,
      args: LAUNCH_ARGS,
    });

    context = await browser.newContext({
      ...DEFAULT_PLAYWRIGHT_OPTIONS,
      storageState,
    });
    context.setDefaultTimeout(timeoutMs);

    const page = await context.newPage();
    // Lightweight anti-detection property alignment
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const result = await fn({ page, context });

    // Capture fresh storageState purely in memory so caller can persist back to Supabase
    const updatedStorageState = await context.storageState();
    return { result, storageState: updatedStorageState };
  } catch (err) {
    const msg = String(err?.message || '');
    if (/executable doesn't exist|browserType\.launch/i.test(msg)) {
      const wrapped = new Error('PLAYWRIGHT_CHROMIUM_MISSING');
      wrapped.reason = 'Chromium binary not installed. Run: npx playwright install chromium';
      throw wrapped;
    }
    throw err;
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

/**
 * Verify a stored Playwright session for Flipboard, Substack, or Medium without saving any files.
 */
export async function verifyPlaywrightSession({ platform, storageState }) {
  const checkUrlByPlatform = {
    flipboard: 'https://flipboard.com/',
    substack: 'https://substack.com/home',
    medium: 'https://medium.com/me/settings',
  };
  const targetUrl = checkUrlByPlatform[platform];
  if (!targetUrl) {
    return { ok: false, reason: 'Unsupported platform' };
  }

  const { storageState: freshState } = await withPlaywrightSession({
    platform,
    storageState,
    timeoutMs: 30000,
    fn: async ({ page }) => {
      const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const status = response ? response.status() : null;
      const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || '').catch(() => '');
      const issue = detectAuthOrCaptchaIssue({
        platform,
        url: page.url(),
        status,
        bodyText,
      });
      if (issue) throw issue;
      return { status, finalUrl: page.url() };
    },
  });

  return { ok: true, storageState: freshState };
}

/**
 * Publish a post URL to a Flipboard magazine using an in-memory Playwright session.
 * Executes inside the authenticated Flipboard browser context so CSRF/cookies/headers match Chrome.
 */
export async function publishToFlipboardPlaywright({
  storageState,
  postUrl,
  title,
  comment,
  magazineId,
  magazineUrl = '',
}) {
  return withPlaywrightSession({
    platform: 'flipboard',
    storageState,
    timeoutMs: 45000,
    fn: async ({ page }) => {
      const nav = await page.goto('https://flipboard.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
      const navStatus = nav ? nav.status() : null;
      const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || '').catch(() => '');
      const authIssue = detectAuthOrCaptchaIssue({
        platform: 'flipboard',
        url: page.url(),
        status: navStatus,
        bodyText,
      });
      if (authIssue) throw authIssue;

      // Attempt Flipboard authenticated composer / API inside browser page context
      const apiRes = await page.evaluate(
        async ({ targetUrl, targetTitle, targetComment, magId }) => {
          const csrfMeta =
            document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') ||
            document.querySelector('meta[name="xsrf-token"]')?.getAttribute('content') ||
            '';
          const csrfCookie = (document.cookie.match(/(?:^|;\s*)(?:csrfToken|csrf_token|flp_csrf)=([^;]+)/) || [])[1] || '';
          const csrf = csrfMeta || decodeURIComponent(csrfCookie || '');

          const form = new URLSearchParams();
          form.set('url', targetUrl);
          if (targetTitle) form.set('title', targetTitle);
          if (targetComment) form.set('comment', targetComment);
          if (magId) form.set('magazineId', magId);
          if (csrf) form.set('csrfToken', csrf);

          const res = await fetch('https://flipboard.com/api/flips', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
            },
            body: form.toString(),
          });
          const text = await res.text().catch(() => '');
          return { ok: res.ok, status: res.status, text: text.slice(0, 600), url: location.href };
        },
        {
          targetUrl: postUrl,
          targetTitle: title || '',
          targetComment: comment || '',
          magId: magazineId || magazineUrl || '',
        }
      );

      if (apiRes.status === 401 || apiRes.status === 403) {
        throw makeReauthError('flipboard', apiRes.status, `Flipboard API returned HTTP ${apiRes.status}`);
      }
      const postIssue = detectAuthOrCaptchaIssue({
        platform: 'flipboard',
        url: apiRes.url,
        status: apiRes.status,
        bodyText: apiRes.text,
      });
      if (postIssue) throw postIssue;

      if (!apiRes.ok) {
        const err = new Error(`FLIPBOARD_HTTP_${apiRes.status}`);
        err.httpStatus = apiRes.status;
        err.reason = `Flipboard rejected flip with HTTP ${apiRes.status}`;
        throw err;
      }

      return { ok: true, httpStatus: apiRes.status };
    },
  });
}

/**
 * Publish a Substack Note (with optional in-memory image Buffer + first-comment link) via Playwright.
 * Gracefully degrades to text-only if image upload fails (never blocks the post!).
 */
export async function publishToSubstackPlaywright({
  storageState,
  summaryText,
  hashtags = [],
  postUrl,
  imageBuffer = null,
  imageMimeType = 'image/jpeg',
  onImageWarning = null,
}) {
  const imageBase64 = imageBuffer && Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0
    ? imageBuffer.toString('base64')
    : null;

  return withPlaywrightSession({
    platform: 'substack',
    storageState,
    timeoutMs: 50000,
    fn: async ({ page }) => {
      const nav = await page.goto('https://substack.com/home', {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
      const navStatus = nav ? nav.status() : null;
      const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || '').catch(() => '');
      const authIssue = detectAuthOrCaptchaIssue({
        platform: 'substack',
        url: page.url(),
        status: navStatus,
        bodyText,
      });
      if (authIssue) throw authIssue;

      const cleanSummary = String(summaryText || '').trim();
      const tagLine = Array.isArray(hashtags) && hashtags.length > 0 ? `\n\n${hashtags.join(' ')}` : '';
      const fullNoteText = `${cleanSummary}${tagLine}`.trim();

      // Upload image strictly from in-memory base64 -> Blob inside browser context (zero disk files!)
      let uploadedAttachmentId = null;
      if (imageBase64) {
        const imgRes = await page.evaluate(
          async ({ b64, mime }) => {
            try {
              const binary = atob(b64);
              const bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
              const blob = new Blob([bytes], { type: mime });
              const fd = new FormData();
              fd.append('file', blob, mime.includes('png') ? 'post.png' : 'post.jpg');
              const res = await fetch('https://substack.com/api/v1/comment/attachment', {
                method: 'POST',
                credentials: 'include',
                body: fd,
              });
              const data = await res.json().catch(() => ({}));
              return { ok: res.ok, status: res.status, id: data?.id || null };
            } catch {
              return { ok: false, status: 0, id: null };
            }
          },
          { b64: imageBase64, mime: imageMimeType || 'image/jpeg' }
        );
        if (imgRes.ok && imgRes.id) {
          uploadedAttachmentId = imgRes.id;
        } else if (typeof onImageWarning === 'function') {
          onImageWarning(imgRes.status || null, 'Substack image attachment failed; posting text-only');
        }
      }

      // Build ProseMirror bodyJSON (zero URLs in main Note body)
      const paragraphs = fullNoteText
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] }));

      const notePayload = {
        bodyJson: { type: 'doc', attrs: { schemaVersion: 'v1' }, content: paragraphs },
        tabId: 'for-you',
        surface: 'feed',
        replyMinimumRole: 'everyone',
        ...(uploadedAttachmentId ? { attachmentIds: [uploadedAttachmentId] } : {}),
      };

      const postRes = await page.evaluate(async (payload) => {
        const res = await fetch('https://substack.com/api/v1/comment/feed/', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload),
        });
        const text = await res.text().catch(() => '');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { ok: res.ok, status: res.status, text: text.slice(0, 600), json };
      }, notePayload);

      if (postRes.status === 401 || postRes.status === 403) {
        throw makeReauthError('substack', postRes.status, `Substack Note returned HTTP ${postRes.status}`);
      }
      const postIssue = detectAuthOrCaptchaIssue({
        platform: 'substack',
        url: page.url(),
        status: postRes.status,
        bodyText: postRes.text,
      });
      if (postIssue) throw postIssue;

      if (!postRes.ok) {
        const err = new Error(`SUBSTACK_HTTP_${postRes.status}`);
        err.httpStatus = postRes.status;
        err.reason = `Substack Note rejected with HTTP ${postRes.status}`;
        throw err;
      }

      const parentId = postRes.json?.id || postRes.json?.comment?.id || null;
      let replied = false;

      // Put blog link in the first reply comment (keeps main Note reach clean)
      if (parentId && postUrl) {
        const replyPayload = {
          bodyJson: {
            type: 'doc',
            attrs: { schemaVersion: 'v1' },
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'Read full article: ' },
                  {
                    type: 'text',
                    text: postUrl,
                    marks: [{ type: 'link', attrs: { href: postUrl } }],
                  },
                ],
              },
            ],
          },
          replyMinimumRole: 'everyone',
          parent_id: parentId,
          surface: 'feed',
        };
        const replyRes = await page.evaluate(async (payload) => {
          try {
            const res = await fetch('https://substack.com/api/v1/comment/feed/', {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify(payload),
            });
            return { ok: res.ok, status: res.status };
          } catch {
            return { ok: false, status: 0 };
          }
        }, replyPayload);
        replied = Boolean(replyRes.ok);
      }

      return {
        ok: true,
        httpStatus: postRes.status,
        noteId: parentId,
        hasImage: Boolean(uploadedAttachmentId),
        replied,
      };
    },
  });
}

/**
 * Verify Medium session & publish readiness using in-memory Playwright storageState.
 */
export async function verifyMediumPlaywrightSession({ storageState }) {
  return verifyPlaywrightSession({ platform: 'medium', storageState });
}

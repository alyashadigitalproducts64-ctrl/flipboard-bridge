// One-time interactive session capture helper for FlipBridge.
// Opens a local Chromium browser window so you can log in manually ONCE,
// captures `context.storageState()` in memory, closes the browser, and
// upserts the session directly into Supabase `connected_accounts`.
//
// Usage:
//   node login-session.js flipboard --handle=myaccount
//   node login-session.js substack --handle=mysubstack
//   node login-session.js medium --handle=mymedium
//
// Required env vars (.env or shell):
//   SUPABASE_URL
//   SUPABASE_KEY  (service_role key)

import 'dotenv/config';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';
import { isSupabaseConfigured, upsertConnectedAccount } from './supabaseSync.js';
import { DEFAULT_PLAYWRIGHT_OPTIONS } from './playwrightPublisher.js';

const LOGIN_URLS = {
  flipboard: 'https://flipboard.com/signin',
  substack: 'https://substack.com/sign-in',
  medium: 'https://medium.com/m/signin',
};

function parseArgs(argv) {
  const platform = String(argv[2] || '').trim().toLowerCase();
  let handle = '';
  let name = '';
  for (const arg of argv.slice(3)) {
    if (arg.startsWith('--handle=')) handle = arg.slice('--handle='.length).trim();
    else if (arg.startsWith('--name=')) name = arg.slice('--name='.length).trim();
  }
  return { platform, handle, name };
}

async function main() {
  const { platform, handle, name } = parseArgs(process.argv);

  if (!LOGIN_URLS[platform]) {
    console.error('Usage: node login-session.js <flipboard|substack|medium> [--handle=myhandle] [--name="My Account"]');
    process.exit(1);
  }

  if (!isSupabaseConfigured()) {
    console.error('Error: SUPABASE_URL and SUPABASE_KEY must be set before running login-session.js.');
    process.exit(1);
  }

  const rl = readline.createInterface({ input, output });
  let browser = null;
  let context = null;

  try {
    const cleanHandle =
      handle ||
      (await rl.question(`Enter a handle/label for this ${platform} account (e.g. main): `)).trim() ||
      'main';
    const cleanName = name || cleanHandle;

    console.log(`Opening Chromium for ${platform}...`);
    browser = await chromium.launch({ headless: false });
    context = await browser.newContext({ ...DEFAULT_PLAYWRIGHT_OPTIONS });
    const page = await context.newPage();

    await page.goto(LOGIN_URLS[platform], { waitUntil: 'domcontentloaded' });
    console.log('');
    console.log(`1. Complete login (and any 2FA / CAPTCHA) inside the opened browser window.`);
    console.log(`2. Once your logged-in home feed is visible, return here and press ENTER.`);
    await rl.question('Press ENTER to capture session and save to Supabase... ');

    const storageState = await context.storageState();
    const cookieCount = Array.isArray(storageState?.cookies) ? storageState.cookies.length : 0;
    if (cookieCount === 0) {
      throw new Error('No cookies captured. Make sure you completed login before pressing ENTER.');
    }

    const accountId = `${platform}_${Date.now().toString(36)}`;
    const res = await upsertConnectedAccount({
      platform,
      handle: cleanHandle,
      authData: {
        id: accountId,
        name: cleanName,
        username: cleanHandle,
        handle: cleanHandle,
        connectedAt: new Date().toISOString(),
        status: 'Connected',
        cookies: storageState.cookies,
      },
      storageState,
      status: 'connected',
      lastError: null,
      lastCheckedAt: new Date().toISOString(),
    });

    if (!res.ok) {
      throw new Error(`Supabase upsert failed (HTTP ${res.status || 0}). Check SUPABASE_URL, SUPABASE_KEY, and schema.`);
    }

    console.log(`Saved ${platform} session (${cookieCount} cookies) for "${cleanHandle}" into Supabase.`);
    console.log('Zero local files were written.');
  } finally {
    rl.close();
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Session capture failed:', err?.message || err);
  process.exit(1);
});

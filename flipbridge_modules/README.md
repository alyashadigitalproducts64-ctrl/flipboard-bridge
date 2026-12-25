# `flipbridge_modules/`

Standalone, zero-side-effect ESM modules (`"type": "module"`, Node `>=20`) built for safe deployment on **RamNaym Cloud (~128MB RAM)** without touching any existing FlipBridge core files (`server.js`, `package.json`, Supabase setup, `connected_accounts`, `runner_state`, `publish_queue`, Bluesky integration, or `/app/data`).

## Files
- `activityAutoClear.js` — 12-hour `.unref()` interval, overlap-safe, clears **only** activity/logs/history. Hard allowlist blocks `connected_accounts`, `publish_queue`, `runner_state`, and `sessions`.
- `geminiKeyPool10.js` — Reads `GEMINI_API_KEY_1`–`GEMINI_API_KEY_10` strictly from `process.env`, lazy-loads `@google/genai` inside functions (never crashes startup if missing), rotates round-robin with cooldown/fallback on `429`/quota/`401`/`403`/`5xx`/empty responses, and never logs key values.
- `warmupRules.js` — 20-day warm-up rules (`startDate`): Substack max 3/day, Medium max 2/day + strict link stripping (HTML `<a>`, Markdown, `http(s)`/`www.`), auto-lifts after Day 20.
- `taskFailover.js` — Non-blocking `try/catch` + timeout wrapper (`45s` default) that logs failures/timeouts and moves straight to the next task without throwing or stalling.
- `FlipboardTagBadge.jsx` — Tailwind sharp rectangular `#e12627` badge (`# SPORTS` style), bottom-left anchored, with safe image URL protocol validation (`https:`, `http:`, or relative `/`).

## Reliability Notes
- **Zero import side effects**: Importing any file starts no timers, network requests, Playwright/Chromium, or SDK initializers, and never throws at module load time.
- **Module format**: Native ESM matching `package.json` (`"type": "module"`).
- **Minimal optional integration**:
  ```js
  import { startActivityAutoClear } from './flipbridge_modules/activityAutoClear.js';
  import { callGeminiWithPool10 } from './flipbridge_modules/geminiKeyPool10.js';
  import { applyWarmupRules } from './flipbridge_modules/warmupRules.js';
  import { runTasksSequentialFailover } from './flipbridge_modules/taskFailover.js';
  import { FlipboardTagBadge, FlipboardImageWithTagBadge } from '../flipbridge_modules/FlipboardTagBadge.jsx'; // in src/
  ```

## 3-Line Verification Check
```bash
node --check flipbridge_modules/activityAutoClear.js && node --check flipbridge_modules/geminiKeyPool10.js
node --check flipbridge_modules/warmupRules.js && node --check flipbridge_modules/taskFailover.js
node --input-type=module -e "await Promise.all(['activityAutoClear','geminiKeyPool10','warmupRules','taskFailover'].map(f => import('./flipbridge_modules/' + f + '.js'))); console.log('ALL_OK')"
```

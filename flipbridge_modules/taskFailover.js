// Standalone non-blocking task failover wrapper (ESM, zero dependencies).
// Zero side effects on import: no timers, network calls, or throws at load time.
// Wraps tasks in try/catch + timeout (45s default), logs failures cleanly,
// and moves directly to the next task without throwing or stalling.

export const DEFAULT_TASK_TIMEOUT_MS = 45_000;

function runWithTimeout(taskFn, timeoutMs, name) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Task "${name}" timed out after ${timeoutMs}ms`);
      err.code = 'TASK_TIMEOUT';
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  const execPromise = Promise.resolve().then(() => taskFn());
  return Promise.race([execPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Run a single task safely with timeout + try/catch. Never throws.
 *
 * @param {string} name
 * @param {() => (any | Promise<any>)} taskFn
 * @param {object} [options]
 * @param {number} [options.timeoutMs=45000]
 * @param {(err: Error, meta: object) => void} [options.onError]
 * @param {(msg: string) => void} [options.logger]
 */
export async function runTaskWithFailover(
  name,
  taskFn,
  {
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    onError = null,
    logger = (msg) => console.warn(`[taskFailover] ${msg}`),
  } = {}
) {
  const safeName = String(name || 'unnamed-task').trim();
  const safeTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_TASK_TIMEOUT_MS;
  const startedAt = Date.now();

  if (typeof taskFn !== 'function') {
    return {
      ok: false,
      name: safeName,
      timedOut: false,
      durationMs: 0,
      error: 'Task callback is not a function',
    };
  }

  try {
    const value = await runWithTimeout(taskFn, safeTimeout, safeName);
    return {
      ok: true,
      name: safeName,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      value,
    };
  } catch (err) {
    const timedOut = err?.code === 'TASK_TIMEOUT';
    const message = String(err?.message || 'Unknown task error').slice(0, 240);
    const durationMs = Date.now() - startedAt;

    if (typeof logger === 'function') {
      logger(
        timedOut
          ? `Task "${safeName}" timed out (${durationMs}ms) — skipping to next task.`
          : `Task "${safeName}" failed (${message}) — skipping to next task.`
      );
    }
    if (typeof onError === 'function') {
      try {
        onError(err, { name: safeName, timedOut, durationMs });
      } catch {
        // Error callback must never break failover flow.
      }
    }

    return {
      ok: false,
      name: safeName,
      timedOut,
      durationMs,
      error: message,
    };
  }
}

/**
 * Run tasks sequentially with full failover isolation.
 * @param {Array<{ name: string, run: Function, timeoutMs?: number }>} tasks
 */
export async function runTasksSequentialFailover(tasks, defaultOptions = {}) {
  const results = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task) continue;
    const res = await runTaskWithFailover(task.name, task.run, {
      ...defaultOptions,
      ...(task.timeoutMs ? { timeoutMs: task.timeoutMs } : {}),
    });
    results.push(res);
  }
  return results;
}

/**
 * Run tasks concurrently with individual timeouts and zero cross-task failures.
 * @param {Array<{ name: string, run: Function, timeoutMs?: number }>} tasks
 */
export async function runTasksParallelFailover(tasks, defaultOptions = {}) {
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  return Promise.all(
    list.map((task) =>
      runTaskWithFailover(task.name, task.run, {
        ...defaultOptions,
        ...(task.timeoutMs ? { timeoutMs: task.timeoutMs } : {}),
      })
    )
  );
}

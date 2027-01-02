export const RETRY_DEFAULTS = Object.freeze({
  maxRetries: 3,
  baseDelayMs: 250,
  maxDelayMs: 4000,
  jitterRatio: 0.15
});

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED'
]);

const PERMANENT_URL_PATTERNS = [
  /failed to parse url/i,
  /invalid url/i,
  /only absolute urls are supported/i
];

export class HttpStatusError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {string | null} [retryAfterHeader]
   */
  constructor(message, status, retryAfterHeader = null) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
    this.retryAfterHeader = retryAfterHeader;
    this.retryable = isRetryableHttpStatus(status);
  }
}

/**
 * Create an AbortError compatible with both browsers and Node.
 * @param {string} [message]
 * @returns {Error}
 */
export function createAbortError(message = 'Cancelled') {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Check whether an error or signal represents cancellation/abort.
 * @param {unknown} err
 * @param {AbortSignal | null | undefined} [signal]
 * @returns {boolean}
 */
export function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

/**
 * Transient HTTP statuses worth retrying with bounded backoff.
 * @param {number} status
 * @returns {boolean}
 */
export function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Determine whether a fetch or body-read error is transient and retryable.
 * Never retries abort errors, permanent HTTP errors, or malformed URL/syntax errors.
 * @param {unknown} err
 * @param {AbortSignal | null | undefined} [signal]
 * @returns {boolean}
 */
export function isRetryableError(err, signal) {
  if (isAbortError(err, signal)) return false;
  if (!err) return false;

  if (typeof err.retryable === 'boolean') {
    return err.retryable;
  }
  if (typeof err.status === 'number') {
    return isRetryableHttpStatus(err.status);
  }

  if (err instanceof SyntaxError || err instanceof URIError || err instanceof RangeError) {
    return false;
  }

  const code = err.code || err.cause?.code || '';
  if (code === 'ERR_INVALID_URL') {
    return false;
  }

  const message = typeof err.message === 'string' ? err.message : '';
  if (err instanceof TypeError) {
    if (PERMANENT_URL_PATTERNS.some((re) => re.test(message))) {
      return false;
    }
    return true;
  }

  if (code && TRANSIENT_NETWORK_CODES.has(code)) {
    return true;
  }

  return true;
}

/**
 * Parse a numeric Retry-After header (seconds) clamped to [0, maxDelayMs].
 * @param {string | null | undefined} headerValue
 * @param {number} maxDelayMs
 * @returns {number | null}
 */
export function parseRetryAfterMs(headerValue, maxDelayMs = RETRY_DEFAULTS.maxDelayMs) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(maxDelayMs, Math.round(seconds * 1000));
}

/**
 * Compute bounded exponential backoff delay with optional jitter.
 * @param {number} attempt 0-based retry attempt index (0 before 1st retry)
 * @param {object} [options]
 * @returns {number}
 */
export function computeRetryDelayMs(attempt, {
  baseDelayMs = RETRY_DEFAULTS.baseDelayMs,
  maxDelayMs = RETRY_DEFAULTS.maxDelayMs,
  jitterRatio = RETRY_DEFAULTS.jitterRatio,
  random = Math.random,
  retryAfterMs = null
} = {}) {
  if (retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(maxDelayMs, Math.round(retryAfterMs));
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, attempt)));
  if (jitterRatio <= 0) {
    return Math.round(exp);
  }
  const factor = (1 - jitterRatio) + (random() * 2 * jitterRatio);
  return Math.min(maxDelayMs, Math.max(0, Math.round(exp * factor)));
}

/**
 * Sleep for `ms`, rejecting immediately with AbortError if `signal` aborts.
 * Always cleans up timers and event listeners.
 * @param {number} ms
 * @param {AbortSignal | null | undefined} [signal]
 * @returns {Promise<void>}
 */
export function abortableDelay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Fetch a resource and read its body with bounded exponential-backoff retry
 * on transient HTTP, network, or body-read failures.
 * Never retries on abort or permanent errors.
 *
 * @template T
 * @param {string} url
 * @param {object} options
 * @param {typeof fetch} [options.fetchImpl]
 * @param {RequestInit} [options.init]
 * @param {AbortSignal} [options.signal]
 * @param {{ waitIfPaused: (signal?: AbortSignal) => Promise<void> } | null} [options.pauseGate]
 * @param {(res: Response) => Promise<T>} options.readBody
 * @param {(status: number) => string} [options.makeHttpError]
 * @param {number} [options.maxRetries]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @param {number} [options.jitterRatio]
 * @param {() => number} [options.random]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.delayImpl]
 * @returns {Promise<{ res: Response, data: T }>}
 */
export async function fetchWithRetry(url, {
  fetchImpl = globalThis.fetch,
  init = {},
  signal,
  pauseGate = null,
  readBody,
  makeHttpError = (status) => `HTTP ${status} while downloading segment`,
  maxRetries = RETRY_DEFAULTS.maxRetries,
  baseDelayMs = RETRY_DEFAULTS.baseDelayMs,
  maxDelayMs = RETRY_DEFAULTS.maxDelayMs,
  jitterRatio = RETRY_DEFAULTS.jitterRatio,
  random = Math.random,
  delayImpl = abortableDelay
}) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (pauseGate) {
      await pauseGate.waitIfPaused(signal);
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    try {
      const res = await fetchImpl(url, { ...init, signal });
      if (!res.ok) {
        const retryAfterHeader = res.headers?.get ? res.headers.get('retry-after') : null;
        throw new HttpStatusError(makeHttpError(res.status), res.status, retryAfterHeader);
      }
      const data = await readBody(res);
      return { res, data };
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw createAbortError();
      }
      const retryable = isRetryableError(err, signal);
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      const retryAfterMs = err instanceof HttpStatusError
        ? parseRetryAfterMs(err.retryAfterHeader, maxDelayMs)
        : null;
      const delayMs = computeRetryDelayMs(attempt, {
        baseDelayMs,
        maxDelayMs,
        jitterRatio,
        random,
        retryAfterMs
      });
      await delayImpl(delayMs, signal);
    }
  }
}

/**
 * Create a per-job lifecycle controller supporting pause, resume, cancellation,
 * and an atomic finalization gate that blocks pause once transferring is complete.
 *
 * Phases:
 * - 'preparing' (pausable)
 * - 'downloading' (pausable)
 * - 'finalizing' (NOT pausable)
 * - 'done' (terminal)
 *
 * @param {string} jobId
 */
export function createJobController(jobId) {
  const abortController = new AbortController();
  const { signal } = abortController;
  let phase = 'preparing';
  let paused = false;
  const waiters = new Set();

  const cleanupWaiter = (entry) => {
    waiters.delete(entry);
    if (entry.signals) {
      for (const s of entry.signals) {
        s.removeEventListener('abort', entry.onAbort);
      }
    }
  };

  const resolveAllWaiters = () => {
    for (const entry of Array.from(waiters)) {
      cleanupWaiter(entry);
      entry.resolve();
    }
  };

  const rejectAllWaiters = (err) => {
    for (const entry of Array.from(waiters)) {
      cleanupWaiter(entry);
      entry.reject(err);
    }
  };

  const waitOnceUntilResumed = (externalSignal) => {
    const signals = [signal];
    if (externalSignal && externalSignal !== signal) {
      signals.push(externalSignal);
    }
    if (signals.some((s) => s.aborted)) {
      return Promise.reject(createAbortError());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        signals,
        onAbort: () => {
          cleanupWaiter(entry);
          reject(createAbortError());
        }
      };
      for (const s of signals) {
        s.addEventListener('abort', entry.onAbort, { once: true });
      }
      waiters.add(entry);
    });
  };

  return {
    jobId,
    controller: abortController,
    signal,
    get phase() {
      return phase;
    },
    get paused() {
      return phase !== 'done' && !signal.aborted && paused;
    },
    setPhase(nextPhase) {
      if (phase === 'done' || phase === 'finalizing') return;
      if (nextPhase === 'preparing' || nextPhase === 'downloading') {
        phase = nextPhase;
      }
    },
    pause() {
      if (phase === 'done' || signal.aborted) {
        return { ok: false, error: 'Download job is not active.' };
      }
      if (phase === 'finalizing') {
        return { ok: false, error: 'Download can no longer be paused once finalizing.' };
      }
      paused = true;
      return { ok: true };
    },
    resume() {
      if (phase === 'done' || signal.aborted) {
        return { ok: false, error: 'Download job is not active.' };
      }
      if (!paused) {
        return { ok: true };
      }
      paused = false;
      resolveAllWaiters();
      return { ok: true };
    },
    cancel() {
      if (phase === 'done') {
        return { ok: true };
      }
      paused = false;
      if (!signal.aborted) {
        abortController.abort();
      }
      rejectAllWaiters(createAbortError());
      return { ok: true };
    },
    async waitIfPaused(externalSignal) {
      if (signal.aborted || externalSignal?.aborted || phase === 'done') {
        throw createAbortError();
      }
      while (paused && phase !== 'done') {
        await waitOnceUntilResumed(externalSignal);
        if (signal.aborted || externalSignal?.aborted || phase === 'done') {
          throw createAbortError();
        }
      }
    },
    /**
     * Gate transition into finalizing: waits while paused (cancellable),
     * then atomically marks phase as 'finalizing' so subsequent pause() calls fail.
     */
    async enterFinalizing() {
      while (true) {
        if (signal.aborted || phase === 'done') {
          throw createAbortError();
        }
        if (paused) {
          await waitOnceUntilResumed(signal);
          continue;
        }
        phase = 'finalizing';
        return;
      }
    },
    close() {
      if (phase === 'done') return;
      phase = 'done';
      paused = false;
      rejectAllWaiters(createAbortError());
    },
    getStatus() {
      const active = phase !== 'done' && !signal.aborted;
      return {
        active,
        paused: active && paused
      };
    }
  };
}

/**
 * Registry isolating concurrent download jobs by jobId and preventing duplicate active IDs.
 */
export function createJobRegistry() {
  const jobs = new Map();

  return {
    start(jobId) {
      if (typeof jobId !== 'string' || !jobId.trim()) {
        return { ok: false, error: 'Invalid jobId.' };
      }
      const existing = jobs.get(jobId);
      if (existing) {
        return { ok: false, error: 'A download with this jobId is already active.' };
      }
      const job = createJobController(jobId);
      jobs.set(jobId, job);
      return { ok: true, job };
    },
    get(jobId) {
      return jobs.get(jobId) || null;
    },
    pause(jobId) {
      if (typeof jobId !== 'string' || !jobId.trim()) {
        return { ok: false, error: 'Invalid jobId.' };
      }
      const job = jobs.get(jobId);
      if (!job) {
        return { ok: false, error: 'Download job is not active.' };
      }
      return job.pause();
    },
    resume(jobId) {
      if (typeof jobId !== 'string' || !jobId.trim()) {
        return { ok: false, error: 'Invalid jobId.' };
      }
      const job = jobs.get(jobId);
      if (!job) {
        return { ok: false, error: 'Download job is not active.' };
      }
      return job.resume();
    },
    cancel(jobId) {
      const job = jobs.get(jobId);
      if (job) {
        job.cancel();
      }
      return { ok: true };
    },
    query(jobId) {
      if (typeof jobId !== 'string' || !jobId.trim()) {
        return { ok: true, active: false, paused: false };
      }
      const job = jobs.get(jobId);
      if (!job) {
        return { ok: true, active: false, paused: false };
      }
      const { active, paused } = job.getStatus();
      return { ok: true, active, paused };
    },
    finish(jobId, job) {
      if (job) {
        job.close();
      }
      if (jobs.get(jobId) === job) {
        jobs.delete(jobId);
      }
    },
    get size() {
      return jobs.size;
    }
  };
}

/**
 * Create a linked AbortController that aborts whenever `parentSignal` aborts,
 * with a `dispose()` method to remove the parent listener cleanly.
 * @param {AbortSignal} parentSignal
 */
function createLinkedAbortController(parentSignal) {
  const local = new AbortController();
  const onParentAbort = () => local.abort();
  if (parentSignal.aborted) {
    local.abort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    controller: local,
    signal: local.signal,
    dispose() {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
}

/**
 * Download items with bounded concurrency, backpressure, pause/resume,
 * abortable cancellation, and strict in-order consumption.
 *
 * @template TItem, TReady
 * @param {object} options
 * @param {TItem[]} options.items
 * @param {AbortSignal} options.signal
 * @param {ReturnType<typeof createJobController> | null} [options.pauseGate]
 * @param {number} [options.concurrency]
 * @param {number} [options.maxBuffered]
 * @param {(item: TItem, idx: number, signal: AbortSignal) => Promise<TReady>} options.fetchItem
 * @param {(ready: TReady, idx: number) => void} [options.onItemFetched]
 * @param {(ready: TReady, idx: number) => Promise<void>} options.onItemReady
 */
export async function downloadOrderedSegments({
  items,
  signal,
  pauseGate = null,
  concurrency = 4,
  maxBuffered = 8,
  fetchItem,
  onItemFetched,
  onItemReady
}) {
  const total = items.length;
  if (total === 0) return;

  const linked = createLinkedAbortController(signal);
  const localSignal = linked.signal;
  const readyBuffer = new Map();
  let nextFetchIdx = 0;
  let nextConsumeIdx = 0;
  let fatalError = null;

  const workerWaiters = new Set();
  const consumerWaiters = new Set();

  const waitWithWakeSet = (waiterSet, fallbackMs) => {
    if (localSignal.aborted || fatalError) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        localSignal.removeEventListener('abort', done);
        waiterSet.delete(done);
        resolve();
      };
      const timer = setTimeout(done, fallbackMs);
      localSignal.addEventListener('abort', done, { once: true });
      waiterSet.add(done);
    });
  };

  const wakeAll = (waiterSet) => {
    for (const done of Array.from(waiterSet)) {
      done();
    }
  };

  const fail = (err) => {
    if (!fatalError && !isAbortError(err, signal)) {
      fatalError = err;
    }
    if (!localSignal.aborted) {
      linked.controller.abort();
    }
    wakeAll(workerWaiters);
    wakeAll(consumerWaiters);
  };

  const worker = async () => {
    try {
      while (!localSignal.aborted && !fatalError) {
        if (pauseGate) {
          await pauseGate.waitIfPaused(localSignal);
        }
        while (readyBuffer.size >= maxBuffered && !localSignal.aborted && !fatalError) {
          if (pauseGate) {
            await pauseGate.waitIfPaused(localSignal);
          }
          if (localSignal.aborted || fatalError) return;
          await waitWithWakeSet(workerWaiters, 40);
        }
        if (localSignal.aborted || fatalError) return;
        if (pauseGate) {
          await pauseGate.waitIfPaused(localSignal);
        }
        if (localSignal.aborted || fatalError) return;

        const idx = nextFetchIdx++;
        if (idx >= total) return;

        const readyItem = await fetchItem(items[idx], idx, localSignal);
        readyBuffer.set(idx, readyItem);
        if (onItemFetched) {
          onItemFetched(readyItem, idx);
        }
        wakeAll(consumerWaiters);
      }
    } catch (err) {
      if (!isAbortError(err, localSignal)) {
        fail(err);
      }
    }
  };

  const consumer = async () => {
    try {
      while (nextConsumeIdx < total) {
        if (fatalError) {
          throw fatalError;
        }
        if (signal.aborted) {
          throw createAbortError();
        }
        if (pauseGate) {
          await pauseGate.waitIfPaused(localSignal);
        }
        if (fatalError) {
          throw fatalError;
        }
        if (signal.aborted) {
          throw createAbortError();
        }
        if (!readyBuffer.has(nextConsumeIdx)) {
          await waitWithWakeSet(consumerWaiters, 40);
          continue;
        }

        const idx = nextConsumeIdx;
        const item = readyBuffer.get(idx);
        readyBuffer.delete(idx);
        nextConsumeIdx++;
        wakeAll(workerWaiters);

        await onItemReady(item, idx);
      }
    } catch (err) {
      if (fatalError) {
        throw fatalError;
      }
      if (!isAbortError(err, signal)) {
        fail(err);
      }
      throw err;
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, total));
  const workersPromise = Promise.all(
    Array.from({ length: workerCount }, () => worker())
  );

  try {
    await Promise.all([workersPromise, consumer()]);
    if (fatalError) throw fatalError;
    if (signal.aborted) throw createAbortError();
  } finally {
    if (!localSignal.aborted) {
      linked.controller.abort();
    }
    wakeAll(workerWaiters);
    wakeAll(consumerWaiters);
    await workersPromise.catch(() => {});
    linked.dispose();
  }
}

/**
 * Normalize and validate requested output format.
 * Defaults omitted/null/empty values to 'mp4'.
 * @param {string | null | undefined} value
 * @returns {'mp4' | 'mkv'}
 */
export function normalizeOutputFormat(value) {
  if (value === undefined || value === null || value === '') {
    return 'mp4';
  }
  if (value === 'mp4' || value === 'mkv') {
    return value;
  }
  throw new Error(`Unsupported output format: ${String(value)}`);
}

const KNOWN_MEDIA_EXT_RE = /\.(mp4|mkv|ts|m4s|m4a|mp3|aac|mov|m4v|webm|ogg|ogv|opus|mpd|m3u8)$/i;
const DIRECT_MEDIA_EXT_RE = /\.(mp4|mkv|ts|m4s|m4a|mp3|aac|mov|m4v|webm|ogg|ogv|opus|avi|flv|wav|flac)$/i;
const NON_MEDIA_EXT_RE = /\.(html?|xhtml|txt|json|xml|js|mjs|cjs|css|pdf|zip|gz|tar|rar|7z|m3u8|mpd|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|srt|vtt)$/i;
const MANIFEST_MIME_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'application/dash+xml'
]);

/**
 * Validate optional export processing options without mutating the caller's object.
 * @param {unknown} exportOptions
 * @returns {{ audioFormat: 'mp3' | 'm4a' | null, trim: { start: number, end: number | null, mode: 'fast' | 'smart' | 'precise', autoSkipIntro?: true } | null, encodeQuality?: 'high', hasProcessing: boolean }}
 */
export function validateExportOptions(exportOptions) {
  if (exportOptions === undefined || exportOptions === null) {
    return { audioFormat: null, trim: null, hasProcessing: false };
  }
  if (typeof exportOptions !== 'object' || Array.isArray(exportOptions)) {
    throw new Error('Invalid exportOptions: expected an object or null.');
  }

  let audioFormat = null;
  if (exportOptions.audioFormat !== undefined && exportOptions.audioFormat !== null && exportOptions.audioFormat !== '') {
    if (exportOptions.audioFormat !== 'mp3' && exportOptions.audioFormat !== 'm4a') {
      throw new Error(`Unsupported audio format: ${String(exportOptions.audioFormat)}`);
    }
    audioFormat = exportOptions.audioFormat;
  }

  let encodeQuality = null;
  if (exportOptions.encodeQuality !== undefined && exportOptions.encodeQuality !== null && exportOptions.encodeQuality !== '') {
    if (exportOptions.encodeQuality !== 'balanced' && exportOptions.encodeQuality !== 'high') {
      throw new Error(`Unsupported encode quality: ${String(exportOptions.encodeQuality)}`);
    }
    encodeQuality = exportOptions.encodeQuality;
  }

  let trim = null;
  if (exportOptions.trim !== undefined && exportOptions.trim !== null) {
    if (typeof exportOptions.trim !== 'object' || Array.isArray(exportOptions.trim)) {
      throw new Error('Invalid trim options: expected an object or null.');
    }
    const { start, end: rawEnd, mode, autoSkipIntro } = exportOptions.trim;
    const end = rawEnd == null ? null : rawEnd;
    if (mode !== undefined && mode !== null && mode !== 'fast' && mode !== 'smart' && mode !== 'precise') {
      throw new Error(`Unsupported trim mode: ${String(mode)}`);
    }
    if (end === null) {
      if (typeof start !== 'number' || !Number.isFinite(start) || start <= 0 || start > 604800) {
        throw new Error('Invalid trim range: start time must be greater than 0 for open-ended trim.');
      }
    } else {
      if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
        throw new Error('Invalid trim range: start time must be a non-negative number.');
      }
      if (typeof end !== 'number' || !Number.isFinite(end) || end <= start || end > 604800) {
        throw new Error('Invalid trim range: end time must be greater than start time.');
      }
    }
    trim = { start, end, mode: mode || 'fast' };
    if (autoSkipIntro) trim.autoSkipIntro = true;
  }

  return {
    audioFormat,
    trim,
    ...(encodeQuality === 'high' ? { encodeQuality: 'high' } : {}),
    hasProcessing: Boolean(audioFormat || trim)
  };
}

/**
 * Determine the final output file extension from video outputFormat and optional exportOptions.
 * @param {string | null | undefined} outputFormat
 * @param {unknown} [exportOptions]
 * @returns {'mp4' | 'mkv' | 'mp3' | 'm4a'}
 */
export function resolveOutputExtension(outputFormat = 'mp4', exportOptions = null) {
  const videoExt = normalizeOutputFormat(outputFormat);
  const { audioFormat } = validateExportOptions(exportOptions);
  return audioFormat || videoExt;
}

/**
 * Validate that a direct-download URL is an ordinary public HTTP(S) URL.
 * @param {string} rawUrl
 * @returns {URL}
 */
export function validateDirectHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || /[\u0000-\u001f]/.test(rawUrl)) {
    throw new Error('Direct media download requires a valid HTTP(S) URL.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Direct media download requires a valid HTTP(S) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Direct media download supports HTTP(S) URLs only.');
  }
  return parsed;
}

/**
 * Validate a direct media HTTP response before streaming bytes to the companion.
 * Rejects non-HTTP(S) redirects, partial/206 responses, empty bodies, and non-media payloads.
 * @param {Response} res
 * @param {string} fallbackUrl
 * @returns {{ contentType: string, expectedTotalBytes: number | null, hasContentEncoding: boolean }}
 */
export function validateDirectMediaResponse(res, fallbackUrl) {
  const finalUrl = validateDirectHttpUrl(res.url || fallbackUrl);
  if (res.status === 206) {
    throw new Error('Incomplete media response (HTTP 206 partial content is not supported for processing).');
  }

  const getHeader = (name) => (res.headers?.get ? res.headers.get(name) : null);
  const contentRange = String(getHeader('content-range') || '').trim();
  if (contentRange) {
    const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (!match || match[3] === '*' || Number(match[1]) !== 0 || Number(match[2]) + 1 !== Number(match[3])) {
      throw new Error('Incomplete media response (partial Content-Range is not supported for processing).');
    }
  }

  const contentType = String(getHeader('content-type') || '').split(';')[0].trim().toLowerCase();
  const pathname = finalUrl.pathname || '';
  if (MANIFEST_MIME_TYPES.has(contentType)) {
    throw new Error(`Unsupported manifest content type for direct download: ${contentType}.`);
  }
  if (contentType.startsWith('video/') || contentType.startsWith('audio/')) {
    // Valid media MIME type
  } else if (contentType === 'application/octet-stream' || contentType === 'binary/octet-stream') {
    if (NON_MEDIA_EXT_RE.test(pathname)) {
      throw new Error('Direct URL does not point to a supported media file.');
    }
  } else if (!contentType) {
    if (!DIRECT_MEDIA_EXT_RE.test(pathname)) {
      throw new Error('Direct response is missing a media Content-Type header.');
    }
  } else {
    throw new Error(`Non-media response content type: ${contentType}.`);
  }

  const contentEncoding = String(getHeader('content-encoding') || '').trim().toLowerCase();
  const hasContentEncoding = Boolean(contentEncoding && contentEncoding !== 'identity');

  const rawLength = String(getHeader('content-length') || '').trim();
  let expectedTotalBytes = null;
  if (rawLength) {
    if (!/^\d+$/.test(rawLength)) {
      throw new Error('Invalid Content-Length header on direct media response.');
    }
    const parsedLength = Number(rawLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength <= 0) {
      throw new Error('Incomplete or empty media response (Content-Length is 0).');
    }
    expectedTotalBytes = parsedLength;
  }

  return { contentType, expectedTotalBytes, hasContentEncoding };
}

/**
 * Split a baseFilename (possibly containing subfolder/file.ext) into clean companion filename + subfolder,
 * stripping known media extensions (including .mkv/.mp3/.m4a) and applying the final output extension.
 * @param {string} baseFilename
 * @param {string} [explicitSubfolder]
 * @param {'mp4' | 'mkv'} [outputFormat]
 * @param {unknown} [exportOptions]
 * @returns {{ filename: string, subfolder: string }}
 */
export function resolveCompanionTarget(baseFilename, explicitSubfolder = '', outputFormat = 'mp4', exportOptions = null) {
  const ext = resolveOutputExtension(outputFormat, exportOptions);
  const normalized = String(baseFilename || `video.${ext}`).replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const derivedFolder = slashIdx >= 0 ? normalized.slice(0, slashIdx) : '';
  const rawLeaf = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const stripped = rawLeaf.replace(KNOWN_MEDIA_EXT_RE, '').trim() || 'video';
  const filename = `${stripped}.${ext}`;
  const subfolder = (typeof explicitSubfolder === 'string' && explicitSubfolder.trim())
    ? explicitSubfolder.trim()
    : derivedFolder;
  return { filename, subfolder };
}

/**
 * Ensure final filename for browser downloads always ends with the desired extension.
 * @param {string} baseFilename
 * @param {string} [ext]
 * @returns {string}
 */
export function withExtension(baseFilename, ext = 'mp4') {
  const cleanExt = String(ext || 'mp4').replace(/^\./, '').toLowerCase() || 'mp4';
  const stripped = String(baseFilename || 'video').replace(KNOWN_MEDIA_EXT_RE, '');
  return `${stripped}.${cleanExt}`;
}

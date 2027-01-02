import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HttpStatusError,
  abortableDelay,
  computeRetryDelayMs,
  createAbortError,
  createJobController,
  createJobRegistry,
  downloadOrderedSegments,
  fetchWithRetry,
  isAbortError,
  isRetryableError,
  isRetryableHttpStatus,
  normalizeOutputFormat,
  parseRetryAfterMs,
  resolveCompanionTarget,
  resolveOutputExtension,
  validateDirectHttpUrl,
  validateDirectMediaResponse,
  validateExportOptions,
  withExtension
} from '../offscreen/transfer.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOkResponse(data, { url = 'https://example.test/item', status = 200, headers = {} } = {}) {
  const hdrs = new Headers(headers);
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: hdrs,
    arrayBuffer: async () => (typeof data === 'function' ? data() : data),
    text: async () => (typeof data === 'function' ? data() : data)
  };
}

function makeStatusResponse(status, headers = {}) {
  return {
    ok: false,
    status,
    url: 'https://example.test/item',
    headers: new Headers(headers),
    arrayBuffer: async () => new ArrayBuffer(0),
    text: async () => ''
  };
}

function bytesOf(str) {
  return new TextEncoder().encode(str).buffer;
}

function textOf(buf) {
  return new TextDecoder().decode(new Uint8Array(buf));
}

async function waitFor(predicate, { timeoutMs = 2000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

let offscreenImportSeq = 0;

/**
 * Load a fresh, isolated instance of offscreen/offscreen.js with mocked chrome/fetch/URL globals.
 * Restores globals when `dispose()` is called.
 */
async function loadIsolatedOffscreen({ fetchImpl, onRuntimeMessage }) {
  const saved = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    URL_createObjectURL: URL.createObjectURL,
    URL_revokeObjectURL: URL.revokeObjectURL
  };

  let listener = null;
  const sentMessages = [];
  const revokedUrls = [];
  const createdBlobs = [];
  let blobSeq = 0;

  globalThis.chrome = {
    runtime: {
      onMessage: {
        addListener(fn) {
          listener = fn;
        }
      },
      sendMessage(msg) {
        sentMessages.push(msg);
        if (onRuntimeMessage) {
          return Promise.resolve(onRuntimeMessage(msg));
        }
        return Promise.resolve({ ok: true });
      }
    }
  };
  globalThis.fetch = fetchImpl;
  URL.createObjectURL = (blob) => {
    const url = `blob:test-${++blobSeq}`;
    createdBlobs.push({ url, blob });
    return url;
  };
  URL.revokeObjectURL = (url) => {
    revokedUrls.push(url);
  };

  await import(`../offscreen/offscreen.js?iso=${++offscreenImportSeq}_${Date.now()}`);
  assert.equal(typeof listener, 'function', 'offscreen.js must register a runtime onMessage listener');

  const dispatch = (msg) => {
    let response;
    listener(msg, {}, (res) => {
      response = res;
    });
    return response;
  };

  const dispose = () => {
    globalThis.chrome = saved.chrome;
    globalThis.fetch = saved.fetch;
    URL.createObjectURL = saved.URL_createObjectURL;
    URL.revokeObjectURL = saved.URL_revokeObjectURL;
  };

  return { dispatch, sentMessages, revokedUrls, createdBlobs, dispose };
}

// --- Retry classification & backoff ---

test('isRetryableHttpStatus classifies transient vs permanent statuses', () => {
  for (const s of [408, 429, 500, 502, 503, 504, 599]) {
    assert.equal(isRetryableHttpStatus(s), true, `expected ${s} to be retryable`);
  }
  for (const s of [200, 301, 400, 401, 403, 404, 405, 410, 416, 422, 451]) {
    assert.equal(isRetryableHttpStatus(s), false, `expected ${s} NOT to be retryable`);
  }
});

test('isRetryableError never retries aborts, syntax/url errors, or permanent HTTP errors', () => {
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();

  assert.equal(isRetryableError(createAbortError(), null), false);
  assert.equal(isRetryableError(new TypeError('network reset'), abortedCtrl.signal), false);
  assert.equal(isRetryableError(new SyntaxError('bad json'), null), false);
  assert.equal(isRetryableError(new URIError('bad uri'), null), false);
  assert.equal(isRetryableError(new RangeError('bad range'), null), false);
  assert.equal(isRetryableError(new TypeError('Failed to parse URL from bad'), null), false);
  assert.equal(isRetryableError(new HttpStatusError('not found', 404), null), false);
  assert.equal(isRetryableError(new HttpStatusError('forbidden', 403), null), false);
  assert.equal(isRetryableError(Object.assign(new Error('nope'), { retryable: false }), null), false);

  assert.equal(isRetryableError(new HttpStatusError('unavailable', 503), null), true);
  assert.equal(isRetryableError(new HttpStatusError('rate limit', 429), null), true);
  assert.equal(isRetryableError(new TypeError('fetch failed'), null), true);
  assert.equal(isRetryableError(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }), null), true);
});

test('parseRetryAfterMs and computeRetryDelayMs enforce bounded exponential backoff', () => {
  assert.equal(parseRetryAfterMs('2', 4000), 2000);
  assert.equal(parseRetryAfterMs('999', 4000), 4000);
  assert.equal(parseRetryAfterMs('not-a-number', 4000), null);
  assert.equal(parseRetryAfterMs(null, 4000), null);

  assert.equal(computeRetryDelayMs(0, { baseDelayMs: 250, maxDelayMs: 4000, jitterRatio: 0 }), 250);
  assert.equal(computeRetryDelayMs(1, { baseDelayMs: 250, maxDelayMs: 4000, jitterRatio: 0 }), 500);
  assert.equal(computeRetryDelayMs(2, { baseDelayMs: 250, maxDelayMs: 4000, jitterRatio: 0 }), 1000);
  assert.equal(computeRetryDelayMs(10, { baseDelayMs: 250, maxDelayMs: 4000, jitterRatio: 0 }), 4000);
  assert.equal(computeRetryDelayMs(0, { baseDelayMs: 250, maxDelayMs: 1000, retryAfterMs: 2500 }), 1000);
  assert.equal(computeRetryDelayMs(0, { baseDelayMs: 200, maxDelayMs: 4000, jitterRatio: 0.15, random: () => 0 }), 170);
  assert.equal(computeRetryDelayMs(0, { baseDelayMs: 200, maxDelayMs: 4000, jitterRatio: 0.15, random: () => 1 }), 230);
});

// --- fetchWithRetry ---

test('fetchWithRetry retries transient HTTP statuses with backoff and succeeds', async () => {
  const responses = [
    makeStatusResponse(503, { 'retry-after': '1' }),
    makeStatusResponse(429),
    makeStatusResponse(408),
    makeOkResponse(bytesOf('ok-data'))
  ];
  let attempts = 0;
  const delays = [];

  const { data } = await fetchWithRetry('https://example.test/seg.ts', {
    fetchImpl: async () => responses[attempts++],
    readBody: (r) => r.arrayBuffer(),
    maxRetries: 3,
    baseDelayMs: 100,
    maxDelayMs: 2000,
    jitterRatio: 0,
    delayImpl: async (ms) => { delays.push(ms); }
  });

  assert.equal(attempts, 4);
  assert.equal(textOf(data), 'ok-data');
  assert.deepEqual(delays, [1000, 200, 400]);
});

test('fetchWithRetry retries transient fetch network and body read failures', async () => {
  let attempts = 0;
  const delays = [];

  const { data } = await fetchWithRetry('https://example.test/seg.ts', {
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) {
        throw new TypeError('network down');
      }
      if (attempts === 2) {
        return makeOkResponse(async () => {
          throw Object.assign(new Error('premature close'), { code: 'ECONNRESET' });
        });
      }
      return makeOkResponse(bytesOf('recovered'));
    },
    readBody: (r) => r.arrayBuffer(),
    maxRetries: 3,
    baseDelayMs: 50,
    jitterRatio: 0,
    delayImpl: async (ms) => { delays.push(ms); }
  });

  assert.equal(attempts, 3);
  assert.equal(textOf(data), 'recovered');
  assert.deepEqual(delays, [50, 100]);
});

test('fetchWithRetry bounds retries and does not retry permanent HTTP or AbortError', async () => {
  let transientAttempts = 0;
  await assert.rejects(
    () => fetchWithRetry('https://example.test/502', {
      fetchImpl: async () => {
        transientAttempts++;
        return makeStatusResponse(502);
      },
      readBody: (r) => r.arrayBuffer(),
      maxRetries: 2,
      delayImpl: async () => {}
    }),
    (err) => err instanceof HttpStatusError && err.status === 502
  );
  assert.equal(transientAttempts, 3);

  for (const status of [400, 401, 403, 404]) {
    let permanentAttempts = 0;
    await assert.rejects(
      () => fetchWithRetry(`https://example.test/${status}`, {
        fetchImpl: async () => {
          permanentAttempts++;
          return makeStatusResponse(status);
        },
        readBody: (r) => r.arrayBuffer(),
        maxRetries: 3,
        delayImpl: async () => { throw new Error('should not sleep'); }
      }),
      (err) => err instanceof HttpStatusError && err.status === status
    );
    assert.equal(permanentAttempts, 1, `status ${status} must not retry`);
  }

  let abortAttempts = 0;
  const ctrl = new AbortController();
  await assert.rejects(
    () => fetchWithRetry('https://example.test/abort', {
      signal: ctrl.signal,
      fetchImpl: async () => {
        abortAttempts++;
        ctrl.abort();
        throw createAbortError();
      },
      readBody: (r) => r.arrayBuffer(),
      maxRetries: 3,
      delayImpl: async () => { throw new Error('should not sleep'); }
    }),
    (err) => isAbortError(err)
  );
  assert.equal(abortAttempts, 1);
});

test('abortableDelay resolves normally and rejects immediately on abort', async () => {
  await abortableDelay(0, null);
  await abortableDelay(5, new AbortController().signal);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => abortableDelay(5000, preAborted.signal), (err) => isAbortError(err));

  const ctrl = new AbortController();
  const start = Date.now();
  const p = abortableDelay(5000, ctrl.signal);
  setTimeout(() => ctrl.abort(), 15);
  await assert.rejects(() => p, (err) => isAbortError(err));
  assert.ok(Date.now() - start < 500, 'abort during delay must wake immediately');
});

test('fetchWithRetry cancels during retry delay and pauses before next retry', async () => {
  const ctrl = new AbortController();
  let attempts = 0;
  const start = Date.now();

  await assert.rejects(
    () => fetchWithRetry('https://example.test/delay-cancel', {
      signal: ctrl.signal,
      fetchImpl: async () => {
        attempts++;
        setTimeout(() => ctrl.abort(), 15);
        return makeStatusResponse(503);
      },
      readBody: (r) => r.arrayBuffer(),
      maxRetries: 3,
      baseDelayMs: 5000,
      maxDelayMs: 5000,
      jitterRatio: 0
    }),
    (err) => isAbortError(err)
  );
  assert.equal(attempts, 1);
  assert.ok(Date.now() - start < 500);

  // Pause during retry backoff prevents firing retry until resumed
  const job = createJobController('retry_pause');
  let pauseAttempts = 0;
  const fetchDone = fetchWithRetry('https://example.test/delay-pause', {
    signal: job.signal,
    pauseGate: job,
    fetchImpl: async () => {
      pauseAttempts++;
      if (pauseAttempts === 1) {
        job.pause();
        return makeStatusResponse(503);
      }
      return makeOkResponse(bytesOf('after-resume'));
    },
    readBody: (r) => r.arrayBuffer(),
    maxRetries: 2,
    baseDelayMs: 10,
    jitterRatio: 0
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pauseAttempts, 1, 'retry must wait while paused');
  assert.deepEqual(job.resume(), { ok: true });
  const result = await fetchDone;
  assert.equal(pauseAttempts, 2);
  assert.equal(textOf(result.data), 'after-resume');
});

// --- Job controller & registry ---

test('createJobController gates finalization and blocks pause once finalizing', async () => {
  const job = createJobController('j1');
  assert.deepEqual(job.getStatus(), { active: true, paused: false });

  assert.deepEqual(job.pause(), { ok: true });
  assert.deepEqual(job.getStatus(), { active: true, paused: true });

  let entered = false;
  const gatePromise = job.enterFinalizing().then(() => { entered = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(entered, false, 'finalization must stay gated while paused');
  assert.equal(job.phase, 'preparing');

  assert.deepEqual(job.resume(), { ok: true });
  await gatePromise;
  assert.equal(entered, true);
  assert.equal(job.phase, 'finalizing');

  const blockedPause = job.pause();
  assert.equal(blockedPause.ok, false);
  assert.equal(typeof blockedPause.error, 'string');
  assert.deepEqual(job.getStatus(), { active: true, paused: false });

  job.close();
  assert.equal(job.pause().ok, false);
  assert.equal(job.resume().ok, false);
  assert.deepEqual(job.getStatus(), { active: false, paused: false });
});

test('createJobController cancels cleanly while gated at finalization', async () => {
  const job = createJobController('j_cancel_gate');
  assert.deepEqual(job.pause(), { ok: true });

  const gatePromise = job.enterFinalizing();
  job.cancel();
  await assert.rejects(() => gatePromise, (err) => isAbortError(err));
  assert.deepEqual(job.getStatus(), { active: false, paused: false });
});

test('createJobRegistry isolates jobs and rejects duplicate active jobIds', () => {
  const reg = createJobRegistry();
  assert.deepEqual(reg.query('missing'), { ok: true, active: false, paused: false });
  assert.equal(reg.pause('missing').ok, false);
  assert.equal(reg.resume('missing').ok, false);
  assert.equal(reg.start('').ok, false);

  const a = reg.start('job_a');
  const b = reg.start('job_b');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(reg.start('job_a').ok, false, 'duplicate active jobId must be rejected');

  assert.deepEqual(reg.pause('job_a'), { ok: true });
  assert.deepEqual(reg.query('job_a'), { ok: true, active: true, paused: true });
  assert.deepEqual(reg.query('job_b'), { ok: true, active: true, paused: false });

  reg.finish('job_a', a.job);
  const a2 = reg.start('job_a');
  assert.equal(a2.ok, true);
  // Finishing old reference must not remove newer job with same ID
  reg.finish('job_a', a.job);
  assert.deepEqual(reg.query('job_a'), { ok: true, active: true, paused: false });

  reg.finish('job_a', a2.job);
  reg.finish('job_b', b.job);
  assert.equal(reg.size, 0);
});

// --- Ordered segment downloader ---

test('downloadOrderedSegments preserves order across pause/resume and retains progress', async () => {
  const job = createJobController('ord_1');
  const items = [0, 1, 2, 3, 4, 5];
  const fetchedCounts = new Map();
  const consumedOrder = [];
  let fetchedTotal = 0;

  const seg0Gate = createDeferred();
  const seg1Done = createDeferred();
  const seg2Gate = createDeferred();

  const runPromise = downloadOrderedSegments({
    items,
    signal: job.signal,
    pauseGate: job,
    concurrency: 2,
    maxBuffered: 4,
    fetchItem: async (item, idx) => {
      fetchedCounts.set(idx, (fetchedCounts.get(idx) || 0) + 1);
      if (idx === 0) await seg0Gate.promise;
      if (idx === 1) seg1Done.resolve();
      if (idx === 2) await seg2Gate.promise;
      return { idx, value: `seg-${item}` };
    },
    onItemFetched: () => {
      fetchedTotal++;
    },
    onItemReady: async (ready) => {
      consumedOrder.push(ready.idx);
    }
  });

  try {
    // Let segment 1 finish while segment 0 and segment 2 are still held
    await seg1Done.promise;
    await waitFor(() => fetchedTotal === 1);
    assert.deepEqual(consumedOrder, [], 'segment 1 must not be consumed before segment 0');

    // Pause while segment 0 and 2 are in-flight; release segment 0 & 2
    assert.deepEqual(job.pause(), { ok: true });
    seg0Gate.resolve();
    seg2Gate.resolve();
    await waitFor(() => fetchedTotal === 3);

    // Give workers a moment to ensure nothing else starts while paused
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchedTotal, 3, 'must not fetch new segments while paused');
    assert.deepEqual(consumedOrder, [], 'must not emit segments while paused');

    assert.deepEqual(job.resume(), { ok: true });
    await runPromise;

    assert.deepEqual(consumedOrder, [0, 1, 2, 3, 4, 5]);
    for (const idx of items) {
      assert.equal(fetchedCounts.get(idx), 1, `segment ${idx} must be fetched exactly once`);
    }
  } finally {
    seg0Gate.resolve();
    seg2Gate.resolve();
    job.cancel();
    await runPromise.catch(() => {});
  }
});

test('downloadOrderedSegments cancels immediately while paused and surfaces fatal errors while paused', async () => {
  // Cancel while paused
  const jobCancel = createJobController('ord_cancel');
  const startFetch = createDeferred();
  const pCancel = downloadOrderedSegments({
    items: [0, 1, 2],
    signal: jobCancel.signal,
    pauseGate: jobCancel,
    concurrency: 1,
    fetchItem: async (item) => {
      if (item === 0) {
        startFetch.resolve();
        await new Promise((r) => setTimeout(r, 10));
        jobCancel.pause();
      }
      return item;
    },
    onItemReady: async () => {}
  });
  await startFetch.promise;
  await waitFor(() => jobCancel.paused);
  const t0 = Date.now();
  jobCancel.cancel();
  await assert.rejects(() => pCancel, (err) => isAbortError(err));
  assert.ok(Date.now() - t0 < 300);

  // Permanent error from in-flight worker while paused surfaces original error (not AbortError)
  const jobErr = createJobController('ord_err');
  const errStarted = createDeferred();
  const errGate = createDeferred();
  const pErr = downloadOrderedSegments({
    items: [0, 1],
    signal: jobErr.signal,
    pauseGate: jobErr,
    concurrency: 1,
    fetchItem: async () => {
      errStarted.resolve();
      await errGate.promise;
      throw new HttpStatusError('HTTP 404 while downloading segment', 404);
    },
    onItemReady: async () => {}
  });
  await errStarted.promise;
  assert.deepEqual(jobErr.pause(), { ok: true });
  errGate.resolve();
  await assert.rejects(
    () => pErr,
    (err) => err instanceof HttpStatusError && err.status === 404
  );
});

// --- Format & filename helpers ---

test('normalizeOutputFormat, resolveCompanionTarget, and withExtension handle mp4 and mkv properly', () => {
  assert.equal(normalizeOutputFormat(undefined), 'mp4');
  assert.equal(normalizeOutputFormat(null), 'mp4');
  assert.equal(normalizeOutputFormat(''), 'mp4');
  assert.equal(normalizeOutputFormat('mp4'), 'mp4');
  assert.equal(normalizeOutputFormat('mkv'), 'mkv');
  assert.throws(() => normalizeOutputFormat('avi'), /Unsupported output format/i);

  assert.deepEqual(
    resolveCompanionTarget('sub/movie.mkv', '', 'mkv'),
    { filename: 'movie.mkv', subfolder: 'sub' }
  );
  assert.deepEqual(
    resolveCompanionTarget('sub/movie.mkv', '', 'mp4'),
    { filename: 'movie.mp4', subfolder: 'sub' }
  );
  assert.deepEqual(
    resolveCompanionTarget('movie.mp4', 'custom', 'mkv'),
    { filename: 'movie.mkv', subfolder: 'custom' }
  );
  assert.equal(withExtension('movie.mkv', 'mp4'), 'movie.mp4');
  assert.equal(withExtension('movie.mp4', 'mkv'), 'movie.mkv');
});

// --- Isolated offscreen/offscreen.js message contract tests ---

test('offscreen.js handles HLS companion mkv+subtitle, pause/resume/query, duplicate rejection, and finalize pause block', async () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4,',
    'seg0.ts',
    '#EXTINF:4,',
    'seg1.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const subtitle = {
    text: '1\n00:00:00,000 --> 00:00:01,000\nHello\n',
    lang: 'en'
  };

  const seg0Gate = createDeferred();
  const seg0Started = createDeferred();
  let finishObservedAt = 0;

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      if (url.endsWith('.m3u8')) {
        return makeOkResponse(m3u8, { url });
      }
      if (url.endsWith('seg0.ts')) {
        seg0Started.resolve();
        await seg0Gate.promise;
        return makeOkResponse(bytesOf('SEG0'));
      }
      if (url.endsWith('seg1.ts')) {
        return makeOkResponse(bytesOf('SEG1'));
      }
      return makeStatusResponse(404);
    },
    onRuntimeMessage: async (msg) => {
      if (msg.type === 'COMPANION_FINISH_JOB') {
        finishObservedAt = Date.now();
        // Verify pause is blocked once finalizing / remuxing begins
        const pauseDuringFinish = env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: msg.jobId });
        assert.equal(pauseDuringFinish.ok, false);
        assert.equal(typeof pauseDuringFinish.error, 'string');
      }
      return { ok: true };
    }
  });

  try {
    const startAck = env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId: 'hls_1',
      url: 'https://example.test/playlist.m3u8',
      baseFilename: 'Movies/feature.mkv',
      useNativeCompanion: true,
      outputFormat: 'mkv',
      subtitle
    });
    assert.deepEqual(startAck, { ok: true });

    // Duplicate active jobId rejected
    const dupAck = env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId: 'hls_1',
      url: 'https://example.test/playlist.m3u8',
      baseFilename: 'Movies/other.mkv',
      useNativeCompanion: true
    });
    assert.equal(dupAck.ok, false);
    assert.equal(typeof dupAck.error, 'string');

    await seg0Started.promise;
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'hls_1' }), { ok: true, active: true, paused: false });

    // Pause while seg0 is in-flight; release seg0 -> finalization must remain gated until resume
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: 'hls_1' }), { ok: true });
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'hls_1' }), { ok: true, active: true, paused: true });
    seg0Gate.resolve();

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_PROGRESS' && m.completedSegments >= 1));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB'),
      false,
      'COMPANION_FINISH_JOB must not run while paused'
    );

    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_RESUME', jobId: 'hls_1' }), { ok: true });
    await waitFor(() => finishObservedAt > 0);
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'hls_1' }).active === false);

    const startMsg = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB');
    assert.ok(startMsg);
    assert.equal(startMsg.filename, 'feature.mkv');
    assert.equal(startMsg.subfolder, 'Movies');
    assert.equal(startMsg.outputFormat, 'mkv');
    assert.equal(startMsg.subtitle, subtitle, 'subtitle object must be passed unchanged');

    const chunks = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK');
    assert.deepEqual(
      chunks.map((c) => ({ seq: c.seq, text: Buffer.from(c.dataBase64, 'base64').toString('utf8') })),
      [
        { seq: 0, text: 'SEG0' },
        { seq: 1, text: 'SEG1' }
      ]
    );
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'hls_1' }), { ok: true, active: false, paused: false });
  } finally {
    env.dispose();
  }
});

test('offscreen.js rejects browser-only fallback for outputFormat mkv without mislabeling', async () => {
  const env = await loadIsolatedOffscreen({
    fetchImpl: async () => {
      throw new Error('fetch should not be called when mkv lacks companion');
    }
  });

  try {
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId: 'hls_nomkv',
      url: 'https://example.test/playlist.m3u8',
      baseFilename: 'video.mkv',
      useNativeCompanion: false,
      outputFormat: 'mkv'
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR'));
    assert.equal(env.sentMessages.some((m) => m.type === 'HLS_READY'), false);
    const hlsErr = env.sentMessages.find((m) => m.type === 'HLS_ERROR' && m.jobId === 'hls_nomkv');
    assert.match(hlsErr.error, /MKV/i);

    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_nomkv',
      url: 'https://example.test/manifest.mpd',
      baseFilename: 'video.mkv',
      useNativeCompanion: false,
      outputFormat: 'mkv'
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_nomkv'));
    assert.equal(env.sentMessages.some((m) => m.type === 'HLS_READY'), false);
    const dashErr = env.sentMessages.find((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_nomkv');
    assert.match(dashErr.error, /MKV/i);
  } finally {
    env.dispose();
  }
});

test('offscreen.js handles DASH companion mkv+subtitle with retry and concurrent job isolation', async () => {
  const mpd = `<?xml version="1.0"?>
  <MPD type="static" mediaPresentationDuration="PT4S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="init.mp4"/>
            <SegmentURL media="seg0.m4s"/>
            <SegmentURL media="seg1.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const subtitle = {
    text: '1\n00:00:00,000 --> 00:00:02,000\nDASH\n',
    lang: 'en'
  };

  let seg0Calls = 0;
  let seg1Calls = 0;
  const holdJobA = createDeferred();
  const jobAStarted = createDeferred();

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      if (url.includes('hold.mpd')) {
        jobAStarted.resolve();
        await holdJobA.promise;
        return makeOkResponse(mpd, { url });
      }
      if (url.endsWith('.mpd')) {
        return makeOkResponse(mpd, { url });
      }
      if (url.endsWith('init.mp4')) {
        return makeOkResponse(bytesOf('INIT'));
      }
      if (url.endsWith('seg0.m4s')) {
        seg0Calls++;
        if (seg0Calls === 1) {
          return makeStatusResponse(503);
        }
        return makeOkResponse(bytesOf('D0'));
      }
      if (url.endsWith('seg1.m4s')) {
        seg1Calls++;
        if (seg1Calls === 1) {
          return makeOkResponse(async () => {
            throw new TypeError('truncated body');
          });
        }
        return makeOkResponse(bytesOf('D1'));
      }
      return makeStatusResponse(404);
    }
  });

  try {
    // Start job A (paused and cancelled) alongside job B (completes)
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_a',
      url: 'https://example.test/hold.mpd',
      baseFilename: 'hold.mp4',
      useNativeCompanion: true,
      outputFormat: 'mp4'
    }), { ok: true });

    // Pause job A right away before start of job B
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: 'dash_a' }), { ok: true });

    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_b',
      url: 'https://example.test/stream.mpd',
      baseFilename: 'Clips/demo.mkv',
      useNativeCompanion: true,
      outputFormat: 'mkv',
      subtitle
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'dash_b'));
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'dash_b' }).active === false);

    // Job A must still be paused and unaffected
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'dash_a' }), { ok: true, active: true, paused: true });
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_CANCEL_HLS', jobId: 'dash_a' }), { ok: true });
    holdJobA.resolve();
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_CANCELLED' && m.jobId === 'dash_a'));

    const startB = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dash_b');
    assert.ok(startB);
    assert.equal(startB.filename, 'demo.mkv');
    assert.equal(startB.subfolder, 'Clips');
    assert.equal(startB.outputFormat, 'mkv');
    assert.equal(startB.subtitle, subtitle);

    const chunksB = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'dash_b');
    assert.deepEqual(
      chunksB.map((c) => ({ seq: c.seq, text: Buffer.from(c.dataBase64, 'base64').toString('utf8') })),
      [
        { seq: 0, text: 'INIT' },
        { seq: 1, text: 'D0' },
        { seq: 2, text: 'D1' }
      ]
    );
    assert.equal(seg0Calls, 2);
    assert.equal(seg1Calls, 2);
  } finally {
    env.dispose();
  }
});

test('offscreen.js awaits HLS_READY handoff keeping query active and revokes blob on failure', async () => {
  const webmMpd = `<?xml version="1.0"?>
  <MPD type="static" mediaPresentationDuration="PT2S">
    <Period>
      <AdaptationSet mimeType="video/webm">
        <Representation id="v1" bandwidth="500000" width="640" height="360">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="init.webm"/>
            <SegmentURL media="seg0.webm"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const readyGate = createDeferred();
  let mode = 'hold';
  let readyBlobUrl = null;

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      if (url.endsWith('.mpd')) return makeOkResponse(webmMpd, { url });
      return makeOkResponse(bytesOf('WEBM'));
    },
    onRuntimeMessage: async (msg) => {
      if (msg.type === 'HLS_READY') {
        readyBlobUrl = msg.blobUrl;
        if (mode === 'hold') {
          await readyGate.promise;
          return { ok: true };
        }
        if (mode === 'not_ok') {
          return { ok: false, error: 'Save denied' };
        }
        throw new Error('Port closed');
      }
      return { ok: true };
    }
  });

  try {
    // 1. Pending HLS_READY keeps OFFSCREEN_QUERY active and blocks pause
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_ready_ok',
      url: 'https://example.test/ok.mpd',
      baseFilename: 'ok.webm',
      useNativeCompanion: false
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_READY' && m.jobId === 'dash_ready_ok'));
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'dash_ready_ok' }), { ok: true, active: true, paused: false });
    assert.equal(env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: 'dash_ready_ok' }).ok, false);

    readyGate.resolve();
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'dash_ready_ok' }).active === false);
    assert.equal(env.revokedUrls.includes(readyBlobUrl), false, 'successful handoff must not revoke blob');

    // 2. { ok: false } revokes blob locally and emits HLS_ERROR
    mode = 'not_ok';
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_ready_fail',
      url: 'https://example.test/fail.mpd',
      baseFilename: 'fail.webm',
      useNativeCompanion: false
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_ready_fail'));
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'dash_ready_fail' }).active === false);
    assert.equal(env.revokedUrls.includes(readyBlobUrl), true);
    const errFail = env.sentMessages.find((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_ready_fail');
    assert.match(errFail.error, /Save denied/);

    // 3. Rejected sendMessage revokes blob locally and emits HLS_ERROR
    mode = 'throw';
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_ready_throw',
      url: 'https://example.test/throw.mpd',
      baseFilename: 'throw.webm',
      useNativeCompanion: false
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_ready_throw'));
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'dash_ready_throw' }).active === false);
    assert.equal(env.revokedUrls.includes(readyBlobUrl), true);
    const errThrow = env.sentMessages.find((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_ready_throw');
    assert.match(errThrow.error, /Port closed/);
  } finally {
    readyGate.resolve();
    env.dispose();
  }
});

test('offscreen.js fails explicitly when requested DASH videoTrackId or audioTrackId is missing', async () => {
  const mpd = `<?xml version="1.0"?>
  <MPD type="static" mediaPresentationDuration="PT2S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="init.mp4"/>
            <SegmentURL media="seg0.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="en">
        <Representation id="a1" bandwidth="128000">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="ainit.mp4"/>
            <SegmentURL media="aseg0.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      if (url.endsWith('.mpd')) return makeOkResponse(mpd, { url });
      return makeOkResponse(bytesOf('DATA'));
    }
  });

  try {
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_missing_v',
      url: 'https://example.test/v.mpd',
      videoTrackId: 'v_missing',
      baseFilename: 'missing.mp4',
      useNativeCompanion: true
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_missing_v'));
    assert.match(env.sentMessages.find((m) => m.jobId === 'dash_missing_v' && m.type === 'HLS_ERROR').error, /v_missing/);
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dash_missing_v'), false);

    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_missing_a',
      url: 'https://example.test/a.mpd',
      videoTrackId: 'v1',
      audioTrackId: 'a_fr_missing',
      baseFilename: 'missing_a.mp4',
      useNativeCompanion: true
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_missing_a'));
    assert.match(env.sentMessages.find((m) => m.jobId === 'dash_missing_a' && m.type === 'HLS_ERROR').error, /a_fr_missing/);
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dash_missing_a'), false);

    // Omitted IDs continue to fall back to first tracks
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_default_tracks',
      url: 'https://example.test/d.mpd',
      baseFilename: 'default.mp4',
      useNativeCompanion: true
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'dash_default_tracks'));
  } finally {
    env.dispose();
  }
});

test('offscreen.js OFFSCREEN_SUBTITLE_BLOB creates UTF-8 SRT blobs, rejects invalid/oversized/duplicate, and revokes cleanly', async () => {
  const env = await loadIsolatedOffscreen({
    fetchImpl: async () => makeStatusResponse(404)
  });

  try {
    // Reject invalid IDs / empty or non-string text
    assert.equal(env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: '', text: '1\n00:00:00,000 --> 00:00:01,000\nhi' }).ok, false);
    assert.equal(env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: '   ', text: 'hi' }).ok, false);
    assert.equal(env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_bad', text: '' }).ok, false);
    assert.equal(env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_bad', text: '   \n  ' }).ok, false);
    assert.equal(env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_bad', text: 123 }).ok, false);

    // Reject > 8 MiB UTF-8 (multibyte non-Latin string below 8M chars but above 8 MiB bytes)
    const oversizedUtf8 = 'é'.repeat(4 * 1024 * 1024 + 1); // 2 bytes each => 8 MiB + 2 bytes
    const overRes = env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_over', text: oversizedUtf8 });
    assert.equal(overRes.ok, false);
    assert.match(overRes.error, /8 MiB/i);
    assert.equal(env.createdBlobs.length, 0);

    // Accept non-Latin SRT text and verify MIME + UTF-8 content
    const srtText = '1\n00:00:00,000 --> 00:00:01,500\nこんにちは世界\n';
    const created = env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_1', text: srtText });
    assert.equal(created.ok, true);
    assert.equal(typeof created.blobUrl, 'string');
    const entry = env.createdBlobs.find((b) => b.url === created.blobUrl);
    assert.ok(entry);
    assert.equal(entry.blob.type, 'application/x-subrip;charset=utf-8');
    assert.equal(await entry.blob.text(), srtText);

    // Reject duplicate active key so existing blob is not overwritten
    const dup = env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_1', text: 'other' });
    assert.equal(dup.ok, false);

    // Revoking wrong blobUrl must not drop the active srt_1 entry
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_REVOKE_BLOB', jobId: 'srt_1', blobUrl: 'blob:other' }), { ok: true });
    assert.equal(env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_1', text: 'other' }).ok, false);

    // Revoking with matching jobId (no blobUrl) revokes stored blob URL and frees key
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_REVOKE_BLOB', jobId: 'srt_1' }), { ok: true });
    assert.equal(env.revokedUrls.includes(created.blobUrl), true);

    // Now key can be reused and revoked with explicit matching blobUrl
    const recreated = env.dispatch({ type: 'OFFSCREEN_SUBTITLE_BLOB', jobId: 'srt_1', text: srtText });
    assert.equal(recreated.ok, true);
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_REVOKE_BLOB', jobId: 'srt_1', blobUrl: recreated.blobUrl }), { ok: true });
    assert.equal(env.revokedUrls.includes(recreated.blobUrl), true);
  } finally {
    env.dispose();
  }
});

// --- Export processing helpers & validation ---

test('validateExportOptions, resolveOutputExtension, and resolveCompanionTarget handle audioFormat and trim cleanly', () => {
  assert.deepEqual(validateExportOptions(undefined), { audioFormat: null, trim: null, hasProcessing: false });
  assert.deepEqual(validateExportOptions(null), { audioFormat: null, trim: null, hasProcessing: false });
  assert.deepEqual(validateExportOptions({ audioFormat: null, trim: null }), { audioFormat: null, trim: null, hasProcessing: false });

  const opts = Object.freeze({ audioFormat: 'm4a', trim: Object.freeze({ start: 1.5, end: 12.25, mode: 'precise' }) });
  assert.deepEqual(validateExportOptions(opts), {
    audioFormat: 'm4a',
    trim: { start: 1.5, end: 12.25, mode: 'precise' },
    hasProcessing: true
  });
  assert.deepEqual(validateExportOptions({ audioFormat: null, trim: { start: 0, end: 5, mode: 'fast' } }).hasProcessing, true);

  assert.throws(() => validateExportOptions('bad'), /Invalid exportOptions/i);
  assert.throws(() => validateExportOptions({ audioFormat: 'flac' }), /Unsupported audio format/i);
  assert.throws(() => validateExportOptions({ trim: { start: -1, end: 5, mode: 'fast' } }), /start time/i);
  assert.throws(() => validateExportOptions({ trim: { start: 5, end: 5, mode: 'fast' } }), /end time/i);
  assert.throws(() => validateExportOptions({ trim: { start: 0, end: 5, mode: 'turbo' } }), /Unsupported trim mode/i);

  assert.equal(resolveOutputExtension('mp4', null), 'mp4');
  assert.equal(resolveOutputExtension('mkv', null), 'mkv');
  assert.equal(resolveOutputExtension('mkv', { audioFormat: 'mp3', trim: null }), 'mp3');
  assert.equal(resolveOutputExtension('mp4', { audioFormat: 'm4a', trim: null }), 'm4a');

  assert.deepEqual(
    resolveCompanionTarget('Music/clip.mov', '', 'mkv', { audioFormat: 'mp3', trim: null }),
    { filename: 'clip.mp3', subfolder: 'Music' }
  );
  assert.deepEqual(
    resolveCompanionTarget('Podcast/ep.mp3', '', 'mp4', { audioFormat: 'm4a', trim: null }),
    { filename: 'ep.m4a', subfolder: 'Podcast' }
  );
  assert.deepEqual(
    resolveCompanionTarget('Clips/demo.mp4', 'Out', 'mkv', { audioFormat: null, trim: { start: 2, end: 8, mode: 'fast' } }),
    { filename: 'demo.mkv', subfolder: 'Out' }
  );
});

test('validateDirectHttpUrl and validateDirectMediaResponse enforce public HTTP(S) complete media', () => {
  assert.equal(validateDirectHttpUrl('https://example.test/video.mp4').protocol, 'https:');
  assert.equal(validateDirectHttpUrl('http://example.test/audio.mp3').protocol, 'http:');
  for (const bad of ['', 'file:///C:/a.mp4', 'data:video/mp4;base64,AA==', 'blob:https://example.test/1', 'ftp://example.test/v.mp4']) {
    assert.throws(() => validateDirectHttpUrl(bad), /HTTP\(S\)/i);
  }

  assert.deepEqual(
    validateDirectMediaResponse(
      { status: 200, url: 'https://cdn.test/v.mp4', headers: new Headers({ 'content-type': 'video/mp4; codecs="avc1"', 'content-length': '1234' }) },
      'https://example.test/v.mp4'
    ),
    { contentType: 'video/mp4', expectedTotalBytes: 1234, hasContentEncoding: false }
  );
  assert.deepEqual(
    validateDirectMediaResponse(
      { status: 200, url: 'https://cdn.test/file', headers: new Headers({ 'content-type': 'application/octet-stream' }) },
      'https://example.test/file'
    ),
    { contentType: 'application/octet-stream', expectedTotalBytes: null, hasContentEncoding: false }
  );

  // Reject redirects to non-HTTP(S), 206, partial content-range, non-media, manifests, 0-length
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'file:///tmp/x.mp4', headers: new Headers({ 'content-type': 'video/mp4' }) }, 'https://example.test/x.mp4'),
    /HTTP\(S\)/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 206, url: 'https://cdn.test/v.mp4', headers: new Headers({ 'content-type': 'video/mp4', 'content-range': 'bytes 0-9/100' }) }, 'https://example.test/v.mp4'),
    /206|partial/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'https://cdn.test/v.mp4', headers: new Headers({ 'content-type': 'video/mp4', 'content-range': 'bytes 0-9/100' }) }, 'https://example.test/v.mp4'),
    /Content-Range|partial/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'https://cdn.test/login', headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }) }, 'https://example.test/login'),
    /Non-media/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'https://cdn.test/list.m3u8', headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }) }, 'https://example.test/list.m3u8'),
    /manifest/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'https://cdn.test/page.html', headers: new Headers({ 'content-type': 'application/octet-stream' }) }, 'https://example.test/page.html'),
    /media/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'https://cdn.test/v.mp4', headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '0' }) }, 'https://example.test/v.mp4'),
    /empty|0/i
  );
  assert.throws(
    () => validateDirectMediaResponse({ status: 200, url: 'https://cdn.test/noext', headers: new Headers({}) }, 'https://example.test/noext'),
    /missing a media Content-Type/i
  );
});

// --- Isolated offscreen export processing & direct streaming tests ---

function makeStreamResponse(chunks, { url = 'https://example.test/media.mp4', status = 200, headers = {}, onCancel } = {}) {
  const hdrs = new Headers(headers);
  let idx = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[idx++];
      const resolved = typeof next === 'function' ? await next() : next;
      if (resolved === null) {
        controller.close();
        return;
      }
      controller.enqueue(resolved instanceof Uint8Array ? resolved : new Uint8Array(resolved));
    },
    cancel(reason) {
      if (onCancel) onCancel(reason);
    }
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: hdrs,
    body
  };
}

test('offscreen.js HLS audio-only with separate selected audio sends only audio chunks and unchanged exportOptions', async () => {
  const videoM3u8 = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4,',
    'v0.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const audioM3u8 = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4,',
    'a0.aac',
    '#EXTINF:4,',
    'a1.aac',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const requestedUrls = [];
  const exportOptions = {
    audioFormat: 'm4a',
    trim: { start: 3, end: 10, mode: 'precise' }
  };

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('video.m3u8')) return makeOkResponse(videoM3u8, { url });
      if (url.endsWith('audio-es.m3u8')) return makeOkResponse(audioM3u8, { url });
      if (url.endsWith('a0.aac')) return makeOkResponse(bytesOf('A0'));
      if (url.endsWith('a1.aac')) return makeOkResponse(bytesOf('A1'));
      return makeStatusResponse(404);
    }
  });

  try {
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId: 'hls_audio_only',
      url: 'https://example.test/video.m3u8',
      audioUrl: 'https://example.test/audio-es.m3u8',
      baseFilename: 'Shows/episode.mp4',
      subfolder: 'Audio',
      useNativeCompanion: true,
      outputFormat: 'mkv',
      exportOptions
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'hls_audio_only'));
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'hls_audio_only' }).active === false);

    assert.equal(requestedUrls.some((u) => u.endsWith('v0.ts')), false, 'video segments must not be fetched for audio-only separate audio');

    const startMsg = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'hls_audio_only');
    assert.ok(startMsg);
    assert.equal(startMsg.filename, 'episode.m4a');
    assert.equal(startMsg.subfolder, 'Audio');
    assert.equal(startMsg.outputFormat, 'mkv');
    assert.equal(startMsg.exportOptions, exportOptions);
    assert.equal(startMsg.hasAudio, true);
    assert.equal(startMsg.audioContainer, 'aac');

    const chunks = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'hls_audio_only');
    assert.deepEqual(
      chunks.map((c) => ({ track: c.track, seq: c.seq, text: Buffer.from(c.dataBase64, 'base64').toString('utf8') })),
      [
        { track: 'audio', seq: 0, text: 'A0' },
        { track: 'audio', seq: 1, text: 'A1' }
      ]
    );
  } finally {
    env.dispose();
  }
});

test('offscreen.js HLS muxed audio-only sends normal muxed input with .mp3 extension and unchanged exportOptions', async () => {
  const muxedM3u8 = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4,',
    'm0.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const exportOptions = { audioFormat: 'mp3', trim: null };

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      if (url.endsWith('.m3u8')) return makeOkResponse(muxedM3u8, { url });
      if (url.endsWith('m0.ts')) return makeOkResponse(bytesOf('MUX0'));
      return makeStatusResponse(404);
    }
  });

  try {
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId: 'hls_muxed_mp3',
      url: 'https://example.test/muxed.m3u8',
      baseFilename: 'clip.mp4',
      subfolder: '',
      useNativeCompanion: true,
      outputFormat: 'mp4',
      exportOptions
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'hls_muxed_mp3'));
    const startMsg = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'hls_muxed_mp3');
    assert.equal(startMsg.filename, 'clip.mp3');
    assert.equal(startMsg.outputFormat, 'mp4');
    assert.equal(startMsg.exportOptions, exportOptions);
    assert.equal(startMsg.hasAudio, false);

    const chunks = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'hls_muxed_mp3');
    assert.deepEqual(
      chunks.map((c) => ({ track: c.track, seq: c.seq, text: Buffer.from(c.dataBase64, 'base64').toString('utf8') })),
      [{ track: 'video', seq: 0, text: 'MUX0' }]
    );
  } finally {
    env.dispose();
  }
});

test('offscreen.js DASH audio-only sends only selected audio track and trim-only sends full tracks without Range', async () => {
  const mpd = `<?xml version="1.0"?>
  <MPD type="static" mediaPresentationDuration="PT4S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="vinit.mp4"/>
            <SegmentURL media="v0.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="en">
        <Representation id="a_en" bandwidth="128000">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="ainit_en.mp4"/>
            <SegmentURL media="a_en_0.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="ja">
        <Representation id="a_ja" bandwidth="128000">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="ainit_ja.mp4"/>
            <SegmentURL media="a_ja_0.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const seenRequests = [];
  const audioOpts = { audioFormat: 'mp3', trim: { start: 1, end: 3, mode: 'fast' } };
  const trimOpts = { audioFormat: null, trim: { start: 0.5, end: 3.5, mode: 'precise' } };

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, range: init?.headers?.Range || null });
      if (url.endsWith('.mpd')) return makeOkResponse(mpd, { url });
      return makeOkResponse(bytesOf(url.split('/').pop()));
    }
  });

  try {
    // 1. Audio-only with selected Japanese audio track
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_audio_ja',
      url: 'https://example.test/a.mpd',
      videoTrackId: 'v1',
      audioTrackId: 'a_ja',
      baseFilename: 'track.mp4',
      subfolder: 'Music',
      useNativeCompanion: true,
      outputFormat: 'mkv',
      exportOptions: audioOpts
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'dash_audio_ja'));

    const startA = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dash_audio_ja');
    assert.equal(startA.filename, 'track.mp3');
    assert.equal(startA.subfolder, 'Music');
    assert.equal(startA.outputFormat, 'mkv');
    assert.equal(startA.exportOptions, audioOpts);
    assert.equal(startA.hasAudio, true);
    assert.equal(seenRequests.some((r) => /vinit\.mp4|v0\.m4s|a_en/.test(r.url)), false);

    const chunksA = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'dash_audio_ja');
    assert.deepEqual(
      chunksA.map((c) => ({ track: c.track, seq: c.seq, text: Buffer.from(c.dataBase64, 'base64').toString('utf8') })),
      [
        { track: 'audio', seq: 0, text: 'ainit_ja.mp4' },
        { track: 'audio', seq: 1, text: 'a_ja_0.m4s' }
      ]
    );

    // 2. Trim-only sends both video and audio tracks with no Range header
    seenRequests.length = 0;
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_trim',
      url: 'https://example.test/t.mpd',
      videoTrackId: 'v1',
      audioTrackId: 'a_en',
      baseFilename: 'trimmed.mp4',
      subfolder: '',
      useNativeCompanion: true,
      outputFormat: 'mkv',
      exportOptions: trimOpts
    }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'dash_trim'));
    const startT = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dash_trim');
    assert.equal(startT.filename, 'trimmed.mkv');
    assert.equal(startT.outputFormat, 'mkv');
    assert.equal(startT.exportOptions, trimOpts);
    assert.equal(seenRequests.every((r) => r.range === null), true, 'trimming must fetch full segments, not byte ranges');
    const tracksT = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'dash_trim').map((c) => c.track);
    assert.deepEqual(tracksT, ['video', 'video', 'audio', 'audio']);
  } finally {
    env.dispose();
  }
});

test('offscreen.js rejects requested export processing and OFFSCREEN_DOWNLOAD_DIRECT without companion', async () => {
  const env = await loadIsolatedOffscreen({
    fetchImpl: async () => {
      throw new Error('fetch must not be called without companion');
    }
  });

  try {
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId: 'hls_nocomp_proc',
      url: 'https://example.test/p.m3u8',
      baseFilename: 'x.mp4',
      useNativeCompanion: false,
      outputFormat: 'mp4',
      exportOptions: { audioFormat: 'mp3', trim: null }
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'hls_nocomp_proc'));

    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId: 'dash_nocomp_proc',
      url: 'https://example.test/p.mpd',
      baseFilename: 'x.mp4',
      useNativeCompanion: false,
      outputFormat: 'mp4',
      exportOptions: { audioFormat: null, trim: { start: 1, end: 5, mode: 'fast' } }
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dash_nocomp_proc'));

    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'direct_nocomp',
      url: 'https://example.test/v.mp4',
      baseFilename: 'x.mp4',
      useNativeCompanion: false,
      outputFormat: 'mp4',
      exportOptions: { audioFormat: null, trim: { start: 1, end: 5, mode: 'fast' } }
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'direct_nocomp'));
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_START_JOB'), false);
  } finally {
    env.dispose();
  }
});

test('offscreen.js OFFSCREEN_DOWNLOAD_DIRECT streams ordered chunks with credentials omit, pause/resume, progress, and finalize gate', async () => {
  const MAX_CHUNK = 384 * 1024;
  // Build deterministic > 384 KB payload split across two reads: 500 KB + 100 KB
  const totalBytes = 600 * 1024;
  const fullData = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i++) {
    fullData[i] = i & 0xff;
  }
  const part1 = fullData.subarray(0, 500 * 1024);
  const part2 = fullData.subarray(500 * 1024);
  const part2Gate = createDeferred();
  let capturedInit = null;
  let finishPausedBlocked = false;
  let chunkCount = 0;

  const exportOptions = {
    audioFormat: 'mp3',
    trim: { start: 2, end: 12, mode: 'precise' }
  };

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url, init) => {
      capturedInit = init;
      return makeStreamResponse(
        [
          part1,
          async () => {
            await part2Gate.promise;
            return part2;
          }
        ],
        {
          url,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(totalBytes)
          }
        }
      );
    },
    onRuntimeMessage: async (msg) => {
      if (msg.type === 'COMPANION_CHUNK' && msg.jobId === 'direct_ok') {
        chunkCount++;
        // Pause right after the first 384 KB slice of part1 is acked
        if (chunkCount === 1) {
          assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: 'direct_ok' }), { ok: true });
        }
      }
      if (msg.type === 'COMPANION_FINISH_JOB' && msg.jobId === 'direct_ok') {
        finishPausedBlocked = env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: 'direct_ok' }).ok === false;
      }
      return { ok: true };
    }
  });

  try {
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'direct_ok',
      url: 'https://example.test/video.mp4',
      baseFilename: 'Clips/source.mp4',
      subfolder: 'Exports',
      useNativeCompanion: true,
      outputFormat: 'mkv',
      exportOptions
    }), { ok: true });

    // Duplicate active jobId rejected
    assert.equal(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'direct_ok',
      url: 'https://example.test/video.mp4',
      baseFilename: 'dup.mp4',
      useNativeCompanion: true
    }).ok, false);

    await waitFor(() => chunkCount === 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(chunkCount, 1, 'streaming must pause between 384 KB slices');
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'direct_ok' }), { ok: true, active: true, paused: true });

    // Release part2 while still paused: must not advance until resumed
    part2Gate.resolve();
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_RESUME', jobId: 'direct_ok' }), { ok: true });

    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'direct_ok'));
    await waitFor(() => env.dispatch({ type: 'OFFSCREEN_QUERY', jobId: 'direct_ok' }).active === false);

    assert.equal(capturedInit.credentials, 'omit');
    assert.equal(capturedInit.headers?.Range, undefined);
    assert.equal(finishPausedBlocked, true);
    assert.equal(env.sentMessages.some((m) => m.type === 'HLS_READY'), false);

    const startMsg = env.sentMessages.find((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'direct_ok');
    assert.ok(startMsg);
    assert.equal(startMsg.videoContainer, 'direct');
    assert.equal(startMsg.hasAudio, false);
    assert.equal(startMsg.filename, 'source.mp3');
    assert.equal(startMsg.subfolder, 'Exports');
    assert.equal(startMsg.outputFormat, 'mkv');
    assert.equal(startMsg.exportOptions, exportOptions);

    const chunks = env.sentMessages.filter((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'direct_ok');
    assert.deepEqual(chunks.map((c) => c.seq), [0, 1, 2]);
    const decoded = chunks.map((c) => Buffer.from(c.dataBase64, 'base64'));
    for (const buf of decoded) {
      assert.ok(buf.length <= MAX_CHUNK);
      assert.ok(buf.length > 0);
    }
    const reassembled = Buffer.concat(decoded);
    assert.equal(reassembled.length, totalBytes);
    assert.equal(reassembled.equals(Buffer.from(fullData)), true);

    const dlProgress = env.sentMessages.filter((m) => m.type === 'HLS_PROGRESS' && m.jobId === 'direct_ok' && m.status === 'downloading');
    assert.ok(dlProgress.length >= 2);
    for (const p of dlProgress) {
      assert.equal(p.totalBytes, totalBytes);
      assert.equal(typeof p.bytesDownloaded, 'number');
      assert.equal(typeof p.progress, 'number');
    }
    assert.equal(dlProgress[dlProgress.length - 1].bytesDownloaded, totalBytes);
  } finally {
    part2Gate.resolve();
    env.dispose();
  }
});

test('offscreen.js OFFSCREEN_DOWNLOAD_DIRECT rejects bad URL, 206, HTML, truncated, oversized, empty, and cancels cleanly', async () => {
  let cancelledStream = false;
  let cancelReadGate = createDeferred();
  let mode = 'html';

  const env = await loadIsolatedOffscreen({
    fetchImpl: async (url) => {
      if (mode === 'html') {
        return makeStreamResponse([bytesOf('<html></html>')], {
          url,
          headers: { 'content-type': 'text/html' },
          onCancel: () => { cancelledStream = true; }
        });
      }
      if (mode === 'partial') {
        return makeStreamResponse([bytesOf('PART')], {
          url,
          status: 206,
          headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/100' },
          onCancel: () => { cancelledStream = true; }
        });
      }
      if (mode === 'truncated') {
        return makeStreamResponse([bytesOf('1234')], {
          url,
          headers: { 'content-type': 'video/mp4', 'content-length': '10' }
        });
      }
      if (mode === 'oversized') {
        return makeStreamResponse([bytesOf('123456')], {
          url,
          headers: { 'content-type': 'video/mp4', 'content-length': '4' }
        });
      }
      if (mode === 'empty') {
        return makeStreamResponse([], {
          url,
          headers: { 'content-type': 'video/mp4' }
        });
      }
      if (mode === 'unknown_len') {
        return makeStreamResponse([bytesOf('OK')], {
          url,
          headers: { 'content-type': 'audio/mpeg' }
        });
      }
      if (mode === 'cancel') {
        return makeStreamResponse(
          [
            bytesOf('AB'),
            async () => {
              await cancelReadGate.promise;
              return bytesOf('CD');
            }
          ],
          {
            url,
            headers: { 'content-type': 'video/mp4', 'content-length': '4' },
            onCancel: () => { cancelledStream = true; }
          }
        );
      }
      return makeStatusResponse(404);
    }
  });

  try {
    // Bad URL rejected before fetch
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'dir_badurl',
      url: 'file:///C:/secret.mp4',
      baseFilename: 's.mp4',
      useNativeCompanion: true
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dir_badurl'));
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dir_badurl'), false);

    // Non-media HTML rejected and stream cancelled before starting companion job
    mode = 'html';
    cancelledStream = false;
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'dir_html',
      url: 'https://example.test/page.mp4',
      baseFilename: 'p.mp4',
      useNativeCompanion: true
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dir_html'));
    assert.equal(cancelledStream, true);
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dir_html'), false);

    // HTTP 206 partial content rejected before starting companion job
    mode = 'partial';
    cancelledStream = false;
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'dir_206',
      url: 'https://example.test/part.mp4',
      baseFilename: 'p.mp4',
      useNativeCompanion: true
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === 'dir_206'));
    assert.equal(cancelledStream, true);
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_START_JOB' && m.jobId === 'dir_206'), false);

    // Truncated, oversized, empty bodies emit HLS_ERROR and never call COMPANION_FINISH_JOB
    for (const [jobId, mName, pattern] of [
      ['dir_trunc', 'truncated', /Incomplete media response/i],
      ['dir_over', 'oversized', /more than/i],
      ['dir_empty', 'empty', /0 bytes/i]
    ]) {
      mode = mName;
      assert.deepEqual(env.dispatch({
        type: 'OFFSCREEN_DOWNLOAD_DIRECT',
        jobId,
        url: `https://example.test/${mName}.mp4`,
        baseFilename: `${mName}.mp4`,
        useNativeCompanion: true
      }), { ok: true });
      await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_ERROR' && m.jobId === jobId));
      assert.match(env.sentMessages.find((m) => m.type === 'HLS_ERROR' && m.jobId === jobId).error, pattern);
      assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === jobId), false);
    }

    // Unknown Content-Length completes cleanly with totalBytes: null during downloading
    mode = 'unknown_len';
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'dir_unknown_len',
      url: 'https://example.test/audio.mp3',
      baseFilename: 'audio.mp3',
      useNativeCompanion: true,
      outputFormat: 'mp4',
      exportOptions: { audioFormat: 'm4a', trim: null }
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'dir_unknown_len'));
    const unkDl = env.sentMessages.filter((m) => m.type === 'HLS_PROGRESS' && m.jobId === 'dir_unknown_len' && m.status === 'downloading');
    assert.ok(unkDl.some((p) => p.totalBytes === null && p.bytesDownloaded === 2));

    // Cancel while paused cancels reader and emits HLS_CANCELLED
    mode = 'cancel';
    cancelledStream = false;
    cancelReadGate = createDeferred();
    assert.deepEqual(env.dispatch({
      type: 'OFFSCREEN_DOWNLOAD_DIRECT',
      jobId: 'dir_cancel',
      url: 'https://example.test/cancel.mp4',
      baseFilename: 'cancel.mp4',
      useNativeCompanion: true
    }), { ok: true });
    await waitFor(() => env.sentMessages.some((m) => m.type === 'COMPANION_CHUNK' && m.jobId === 'dir_cancel'));
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_PAUSE', jobId: 'dir_cancel' }), { ok: true });
    assert.deepEqual(env.dispatch({ type: 'OFFSCREEN_CANCEL_HLS', jobId: 'dir_cancel' }), { ok: true });
    cancelReadGate.resolve();
    await waitFor(() => env.sentMessages.some((m) => m.type === 'HLS_CANCELLED' && m.jobId === 'dir_cancel'));
    await waitFor(() => cancelledStream === true);
    assert.equal(env.sentMessages.some((m) => m.type === 'COMPANION_FINISH_JOB' && m.jobId === 'dir_cancel'), false);
  } finally {
    cancelReadGate.resolve();
    env.dispose();
  }
});

test('validateExportOptions accepts open-ended trim and preserves autoSkipIntro only when truthy', () => {
  assert.deepEqual(
    validateExportOptions({ audioFormat: null, trim: { start: 12, end: null, mode: 'fast' } }),
    { audioFormat: null, trim: { start: 12, end: null, mode: 'fast' }, hasProcessing: true }
  );
  const withDefaultMode = validateExportOptions({ trim: { start: 5, autoSkipIntro: false } });
  assert.deepEqual(withDefaultMode, { audioFormat: null, trim: { start: 5, end: null, mode: 'fast' }, hasProcessing: true });
  assert.equal('autoSkipIntro' in withDefaultMode.trim, false);
  assert.deepEqual(
    validateExportOptions({ audioFormat: 'mp3', trim: { start: 8, end: null, mode: 'precise', autoSkipIntro: true } }),
    { audioFormat: 'mp3', trim: { start: 8, end: null, mode: 'precise', autoSkipIntro: true }, hasProcessing: true }
  );
  assert.throws(() => validateExportOptions({ trim: { start: 0, end: null, mode: 'fast' } }), /start time/i);
  assert.throws(() => validateExportOptions({ trim: { start: 604801, end: null, mode: 'fast' } }), /start time/i);
  assert.throws(() => validateExportOptions({ trim: { start: 0, end: 604801, mode: 'fast' } }), /end time/i);
});

test('validateExportOptions accepts smart trim mode and optional encodeQuality without changing balanced shape', () => {
  assert.deepEqual(
    validateExportOptions({ audioFormat: null, trim: { start: 3, end: 15, mode: 'smart' } }),
    { audioFormat: null, trim: { start: 3, end: 15, mode: 'smart' }, hasProcessing: true }
  );
  const balanced = validateExportOptions({ audioFormat: null, trim: { start: 3, end: null, mode: 'smart' }, encodeQuality: 'balanced' });
  assert.deepEqual(balanced, { audioFormat: null, trim: { start: 3, end: null, mode: 'smart' }, hasProcessing: true });
  assert.equal('encodeQuality' in balanced, false);

  const high = validateExportOptions({ audioFormat: null, trim: { start: 3, end: 15, mode: 'smart' }, encodeQuality: 'high' });
  assert.deepEqual(high, { audioFormat: null, trim: { start: 3, end: 15, mode: 'smart' }, encodeQuality: 'high', hasProcessing: true });

  assert.throws(() => validateExportOptions({ audioFormat: 'mp3', encodeQuality: 'lossless' }), /encode quality/i);
});

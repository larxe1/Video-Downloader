/**
 * Safe subtitle fetcher and normalizer supporting standalone WebVTT/SRT,
 * unencrypted VOD HLS WebVTT playlists, and plain multi-segment DASH WebVTT/SRT.
 * Zero DOM or third-party dependencies so it runs in MV3 Service Workers and Node tests.
 */

import { parseM3u8 } from './media-utils.js';

export const SUBTITLE_LIMITS = Object.freeze({
  maxUrlLength: 4096,
  maxPlaylistBytes: 1 * 1024 * 1024,
  maxSegmentBytes: 512 * 1024,
  maxTotalBytes: 5 * 1024 * 1024,
  maxSegments: 500,
  maxCues: 20000,
  fetchTimeoutMs: 15000,
  segmentConcurrency: 4
});

const ALLOWED_TEXT_MIMES = new Set([
  '',
  'text/vtt',
  'text/srt',
  'text/x-srt',
  'text/plain',
  'application/x-subrip'
]);

const PLAYLIST_MIMES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl'
]);

const OCTET_STREAM_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream'
]);

const DISALLOWED_EXTENSIONS = new Set([
  'mp4', 'm4s', 'm4v', 'm4a', 'cmfv', 'cmfa',
  'ts', 'mts', 'm2ts', 'aac', 'mp3', 'opus', 'ogg', 'ogv', 'webm', 'mkv', 'mov', 'avi', 'flv', 'wav', 'flac',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'ico',
  'pdf', 'zip', 'gz', 'tar', 'rar', '7z',
  'woff', 'woff2', 'ttf', 'otf',
  'key', 'exe', 'bin', 'wasm',
  'html', 'htm', 'js', 'mjs', 'css', 'json',
  'xml', 'ttml', 'dfxp', 'ismt', 'mpd'
]);

const VTT_HEADER_RE = /^WEBVTT(?:[ \t\n]|$)/;
const VTT_SINGLE_TIMESTAMP_RE = /^(\d{2,}:)?(\d{2}):(\d{2})\.(\d{3})$/;
const MAX_MPEGTS_TICKS = 0x1FFFFFFFF; // 33-bit MPEG-TS 90 kHz clock maximum
const MAX_SRT_TIMESTAMP_MS = ((99 * 3600) + (59 * 60) + 59) * 1000 + 999;
const VTT_TIMING_RE =
  /^(\d{2,}:)?(\d{2}):(\d{2})\.(\d{3})[ \t]+-->[ \t]+(\d{2,}:)?(\d{2}):(\d{2})\.(\d{3})(?:[ \t]+.*)?$/;
const SRT_TIMING_RE =
  /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})[ \t]+-->[ \t]+(\d{2}):(\d{2}):(\d{2})[,.](\d{3})(?:[ \t]+.*)?$/;

const BASIC_ENTITY_MAP = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['nbsp', ' '],
  ['quot', '"'],
  ['apos', "'"],
  ['lrm', '\u200E'],
  ['rlm', '\u200F']
]);

/**
 * Create an Error representing an aborted subtitle operation.
 * @param {AbortSignal|undefined} signal
 * @returns {Error}
 */
function createAbortError(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const err = new Error('Subtitle download aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Throw if the provided AbortSignal is already aborted.
 * @param {AbortSignal|undefined} signal
 */
function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw createAbortError(signal);
  }
}

/**
 * Extract the lowercased pathname extension from a URL without the leading dot.
 * @param {string} urlStr
 * @returns {string}
 */
function getUrlExt(urlStr) {
  try {
    const pathname = new URL(urlStr).pathname;
    const base = pathname.slice(pathname.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Validate a subtitle or subtitle-playlist URL and reject unsafe schemes or non-text extensions.
 * @param {string} rawUrl
 * @param {{ allowPlaylistExt?: boolean }} [options]
 * @returns {{ url: string, ext: string }}
 */
function assertSafeSubtitleUrl(rawUrl, { allowPlaylistExt = false } = {}) {
  if (typeof rawUrl !== 'string') {
    throw new Error('Invalid subtitle URL');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) {
    throw new Error('Invalid subtitle URL');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid subtitle URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported subtitle URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentialed subtitle URLs are not allowed');
  }
  if (/[\u0000-\u001f]/.test(parsed.href) || parsed.href.length > SUBTITLE_LIMITS.maxUrlLength) {
    throw new Error('Subtitle URL exceeds safety limits');
  }
  const ext = getUrlExt(parsed.href);
  if (DISALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported non-subtitle file type: .${ext}`);
  }
  if (!allowPlaylistExt && ext === 'm3u8') {
    throw new Error('Nested subtitle playlist is not supported');
  }
  return { url: parsed.href, ext };
}

/**
 * Validate response Content-Type to avoid downloading binary or non-subtitle documents.
 * @param {string|null|undefined} rawContentType
 * @param {string} urlExt
 * @param {{ allowPlaylist?: boolean }} [options]
 * @returns {string} normalized MIME type
 */
function assertSafeContentType(rawContentType, urlExt, { allowPlaylist = false } = {}) {
  const mime = String(rawContentType || '').split(';')[0].trim().toLowerCase();
  if (ALLOWED_TEXT_MIMES.has(mime)) {
    return mime;
  }
  if (allowPlaylist && PLAYLIST_MIMES.has(mime)) {
    return mime;
  }
  if (
    OCTET_STREAM_MIMES.has(mime) &&
    (urlExt === 'vtt' || urlExt === 'srt' || (allowPlaylist && urlExt === 'm3u8'))
  ) {
    return mime;
  }
  throw new Error(`Unsupported subtitle content type: ${mime}`);
}

/**
 * Combine an optional caller AbortSignal with a per-request timeout.
 * @param {AbortSignal|undefined} signal
 * @param {number} timeoutMs
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function withFetchTimeout(signal, timeoutMs) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const onAbort = () => controller.abort(createAbortError(signal));
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    const err = new Error('Subtitle request timed out');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  };
}

/**
 * Check a raw byte buffer for NUL bytes to reject binary payloads masquerading as text.
 * @param {Uint8Array} bytes
 */
function assertNoNullBytes(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      throw new Error('Subtitle response appears to be binary');
    }
  }
}

/**
 * Read a Fetch Response body as UTF-8 text while strictly enforcing byte limits.
 * @param {Response} res
 * @param {number} maxBytes
 * @param {{ usedBytes: number }} budget
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<string>}
 */
async function readBoundedText(res, maxBytes, budget, signal) {
  const remainingTotal = SUBTITLE_LIMITS.maxTotalBytes - budget.usedBytes;
  const effectiveMax = Math.min(maxBytes, remainingTotal);
  if (effectiveMax <= 0) {
    if (res.body && typeof res.body.cancel === 'function') {
      res.body.cancel().catch(() => {});
    }
    throw new Error('Subtitle exceeds maximum allowed total size');
  }

  const contentLengthRaw = res.headers && typeof res.headers.get === 'function'
    ? res.headers.get('content-length')
    : null;
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > effectiveMax) {
      if (res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
      }
      throw new Error('Subtitle exceeds maximum allowed size');
    }
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > effectiveMax) {
          await reader.cancel().catch(() => {});
          throw new Error('Subtitle exceeds maximum allowed size');
        }
        assertNoNullBytes(chunk);
        chunks.push(chunk);
      }
    } finally {
      if (typeof reader.releaseLock === 'function') {
        try {
          reader.releaseLock();
        } catch {
          // Ignore release errors on cancelled reader
        }
      }
    }

    budget.usedBytes += total;
    let text = '';
    for (let i = 0; i < chunks.length; i++) {
      text += decoder.decode(chunks[i], { stream: i < chunks.length - 1 });
    }
    text += decoder.decode();
    return text;
  }

  if (typeof res.arrayBuffer === 'function') {
    throwIfAborted(signal);
    const buffer = await res.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > effectiveMax) {
      throw new Error('Subtitle exceeds maximum allowed size');
    }
    assertNoNullBytes(bytes);
    budget.usedBytes += bytes.byteLength;
    return decoder.decode(bytes);
  }

  if (typeof res.text === 'function') {
    throwIfAborted(signal);
    const text = await res.text();
    const byteLength = new TextEncoder().encode(text).byteLength;
    if (byteLength > effectiveMax) {
      throw new Error('Subtitle exceeds maximum allowed size');
    }
    if (text.includes('\u0000')) {
      throw new Error('Subtitle response appears to be binary');
    }
    budget.usedBytes += byteLength;
    return text;
  }

  throw new Error('Unable to read subtitle response body');
}

/**
 * Fetch a subtitle or subtitle playlist URL with URL, Content-Type, timeout, and size guards.
 * @param {string} rawUrl
 * @param {{ maxBytes: number, allowPlaylist: boolean, budget: { usedBytes: number }, signal?: AbortSignal }} options
 * @returns {Promise<{ text: string, url: string, ext: string, contentType: string }>}
 */
async function fetchTextResource(rawUrl, { maxBytes, allowPlaylist, budget, signal }) {
  const checked = assertSafeSubtitleUrl(rawUrl, { allowPlaylistExt: allowPlaylist });
  const { signal: combinedSignal, cleanup } = withFetchTimeout(signal, SUBTITLE_LIMITS.fetchTimeoutMs);
  try {
    const res = await fetch(checked.url, {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: combinedSignal,
      headers: {
        Accept: allowPlaylist
          ? 'text/vtt, text/plain, application/x-subrip, application/vnd.apple.mpegurl, application/x-mpegurl;q=0.9, */*;q=0.5'
          : 'text/vtt, text/plain, application/x-subrip;q=0.9, */*;q=0.5'
      }
    });

    if (res.redirected) {
      if (res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
      }
      throw new Error('Subtitle redirects are not allowed');
    }

    if (!res.ok) {
      throw new Error(`Subtitle fetch failed with HTTP ${res.status}`);
    }

    const finalCheck = res.url
      ? assertSafeSubtitleUrl(res.url, { allowPlaylistExt: allowPlaylist })
      : checked;
    if (res.url && finalCheck.url !== checked.url) {
      throw new Error('Subtitle redirects are not allowed');
    }

    const rawMime = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('content-type')
      : '';
    const contentType = assertSafeContentType(rawMime, finalCheck.ext, { allowPlaylist });
    const text = await readBoundedText(res, maxBytes, budget, combinedSignal);

    return {
      text,
      url: finalCheck.url,
      ext: finalCheck.ext,
      contentType
    };
  } finally {
    cleanup();
  }
}

/**
 * Normalize line endings and strip an optional leading UTF-8 BOM.
 * @param {string} rawText
 * @returns {string}
 */
function normalizeText(rawText) {
  return String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

/**
 * Convert parsed timestamp components into validated milliseconds.
 * Rejects out-of-range minutes, seconds, milliseconds, or hours >= 100.
 * @param {string|undefined} hoursRaw
 * @param {string} minutesRaw
 * @param {string} secondsRaw
 * @param {string} msRaw
 * @returns {number|null}
 */
function toValidatedMs(hoursRaw, minutesRaw, secondsRaw, msRaw) {
  const hours = hoursRaw ? Number(hoursRaw.replace(':', '')) : 0;
  const minutes = Number(minutesRaw);
  const seconds = Number(secondsRaw);
  const ms = Number(msRaw);
  if (
    !Number.isInteger(hours) || hours < 0 || hours > 99 ||
    !Number.isInteger(minutes) || minutes < 0 || minutes > 59 ||
    !Number.isInteger(seconds) || seconds < 0 || seconds > 59 ||
    !Number.isInteger(ms) || ms < 0 || ms > 999
  ) {
    return null;
  }
  return ((hours * 3600) + (minutes * 60) + seconds) * 1000 + ms;
}

/**
 * Format milliseconds as an SRT timestamp (`HH:MM:SS,mmm`).
 * @param {number} totalMs
 * @returns {string}
 */
function formatSrtTimestamp(totalMs) {
  const clamped = Math.max(0, Math.round(totalMs));
  const hours = Math.floor(clamped / 3600000);
  const minutes = Math.floor((clamped % 3600000) / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const ms = clamped % 1000;
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(ms).padStart(3, '0')}`
  );
}

/**
 * Decode common named and numeric HTML entities inside subtitle cue text.
 * @param {string} text
 * @returns {string}
 */
function decodeCueEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (BASIC_ENTITY_MAP.has(lower)) return BASIC_ENTITY_MAP.get(lower);
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff && code !== 0) {
        return String.fromCodePoint(code);
      }
    } else if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff && code !== 0) {
        return String.fromCodePoint(code);
      }
    }
    return full;
  });
}

/**
 * Strip WebVTT-specific inline markup while preserving basic SRT styling tags (`b`, `i`, `u`).
 * @param {string[]} lines
 * @returns {string}
 */
function cleanCueText(lines) {
  const cleaned = lines
    .map((line) => {
      const stripped = line.replace(/<\/?([^>\s/]+)(?:[^>]*)>/g, (full, tagName) => {
        const lower = tagName.toLowerCase();
        if (lower === 'b' || lower === 'i' || lower === 'u') {
          return full.startsWith('</') ? `</${lower}>` : `<${lower}>`;
        }
        return '';
      });
      return decodeCueEntities(stripped).trim();
    })
    .filter(Boolean);
  return cleaned.join('\n');
}

/**
 * Parse a timing line with the given regex and validate `endMs > startMs`.
 * @param {string} line
 * @param {RegExp} re
 * @returns {{ startMs: number, endMs: number } | null}
 */
function parseTimingLine(line, re) {
  const match = line.match(re);
  if (!match) return null;
  const startMs = toValidatedMs(match[1], match[2], match[3], match[4]);
  const endMs = toValidatedMs(match[5], match[6], match[7], match[8]);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  return { startMs, endMs };
}

/**
 * Parse an optional RFC 8216 `X-TIMESTAMP-MAP` header from a WebVTT header block.
 * Throws if the header is malformed, duplicated, or uses unsupported attributes.
 * @param {string} headerBlock
 * @returns {{ present: boolean, offsetMs: number | null }}
 */
function parseXTimestampMap(headerBlock) {
  const lines = headerBlock.split('\n').slice(1);
  let found = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!/^X-TIMESTAMP-MAP(?:[=:]|$)/i.test(line)) continue;
    if (found) {
      throw new Error('Multiple X-TIMESTAMP-MAP headers are not supported');
    }
    const eqMatch = line.match(/^X-TIMESTAMP-MAP=(.+)$/i);
    if (!eqMatch) {
      throw new Error('Invalid X-TIMESTAMP-MAP header in HLS subtitle segment');
    }

    let mpegtsTicks = null;
    let localMs = null;
    const parts = eqMatch[1].split(',');
    for (const part of parts) {
      const trimmedPart = part.trim();
      const colonIdx = trimmedPart.indexOf(':');
      if (colonIdx === -1) {
        throw new Error('Invalid X-TIMESTAMP-MAP header in HLS subtitle segment');
      }
      const key = trimmedPart.slice(0, colonIdx).trim().toUpperCase();
      const val = trimmedPart.slice(colonIdx + 1).trim();

      if (key === 'MPEGTS') {
        if (mpegtsTicks !== null || !/^\d+$/.test(val)) {
          throw new Error('Invalid X-TIMESTAMP-MAP MPEGTS value');
        }
        const num = Number(val);
        if (!Number.isSafeInteger(num) || num < 0 || num > MAX_MPEGTS_TICKS) {
          throw new Error('Invalid X-TIMESTAMP-MAP MPEGTS value');
        }
        mpegtsTicks = num;
      } else if (key === 'LOCAL') {
        if (localMs !== null) {
          throw new Error('Invalid X-TIMESTAMP-MAP LOCAL value');
        }
        const tsMatch = val.match(VTT_SINGLE_TIMESTAMP_RE);
        if (!tsMatch) {
          throw new Error('Invalid X-TIMESTAMP-MAP LOCAL value');
        }
        const parsedMs = toValidatedMs(tsMatch[1], tsMatch[2], tsMatch[3], tsMatch[4]);
        if (parsedMs === null) {
          throw new Error('Invalid X-TIMESTAMP-MAP LOCAL value');
        }
        localMs = parsedMs;
      } else {
        throw new Error(`Unsupported X-TIMESTAMP-MAP attribute: ${key}`);
      }
    }

    if (mpegtsTicks === null || localMs === null) {
      throw new Error('Invalid X-TIMESTAMP-MAP header in HLS subtitle segment');
    }

    found = {
      present: true,
      offsetMs: (mpegtsTicks / 90) - localMs
    };
  }

  return found || { present: false, offsetMs: null };
}

/**
 * Parse cues and optional `X-TIMESTAMP-MAP` header from a WebVTT document.
 * Throws if the document lacks a valid `WEBVTT` header or has an invalid timing map.
 * @param {string} rawText
 * @param {{ parseTimestampMap?: boolean }} [options]
 * @returns {{ cues: Array<{ startMs: number, endMs: number, text: string }>, timestampMap: { present: boolean, offsetMs: number | null } }}
 */
function parseWebVttDocument(rawText, { parseTimestampMap = false } = {}) {
  const normalized = normalizeText(rawText);
  if (!VTT_HEADER_RE.test(normalized)) {
    throw new Error('Invalid WebVTT subtitle header');
  }

  const firstBlank = normalized.indexOf('\n\n');
  const headerBlock = firstBlank === -1 ? normalized : normalized.slice(0, firstBlank);
  const timestampMap = parseTimestampMap
    ? parseXTimestampMap(headerBlock)
    : { present: false, offsetMs: null };

  if (firstBlank === -1) {
    return { cues: [], timestampMap };
  }

  const body = normalized.slice(firstBlank + 2);
  const blocks = body.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const trimmedBlock = block.trim();
    if (!trimmedBlock) continue;
    if (/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(trimmedBlock)) continue;

    const lines = trimmedBlock.split('\n');
    let timingIdx = -1;
    let timing = parseTimingLine(lines[0].trim(), VTT_TIMING_RE);
    if (timing) {
      timingIdx = 0;
    } else if (lines.length > 1 && !lines[0].includes('-->')) {
      timing = parseTimingLine(lines[1].trim(), VTT_TIMING_RE);
      if (timing) timingIdx = 1;
    }
    if (!timing || timingIdx === -1) continue;

    const text = cleanCueText(lines.slice(timingIdx + 1));
    if (!text) continue;

    cues.push({
      startMs: timing.startMs,
      endMs: timing.endMs,
      text
    });
    if (cues.length > SUBTITLE_LIMITS.maxCues) {
      throw new Error('Subtitle exceeds maximum cue count');
    }
  }

  return { cues, timestampMap };
}

/**
 * Parse cues from a WebVTT document. Throws if the document lacks a valid `WEBVTT` header.
 * @param {string} rawText
 * @returns {Array<{ startMs: number, endMs: number, text: string }>}
 */
function parseWebVttCues(rawText) {
  return parseWebVttDocument(rawText).cues;
}

/**
 * Parse cues from an SRT document.
 * @param {string} rawText
 * @returns {Array<{ startMs: number, endMs: number, text: string }>}
 */
function parseSrtCues(rawText) {
  const normalized = normalizeText(rawText).trim();
  if (!normalized) return [];
  if (normalized.startsWith('#EXTM3U') || /^(?:<!doctype\s+html|<html[\s>])/i.test(normalized)) {
    throw new Error('Response is not a valid SRT subtitle file');
  }

  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;

    let timingIdx = -1;
    let timing = parseTimingLine(lines[0].trim(), SRT_TIMING_RE);
    if (timing) {
      timingIdx = 0;
    } else if (/^\d+$/.test(lines[0].trim())) {
      timing = parseTimingLine(lines[1].trim(), SRT_TIMING_RE);
      if (timing) timingIdx = 1;
    }
    if (!timing || timingIdx === -1) continue;

    const text = cleanCueText(lines.slice(timingIdx + 1));
    if (!text) continue;

    cues.push({
      startMs: timing.startMs,
      endMs: timing.endMs,
      text
    });
    if (cues.length > SUBTITLE_LIMITS.maxCues) {
      throw new Error('Subtitle exceeds maximum cue count');
    }
  }

  return cues;
}

/**
 * Deduplicate, stably sort, and serialize subtitle cues as normalized SRT text.
 * @param {Array<{ startMs: number, endMs: number, text: string }>} cues
 * @returns {string}
 */
function cuesToSrt(cues) {
  const seen = new Set();
  const unique = [];

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const key = `${cue.startMs}\0${cue.endMs}\0${cue.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...cue, origIdx: i });
  }

  if (unique.length === 0) {
    throw new Error('No valid subtitle cues found');
  }
  if (unique.length > SUBTITLE_LIMITS.maxCues) {
    throw new Error('Subtitle exceeds maximum cue count');
  }

  unique.sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs) || (a.origIdx - b.origIdx));

  const out = unique.map((cue, idx) => (
    `${idx + 1}\n` +
    `${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n` +
    `${cue.text}`
  ));

  return `${out.join('\n\n')}\n`;
}

/**
 * Execute an async mapper over items with bounded concurrency, aborting peers on first error.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {AbortSignal|undefined} signal
 * @param {(item: T, index: number, workerSignal: AbortSignal) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, concurrency, signal, fn) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const onAbort = () => controller.abort(createAbortError(signal));
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError = null;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  async function worker() {
    while (nextIndex < items.length) {
      if (firstError) return;
      throwIfAborted(controller.signal);
      const current = nextIndex++;
      try {
        results[current] = await fn(items[current], current, controller.signal);
      } catch (err) {
        if (!firstError) {
          firstError = err;
          controller.abort(err);
        }
        throw err;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Fetch and merge all segments of an unencrypted VOD HLS WebVTT subtitle playlist.
 * @param {string} playlistText
 * @param {string} playlistUrl
 * @param {AbortSignal|undefined} signal
 * @param {{ usedBytes: number }} budget
 * @returns {Promise<string>}
 */
async function loadHlsSubtitlePlaylist(playlistText, playlistUrl, signal, budget) {
  const parsed = parseM3u8(playlistText, playlistUrl);
  if (parsed.type === 'master') {
    throw new Error('Nested HLS master playlist is not supported for subtitles');
  }
  if (parsed.drmProtected) {
    throw new Error('DRM-protected subtitle playlists are not supported');
  }
  if (parsed.isLive) {
    throw new Error('Live subtitle playlists are not supported');
  }
  if (parsed.initSegmentUri) {
    throw new Error('Binary fMP4 subtitle playlists are not supported');
  }
  if (parsed.segments.length === 0) {
    throw new Error('Subtitle playlist contains no segments');
  }
  if (parsed.segments.length > SUBTITLE_LIMITS.maxSegments) {
    throw new Error(`Subtitle playlist exceeds maximum segment count (${SUBTITLE_LIMITS.maxSegments})`);
  }

  const segmentUrls = parsed.segments.map((seg) => {
    if (seg.drmProtected || seg.key) {
      throw new Error('Encrypted subtitle segments are not supported');
    }
    if (seg.byteRange) {
      throw new Error('Byte-range subtitle segments are not supported');
    }
    return assertSafeSubtitleUrl(seg.uri, { allowPlaylistExt: false }).url;
  });

  const segmentDocs = await mapWithConcurrency(
    segmentUrls,
    SUBTITLE_LIMITS.segmentConcurrency,
    signal,
    async (segUrl, _idx, workerSignal) => {
      const segRes = await fetchTextResource(segUrl, {
        maxBytes: SUBTITLE_LIMITS.maxSegmentBytes,
        allowPlaylist: false,
        budget,
        signal: workerSignal
      });
      return parseWebVttDocument(segRes.text, { parseTimestampMap: true });
    }
  );

  const cueBearingMapped = [];
  let hasUnmappedCues = false;
  for (const doc of segmentDocs) {
    if (doc.cues.length === 0) continue;
    if (doc.timestampMap.present) {
      cueBearingMapped.push(doc);
    } else {
      hasUnmappedCues = true;
    }
  }

  if (cueBearingMapped.length > 0 && hasUnmappedCues) {
    throw new Error('Inconsistent X-TIMESTAMP-MAP across HLS subtitle segments');
  }

  const allCues = [];
  if (cueBearingMapped.length > 0) {
    const originOffsetMs = cueBearingMapped[0].timestampMap.offsetMs;
    const hasDifferingOffsets = cueBearingMapped.some(
      (doc) => Math.abs(doc.timestampMap.offsetMs - originOffsetMs) > 0.5
    );
    if (hasDifferingOffsets && parsed.hasDiscontinuities) {
      throw new Error('Differing X-TIMESTAMP-MAP across HLS discontinuities is not supported');
    }

    for (const doc of cueBearingMapped) {
      const shiftMs = doc.timestampMap.offsetMs - originOffsetMs;
      for (const cue of doc.cues) {
        const startMs = Math.round(cue.startMs + shiftMs);
        const endMs = Math.round(cue.endMs + shiftMs);
        if (startMs < 0 || endMs <= startMs || endMs > MAX_SRT_TIMESTAMP_MS) {
          throw new Error('Subtitle timestamp out of range after X-TIMESTAMP-MAP alignment');
        }
        allCues.push({
          startMs,
          endMs,
          text: cue.text
        });
        if (allCues.length > SUBTITLE_LIMITS.maxCues * 2) {
          throw new Error('Subtitle exceeds maximum cue count');
        }
      }
    }
  } else {
    for (const doc of segmentDocs) {
      for (const cue of doc.cues) {
        allCues.push(cue);
        if (allCues.length > SUBTITLE_LIMITS.maxCues * 2) {
          throw new Error('Subtitle exceeds maximum cue count');
        }
      }
    }
  }

  return cuesToSrt(allCues);
}

/**
 * Fetch and merge a multi-segment plain WebVTT/SRT track (e.g. DASH plain VTT SegmentTemplate).
 * @param {object} track
 * @param {AbortSignal|undefined} signal
 * @param {{ usedBytes: number }} budget
 * @returns {Promise<string>}
 */
async function loadMultiSegmentSubtitle(track, signal, budget) {
  const segments = track.segments;
  if (segments.length > SUBTITLE_LIMITS.maxSegments) {
    throw new Error(`Subtitle exceeds maximum segment count (${SUBTITLE_LIMITS.maxSegments})`);
  }

  const validated = segments.map((seg) => {
    if (!seg || typeof seg !== 'object') {
      throw new Error('Invalid subtitle segment descriptor');
    }
    if (seg.drmProtected || seg.key) {
      throw new Error('Encrypted subtitle segments are not supported');
    }
    if (seg.byteRange) {
      throw new Error('Byte-range subtitle segments are not supported');
    }
    return assertSafeSubtitleUrl(seg.uri, { allowPlaylistExt: false });
  });

  const segmentCueLists = await mapWithConcurrency(
    validated,
    SUBTITLE_LIMITS.segmentConcurrency,
    signal,
    async (seg, _idx, workerSignal) => {
      const segRes = await fetchTextResource(seg.url, {
        maxBytes: SUBTITLE_LIMITS.maxSegmentBytes,
        allowPlaylist: false,
        budget,
        signal: workerSignal
      });
      const normalized = normalizeText(segRes.text);
      if (VTT_HEADER_RE.test(normalized)) {
        return parseWebVttCues(normalized);
      }
      if (track.format === 'srt' || segRes.ext === 'srt') {
        return parseSrtCues(normalized);
      }
      throw new Error('Invalid subtitle segment format');
    }
  );

  const allCues = [];
  for (const list of segmentCueLists) {
    for (const cue of list) {
      allCues.push(cue);
      if (allCues.length > SUBTITLE_LIMITS.maxCues * 2) {
        throw new Error('Subtitle exceeds maximum cue count');
      }
    }
  }

  return cuesToSrt(allCues);
}

/**
 * Fetch and normalize a subtitle track into SRT format.
 * Supports standalone plain WebVTT/SRT, unencrypted VOD HLS WebVTT playlists,
 * and plain multi-segment DASH WebVTT/SRT tracks.
 *
 * @param {{ url: string, lang?: string, format?: string, drmProtected?: boolean, segments?: Array<{ uri: string }> }} track
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ text: string, lang: string }>}
 */
export async function loadSubtitle(track, signal) {
  throwIfAborted(signal);
  if (!track || typeof track !== 'object') {
    throw new Error('Invalid subtitle track');
  }
  if (track.drmProtected) {
    throw new Error('DRM-protected subtitle tracks are not supported');
  }

  const lang = typeof track.lang === 'string' ? track.lang.trim() : '';
  const budget = { usedBytes: 0 };

  if (Array.isArray(track.segments) && track.segments.length > 0) {
    const srtText = await loadMultiSegmentSubtitle(track, signal, budget);
    return { text: srtText, lang };
  }

  const urlCheck = assertSafeSubtitleUrl(track.url, { allowPlaylistExt: true });
  const isPlaylistExt = urlCheck.ext === 'm3u8';

  const res = await fetchTextResource(urlCheck.url, {
    maxBytes: isPlaylistExt ? SUBTITLE_LIMITS.maxPlaylistBytes : SUBTITLE_LIMITS.maxTotalBytes,
    allowPlaylist: true,
    budget,
    signal
  });

  const normalized = normalizeText(res.text);
  const isPlaylistBody = normalized.trimStart().startsWith('#EXTM3U');
  const isPlaylistMime = PLAYLIST_MIMES.has(res.contentType);

  if (isPlaylistExt || isPlaylistBody || isPlaylistMime) {
    if (!isPlaylistBody) {
      throw new Error('Expected HLS subtitle playlist starting with #EXTM3U');
    }
    const srtText = await loadHlsSubtitlePlaylist(normalized, res.url, signal, budget);
    return { text: srtText, lang };
  }

  let cues;
  if (VTT_HEADER_RE.test(normalized)) {
    cues = parseWebVttCues(normalized);
  } else {
    cues = parseSrtCues(normalized);
  }

  return { text: cuesToSrt(cues), lang };
}

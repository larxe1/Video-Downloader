/**
 * Pure media classification, URL normalization, filename sanitization,
 * and M3U8 playlist parsing helpers shared across extension contexts.
 */

const SEGMENT_EXTENSIONS = new Set([
  'ts', 'm4s', 'cmfv', 'cmfa', 'vtt', 'srt', 'ass', 'key'
]);

const VIDEO_EXTENSIONS = new Map([
  ['mp4', 'MP4'],
  ['m4v', 'MP4'],
  ['webm', 'WEBM'],
  ['mov', 'MOV'],
  ['mkv', 'MKV'],
  ['ogv', 'OGV'],
  ['flv', 'FLV'],
  ['avi', 'AVI'],
  ['3gp', '3GP']
]);

const HLS_MIME_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl'
]);

const DASH_MIME_TYPES = new Set([
  'application/dash+xml'
]);

const DIRECT_VIDEO_MIME_EXT = new Map([
  ['video/mp4', 'mp4'],
  ['application/mp4', 'mp4'],
  ['application/x-mp4', 'mp4'],
  ['video/x-m4v', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['video/x-matroska', 'mkv'],
  ['video/ogg', 'ogv'],
  ['video/x-flv', 'flv'],
  ['video/x-msvideo', 'avi'],
  ['video/3gpp', '3gp']
]);

const GENERIC_BINARY_MIMES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream'
]);

const MIN_DIRECT_VIDEO_BYTES = 30 * 1024; // Ignore tiny <30KB tracking/probe responses
const VOLATILE_RANGE_PARAMS = new Set([
  'bytestart',
  'byteend',
  'range',
  'start',
  'end',
  'sq',
  'rn',
  'rbuf',
  'cb'
]);

/**
 * Safely extract a lowercase file extension from a URL pathname.
 * @param {URL} parsedUrl
 * @returns {string}
 */
export function getUrlExtension(parsedUrl) {
  const segment = parsedUrl.pathname.split('/').pop() || '';
  const dotIdx = segment.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === segment.length - 1) return '';
  return segment.slice(dotIdx + 1).toLowerCase();
}

/**
 * Parse Content-Range header (e.g. "bytes 0-65535/15482910") to get total byte size.
 * @param {string|null|undefined} contentRange
 * @returns {number|null}
 */
export function parseContentRangeTotal(contentRange) {
  if (!contentRange || typeof contentRange !== 'string') return null;
  const match = contentRange.match(/bytes\s+(?:\d+-\d+|\*)\/(\d+)/i);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Build a stable deduplication key for a media URL while ignoring volatile byte-range parameters.
 * @param {string} rawUrl
 * @returns {string}
 */
export function getDedupeKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of Array.from(u.searchParams.keys())) {
      if (VOLATILE_RANGE_PARAMS.has(key.toLowerCase())) {
        u.searchParams.delete(key);
      }
    }
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Classify an HTTP response as a downloadable video, HLS stream, or DASH manifest.
 * Returns null if the request should be ignored (segments, non-media, tiny probes).
 *
 * @param {{
 *   url: string,
 *   contentType?: string|null,
 *   contentLength?: number|null,
 *   contentRange?: string|null
 * }} info
 * @returns {{
 *   kind: 'direct' | 'hls' | 'dash',
 *   ext: string,
 *   formatLabel: string,
 *   mimeType: string,
 *   sizeBytes: number|null,
 *   dedupeKey: string
 * } | null}
 */
export function classifyMediaRequest({
  url,
  contentType = '',
  contentLength = null,
  contentRange = null
}) {
  if (!url || typeof url !== 'string') return null;

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return null;
  }

  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = getUrlExtension(parsedUrl);

  // Skip streaming chunk files & captions so the list stays focused on full videos/playlists
  if (SEGMENT_EXTENSIONS.has(ext) || mime === 'video/mp2t') {
    return null;
  }

  if (
    mime.startsWith('image/') ||
    mime.startsWith('text/html') ||
    mime === 'application/javascript' ||
    mime === 'text/javascript' ||
    mime === 'application/json' ||
    mime === 'text/css'
  ) {
    return null;
  }

  const totalRangeBytes = parseContentRangeTotal(contentRange);
  const parsedLength =
    typeof contentLength === 'number' && Number.isFinite(contentLength) && contentLength > 0
      ? contentLength
      : null;
  const sizeBytes = totalRangeBytes ?? parsedLength;

  if (ext === 'm3u8' || HLS_MIME_TYPES.has(mime)) {
    return {
      kind: 'hls',
      ext: 'mp4',
      formatLabel: 'HLS',
      mimeType: mime || 'application/vnd.apple.mpegurl',
      sizeBytes: null,
      dedupeKey: getDedupeKey(url)
    };
  }

  if (ext === 'mpd' || DASH_MIME_TYPES.has(mime)) {
    return {
      kind: 'dash',
      ext: 'mpd',
      formatLabel: 'DASH',
      mimeType: mime || 'application/dash+xml',
      sizeBytes: null,
      dedupeKey: getDedupeKey(url)
    };
  }

  // Skip tiny non-stream probes when the total size is known to be tiny
  if (sizeBytes !== null && sizeBytes < MIN_DIRECT_VIDEO_BYTES && totalRangeBytes === null && !contentRange) {
    return null;
  }
  if (totalRangeBytes !== null && totalRangeBytes < MIN_DIRECT_VIDEO_BYTES) {
    return null;
  }

  if (DIRECT_VIDEO_MIME_EXT.has(mime)) {
    const resolvedExt = DIRECT_VIDEO_MIME_EXT.get(mime);
    return {
      kind: 'direct',
      ext: resolvedExt,
      formatLabel: resolvedExt.toUpperCase(),
      mimeType: mime,
      sizeBytes,
      dedupeKey: getDedupeKey(url)
    };
  }

  if (mime.startsWith('video/')) {
    const fallbackExt = VIDEO_EXTENSIONS.has(ext) ? ext : 'mp4';
    return {
      kind: 'direct',
      ext: fallbackExt,
      formatLabel: fallbackExt.toUpperCase(),
      mimeType: mime,
      sizeBytes,
      dedupeKey: getDedupeKey(url)
    };
  }

  if (VIDEO_EXTENSIONS.has(ext) && GENERIC_BINARY_MIMES.has(mime)) {
    return {
      kind: 'direct',
      ext,
      formatLabel: VIDEO_EXTENSIONS.get(ext),
      mimeType: mime || `video/${ext}`,
      sizeBytes,
      dedupeKey: getDedupeKey(url)
    };
  }

  return null;
}

const GENERIC_TITLES = new Set([
  'home',
  'explore',
  'search',
  'notifications',
  'messages',
  'bookmarks',
  'profile',
  'for you',
  'following',
  'x',
  'twitter',
  'redgifs',
  'watch',
  'video',
  'videos',
  'playlist',
  'master',
  'index',
  'manifest',
  'chunklist',
  'stream',
  'media',
  'untitled',
  'audio',
  'clip',
  'video player',
  'embedded video',
  'play',
  'prog index',
  'prog_index',
  'youtube',
  'reddit',
  'tiktok',
  'vimeo',
  'twitch',
  'streamable',
  'dailymotion'
]);

const MEDIA_EXT_TOKENS = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'flv', 'avi', '3gp',
  'm3u8', 'mpd', 'ts', 'm4s', 'aac', 'm4a', 'mp3', 'opus', 'wav', 'flac'
]);

const MEANINGLESS_URL_SEGMENTS = new Set([
  'master', 'playlist', 'index', 'manifest', 'chunklist', 'pl',
  'video', 'videos', 'stream', 'streams', 'prog_index', 'prog index',
  'hls', 'dash', 'vid', 'ext_tw_video', 'ext tw video', 'amplify_video',
  'tweet_video', 'pu', 'avc1', 'hev1', 'hvc1', 'vp9', 'vp09', 'av01',
  'mp4a', 'aac', 'opus', 'audio', 'aud', 'media', 'watch', 'gifs',
  'hd', 'sd', 'mobile', 'silent', 'adaptive', 'live', 'vod', 'default',
  'source', 'raw', 'files', 'file', 'content', 'cdn', 'api', 'assets',
  'static', 'embed', 'player', 'out', 'output', 'segments', 'chunks',
  'fragments', 'init', 'variant', 'variants', 'rendition', 'renditions',
  'high', 'low', 'medium', 'mid'
]);

const SITE_SUFFIX_SLASH_RE = /\s+\/\s*(?:X|Twitter)$/i;
const SITE_SUFFIX_SEP_RE = /\s+[|\-\u2013\u2014]\s*(?:YouTube|RedGIFs|Vimeo|Reddit|TikTok|Twitch|Streamable|Dailymotion|X|Twitter|Instagram|Facebook)$/i;
const GENERIC_WATCH_SUFFIX_RE = /\s+[|\-\u2013\u2014]\s*(?:Watch(?:\s+Free)?(?:\s+HD|\s+Online)?|Free\s+HD(?:\s+Video)?|HD\s+Video|Full\s+Video(?:\s+Online)?)$/i;
const NOTIFICATION_BADGE_RE = /^(?:\(\d+\+?\)|\[\d+\+?\]|[•·])\s*/;
const TWITTER_TITLE_RE = /^(.+?)\s+on\s+(?:X|Twitter):\s*(.+)$/i;
const TCO_URL_RE = /https?:\/\/t\.co\/[^\s"'\u201c\u201d\u2018\u2019<>()[\]]+/gi;
const TRAILING_URL_RE = /(?:\s+|^)https?:\/\/[^\s"'\u201c\u201d\u2018\u2019<>]+(?=["'\u201c\u201d\u2018\u2019]*$)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_HEX_RE = /^[0-9a-f]{8,}$/i;
const PURE_NUMERIC_RE = /^[\d\s_-]+$/;
const BARE_HOSTNAME_RE = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+([a-z]{2,12})(?:\/)?$/i;
const VARIANT_SUFFIX_RE = /-(?:mobile|silent|sd|hd|poster|thumb|preview|small|large|medium|low|high|720p|1080p|480p|360p)$/i;
const CODEC_SEGMENT_RE = /^(?:avc1|hev1|hvc1|mp4a|vp0?9|av01)(?:\.[0-9a-z]+)*$/i;
const RESOLUTION_SEGMENT_RE = /^\d{2,5}x\d{2,5}$/i;
const QUALITY_SEGMENT_RE = /^\d{3,4}p$/i;
const VERSION_SEGMENT_RE = /^v\d+$/i;

function stripNotificationBadges(value) {
  let out = value;
  while (NOTIFICATION_BADGE_RE.test(out)) {
    out = out.replace(NOTIFICATION_BADGE_RE, '');
  }
  return out;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getDynamicSiteSuffixRegexes(pageUrl, siteName) {
  const regexes = [];
  const seen = new Set();
  const addSuffix = (label) => {
    const clean = typeof label === 'string' ? label.replace(/\s+/g, ' ').trim() : '';
    if (!clean || clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    regexes.push(new RegExp(`\\s+[|\\-\\u2013\\u2014\\u00b7•/]\\s*${escapeRegExp(clean)}$`, 'i'));
  };

  if (typeof siteName === 'string' && siteName.trim()) {
    addSuffix(siteName);
  }

  if (typeof pageUrl === 'string' && pageUrl.trim()) {
    try {
      const host = new URL(pageUrl).hostname.replace(/^www\./i, '');
      if (host) {
        addSuffix(host);
        const parts = host.split('.').filter(Boolean);
        if (parts.length >= 2) {
          // Handle multi-part public suffixes like .co.uk
          const stemIdx =
            parts.length >= 3 && parts[parts.length - 1].length === 2 && /^(?:co|com|org|net|ac|gov)$/i.test(parts[parts.length - 2])
              ? parts.length - 3
              : parts.length - 2;
          const stem = parts[stemIdx];
          if (stem && stem.length >= 2) {
            addSuffix(stem);
          }
        }
      }
    } catch {
      // Ignore invalid pageUrl
    }
  }

  return regexes;
}

function stripSiteSuffixes(value, dynamicRegexes = []) {
  let out = value;
  let prev;
  do {
    prev = out;
    out = out
      .replace(SITE_SUFFIX_SLASH_RE, '')
      .replace(SITE_SUFFIX_SEP_RE, '')
      .replace(GENERIC_WATCH_SUFFIX_RE, '')
      .trim();
    for (const re of dynamicRegexes) {
      out = out.replace(re, '').trim();
    }
  } while (out !== prev);
  return out;
}

function stripSurroundingQuotes(value) {
  let out = value.trim();
  let prev;
  do {
    prev = out;
    if (
      (out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith('\u201c') && out.endsWith('\u201d')) ||
      (out.startsWith('\u2018') && out.endsWith('\u2019')) ||
      (out.startsWith("'") && out.endsWith("'"))
    ) {
      if (out.length >= 2) {
        out = out.slice(1, -1).trim();
      }
    } else if (/^["\u201c\u201d]/.test(out) && /["\u201c\u201d]$/.test(out) && out.length >= 2) {
      out = out.slice(1, -1).trim();
    }
  } while (out !== prev);
  return out;
}

function truncateAtWordBoundary(value, maxLen) {
  if (value.length <= maxLen) {
    return value;
  }
  let cut = value.slice(0, maxLen);
  if (!/\s/.test(value[maxLen] || '')) {
    const lastSpace = cut.lastIndexOf(' ');
    if (lastSpace > 0) {
      cut = cut.slice(0, lastSpace);
    }
  }
  const cleaned = cut.replace(/[\s.,;:!?\-\u2013\u2014/|]+$/g, '').trim();
  return cleaned || value.slice(0, maxLen).replace(/[\s.,;:!?\-\u2013\u2014/|]+$/g, '').trim();
}

/**
 * Determine whether a title is empty, generic navigation/player boilerplate,
 * a bare hostname, or a pure numeric/hex/UUID identifier.
 * @param {string|null|undefined} title
 * @returns {boolean}
 */
export function isGenericTitle(title) {
  if (typeof title !== 'string') return true;
  let normalized = title.replace(/\s+/g, ' ').trim();
  if (!normalized) return true;

  normalized = stripSiteSuffixes(stripNotificationBadges(normalized))
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return true;

  const lower = normalized.toLowerCase();
  if (GENERIC_TITLES.has(lower)) return true;

  if (PURE_NUMERIC_RE.test(normalized) || UUID_RE.test(normalized) || PURE_HEX_RE.test(normalized)) {
    return true;
  }

  const hostMatch = lower.match(BARE_HOSTNAME_RE);
  if (hostMatch && !MEDIA_EXT_TOKENS.has(hostMatch[1])) {
    return true;
  }

  return false;
}

/**
 * Clean a raw page or video title into a concise, readable string.
 * Returns '' if nothing remains after cleaning.
 * @param {string|null|undefined} rawTitle
 * @param {{ pageUrl?: string, siteName?: string }} [options]
 * @returns {string}
 */
export function cleanVideoTitle(rawTitle, { pageUrl, siteName } = {}) {
  if (typeof rawTitle !== 'string') return '';

  let text = rawTitle.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const dynamicRegexes = getDynamicSiteSuffixRegexes(pageUrl, siteName);

  text = stripNotificationBadges(text);
  text = stripSiteSuffixes(text, dynamicRegexes);

  const twitterMatch = text.match(TWITTER_TITLE_RE);
  if (twitterMatch) {
    const author = twitterMatch[1].trim();
    let body = stripSurroundingQuotes(stripSiteSuffixes(twitterMatch[2], dynamicRegexes));
    body = body
      .replace(TCO_URL_RE, ' ')
      .replace(TRAILING_URL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    body = stripSurroundingQuotes(stripSiteSuffixes(body, dynamicRegexes))
      .replace(/\s+/g, ' ')
      .trim();
    if (author && body) {
      text = `${author} - ${body}`;
    } else {
      text = author || body;
    }
  } else {
    text = stripSurroundingQuotes(text)
      .replace(TCO_URL_RE, ' ')
      .replace(TRAILING_URL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    text = stripSiteSuffixes(text, dynamicRegexes);
    text = stripSurroundingQuotes(text);
  }

  text = text
    .replace(/\s*[-|\u2013\u2014:]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';
  return truncateAtWordBoundary(text, 90);
}

/**
 * Safely parse a Content-Disposition header for RFC 5987 filename*= or filename=.
 * Strips directory segments, media extensions, and control chars.
 * Returns '' if missing, empty, or generic.
 * @param {string|null|undefined} headerValue
 * @returns {string}
 */
export function parseContentDispositionFilename(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return '';

  const normalizeCandidate = (raw) => {
    if (typeof raw !== 'string') return '';
    let cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!cleaned) return '';
    const segments = cleaned.split(/[\\/]+/).filter(Boolean);
    cleaned = segments.length > 0 ? segments[segments.length - 1] : '';
    cleaned = cleaned.replace(/^['"]+|['"]+$/g, '').trim();
    const dotIdx = cleaned.lastIndexOf('.');
    if (dotIdx > 0) {
      const ext = cleaned.slice(dotIdx + 1).toLowerCase();
      if (MEDIA_EXT_TOKENS.has(ext)) {
        cleaned = cleaned.slice(0, dotIdx).trim();
      }
    }
    cleaned = cleaned.replace(/\s+/g, ' ').trim();
    if (!cleaned || isGenericTitle(cleaned)) return '';
    return cleaned;
  };

  // Prefer RFC 5987 filename*
  const extMatch = headerValue.match(/filename\*\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i);
  if (extMatch) {
    const rawExt = (extMatch[1] !== undefined ? extMatch[1] : extMatch[2] || '').trim();
    const parts = rawExt.split("'");
    const encodedPart = parts.length >= 3 ? parts.slice(2).join("'") : rawExt;
    let decoded = encodedPart;
    try {
      decoded = decodeURIComponent(encodedPart);
    } catch {
      decoded = '';
    }
    const candidate = normalizeCandidate(decoded);
    if (candidate) return candidate;
  }

  // Fallback to filename=
  const stdMatch = headerValue.match(/(?:^|[;\s])filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\r\n]+))/i);
  if (stdMatch) {
    const rawName = stdMatch[1] !== undefined
      ? stdMatch[1].replace(/\\(["\\])/g, '$1')
      : (stdMatch[2] || '').trim();
    const candidate = normalizeCandidate(rawName);
    if (candidate) return candidate;
  }

  return '';
}

/**
 * Derive a safe Windows-compatible filename from a page title or URL.
 * @param {string} rawTitle
 * @param {string} ext
 * @param {string} [subfolder]
 * @returns {string}
 */
export function sanitizeFilename(rawTitle, ext = 'mp4', subfolder = '') {
  const cleanExt = String(ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
  let base = String(rawTitle || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip trailing extension if it already matches
  const extSuffix = `.${cleanExt}`;
  if (base.toLowerCase().endsWith(extSuffix)) {
    base = base.slice(0, -extSuffix.length).trim();
  }

  base = base.replace(/^[.\s]+|[.\s]+$/g, '');
  if (!base) base = 'video';
  if (base.length > 100) {
    base = truncateAtWordBoundary(base, 100).replace(/^[.\s]+|[.\s]+$/g, '');
    if (!base) base = 'video';
  }

  // Avoid Windows reserved device names
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) {
    base = `${base}_video`;
  }

  const file = `${base}.${cleanExt}`;
  const cleanFolder = String(subfolder || '')
    .replace(/[\u0000-\u001f<>:"\\|?*]+/g, '')
    .replace(/^\/+|\/+$/g, '')
    .trim();

  return cleanFolder ? `${cleanFolder}/${file}` : file;
}

function splitUrlSlug(rawSegment) {
  let decoded = rawSegment;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    // Keep raw segment if percent-encoding is malformed
  }

  let stem = decoded.replace(/\.[a-z0-9]{2,5}$/i, '');
  let prev;
  do {
    prev = stem;
    stem = stem.replace(VARIANT_SUFFIX_RE, '');
  } while (stem !== prev);

  return stem
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isMeaninglessUrlSegment(rawSegment, humanized) {
  if (!humanized || humanized.length < 2) return true;

  let decoded = rawSegment;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    // Ignore decode error
  }
  const stem = decoded.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  const rawLower = stem.toLowerCase();
  const humLower = humanized.toLowerCase();

  if (MEANINGLESS_URL_SEGMENTS.has(rawLower) || MEANINGLESS_URL_SEGMENTS.has(humLower)) {
    return true;
  }
  if (
    PURE_NUMERIC_RE.test(stem) ||
    UUID_RE.test(stem) ||
    PURE_HEX_RE.test(stem) ||
    CODEC_SEGMENT_RE.test(stem) ||
    RESOLUTION_SEGMENT_RE.test(stem) ||
    QUALITY_SEGMENT_RE.test(stem) ||
    VERSION_SEGMENT_RE.test(stem)
  ) {
    return true;
  }
  if (/^\d{4,8}(?:kbps|k|bps|mbps)$/i.test(stem)) {
    return true;
  }

  return false;
}

/**
 * Derive a fallback name from a URL path when page title is unavailable.
 * @param {string} rawUrl
 * @returns {string}
 */
export function getNameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      const humanized = splitUrlSlug(seg);
      if (!isMeaninglessUrlSegment(seg, humanized)) {
        return humanized;
      }
    }
    return u.hostname || 'video';
  } catch {
    return 'video';
  }
}

/**
 * Format bytes into a concise human-readable string.
 * @param {number|null|undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

/**
 * Format seconds into MM:SS or H:MM:SS.
 * @param {number|null|undefined} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * Estimate HLS stream size in bytes from bitrate (bps) and duration (seconds).
 * @param {number|null|undefined} bandwidthBps
 * @param {number|null|undefined} durationSeconds
 * @returns {number|null}
 */
export function estimateHlsBytes(bandwidthBps, durationSeconds) {
  if (
    typeof bandwidthBps !== 'number' ||
    typeof durationSeconds !== 'number' ||
    !Number.isFinite(bandwidthBps) ||
    !Number.isFinite(durationSeconds) ||
    bandwidthBps <= 0 ||
    durationSeconds <= 0
  ) {
    return null;
  }
  return Math.round((bandwidthBps / 8) * durationSeconds);
}

const MAX_HTTP_THUMBNAIL_LENGTH = 2048;
const MAX_DATA_THUMBNAIL_LENGTH = 40000;

/**
 * Validate and sanitize a thumbnail URL, allowing only safe http(s) URLs
 * or bounded data:image/ URIs.
 * @param {string|null|undefined} rawUrl
 * @returns {string|null}
 */
export function sanitizeThumbnailUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return null;

  if (/^data:image\//i.test(trimmed)) {
    if (trimmed.length > MAX_DATA_THUMBNAIL_LENGTH) return null;
    if (!/^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=+-]+)*,/i.test(trimmed)) return null;
    return trimmed;
  }

  if (trimmed.length > MAX_HTTP_THUMBNAIL_LENGTH) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Select the highest-priority valid thumbnail URL for a detected media item.
 * Intro-tagged frame thumbnails are deferred behind posters and pageThumbnail.
 * @param {object|null|undefined} item
 * @param {object|null|undefined} tabMeta
 * @returns {string|null}
 */
export function pickVideoThumbnail(item, tabMeta) {
  const primary = [item?.poster];
  const deferredIntro = [];

  if (item?.isIntroFrame) {
    deferredIntro.push(item?.frameThumbnail);
  } else {
    primary.push(item?.frameThumbnail);
  }

  primary.push(tabMeta?.activeMeta?.poster);

  if (tabMeta?.activeMeta?.isIntroFrame) {
    deferredIntro.push(tabMeta?.activeMeta?.frameThumbnail);
  } else {
    primary.push(tabMeta?.activeMeta?.frameThumbnail);
  }

  primary.push(tabMeta?.pageThumbnail);

  const candidates = primary.concat(deferredIntro);
  for (const candidate of candidates) {
    const clean = sanitizeThumbnailUrl(candidate);
    if (clean) return clean;
  }
  return null;
}

/**
 * Normalize a codec string (e.g. "av01.0.08M.08,mp4a.40.2") into a short video codec family.
 * @param {string|null|undefined} codecs
 * @returns {'AV1' | 'HEVC' | 'VP9' | 'H.264' | ''}
 */
export function formatCodecFamily(codecs) {
  if (typeof codecs !== 'string' || !codecs.trim()) return '';
  if (/\b(?:av01|av1)\b/i.test(codecs)) return 'AV1';
  if (/\b(?:hvc1|hev1|hevc|h\.?265)\b/i.test(codecs)) return 'HEVC';
  if (/\b(?:vp0?9|vp9)\b/i.test(codecs)) return 'VP9';
  if (/\b(?:avc1|avc3|h\.?264)\b/i.test(codecs)) return 'H.264';
  return '';
}

/**
 * Build a concise human-readable quality detail label (e.g. "1080p60 HDR · HEVC · 6.4 Mbps").
 * Returns qualityLabel unchanged when no high FPS (>= 45), HDR, codecFamily, or bandwidth is present.
 * @param {{
 *   height?: number,
 *   frameRate?: number|null,
 *   hdr?: boolean,
 *   codecFamily?: string,
 *   bandwidth?: number,
 *   qualityLabel?: string
 * }} [info]
 * @returns {string}
 */
export function buildQualityDetailLabel({
  height = 0,
  frameRate = null,
  hdr = false,
  codecFamily = '',
  bandwidth = 0,
  qualityLabel = ''
} = {}) {
  const hasHighFps = typeof frameRate === 'number' && Number.isFinite(frameRate) && frameRate >= 45;
  const hasHdr = Boolean(hdr);
  const cleanCodec = typeof codecFamily === 'string' ? codecFamily.trim() : '';
  const hasBandwidth = typeof bandwidth === 'number' && Number.isFinite(bandwidth) && bandwidth > 0;
  const fallbackLabel =
    qualityLabel ||
    (height > 0 ? `${height}p` : (hasBandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Stream'));

  if (!hasHighFps && !hasHdr && !cleanCodec && !hasBandwidth) {
    return fallbackLabel;
  }

  let lead = height > 0
    ? `${height}p${hasHighFps ? Math.round(frameRate) : ''}`
    : fallbackLabel;
  if (hasHdr) {
    lead = `${lead} HDR`;
  }

  const parts = [lead];
  if (cleanCodec) {
    parts.push(cleanCodec);
  }
  if (hasBandwidth) {
    const bwLabel = bandwidth >= 1_000_000
      ? `${(bandwidth / 1_000_000).toFixed(1)} Mbps`
      : `${Math.round(bandwidth / 1000)} kbps`;
    if (bwLabel !== lead) {
      parts.push(bwLabel);
    }
  }

  return parts.join(' \u00b7 ');
}

/**
 * Parse an attribute list from an HLS tag such as EXT-X-STREAM-INF or EXT-X-KEY.
 * @param {string} attrString
 * @returns {Record<string, string>}
 */
export function parseHlsAttributes(attrString) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    attrs[match[1]] = match[3] !== undefined ? match[3] : match[2].trim();
  }
  return attrs;
}

/**
 * Parse an HLS BYTERANGE attribute value (`<length>[@<offset>]`).
 * @param {string} rawValue
 * @param {number|null} prevEndOffset
 * @returns {{ length: number, offset: number } | null}
 */
function parseHlsByteRange(rawValue, prevEndOffset = null) {
  if (!rawValue || typeof rawValue !== 'string') return null;
  const parts = rawValue.trim().split('@');
  const length = Number(parts[0]);
  if (!Number.isFinite(length) || length <= 0) return null;
  let offset;
  if (parts.length > 1 && parts[1] !== '') {
    offset = Number(parts[1]);
    if (!Number.isFinite(offset) || offset < 0) return null;
  } else {
    offset = typeof prevEndOffset === 'number' && Number.isFinite(prevEndOffset) && prevEndOffset >= 0
      ? prevEndOffset
      : 0;
  }
  return { length, offset };
}

/**
 * Resolve the effective key and DRM status for a segment from active EXT-X-KEY entries.
 * Prefers NONE or AES-128 over unsupported DRM methods (such as FairPlay SAMPLE-AES).
 * @param {Map<string, { method: string, keyFormat: string, key: object|null }>} activeKeys
 * @returns {{ key: object|null, drmProtected: boolean }}
 */
function resolveSegmentKey(activeKeys) {
  if (!activeKeys || activeKeys.size === 0) {
    return { key: null, drmProtected: false };
  }
  let aesEntry = null;
  let hasNone = false;
  let hasUnsupported = false;

  for (const entry of activeKeys.values()) {
    if (entry.method === 'NONE') {
      hasNone = true;
    } else if (entry.method === 'AES-128' && entry.key) {
      if (!aesEntry) aesEntry = entry;
    } else {
      hasUnsupported = true;
    }
  }

  if (hasNone) {
    return { key: null, drmProtected: false };
  }
  if (aesEntry) {
    return { key: aesEntry.key, drmProtected: false };
  }
  return { key: null, drmProtected: hasUnsupported };
}

/**
 * Pick the best matching audio track URI for a variant's audio group.
 * Prefers DEFAULT=YES, then AUTOSELECT=YES, then higher channels, then higher bandwidth, then first track.
 * If audioGroupId is omitted on a video-only codec variant, falls back to default/first audio track.
 * @param {Array<{ groupId: string, uri: string, isDefault: boolean, autoselect: boolean, channels?: number|null, bandwidth?: number }>} audioTracks
 * @param {string} audioGroupId
 * @param {string} [codecs='']
 * @returns {string|null}
 */
function pickBestAudioTrack(tracks) {
  if (!tracks || tracks.length === 0) return null;
  let best = tracks[0];
  for (let i = 1; i < tracks.length; i++) {
    const cur = tracks[i];
    if (Boolean(cur.isDefault) !== Boolean(best.isDefault)) {
      if (cur.isDefault) best = cur;
      continue;
    }
    if (Boolean(cur.autoselect) !== Boolean(best.autoselect)) {
      if (cur.autoselect) best = cur;
      continue;
    }
    const curCh = Number.isFinite(cur.channels) ? cur.channels : 0;
    const bestCh = Number.isFinite(best.channels) ? best.channels : 0;
    if (curCh !== bestCh) {
      if (curCh > bestCh) best = cur;
      continue;
    }
    const curBw = Number.isFinite(cur.bandwidth) ? cur.bandwidth : 0;
    const bestBw = Number.isFinite(best.bandwidth) ? best.bandwidth : 0;
    if (curBw > bestBw) {
      best = cur;
    }
  }
  return best;
}

function resolveVariantAudioUri(audioTracks, audioGroupId, codecs = '') {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return null;
  if (!audioGroupId) {
    if (codecs && !/(mp4a|ac-3|ec-3|opus|flac|mp3|vorbis)/i.test(codecs)) {
      const candidates = audioTracks.filter((t) => t.uri);
      const fallback = pickBestAudioTrack(candidates);
      return fallback ? fallback.uri : null;
    }
    return null;
  }
  const matching = audioTracks.filter((t) => t.groupId === audioGroupId && t.uri);
  if (matching.length === 0) return null;
  const preferred = pickBestAudioTrack(matching);
  return preferred ? preferred.uri : null;
}

const MAX_SUBTITLE_TRACKS = 64;
const MAX_SUBTITLE_URL_LENGTH = 4096;

/**
 * Resolve a URL against a base URL and allow only safe HTTP(S) URLs.
 * @param {string|null|undefined} rawUrl
 * @param {string} baseUrl
 * @returns {string|null}
 */
function resolveSafeHttpUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (/[\u0000-\u001f]/.test(parsed.href) || parsed.href.length > MAX_SUBTITLE_URL_LENGTH) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Parse an HLS .m3u8 master or media playlist.
 * @param {string} text
 * @param {string} baseUrl
 */
export function parseM3u8(text, baseUrl) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const variants = [];
    const audioTracks = [];
    const subtitleTracks = [];
    const seenSubtitleKeys = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
        const mediaType = (attrs.TYPE || '').toUpperCase();
        if (mediaType === 'AUDIO' && attrs.URI) {
          const rawChannels = Number.parseInt(String(attrs.CHANNELS || ''), 10);
          const channels = Number.isFinite(rawChannels) && rawChannels > 0 ? rawChannels : null;
          const bandwidth = Number(attrs.BANDWIDTH) || 0;
          audioTracks.push({
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || 'Audio',
            language: attrs.LANGUAGE || '',
            uri: new URL(attrs.URI, baseUrl).href,
            isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
            autoselect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES',
            channels,
            bandwidth
          });
        } else if (mediaType === 'SUBTITLES' && attrs.URI && subtitleTracks.length < MAX_SUBTITLE_TRACKS) {
          const safeUrl = resolveSafeHttpUrl(attrs.URI, baseUrl);
          if (safeUrl) {
            const groupId = (attrs['GROUP-ID'] || '').trim();
            const dedupeKey = `${groupId}\0${safeUrl}`;
            if (!seenSubtitleKeys.has(dedupeKey)) {
              seenSubtitleKeys.add(dedupeKey);
              const lang = (attrs.LANGUAGE || '').trim();
              const label = (attrs.NAME || lang || 'Subtitles').trim();
              const idSlug = (lang || 'sub').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'sub';
              let subExt = '';
              try {
                subExt = getUrlExtension(new URL(safeUrl));
              } catch {
                subExt = '';
              }
              const format = subExt === 'vtt' ? 'vtt' : (subExt === 'srt' ? 'srt' : 'hls');
              subtitleTracks.push({
                id: `hls_sub_${subtitleTracks.length}_${idSlug}`,
                lang,
                label,
                url: safeUrl,
                groupId,
                format,
                isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
                autoselect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES',
                forced: (attrs.FORCED || '').toUpperCase() === 'YES'
              });
            }
          }
        }
        continue;
      }

      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
        // Next non-comment line is the variant playlist URI
        let nextUri = '';
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j].startsWith('#')) {
            nextUri = lines[j];
            i = j;
            break;
          }
        }
        if (!nextUri) continue;

        const resolution = attrs.RESOLUTION || '';
        const resParts = resolution.split('x').map(Number);
        const width = resParts.length === 2 && Number.isFinite(resParts[0]) ? resParts[0] : 0;
        const height = resParts.length === 2 && Number.isFinite(resParts[1]) ? resParts[1] : 0;
        const bandwidth = Number(attrs.BANDWIDTH) || Number(attrs['AVERAGE-BANDWIDTH']) || 0;
        const rawFps = attrs['FRAME-RATE'] !== undefined ? Number(attrs['FRAME-RATE']) : NaN;
        const frameRate = Number.isFinite(rawFps) && rawFps > 0 ? Math.round(rawFps * 100) / 100 : null;
        const videoRange = (attrs['VIDEO-RANGE'] || '').trim().toUpperCase();
        const hdr = videoRange === 'PQ' || videoRange === 'HLG';
        const codecs = attrs.CODECS || '';
        const codecFamily = formatCodecFamily(codecs);
        const qualityLabel = height ? `${height}p` : (bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Stream');
        const detailLabel = buildQualityDetailLabel({
          height,
          frameRate,
          hdr,
          codecFamily,
          bandwidth,
          qualityLabel
        });

        variants.push({
          url: new URL(nextUri, baseUrl).href,
          bandwidth,
          resolution,
          width,
          height,
          frameRate,
          hdr,
          codecFamily,
          qualityLabel,
          detailLabel,
          codecs,
          audioGroupId: attrs.AUDIO || '',
          subtitleGroupId: attrs.SUBTITLES || ''
        });
      }
    }

    variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

    // Flag whether variants depend on a separate audio URI (unmuxed audio) and resolve best audioUri
    for (const variant of variants) {
      variant.audioUri = resolveVariantAudioUri(audioTracks, variant.audioGroupId, variant.codecs);
      variant.hasSeparateAudio = Boolean(variant.audioUri);
    }

    return {
      type: 'master',
      variants,
      audioTracks,
      subtitleTracks
    };
  }

  // Media playlist
  const segments = [];
  let initSegmentUri = null;
  let currentInitSegment = null;
  const activeKeys = new Map();
  let sawSegmentSinceLastKey = true;
  let sawSupportedKey = false;
  let sawUnsupportedKey = false;
  let pendingDuration = 0;
  let pendingByteRangeRaw = null;
  let totalDuration = 0;
  let mediaSequence = 0;
  let partIndex = 0;
  let hasDiscontinuities = false;
  const lastByteEndByUri = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
      continue;
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      partIndex += 1;
      hasDiscontinuities = true;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        const mappedUri = new URL(attrs.URI, baseUrl).href;
        const mapByteRange = attrs.BYTERANGE ? parseHlsByteRange(attrs.BYTERANGE, null) : null;
        if (!initSegmentUri) {
          initSegmentUri = mappedUri;
        }
        currentInitSegment = {
          uri: mappedUri,
          byteRange: mapByteRange
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRangeRaw = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      const keyFormat = (attrs.KEYFORMAT || 'identity').toLowerCase();

      let keyObj = null;
      if (method === 'AES-128' && attrs.URI) {
        keyObj = {
          method,
          uri: new URL(attrs.URI, baseUrl).href,
          iv: attrs.IV || null
        };
        sawSupportedKey = true;
      } else if (method === 'NONE') {
        sawSupportedKey = true;
      } else {
        sawUnsupportedKey = true;
      }

      if (sawSegmentSinceLastKey) {
        // New key declaration after a segment replaces prior keys of the same keyFormat
        for (const existingSlot of Array.from(activeKeys.keys())) {
          if (activeKeys.get(existingSlot).keyFormat === keyFormat) {
            activeKeys.delete(existingSlot);
          }
        }
        sawSegmentSinceLastKey = false;
      }

      const slotKey = `${keyFormat}::${method}`;
      activeKeys.set(slotKey, { method, keyFormat, key: keyObj });
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0];
      const dur = Number(durStr);
      pendingDuration = Number.isFinite(dur) ? dur : 0;
      continue;
    }

    if (!line.startsWith('#')) {
      const segUri = new URL(line, baseUrl).href;
      const seq = mediaSequence + segments.length;

      let byteRange = null;
      if (pendingByteRangeRaw) {
        const prevEnd = lastByteEndByUri.get(segUri) ?? null;
        byteRange = parseHlsByteRange(pendingByteRangeRaw, prevEnd);
        if (byteRange) {
          lastByteEndByUri.set(segUri, byteRange.offset + byteRange.length);
        }
      }

      const { key, drmProtected: segDrmProtected } = resolveSegmentKey(activeKeys);

      segments.push({
        uri: segUri,
        duration: pendingDuration,
        sequence: seq,
        key,
        byteRange,
        initSegment: currentInitSegment
          ? {
              uri: currentInitSegment.uri,
              byteRange: currentInitSegment.byteRange ? { ...currentInitSegment.byteRange } : null
            }
          : null,
        partIndex,
        drmProtected: segDrmProtected
      });

      totalDuration += pendingDuration;
      pendingDuration = 0;
      pendingByteRangeRaw = null;
      sawSegmentSinceLastKey = true;
    }
  }

  const isLive = !lines.some((l) => l === '#EXT-X-ENDLIST');
  let container = 'ts';
  if (initSegmentUri) {
    container = 'mp4';
  } else if (segments.length > 0) {
    try {
      const firstSegExt = getUrlExtension(new URL(segments[0].uri));
      if (firstSegExt === 'aac') {
        container = 'aac';
      }
    } catch {
      // Ignore URL parse error and default to 'ts'
    }
  }
  const drmProtected = segments.length > 0
    ? segments.some((s) => s.drmProtected)
    : (sawUnsupportedKey && !sawSupportedKey);

  return {
    type: 'media',
    segments,
    initSegmentUri,
    container,
    isLive,
    drmProtected,
    totalDuration,
    hasDiscontinuities,
    subtitleTracks: []
  };
}

const AUDIO_SEGMENT_EXTENSIONS = new Set(['aac', 'm4a', 'cmfa', 'mp3', 'opus']);
const HLS_AUDIO_PATH_RE = /(?:^|\/)(?:mp4a|aac|opus|audio|aud)(?:\/|$)/i;
const HLS_VIDEO_PATH_RE = /(?:^|\/)(?:avc1|hev1|hvc1|vp0?9|av01)(?:\/|$)/i;
const HLS_VIDEO_OR_GENERIC_PATH_RE = /(?:^|\/)(?:avc1|hev1|hvc1|vp0?9|av01|video|vid)(?:\/|$)/i;
const HLS_ASSET_GROUP_RE = /(.*?)\/(?:avc1|hev1|hvc1|vp0?9|av01|mp4a|aac|opus)(?:\/|$)/i;

/**
 * Extract an integer bitrate hint from an HLS audio playlist URL path (e.g. `/mp4a/128000/`).
 * @param {string} rawUrl
 * @returns {number}
 */
export function extractAudioBitrateHint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return 0;
  try {
    const pathname = new URL(rawUrl).pathname;
    const match = pathname.match(/\/(?:mp4a|aac|opus|audio|aud)\/(\d{4,7})(?:\/|$)/i) ||
      pathname.match(/\/(\d{4,7})(?:\/[^/]*audio[^/]*|\/[^/]*\.m3u8)$/i);
    if (match) {
      const val = Number(match[1]);
      return Number.isFinite(val) && val > 0 ? val : 0;
    }
  } catch {
    // Ignore invalid URL
  }
  return 0;
}

/**
 * Classify an HLS playlist URL (and optional parsed media playlist) as `'audio'`, `'video'`, or `'unknown'`.
 * @param {string} rawUrl
 * @param {object|null} [parsedMedia]
 * @returns {'audio'|'video'|'unknown'}
 */
export function classifyHlsPlaylistRole(rawUrl, parsedMedia = null) {
  if (parsedMedia && parsedMedia.type === 'media') {
    if (parsedMedia.container === 'aac') return 'audio';
    const segs = parsedMedia.segments || [];
    if (segs.length > 0) {
      const allAudioSegs = segs.every((s) => {
        try {
          return AUDIO_SEGMENT_EXTENSIONS.has(getUrlExtension(new URL(s.uri)));
        } catch {
          return false;
        }
      });
      if (allAudioSegs) return 'audio';
    }
  }

  if (!rawUrl || typeof rawUrl !== 'string') return 'unknown';
  try {
    const pathname = new URL(rawUrl).pathname;
    if (HLS_AUDIO_PATH_RE.test(pathname) && !HLS_VIDEO_OR_GENERIC_PATH_RE.test(pathname)) {
      return 'audio';
    }
    if (HLS_VIDEO_PATH_RE.test(pathname)) {
      return 'video';
    }
  } catch {
    // Ignore invalid URL
  }
  return 'unknown';
}

/**
 * Derive a shared asset-group key for Twitter/CDN split HLS playlists (e.g. origin + path before `/avc1/` or `/mp4a/`).
 * @param {string} rawUrl
 * @returns {string|null}
 */
export function getHlsAssetGroupKey(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    const match = u.pathname.match(HLS_ASSET_GROUP_RE);
    if (match && match[1]) {
      return `${u.origin}${match[1]}`;
    }
  } catch {
    // Ignore invalid URL
  }
  return null;
}

/**
 * Reconcile detected HLS items for a tab:
 * - Always removes audio-only HLS playlists so they never appear as silent video cards.
 * - Removes child video-only playlists when their parent master playlist is already present.
 * - Attaches matching separate `audioUrl` + `hasSeparateAudio` to surviving child video playlists.
 *
 * @param {Array<object>} items
 * @param {Record<string, { masterDedupeKey?: string, role?: string, audioUri?: string|null }>} [hlsRelations]
 * @param {Record<string, { url: string, bitrate?: number }>|Map<string, { url: string, bitrate?: number }>} [audioByGroup]
 * @returns {Array<object>}
 */
export function reconcileHlsItems(items, hlsRelations = {}, audioByGroup = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];

  const presentMasters = new Set();
  for (const item of items) {
    if (item?.kind === 'hls' && item.isMasterPlaylist === true && item.dedupeKey) {
      presentMasters.add(item.dedupeKey);
    }
  }

  const groupAudioMap = new Map();
  const upsertGroupAudio = (groupKey, url, bitrate) => {
    if (!groupKey || !url) return;
    const score = Number.isFinite(bitrate) ? bitrate : extractAudioBitrateHint(url);
    const prev = groupAudioMap.get(groupKey);
    if (!prev || score >= prev.bitrate) {
      groupAudioMap.set(groupKey, { url, bitrate: score });
    }
  };

  if (audioByGroup instanceof Map) {
    for (const [k, v] of audioByGroup.entries()) {
      if (v?.url) upsertGroupAudio(k, v.url, v.bitrate);
    }
  } else if (audioByGroup && typeof audioByGroup === 'object') {
    for (const [k, v] of Object.entries(audioByGroup)) {
      if (v?.url) upsertGroupAudio(k, v.url, v.bitrate);
    }
  }

  for (const item of items) {
    if (item?.kind !== 'hls' || !item.url || item.isMasterPlaylist === true) continue;
    const rel = hlsRelations?.[item.dedupeKey];
    if (rel?.role === 'audio' || item.hlsRole === 'audio' || classifyHlsPlaylistRole(item.url) === 'audio') {
      const gk = getHlsAssetGroupKey(item.url);
      upsertGroupAudio(gk, item.url, extractAudioBitrateHint(item.url));
    }
  }

  const result = [];
  for (const item of items) {
    if (!item || item.kind !== 'hls') {
      result.push(item);
      continue;
    }

    if (item.isMasterPlaylist === true) {
      result.push(item);
      continue;
    }

    const rel = hlsRelations?.[item.dedupeKey];
    const role = rel?.role || item.hlsRole || classifyHlsPlaylistRole(item.url);
    if (role === 'audio') {
      continue;
    }

    if (
      role === 'video' &&
      rel?.masterDedupeKey &&
      rel.masterDedupeKey !== item.dedupeKey &&
      presentMasters.has(rel.masterDedupeKey)
    ) {
      continue;
    }

    let resolvedAudioUrl = item.audioUrl || null;
    if (!resolvedAudioUrl) {
      if (rel?.audioUri) {
        resolvedAudioUrl = rel.audioUri;
      } else {
        const gk = getHlsAssetGroupKey(item.url);
        if (gk && groupAudioMap.has(gk)) {
          resolvedAudioUrl = groupAudioMap.get(gk).url;
        }
      }
    }

    if (resolvedAudioUrl && (!item.audioUrl || !item.hasSeparateAudio)) {
      result.push({
        ...item,
        audioUrl: resolvedAudioUrl,
        hasSeparateAudio: true
      });
    } else {
      result.push(item);
    }
  }

  return result;
}

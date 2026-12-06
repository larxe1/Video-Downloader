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
  if (base.length > 100) base = base.slice(0, 100).trim();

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

/**
 * Derive a fallback name from a URL path when page title is unavailable.
 * @param {string} rawUrl
 * @returns {string}
 */
export function getNameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const part = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    const withoutExt = part.replace(/\.[a-z0-9]{2,5}$/i, '');
    return decodeURIComponent(withoutExt).replace(/[_-]+/g, ' ').trim() || u.hostname;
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
 * @param {object|null|undefined} item
 * @param {object|null|undefined} tabMeta
 * @returns {string|null}
 */
export function pickVideoThumbnail(item, tabMeta) {
  const candidates = [
    item?.poster,
    item?.frameThumbnail,
    tabMeta?.activeMeta?.poster,
    tabMeta?.activeMeta?.frameThumbnail,
    tabMeta?.pageThumbnail
  ];
  for (const candidate of candidates) {
    const clean = sanitizeThumbnailUrl(candidate);
    if (clean) return clean;
  }
  return null;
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
 * Prefers DEFAULT=YES, then AUTOSELECT=YES, then first track in the group.
 * @param {Array<{ groupId: string, uri: string, isDefault: boolean, autoselect: boolean }>} audioTracks
 * @param {string} audioGroupId
 * @returns {string|null}
 */
function resolveVariantAudioUri(audioTracks, audioGroupId) {
  if (!audioGroupId) return null;
  const matching = audioTracks.filter((t) => t.groupId === audioGroupId && t.uri);
  if (matching.length === 0) return null;
  const preferred =
    matching.find((t) => t.isDefault) ||
    matching.find((t) => t.autoselect) ||
    matching[0];
  return preferred ? preferred.uri : null;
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

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
        if (attrs.TYPE === 'AUDIO' && attrs.URI) {
          audioTracks.push({
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || 'Audio',
            language: attrs.LANGUAGE || '',
            uri: new URL(attrs.URI, baseUrl).href,
            isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
            autoselect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES'
          });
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

        variants.push({
          url: new URL(nextUri, baseUrl).href,
          bandwidth,
          resolution,
          width,
          height,
          qualityLabel: height ? `${height}p` : (bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Stream'),
          codecs: attrs.CODECS || '',
          audioGroupId: attrs.AUDIO || ''
        });
      }
    }

    variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

    // Flag whether variants depend on a separate audio URI (unmuxed audio) and resolve best audioUri
    const audioGroupWithUri = new Set(audioTracks.map((t) => t.groupId));
    for (const variant of variants) {
      variant.hasSeparateAudio = Boolean(variant.audioGroupId && audioGroupWithUri.has(variant.audioGroupId));
      variant.audioUri = resolveVariantAudioUri(audioTracks, variant.audioGroupId);
    }

    return {
      type: 'master',
      variants,
      audioTracks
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
  const container = initSegmentUri ? 'mp4' : 'ts';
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
    hasDiscontinuities
  };
}

/**
 * Pure-JS MPEG-DASH (.mpd) manifest parser with zero DOM/DOMParser dependencies
 * so it runs identically in MV3 Service Workers, Offscreen documents, and Node tests.
 */

import { buildQualityDetailLabel, formatCodecFamily } from './media-utils.js';

const DRM_SCHEME_UUIDS = new Map([
  ['edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', 'Widevine'],
  ['9a04f079-9840-4286-ab92-e65be0885f95', 'PlayReady'],
  ['94ce86fb-07ff-4f43-adb8-93d2fa968ca2', 'FairPlay'],
  ['5e629af5-38da-4063-8977-97ffbd9902d4', 'Marlin'],
  ['e2719d58-a985-b3c9-781a-b030af78d30e', 'ClearKey'],
  ['1077efec-c0b2-4d02-ace3-3c1e52e2fb4b', 'ClearKey']
]);

/**
 * Decode standard XML character entities.
 * @param {string} str
 * @returns {string}
 */
function decodeXmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

/**
 * Parse XML attributes from inside an opening tag.
 * @param {string} attrText
 * @returns {Record<string, string>}
 */
function parseXmlAttributes(attrText) {
  const attrs = {};
  if (!attrText) return attrs;
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attrRegex.exec(attrText)) !== null) {
    const rawVal = match[2] !== undefined ? match[2] : match[3];
    attrs[match[1]] = decodeXmlEntities(rawVal);
  }
  return attrs;
}

/**
 * Minimal pure-JS XML parser producing a node tree without DOMParser.
 * @param {string} xmlText
 * @returns {{ name: string, localName: string, attrs: Record<string, string>, children: Array, text: string } | null}
 */
function parseXml(xmlText) {
  const cleaned = String(xmlText || '')
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const root = { name: '#root', localName: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenRegex = /<\/?([A-Za-z_][\w:.-]*)((?:\s+(?:[^>"'/]|"[^"]*"|'[^']*'|\/(?!>))*)?)\s*(\/?)>/g;

  let lastIndex = 0;
  let match;
  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const textChunk = cleaned.slice(lastIndex, match.index);
    if (textChunk && stack.length > 1) {
      const trimmed = decodeXmlEntities(textChunk.trim());
      if (trimmed) {
        stack[stack.length - 1].text += trimmed;
      }
    }
    lastIndex = tokenRegex.lastIndex;

    const fullTag = match[0];
    const name = match[1];
    const localName = name.includes(':') ? name.split(':').pop() : name;
    const attrStr = match[2] || '';
    const selfClosing = match[3] === '/';
    const isClosing = fullTag.startsWith('</');

    if (isClosing) {
      // Pop back to matching tag name safely
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].name === name || stack[i].localName === localName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const node = {
      name,
      localName,
      attrs: parseXmlAttributes(attrStr),
      children: [],
      text: ''
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root.children.find((c) => c.localName === 'MPD') || root.children[0] || null;
}

function getChildren(node, localName) {
  if (!node || !Array.isArray(node.children)) return [];
  return node.children.filter((c) => c.localName === localName);
}

function getChild(node, localName) {
  if (!node || !Array.isArray(node.children)) return null;
  return node.children.find((c) => c.localName === localName) || null;
}

/**
 * Parse ISO-8601 duration (e.g. "PT1H2M3.5S", "P0DT0H0M45S") into seconds.
 * @param {string|null|undefined} iso
 * @returns {number}
 */
export function parseIsoDuration(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const match = iso.trim().match(
    /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?)?$/i
  );
  if (!match) return 0;
  const num = (v) => (v ? Number(String(v).replace(',', '.')) : 0);
  const years = num(match[1]);
  const months = num(match[2]);
  const weeks = num(match[3]);
  const days = num(match[4]);
  const hours = num(match[5]);
  const minutes = num(match[6]);
  const seconds = num(match[7]);
  const total =
    years * 365 * 86400 +
    months * 30 * 86400 +
    weeks * 7 * 86400 +
    days * 86400 +
    hours * 3600 +
    minutes * 60 +
    seconds;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/**
 * Resolve a potentially relative URL against a base URL.
 * @param {string} target
 * @param {string} baseUrl
 * @returns {string}
 */
function resolveUrl(target, baseUrl) {
  if (!target) return baseUrl;
  try {
    return new URL(target, baseUrl).href;
  } catch {
    return target;
  }
}

/**
 * Resolve `<BaseURL>` children of a node against the parent base URL.
 * @param {object} node
 * @param {string} parentBaseUrl
 * @returns {string}
 */
function resolveNodeBaseUrl(node, parentBaseUrl) {
  const baseEl = getChild(node, 'BaseURL');
  if (baseEl && baseEl.text) {
    return resolveUrl(baseEl.text, parentBaseUrl);
  }
  return parentBaseUrl;
}

/**
 * Parse a DASH byte-range string `"start-end"` into `{ length, offset }`.
 * @param {string|null|undefined} rangeStr
 * @returns {{ length: number, offset: number } | null}
 */
function parseDashByteRange(rangeStr) {
  if (!rangeStr || typeof rangeStr !== 'string') return null;
  const match = rangeStr.trim().match(/^(\d+)-(\d+)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return {
    offset: start,
    length: end - start + 1
  };
}

/**
 * Format a DASH SegmentTemplate URL using DASH template variables.
 * Supports $RepresentationID$, $Bandwidth$, $Number$, $Number%0Nd$, $Time$, $Time%0Nd$, and $$.
 * @param {string} template
 * @param {{ id: string, bandwidth: number, number: number, time: number }} vars
 * @returns {string}
 */
function formatSegmentTemplate(template, vars) {
  if (!template) return '';
  return template.replace(/\$([^$]*)\$/g, (full, token) => {
    if (token === '') return '$'; // $$ -> $
    if (token === 'RepresentationID') return String(vars.id ?? '');

    const fmtMatch = token.match(/^(Number|Time|Bandwidth)(?:%0(\d+)d)?$/);
    if (!fmtMatch) return full;

    const key = fmtMatch[1];
    const width = fmtMatch[2] ? Number(fmtMatch[2]) : 0;
    let val = 0;
    if (key === 'Number') val = vars.number;
    else if (key === 'Time') val = vars.time;
    else if (key === 'Bandwidth') val = vars.bandwidth;

    const strVal = String(Math.floor(val));
    return width > 0 ? strVal.padStart(width, '0') : strVal;
  });
}

/**
 * Merge DASH segment element info (SegmentTemplate / SegmentList / SegmentBase) across hierarchy levels.
 * Child attributes and child elements override parent ones.
 * @param {Array<object|null>} nodes
 * @returns {{ attrs: Record<string, string>, children: Array } | null}
 */
function mergeSegmentNodes(nodes) {
  const valid = nodes.filter(Boolean);
  if (valid.length === 0) return null;
  const mergedAttrs = {};
  let mergedChildren = [];
  for (const node of valid) {
    Object.assign(mergedAttrs, node.attrs);
    if (node.children && node.children.length > 0) {
      // Child level overrides or appends children by localName
      const childNames = new Set(node.children.map((c) => c.localName));
      mergedChildren = mergedChildren.filter((c) => !childNames.has(c.localName)).concat(node.children);
    }
  }
  return { attrs: mergedAttrs, children: mergedChildren };
}

/**
 * Inspect `<ContentProtection>` elements for actual DRM schemes.
 * `urn:mpeg:dash:mp4encryption:2014` or `cenc` alone without a real DRM scheme is not treated as DRM.
 * @param {Array<object>} cpNodes
 * @returns {{ drmProtected: boolean, schemes: string[] }}
 */
function inspectContentProtection(cpNodes) {
  const schemes = new Set();

  for (const cp of cpNodes) {
    const schemeIdUri = (cp.attrs.schemeIdUri || '').trim().toLowerCase();
    const value = (cp.attrs.value || '').trim().toLowerCase();
    if (!schemeIdUri || value === 'none') continue;

    // Direct UUID match in schemeIdUri
    for (const [uuid, label] of DRM_SCHEME_UUIDS.entries()) {
      if (schemeIdUri.includes(uuid)) {
        schemes.add(label);
      }
    }

    if (schemeIdUri.includes('com.apple.fps') || schemeIdUri.includes('fairplay')) {
      schemes.add('FairPlay');
    }
    if (schemeIdUri.includes('widevine')) {
      schemes.add('Widevine');
    }
    if (schemeIdUri.includes('playready')) {
      schemes.add('PlayReady');
    }
    if (schemeIdUri.includes('clearkey')) {
      schemes.add('ClearKey');
    }
  }

  return {
    drmProtected: schemes.size > 0,
    schemes: Array.from(schemes)
  };
}

/**
 * Build `initSegment` and `segments` for a Representation given inherited segment info.
 */
function buildTrackSegments({
  repId,
  bandwidth,
  repBaseUrl,
  periodDuration,
  segmentTemplate,
  segmentList,
  segmentBase
}) {
  let initSegment = null;
  const segments = [];

  if (segmentTemplate) {
    const attrs = segmentTemplate.attrs;
    const timescale = Number(attrs.timescale) || 1;
    const startNumber = attrs.startNumber !== undefined ? (Number(attrs.startNumber) || 0) : 1;
    const tmplDuration = Number(attrs.duration) || 0;

    if (attrs.initialization) {
      const initPath = formatSegmentTemplate(attrs.initialization, {
        id: repId,
        bandwidth,
        number: startNumber,
        time: 0
      });
      initSegment = {
        uri: resolveUrl(initPath, repBaseUrl),
        byteRange: null
      };
    } else {
      const initChild = getChild(segmentTemplate, 'Initialization');
      if (initChild?.attrs?.sourceURL) {
        initSegment = {
          uri: resolveUrl(
            formatSegmentTemplate(initChild.attrs.sourceURL, { id: repId, bandwidth, number: startNumber, time: 0 }),
            repBaseUrl
          ),
          byteRange: parseDashByteRange(initChild.attrs.range)
        };
      }
    }

    const mediaTemplate = attrs.media || '';
    const timeline = getChild(segmentTemplate, 'SegmentTimeline');

    if (timeline && mediaTemplate) {
      const sNodes = getChildren(timeline, 'S');
      let currentTime = 0;
      let currentNumber = startNumber;

      for (const sNode of sNodes) {
        if (sNode.attrs.t !== undefined) {
          const tVal = Number(sNode.attrs.t);
          if (Number.isFinite(tVal)) currentTime = tVal;
        }
        const dVal = Number(sNode.attrs.d);
        if (!Number.isFinite(dVal) || dVal <= 0) continue;

        const rRaw = sNode.attrs.r !== undefined ? Number(sNode.attrs.r) : 0;
        const repeatCount = Number.isFinite(rRaw) && rRaw >= 0 ? 1 + Math.min(rRaw, 10000) : 1;

        for (let k = 0; k < repeatCount; k++) {
          const mediaPath = formatSegmentTemplate(mediaTemplate, {
            id: repId,
            bandwidth,
            number: currentNumber,
            time: currentTime
          });
          segments.push({
            uri: resolveUrl(mediaPath, repBaseUrl),
            duration: dVal / timescale,
            byteRange: null
          });
          currentTime += dVal;
          currentNumber += 1;
        }
      }
    } else if (mediaTemplate && tmplDuration > 0) {
      const segDuration = tmplDuration / timescale;
      const count = periodDuration > 0
        ? Math.min(50000, Math.max(1, Math.ceil(periodDuration / segDuration)))
        : 1;

      for (let idx = 0; idx < count; idx++) {
        const number = startNumber + idx;
        const time = idx * tmplDuration;
        const mediaPath = formatSegmentTemplate(mediaTemplate, {
          id: repId,
          bandwidth,
          number,
          time
        });
        segments.push({
          uri: resolveUrl(mediaPath, repBaseUrl),
          duration: segDuration,
          byteRange: null
        });
      }
    }

    return { initSegment, segments };
  }

  if (segmentList) {
    const attrs = segmentList.attrs;
    const timescale = Number(attrs.timescale) || 1;
    const listDuration = Number(attrs.duration) || 0;
    const segDuration = listDuration > 0 ? listDuration / timescale : 0;

    const initEl = getChild(segmentList, 'Initialization');
    if (initEl) {
      const initUri = initEl.attrs.sourceURL ? resolveUrl(initEl.attrs.sourceURL, repBaseUrl) : repBaseUrl;
      initSegment = {
        uri: initUri,
        byteRange: parseDashByteRange(initEl.attrs.range)
      };
    }

    const segUrls = getChildren(segmentList, 'SegmentURL');
    for (const segUrl of segUrls) {
      const uri = segUrl.attrs.media ? resolveUrl(segUrl.attrs.media, repBaseUrl) : repBaseUrl;
      const byteRange = parseDashByteRange(segUrl.attrs.mediaRange);
      segments.push({
        uri,
        duration: segDuration,
        byteRange
      });
    }

    return { initSegment, segments };
  }

  if (segmentBase) {
    const initEl = getChild(segmentBase, 'Initialization');
    if (initEl) {
      const initUri = initEl.attrs.sourceURL ? resolveUrl(initEl.attrs.sourceURL, repBaseUrl) : repBaseUrl;
      initSegment = {
        uri: initUri,
        byteRange: parseDashByteRange(initEl.attrs.range)
      };
    }
    if (repBaseUrl) {
      segments.push({
        uri: repBaseUrl,
        duration: periodDuration,
        byteRange: null
      });
    }
    return { initSegment, segments };
  }

  // Direct BaseURL representation without Segment* element
  if (repBaseUrl) {
    segments.push({
      uri: repBaseUrl,
      duration: periodDuration,
      byteRange: null
    });
  }

  return { initSegment, segments };
}

const MAX_SUBTITLE_TRACKS = 64;
const MAX_SUBTITLE_SEGMENTS = 500;
const MAX_SUBTITLE_URL_LENGTH = 4096;
const SUBTITLE_PLAIN_MIMES = new Set([
  'text/vtt',
  'text/srt',
  'text/x-srt',
  'application/x-subrip'
]);
const NON_TEXT_SUBTITLE_EXTS = new Set([
  'mp4', 'm4s', 'm4v', 'm4a', 'cmfv', 'cmfa',
  'ts', 'mts', 'm2ts', 'aac', 'mp3', 'opus', 'ogg', 'ogv', 'webm', 'mkv', 'mov', 'avi', 'flv', 'wav', 'flac',
  'key', 'm3u8', 'mpd', 'xml', 'ttml', 'dfxp', 'ismt',
  'html', 'htm', 'json', 'js', 'css', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'pdf', 'zip'
]);

/**
 * Validate that a resolved subtitle URL is a safe HTTP(S) URL.
 * @param {string|null|undefined} rawUrl
 * @returns {string|null}
 */
function resolveSafeSubtitleUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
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
 * Extract the lowercased pathname extension from an HTTP(S) URL without the leading dot.
 * @param {string} urlStr
 * @returns {string}
 */
function getSubtitleUrlExt(urlStr) {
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
 * Extract subtitle role metadata (`kind` and `forced`) from DASH `<Role>` elements.
 * @param {object} adapt
 * @param {object} rep
 * @returns {{ kind: 'subtitles'|'captions'|'', forced: boolean }}
 */
function parseSubtitleRole(adapt, rep) {
  const roles = getChildren(adapt, 'Role').concat(getChildren(rep, 'Role'));
  let kind = '';
  let forced = false;
  for (const role of roles) {
    const value = (role.attrs?.value || '').trim().toLowerCase();
    if (value === 'caption' || value === 'captions') {
      kind = 'captions';
    } else if (value === 'forced-subtitle') {
      if (!kind) kind = 'subtitles';
      forced = true;
    } else if (value === 'subtitle' || value === 'subtitles' || value === 'main') {
      if (!kind) kind = 'subtitles';
    }
  }
  return { kind, forced };
}

/**
 * Parse a DASH frameRate attribute (e.g. "60", "29.97", "60000/1001") into a number rounded to 2 decimals.
 * @param {string|null|undefined} raw
 * @returns {number|null}
 */
function parseDashFrameRate(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const frac = trimmed.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  let value = NaN;
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (den > 0) value = num / den;
  } else {
    value = Number(trimmed);
  }
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Detect HDR signaling from DASH SupplementalProperty / EssentialProperty nodes.
 * Checks CICP TransferCharacteristics 16 (PQ) / 18 (HLG) or ColourPrimaries 9 (BT.2020).
 * @param {Array<object>} propNodes
 * @returns {boolean}
 */
function detectDashHdr(propNodes) {
  for (const prop of propNodes) {
    const scheme = (prop.attrs?.schemeIdUri || '').trim().toLowerCase();
    const val = (prop.attrs?.value || '').trim();
    if (!scheme || !val) continue;
    if (
      (scheme.includes('transfercharacteristics') && (val === '16' || val === '18')) ||
      ((scheme.includes('colourprimaries') || scheme.includes('colorprimaries')) && val === '9')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Parse AudioChannelConfiguration elements on a Representation or AdaptationSet.
 * @param {object} adapt
 * @param {object} rep
 * @returns {number|null}
 */
function parseDashAudioChannels(adapt, rep) {
  const configs = getChildren(rep, 'AudioChannelConfiguration')
    .concat(getChildren(adapt, 'AudioChannelConfiguration'));
  for (const cfg of configs) {
    const scheme = (cfg.attrs?.schemeIdUri || '').trim().toLowerCase();
    const rawVal = String(cfg.attrs?.value || '').trim();
    if (!rawVal) continue;
    if (scheme.includes('dolby') && /^[0-9a-f]{4}$/i.test(rawVal)) {
      let bits = Number.parseInt(rawVal, 16);
      let count = 0;
      while (bits > 0) {
        count += bits & 1;
        bits >>= 1;
      }
      if (count > 0) return count;
      continue;
    }
    if (/^\d+$/.test(rawVal)) {
      const n = Number.parseInt(rawVal, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * Parse a DASH .mpd XML manifest into structured video/audio/subtitle tracks and DRM metadata.
 * @param {string} xmlText
 * @param {string} baseUrl
 * @returns {{
 *   type: 'dash',
 *   isLive: boolean,
 *   drmProtected: boolean,
 *   drmSchemes: string[],
 *   totalDuration: number,
 *   videoTracks: Array,
 *   audioTracks: Array,
 *   subtitleTracks: Array
 * }}
 */
export function parseMpd(xmlText, baseUrl) {
  const mpdNode = parseXml(xmlText);
  if (!mpdNode || mpdNode.localName !== 'MPD') {
    return {
      type: 'dash',
      isLive: false,
      drmProtected: false,
      drmSchemes: [],
      totalDuration: 0,
      videoTracks: [],
      audioTracks: [],
      subtitleTracks: []
    };
  }

  const isLive = (mpdNode.attrs.type || '').toLowerCase() === 'dynamic';
  const mpdDuration = parseIsoDuration(mpdNode.attrs.mediaPresentationDuration);
  const mpdBaseUrl = resolveNodeBaseUrl(mpdNode, baseUrl || '');

  const videoTracks = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const seenSubtitleKeys = new Set();
  const allDrmSchemes = new Set();
  let anyDrmProtected = false;
  let accumulatedPeriodDuration = 0;

  const periods = getChildren(mpdNode, 'Period');
  for (const period of periods) {
    const periodBaseUrl = resolveNodeBaseUrl(period, mpdBaseUrl);
    const periodDuration = parseIsoDuration(period.attrs.duration) || mpdDuration;
    if (periodDuration > 0) {
      accumulatedPeriodDuration += periodDuration;
    }

    const periodCp = getChildren(period, 'ContentProtection');
    const periodSegTemplate = getChild(period, 'SegmentTemplate');
    const periodSegList = getChild(period, 'SegmentList');
    const periodSegBase = getChild(period, 'SegmentBase');

    const adaptationSets = getChildren(period, 'AdaptationSet');
    for (const adapt of adaptationSets) {
      const adaptBaseUrl = resolveNodeBaseUrl(adapt, periodBaseUrl);
      const adaptMime = (adapt.attrs.mimeType || '').toLowerCase();
      const adaptContentType = (adapt.attrs.contentType || '').toLowerCase();
      const adaptCodecs = adapt.attrs.codecs || '';
      const adaptLang = adapt.attrs.lang || '';

      const adaptCp = periodCp.concat(getChildren(adapt, 'ContentProtection'));
      const adaptSegTemplate = getChild(adapt, 'SegmentTemplate');
      const adaptSegList = getChild(adapt, 'SegmentList');
      const adaptSegBase = getChild(adapt, 'SegmentBase');

      const representations = getChildren(adapt, 'Representation');
      for (const rep of representations) {
        const repBaseUrl = resolveNodeBaseUrl(rep, adaptBaseUrl);
        const mimeType = (rep.attrs.mimeType || adaptMime || '').toLowerCase();
        const codecs = rep.attrs.codecs || adaptCodecs || '';
        const bandwidth = Number(rep.attrs.bandwidth) || 0;
        const width = Number(rep.attrs.width) || Number(adapt.attrs.width) || 0;
        const height = Number(rep.attrs.height) || Number(adapt.attrs.height) || 0;
        const id = rep.attrs.id || `${adaptContentType || 'track'}_${bandwidth || videoTracks.length + audioTracks.length}`;

        const isVideo =
          adaptContentType === 'video' ||
          mimeType.startsWith('video/') ||
          (width > 0 && !mimeType.startsWith('audio/') && adaptContentType !== 'audio');
        const isAudio =
          !isVideo &&
          (adaptContentType === 'audio' || mimeType.startsWith('audio/'));

        if (!isVideo && !isAudio) {
          if (subtitleTracks.length >= MAX_SUBTITLE_TRACKS) continue;

          const baseMime = mimeType.split(';')[0].trim();
          const codecsLower = codecs.toLowerCase();
          if (
            baseMime === 'application/mp4' ||
            baseMime === 'application/ttml+xml' ||
            baseMime === 'text/xml' ||
            baseMime === 'application/xml' ||
            /(?:wvtt|stpp|ttml|dfxp)/.test(codecsLower)
          ) {
            continue;
          }

          const isTextCandidate =
            SUBTITLE_PLAIN_MIMES.has(baseMime) ||
            adaptContentType === 'text' ||
            baseMime.startsWith('text/');
          if (!isTextCandidate) continue;

          const repCp = adaptCp.concat(getChildren(rep, 'ContentProtection'));
          const cpResult = inspectContentProtection(repCp);
          if (cpResult.drmProtected) continue;

          const repSegTemplate = getChild(rep, 'SegmentTemplate');
          const repSegList = getChild(rep, 'SegmentList');
          const hasOwnSubSegments = Boolean(adaptSegTemplate || repSegTemplate || adaptSegList || repSegList);
          const hasExplicitBaseUrl = Boolean(getChild(rep, 'BaseURL') || getChild(adapt, 'BaseURL'));

          const lang = (rep.attrs.lang || adaptLang || '').trim();
          const labelEl = getChild(rep, 'Label') || getChild(adapt, 'Label');
          const { kind, forced } = parseSubtitleRole(adapt, rep);
          const label = (
            (labelEl && labelEl.text ? labelEl.text : '') ||
            rep.attrs.label ||
            adapt.attrs.label ||
            lang ||
            (kind === 'captions' ? 'Captions' : 'Subtitles')
          ).trim();

          let primaryUrl = null;
          let extraSegments = null;
          let isSrt = baseMime === 'text/srt' || baseMime === 'text/x-srt' || baseMime === 'application/x-subrip';

          if (hasOwnSubSegments) {
            if (isLive) continue;
            const subTemplate = mergeSegmentNodes([adaptSegTemplate, repSegTemplate]);
            const subList = mergeSegmentNodes([adaptSegList, repSegList]);
            const { initSegment: subInit, segments: subSegs } = buildTrackSegments({
              repId: rep.attrs.id || `sub_${subtitleTracks.length}`,
              bandwidth,
              repBaseUrl,
              periodDuration,
              segmentTemplate: subTemplate,
              segmentList: subList,
              segmentBase: null
            });
            if (subInit || subSegs.length === 0 || subSegs.length > MAX_SUBTITLE_SEGMENTS) continue;

            const cleanSegs = [];
            let allValid = true;
            let allSrtExt = true;
            let allPlainExt = true;
            for (const seg of subSegs) {
              if (seg.byteRange) {
                allValid = false;
                break;
              }
              const safeSegUrl = resolveSafeSubtitleUrl(seg.uri);
              if (!safeSegUrl) {
                allValid = false;
                break;
              }
              const segExt = getSubtitleUrlExt(safeSegUrl);
              if (NON_TEXT_SUBTITLE_EXTS.has(segExt)) {
                allValid = false;
                break;
              }
              if (segExt !== 'srt') allSrtExt = false;
              if (segExt !== 'vtt' && segExt !== 'srt') allPlainExt = false;
              cleanSegs.push({ uri: safeSegUrl, duration: seg.duration || 0 });
            }
            if (!allValid) continue;
            if (!SUBTITLE_PLAIN_MIMES.has(baseMime) && !allPlainExt) continue;
            if (allSrtExt && cleanSegs.length > 0) isSrt = true;

            primaryUrl = cleanSegs[0].uri;
            if (cleanSegs.length > 1) {
              extraSegments = cleanSegs;
            }
          } else if (hasExplicitBaseUrl) {
            const safeUrl = resolveSafeSubtitleUrl(repBaseUrl);
            if (!safeUrl) continue;
            const ext = getSubtitleUrlExt(safeUrl);
            if (NON_TEXT_SUBTITLE_EXTS.has(ext)) continue;
            if (!SUBTITLE_PLAIN_MIMES.has(baseMime) && ext !== 'vtt' && ext !== 'srt') continue;
            if (ext === 'srt') isSrt = true;
            primaryUrl = safeUrl;
          } else {
            continue;
          }

          const dedupeKey = extraSegments ? `${primaryUrl}|${extraSegments.length}` : primaryUrl;
          if (seenSubtitleKeys.has(dedupeKey)) continue;
          seenSubtitleKeys.add(dedupeKey);

          const subId = rep.attrs.id || `dash_sub_${subtitleTracks.length}`;
          subtitleTracks.push({
            id: subId,
            lang,
            label,
            url: primaryUrl,
            format: isSrt ? 'srt' : 'vtt',
            mimeType: baseMime || (isSrt ? 'application/x-subrip' : 'text/vtt'),
            ...(kind ? { kind } : {}),
            ...(forced ? { forced: true } : {}),
            ...(extraSegments ? { segments: extraSegments } : {})
          });
          continue;
        }

        const repCp = adaptCp.concat(getChildren(rep, 'ContentProtection'));
        const cpResult = inspectContentProtection(repCp);
        if (cpResult.drmProtected) {
          anyDrmProtected = true;
          for (const scheme of cpResult.schemes) {
            allDrmSchemes.add(scheme);
          }
        }

        const mergedTemplate = mergeSegmentNodes([periodSegTemplate, adaptSegTemplate, getChild(rep, 'SegmentTemplate')]);
        const mergedList = mergeSegmentNodes([periodSegList, adaptSegList, getChild(rep, 'SegmentList')]);
        const mergedBase = mergeSegmentNodes([periodSegBase, adaptSegBase, getChild(rep, 'SegmentBase')]);

        const { initSegment, segments } = buildTrackSegments({
          repId: id,
          bandwidth,
          repBaseUrl,
          periodDuration,
          segmentTemplate: mergedTemplate,
          segmentList: mergedList,
          segmentBase: mergedBase
        });

        const container = mimeType.includes('webm') ? 'webm' : 'mp4';

        if (isVideo) {
          const qualityLabel = height
            ? `${height}p`
            : (bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Stream');
          const frameRate = parseDashFrameRate(rep.attrs.frameRate || adapt.attrs.frameRate || '');
          const hdrProps = getChildren(adapt, 'SupplementalProperty')
            .concat(
              getChildren(adapt, 'EssentialProperty'),
              getChildren(rep, 'SupplementalProperty'),
              getChildren(rep, 'EssentialProperty')
            );
          const hdr = detectDashHdr(hdrProps);
          const codecFamily = formatCodecFamily(codecs);
          const detailLabel = buildQualityDetailLabel({
            height,
            frameRate,
            hdr,
            codecFamily,
            bandwidth,
            qualityLabel
          });
          videoTracks.push({
            id,
            width,
            height,
            frameRate,
            hdr,
            codecFamily,
            bandwidth,
            qualityLabel,
            detailLabel,
            codecs,
            mimeType: mimeType || `video/${container}`,
            container,
            initSegment,
            segments
          });
        } else {
          audioTracks.push({
            id,
            lang: rep.attrs.lang || adaptLang || '',
            bandwidth,
            channels: parseDashAudioChannels(adapt, rep),
            codecs,
            mimeType: mimeType || `audio/${container}`,
            container,
            initSegment,
            segments
          });
        }
      }
    }
  }

  videoTracks.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  audioTracks.sort((a, b) => b.bandwidth - a.bandwidth);

  let totalDuration = mpdDuration || accumulatedPeriodDuration;
  if (!totalDuration && videoTracks.length > 0) {
    totalDuration = videoTracks[0].segments.reduce((sum, s) => sum + (s.duration || 0), 0);
  } else if (!totalDuration && audioTracks.length > 0) {
    totalDuration = audioTracks[0].segments.reduce((sum, s) => sum + (s.duration || 0), 0);
  }

  return {
    type: 'dash',
    isLive,
    drmProtected: anyDrmProtected,
    drmSchemes: Array.from(allDrmSchemes),
    totalDuration,
    videoTracks,
    audioTracks,
    subtitleTracks
  };
}

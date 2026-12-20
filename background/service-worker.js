import { initDevReloader, setDevReloadEnabled } from './dev-reloader.js';
import { parseMpd } from './dash-utils.js';
import {
  classifyHlsPlaylistRole,
  classifyMediaRequest,
  cleanVideoTitle,
  estimateHlsBytes,
  extractAudioBitrateHint,
  getDedupeKey,
  getHlsAssetGroupKey,
  getNameFromUrl,
  isGenericTitle,
  parseContentRangeTotal,
  parseM3u8,
  reconcileHlsItems,
  sanitizeFilename,
  sanitizeThumbnailUrl
} from './media-utils.js';

const STORAGE_KEYS = {
  TAB_MEDIA: 'tabMedia',
  TAB_META: 'tabMeta',
  JOBS: 'downloadJobs',
  BLOB_MAP: 'blobDownloadMap',
  SETTINGS: 'userSettings'
};

const DEFAULT_SETTINGS = {
  subfolder: 'FreeVideoDownloader',
  saveAs: false,
  autoReload: true
};

const MAX_ITEMS_PER_TAB = 80;
const NATIVE_HOST_NAME = 'com.freevideodownloader.companion';
const ACTIVE_JOB_STATUSES = new Set([
  'preparing',
  'downloading',
  'assembling',
  'remuxing',
  'saving'
]);

const DNR_RULE_ID_MIN = 10000;
const DNR_RULE_ID_MAX = 19999;
const MAX_HEADER_CACHE = 500;
const MAX_PROBED_URLS = 500;
const MAX_HLS_RELATION_CACHE = 500;
const MAX_HLS_AUDIO_GROUPS = 200;

// In-tick promise chain to serialize chrome.storage.session updates without losing concurrent events.
// Never caches state across service worker restarts — every operation reads fresh from chrome.storage.
let storageQueue = Promise.resolve();
function serializeStorageOp(fn) {
  const next = storageQueue.then(fn, fn);
  storageQueue = next.catch(() => {});
  return next;
}

const probingUrls = new Set();
const nativePorts = new Map();

// Bounded in-memory request header caches populated by webRequest.onBeforeSendHeaders
const requestHeadersByUrl = new Map();
const requestHeadersByTabHost = new Map();
const requestHeadersByHost = new Map();
const tabLatestHeaders = new Map();

// Bounded in-memory HLS master->child & sibling audio caches (survives SPA clearTabMedia)
const knownHlsChildren = new Map();
const knownHlsAudioByGroup = new Map();

let cachedCompanionStatus = null;
let nextDnrRuleId = DNR_RULE_ID_MIN;
const activeDnrRuleIds = new Set();
const jobDnrRuleIds = new Map();
const downloadDnrRuleIds = new Map();

function setBoundedMap(map, key, value, maxSize = MAX_HEADER_CACHE) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, value);
}

function recordHlsAudioCandidate(url) {
  const groupKey = getHlsAssetGroupKey(url);
  if (!groupKey) return;
  const bitrate = extractAudioBitrateHint(url);
  const existing = knownHlsAudioByGroup.get(groupKey);
  if (!existing || bitrate >= existing.bitrate) {
    setBoundedMap(
      knownHlsAudioByGroup,
      groupKey,
      { url, bitrate, dedupeKey: getDedupeKey(url) },
      MAX_HLS_AUDIO_GROUPS
    );
  }
}

function recordMasterHlsRelations(masterUrl, parsed) {
  if (!masterUrl || !parsed || parsed.type !== 'master') return {};
  const masterDedupeKey = getDedupeKey(masterUrl);
  const relationsPatch = {};

  for (const track of parsed.audioTracks || []) {
    if (!track?.uri) continue;
    const childKey = getDedupeKey(track.uri);
    const entry = {
      masterDedupeKey,
      masterUrl,
      role: 'audio',
      audioUri: track.uri
    };
    setBoundedMap(knownHlsChildren, childKey, entry, MAX_HLS_RELATION_CACHE);
    relationsPatch[childKey] = entry;
    recordHlsAudioCandidate(track.uri);
  }

  for (const variant of parsed.variants || []) {
    if (!variant?.url) continue;
    const childKey = getDedupeKey(variant.url);
    const entry = {
      masterDedupeKey,
      masterUrl,
      role: 'video',
      audioUri: variant.audioUri || null
    };
    setBoundedMap(knownHlsChildren, childKey, entry, MAX_HLS_RELATION_CACHE);
    relationsPatch[childKey] = entry;
  }

  return relationsPatch;
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name && h.name.toLowerCase() === target) {
      return h.value || '';
    }
  }
  return '';
}

function safeOriginFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.origin;
    }
  } catch {
    // Ignore invalid URLs
  }
  return '';
}

function safeHostFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function recordObservedHeaders(tabId, url, referer, origin) {
  if (!referer && !origin) return;
  const resolvedOrigin = origin || safeOriginFromUrl(referer);
  const entry = {
    referer: referer || '',
    origin: resolvedOrigin,
    tabId,
    updatedAt: Date.now()
  };

  if (url) {
    setBoundedMap(requestHeadersByUrl, getDedupeKey(url), entry);
    const host = safeHostFromUrl(url);
    if (host) {
      setBoundedMap(requestHeadersByHost, host, entry);
      if (typeof tabId === 'number' && tabId >= 0) {
        setBoundedMap(requestHeadersByTabHost, `${tabId}|${host}`, entry);
      }
    }
  }

  if (typeof tabId === 'number' && tabId >= 0) {
    setBoundedMap(tabLatestHeaders, String(tabId), entry);
  }
}

async function resolveRequestHeaders(url, tabId = -1, explicit = null) {
  let referer = explicit?.referer || '';
  let origin = explicit?.origin || '';

  if (url) {
    const byUrl = requestHeadersByUrl.get(getDedupeKey(url));
    if (byUrl) {
      referer = referer || byUrl.referer;
      origin = origin || byUrl.origin;
    }

    const host = safeHostFromUrl(url);
    if (host && typeof tabId === 'number' && tabId >= 0) {
      const byTabHost = requestHeadersByTabHost.get(`${tabId}|${host}`);
      if (byTabHost) {
        referer = referer || byTabHost.referer;
        origin = origin || byTabHost.origin;
      }
    }

    if (host) {
      const byHost = requestHeadersByHost.get(host);
      if (byHost) {
        referer = referer || byHost.referer;
        origin = origin || byHost.origin;
      }
    }
  }

  if (typeof tabId === 'number' && tabId >= 0 && (!referer || !origin)) {
    const byTab = tabLatestHeaders.get(String(tabId));
    if (byTab) {
      referer = referer || byTab.referer;
      origin = origin || byTab.origin;
    }

    if (!referer) {
      try {
        const data = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
        const meta = data[STORAGE_KEYS.TAB_META]?.[String(tabId)];
        if (meta?.lastMainUrl) {
          referer = meta.lastMainUrl;
        }
      } catch {
        // Ignore storage fallback error
      }
    }
  }

  if (referer && !origin) {
    origin = safeOriginFromUrl(referer);
  }

  return { referer, origin };
}

function allocateDnrRuleId() {
  for (let i = 0; i <= DNR_RULE_ID_MAX - DNR_RULE_ID_MIN; i++) {
    const candidate = nextDnrRuleId;
    nextDnrRuleId = candidate >= DNR_RULE_ID_MAX ? DNR_RULE_ID_MIN : candidate + 1;
    if (!activeDnrRuleIds.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function addDnrHeaderRule({ referer, origin, domains = [] }) {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return null;
  const requestHeaders = [];
  if (referer) {
    requestHeaders.push({ header: 'Referer', operation: 'set', value: referer });
  }
  if (origin) {
    requestHeaders.push({ header: 'Origin', operation: 'set', value: origin });
  }
  if (requestHeaders.length === 0) return null;

  const ruleId = allocateDnrRuleId();
  if (ruleId === null) return null;

  const cleanDomains = Array.from(new Set(domains.filter(Boolean)));
  const condition = {
    tabIds: [-1],
    resourceTypes: ['xmlhttprequest', 'other', 'media']
  };

  if (cleanDomains.length > 0) {
    condition.requestDomains = cleanDomains;
  } else {
    condition.urlFilter = '|http';
    if (chrome.runtime?.id) {
      condition.initiatorDomains = [chrome.runtime.id];
    }
  }

  const rule = {
    id: ruleId,
    priority: cleanDomains.length > 0 ? 2 : 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders
    },
    condition
  };

  try {
    activeDnrRuleIds.add(ruleId);
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
    return ruleId;
  } catch {
    activeDnrRuleIds.delete(ruleId);
    return null;
  }
}

async function removeDnrRule(ruleId) {
  if (ruleId == null) return;
  activeDnrRuleIds.delete(ruleId);
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch {
    // Ignore cleanup errors
  }
}

async function cleanupStaleDnrRules() {
  if (!chrome.declarativeNetRequest?.getSessionRules) return;
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const staleIds = rules
      .filter((r) => r.id >= DNR_RULE_ID_MIN && r.id <= DNR_RULE_ID_MAX)
      .map((r) => r.id);
    if (staleIds.length > 0) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: staleIds });
    }
  } catch {
    // Ignore startup DNR cleanup error
  }
}

async function withDnrHeaders(urls, headers, fn, { allowAnyDomain = false } = {}) {
  if (!headers?.referer && !headers?.origin) {
    return fn();
  }
  const domains = allowAnyDomain
    ? []
    : (urls || []).map((u) => safeHostFromUrl(u)).filter(Boolean);
  const ruleId = await addDnrHeaderRule({
    referer: headers.referer,
    origin: headers.origin,
    domains
  });
  try {
    return await fn();
  } finally {
    await removeDnrRule(ruleId);
  }
}

async function registerJobDnrRule(jobId, headers, { urls = [], allowAnyDomain = true } = {}) {
  if (!headers?.referer && !headers?.origin) return null;
  const domains = allowAnyDomain
    ? []
    : urls.map((u) => safeHostFromUrl(u)).filter(Boolean);
  const ruleId = await addDnrHeaderRule({
    referer: headers.referer,
    origin: headers.origin,
    domains
  });
  if (ruleId != null) {
    jobDnrRuleIds.set(jobId, ruleId);
  }
  return ruleId;
}

async function cleanupJobDnrRule(jobId) {
  const ruleId = jobDnrRuleIds.get(jobId);
  if (ruleId != null) {
    jobDnrRuleIds.delete(jobId);
    await removeDnrRule(ruleId);
  }
}

async function getSettings() {
  const data = await chrome.storage.local.get({ [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS });
  const merged = { ...DEFAULT_SETTINGS, ...data[STORAGE_KEYS.SETTINGS] };
  return {
    ...merged,
    autoReload: merged.autoReload !== false
  };
}

function chooseBetterTitle(incoming, existing, pageUrl = '') {
  const cleanIncoming = cleanVideoTitle(incoming, { pageUrl });
  const cleanExisting = cleanVideoTitle(existing, { pageUrl });
  const incomingUsable = Boolean(cleanIncoming) && !isGenericTitle(cleanIncoming);
  const existingUsable = Boolean(cleanExisting) && !isGenericTitle(cleanExisting);

  if (incomingUsable) return cleanIncoming;
  if (existingUsable) return cleanExisting;
  return cleanIncoming || cleanExisting || '';
}

function sanitizeActiveMeta(meta, pageUrl = '') {
  if (!meta || typeof meta !== 'object') return null;
  const cleanedTitle = meta.title ? cleanVideoTitle(meta.title, { pageUrl }) : '';
  return {
    ...meta,
    ...(cleanedTitle ? { title: cleanedTitle } : { title: '' }),
    poster: sanitizeThumbnailUrl(meta.poster),
    frameThumbnail: sanitizeThumbnailUrl(meta.frameThumbnail)
  };
}

function buildDomMediaItem(videoInfo, pageTitle, tabUrl = '') {
  const title = chooseBetterTitle(videoInfo?.title, pageTitle, tabUrl);
  const classified = classifyMediaRequest({
    url: videoInfo.url,
    contentType: videoInfo.mimeType || ''
  });

  if (classified) {
    return {
      id: `${classified.kind}_${classified.dedupeKey}`,
      url: videoInfo.url,
      dedupeKey: classified.dedupeKey,
      kind: classified.kind,
      ext: classified.ext,
      formatLabel: classified.formatLabel,
      mimeType: classified.mimeType,
      sizeBytes: videoInfo.sizeBytes ?? classified.sizeBytes,
      width: videoInfo.width || 0,
      height: videoInfo.height || 0,
      duration: videoInfo.duration ?? null,
      isPlaying: Boolean(videoInfo.isPlaying),
      poster: sanitizeThumbnailUrl(videoInfo.poster),
      frameThumbnail: sanitizeThumbnailUrl(videoInfo.frameThumbnail),
      title,
      referer: tabUrl || '',
      origin: safeOriginFromUrl(tabUrl),
      source: 'dom',
      unclassifiedDom: false,
      detectedAt: Date.now()
    };
  }

  // URL has no clear video/manifest extension and no explicit video MIME yet.
  // Mark as unclassifiedDom so existing network/page-hook HLS or DASH classification is never overwritten,
  // and probe Content-Type asynchronously before locking into direct MP4.
  const dedupeKey = getDedupeKey(videoInfo.url);
  return {
    id: `dom_${dedupeKey}`,
    url: videoInfo.url,
    dedupeKey,
    kind: 'direct',
    ext: '',
    formatLabel: 'VIDEO',
    mimeType: '',
    sizeBytes: videoInfo.sizeBytes ?? null,
    width: videoInfo.width || 0,
    height: videoInfo.height || 0,
    duration: videoInfo.duration ?? null,
    isPlaying: Boolean(videoInfo.isPlaying),
    poster: sanitizeThumbnailUrl(videoInfo.poster),
    frameThumbnail: sanitizeThumbnailUrl(videoInfo.frameThumbnail),
    title,
    referer: tabUrl || '',
    origin: safeOriginFromUrl(tabUrl),
    source: 'dom',
    unclassifiedDom: true,
    detectedAt: Date.now()
  };
}

function buildManifestMediaItem({
  url,
  kind,
  mimeType,
  pageTitle,
  activeTitle = '',
  referer,
  source = 'page-hook'
}) {
  const title = chooseBetterTitle(activeTitle, pageTitle, referer);
  const classified = classifyMediaRequest({ url, contentType: mimeType || '' });
  const resolvedKind =
    kind === 'dash' || classified?.kind === 'dash'
      ? 'dash'
      : 'hls';
  const dedupeKey = classified?.dedupeKey || getDedupeKey(url);
  const resolvedMime =
    classified?.mimeType ||
    mimeType ||
    (resolvedKind === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl');

  return {
    id: `${resolvedKind}_${dedupeKey}`,
    url,
    dedupeKey,
    kind: resolvedKind,
    ext: resolvedKind === 'dash' ? 'mpd' : 'mp4',
    formatLabel: resolvedKind === 'dash' ? 'DASH' : 'HLS',
    mimeType: resolvedMime,
    sizeBytes: null,
    title,
    referer: referer || '',
    origin: safeOriginFromUrl(referer),
    source,
    unclassifiedDom: false,
    detectedAt: Date.now()
  };
}

function buildMseMediaItem(stream, pageTitle, frameId = 0, tabUrl = '', activeTitle = '') {
  const title = chooseBetterTitle(activeTitle, pageTitle, tabUrl);
  const dedupeKey = `mse:${frameId}:${stream.streamId}`;
  return {
    id: `mse_${stream.streamId}_${frameId}`,
    url: tabUrl || `mse://${stream.streamId}`,
    dedupeKey,
    kind: 'mse',
    ext: 'mp4',
    formatLabel: 'MSE',
    mimeType: stream.videoMime || stream.audioMime || 'video/mp4',
    sizeBytes: typeof stream.totalBytes === 'number' && stream.totalBytes > 0 ? stream.totalBytes : null,
    streamId: stream.streamId,
    frameId,
    hasVideo: Boolean(stream.hasVideo),
    hasAudio: Boolean(stream.hasAudio),
    videoMime: stream.videoMime || '',
    audioMime: stream.audioMime || '',
    startedAtZero: Boolean(stream.startedAtZero),
    title,
    source: 'mse',
    unclassifiedDom: false,
    detectedAt: Date.now()
  };
}

function retainTopMediaItems(list, limit = MAX_ITEMS_PER_TAB) {
  if (list.length <= limit) return list;

  const scoreItem = (item) => {
    const playingScore = item.isPlaying ? 4 : 0;
    const kindScore = item.kind === 'mse' ? 1 : 2;
    return playingScore + kindScore;
  };

  return [...list]
    .sort((a, b) => {
      const sDiff = scoreItem(b) - scoreItem(a);
      if (sDiff !== 0) return sDiff;
      const sizeA = a.sizeBytes || a.estimatedSizeBytes || 0;
      const sizeB = b.sizeBytes || b.estimatedSizeBytes || 0;
      if (sizeB !== sizeA) return sizeB - sizeA;
      return (b.detectedAt || 0) - (a.detectedAt || 0);
    })
    .slice(0, limit);
}

async function updateBadge(tabId, count) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#0078D4', tabId });
    await chrome.action.setBadgeText({
      text: count > 0 ? String(Math.min(count, 99)) : '',
      tabId
    });
  } catch {
    // Tab may have closed before badge update completed
  }
}

async function upsertTabMedia(tabId, newItems, metaPatch = null) {
  if (typeof tabId !== 'number' || tabId < 0) return;

  const updatedCount = await serializeStorageOp(async () => {
    const data = await chrome.storage.session.get({
      [STORAGE_KEYS.TAB_MEDIA]: {},
      [STORAGE_KEYS.TAB_META]: {}
    });

    const allMedia = data[STORAGE_KEYS.TAB_MEDIA];
    const allMeta = data[STORAGE_KEYS.TAB_META];
    const key = String(tabId);
    let list = Array.isArray(allMedia[key]) ? [...allMedia[key]] : [];

    for (const rawItem of newItems) {
      let item = rawItem;
      if (item?.kind === 'hls' && item.url && !item.isMasterPlaylist && !item.hlsRole) {
        const inferredRole = classifyHlsPlaylistRole(item.url);
        if (inferredRole === 'audio') {
          recordHlsAudioCandidate(item.url);
          item = { ...item, hlsRole: 'audio' };
        }
      }

      const existingIdx = list.findIndex((x) => x.dedupeKey === item.dedupeKey);
      if (existingIdx >= 0) {
        const prev = list[existingIdx];
        // Never allow an unclassified DOM <video> URL to overwrite a known HLS/DASH/network item's type.
        const preserveType = Boolean(item.unclassifiedDom && !prev.unclassifiedDom);
        list[existingIdx] = {
          ...prev,
          ...item,
          id: preserveType ? prev.id : (item.id || prev.id),
          kind: preserveType ? prev.kind : (item.kind || prev.kind),
          ext: preserveType ? prev.ext : (item.ext ?? prev.ext),
          formatLabel: preserveType ? prev.formatLabel : (item.formatLabel || prev.formatLabel),
          mimeType: preserveType ? prev.mimeType : (item.mimeType || prev.mimeType),
          source: preserveType ? prev.source : (item.source || prev.source),
          unclassifiedDom: preserveType ? false : Boolean(item.unclassifiedDom),
          title: chooseBetterTitle(item.title, prev.title, item.referer || prev.referer || ''),
          referer: item.referer || prev.referer || '',
          origin: item.origin || prev.origin || '',
          sizeBytes: item.sizeBytes ?? prev.sizeBytes,
          estimatedSizeBytes: item.estimatedSizeBytes ?? prev.estimatedSizeBytes ?? null,
          width: item.width || prev.width,
          height: item.height || prev.height,
          duration: item.duration ?? prev.duration,
          isPlaying: item.isPlaying ?? prev.isPlaying,
          isLive: item.isLive ?? prev.isLive ?? false,
          drmProtected: typeof item.drmProtected === 'boolean' ? item.drmProtected : (prev.drmProtected ?? false),
          isMasterPlaylist: typeof item.isMasterPlaylist === 'boolean' ? item.isMasterPlaylist : prev.isMasterPlaylist,
          hlsRole: item.hlsRole || prev.hlsRole,
          hasSeparateAudio: typeof item.hasSeparateAudio === 'boolean' ? item.hasSeparateAudio : prev.hasSeparateAudio,
          audioUrl: item.audioUrl !== undefined ? item.audioUrl : prev.audioUrl,
          poster: sanitizeThumbnailUrl(item.poster) || prev.poster || null,
          frameThumbnail: sanitizeThumbnailUrl(item.frameThumbnail) || prev.frameThumbnail || null,
          detectedAt: Math.max(prev.detectedAt || 0, item.detectedAt || 0)
        };
      } else {
        list.unshift({
          ...item,
          title: cleanVideoTitle(item.title, { pageUrl: item.referer || '' }),
          estimatedSizeBytes: item.estimatedSizeBytes ?? null,
          isLive: item.isLive ?? false,
          drmProtected: Boolean(item.drmProtected),
          poster: sanitizeThumbnailUrl(item.poster) || null,
          frameThumbnail: sanitizeThumbnailUrl(item.frameThumbnail) || null
        });
      }
    }

    const prevMeta = allMeta[key] || {};
    const pageUrlForTitles = metaPatch?.lastMainUrl || prevMeta.lastMainUrl || '';
    const activeCleanTitle = cleanVideoTitle(metaPatch?.activeMeta?.title || '', {
      pageUrl: pageUrlForTitles
    });
    if (activeCleanTitle && !isGenericTitle(activeCleanTitle)) {
      list = list.map((existing) => {
        if (!existing.title || isGenericTitle(existing.title)) {
          return { ...existing, title: activeCleanTitle };
        }
        return existing;
      });
    }

    let mergedHlsRelations = prevMeta.hlsRelations && typeof prevMeta.hlsRelations === 'object'
      ? { ...prevMeta.hlsRelations }
      : {};
    if (metaPatch?.hlsRelations && typeof metaPatch.hlsRelations === 'object') {
      mergedHlsRelations = { ...mergedHlsRelations, ...metaPatch.hlsRelations };
      const relKeys = Object.keys(mergedHlsRelations);
      if (relKeys.length > MAX_HLS_AUDIO_GROUPS) {
        const trimmed = {};
        for (const rk of relKeys.slice(-MAX_HLS_AUDIO_GROUPS)) {
          trimmed[rk] = mergedHlsRelations[rk];
        }
        mergedHlsRelations = trimmed;
      }
    }

    const combinedRelations = { ...mergedHlsRelations };
    for (const [rk, rv] of knownHlsChildren.entries()) {
      combinedRelations[rk] = rv;
    }

    list = reconcileHlsItems(list, combinedRelations, knownHlsAudioByGroup);
    list = retainTopMediaItems(list, MAX_ITEMS_PER_TAB);
    allMedia[key] = list;

    if (metaPatch) {
      const nextMeta = { ...prevMeta, ...metaPatch };
      if ('pageTitle' in metaPatch) {
        nextMeta.pageTitle = chooseBetterTitle(
          metaPatch.pageTitle,
          prevMeta.pageTitle,
          pageUrlForTitles
        );
      }
      if (Object.keys(mergedHlsRelations).length > 0) {
        nextMeta.hlsRelations = mergedHlsRelations;
      }

      if (prevMeta.activeMeta || metaPatch.activeMeta) {
        const prevActive = prevMeta.activeMeta || {};
        const nextActive = metaPatch.activeMeta || {};
        nextMeta.activeMeta = {
          ...prevActive,
          ...nextActive,
          title: chooseBetterTitle(nextActive.title, prevActive.title, pageUrlForTitles),
          poster:
            sanitizeThumbnailUrl(nextActive.poster) ||
            sanitizeThumbnailUrl(prevActive.poster) ||
            null,
          frameThumbnail:
            sanitizeThumbnailUrl(nextActive.frameThumbnail) ||
            sanitizeThumbnailUrl(prevActive.frameThumbnail) ||
            null
        };
      }

      const cleanPageThumb =
        sanitizeThumbnailUrl(metaPatch.pageThumbnail) ||
        sanitizeThumbnailUrl(prevMeta.pageThumbnail) ||
        null;
      if (cleanPageThumb || 'pageThumbnail' in metaPatch || 'pageThumbnail' in prevMeta) {
        nextMeta.pageThumbnail = cleanPageThumb;
      }

      allMeta[key] = nextMeta;
    }

    await chrome.storage.session.set({
      [STORAGE_KEYS.TAB_MEDIA]: allMedia,
      [STORAGE_KEYS.TAB_META]: allMeta
    });

    return list.length;
  });

  await updateBadge(tabId, updatedCount);
}

async function patchTabMediaItem(tabId, dedupeKey, patch) {
  if (typeof tabId !== 'number' || tabId < 0 || !dedupeKey || !patch) return;
  await serializeStorageOp(async () => {
    const data = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_MEDIA]: {} });
    const allMedia = data[STORAGE_KEYS.TAB_MEDIA];
    const key = String(tabId);
    const list = Array.isArray(allMedia[key]) ? [...allMedia[key]] : [];
    const idx = list.findIndex((x) => x.dedupeKey === dedupeKey);
    if (idx < 0) return;
    list[idx] = { ...list[idx], ...patch };
    allMedia[key] = list;
    await chrome.storage.session.set({ [STORAGE_KEYS.TAB_MEDIA]: allMedia });
  });
}

async function removeMseItemsForFrame(tabId, frameId = null) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const updatedCount = await serializeStorageOp(async () => {
    const data = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_MEDIA]: {} });
    const allMedia = data[STORAGE_KEYS.TAB_MEDIA];
    const key = String(tabId);
    const list = Array.isArray(allMedia[key]) ? allMedia[key] : [];
    const filtered = list.filter((item) => {
      if (item.kind !== 'mse') return true;
      if (typeof frameId === 'number' && typeof item.frameId === 'number') {
        return item.frameId !== frameId;
      }
      return false;
    });
    if (filtered.length === list.length) return list.length;
    allMedia[key] = filtered;
    await chrome.storage.session.set({ [STORAGE_KEYS.TAB_MEDIA]: allMedia });
    return filtered.length;
  });
  await updateBadge(tabId, updatedCount);
}

async function clearTabMedia(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  await serializeStorageOp(async () => {
    const data = await chrome.storage.session.get({
      [STORAGE_KEYS.TAB_MEDIA]: {},
      [STORAGE_KEYS.TAB_META]: {}
    });
    const key = String(tabId);
    delete data[STORAGE_KEYS.TAB_MEDIA][key];
    delete data[STORAGE_KEYS.TAB_META][key];
    await chrome.storage.session.set({
      [STORAGE_KEYS.TAB_MEDIA]: data[STORAGE_KEYS.TAB_MEDIA],
      [STORAGE_KEYS.TAB_META]: data[STORAGE_KEYS.TAB_META]
    });
  });
  await updateBadge(tabId, 0);
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (contexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Download and assemble HLS/DASH video segments into a single video file.'
  });
}

async function updateDownloadJob(jobId, patch) {
  return serializeStorageOp(async () => {
    const data = await chrome.storage.session.get({ [STORAGE_KEYS.JOBS]: {} });
    const jobs = data[STORAGE_KEYS.JOBS];
    const current = jobs[jobId] || { id: jobId };
    jobs[jobId] = { ...current, ...patch, updatedAt: Date.now() };

    const entries = Object.values(jobs).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (entries.length > 12) {
      const trimmed = {};
      for (const item of entries.slice(0, 12)) {
        trimmed[item.id] = item;
      }
      await chrome.storage.session.set({ [STORAGE_KEYS.JOBS]: trimmed });
      return trimmed[jobId];
    }

    await chrome.storage.session.set({ [STORAGE_KEYS.JOBS]: jobs });
    return jobs[jobId];
  });
}

// --- Native Messaging Client (FFmpeg Companion) ---

async function checkCompanionStatus(forceRefresh = false) {
  if (!forceRefresh && cachedCompanionStatus) {
    const cacheTtlMs = cachedCompanionStatus.status?.connected ? 8000 : 1500;
    if (Date.now() - cachedCompanionStatus.checkedAt < cacheTtlMs) {
      return cachedCompanionStatus.status;
    }
  }

  if (!chrome.runtime?.connectNative) {
    const status = { connected: false, error: 'Native messaging permission unavailable.' };
    cachedCompanionStatus = { checkedAt: Date.now(), status };
    return status;
  }

  const status = await new Promise((resolve) => {
    let settled = false;
    let port = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        port?.disconnect();
      } catch {
        // Ignore disconnect error
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ connected: false, error: 'FFmpeg Companion check timed out.' });
    }, 6000);

    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
      port.onMessage.addListener((msg) => {
        if (msg?.ok && msg?.type === 'pong') {
          finish({
            connected: true,
            version: msg.version || '',
            ffmpegPath: msg.ffmpegPath || '',
            ffprobePath: msg.ffprobePath || '',
            ffmpegVersion: msg.ffmpegVersion || '',
            downloadsDir: msg.downloadsDir || ''
          });
        } else {
          finish({
            connected: false,
            error: msg?.error || 'Unexpected response from FFmpeg Companion.'
          });
        }
      });

      port.onDisconnect.addListener(() => {
        const errMsg = chrome.runtime.lastError?.message || 'FFmpeg Companion is not installed.';
        finish({ connected: false, error: errMsg });
      });

      port.postMessage({ type: 'ping' });
    } catch (err) {
      finish({
        connected: false,
        error: err?.message || 'Could not connect to FFmpeg Companion.'
      });
    }
  });

  cachedCompanionStatus = { checkedAt: Date.now(), status };
  return status;
}

function rejectAllPortWaiters(entry, errorMessage) {
  const err = new Error(errorMessage || 'FFmpeg Companion disconnected unexpectedly.');
  if (entry.startWaiter) {
    clearTimeout(entry.startWaiter.timer);
    entry.startWaiter.reject(err);
    entry.startWaiter = null;
  }
  for (const queue of entry.chunkWaiters.values()) {
    for (const waiter of queue) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }
  entry.chunkWaiters.clear();
  if (entry.finishWaiter) {
    clearTimeout(entry.finishWaiter.timer);
    entry.finishWaiter.reject(err);
    entry.finishWaiter = null;
  }
}

function closeNativePort(jobId, { intentional = true } = {}) {
  const entry = nativePorts.get(jobId);
  if (!entry) return;
  if (intentional) entry.closing = true;
  nativePorts.delete(jobId);
  try {
    entry.port.disconnect();
  } catch {
    // Ignore disconnect errors
  }
}

function cancelNativePortJob(jobId, reason = 'Download cancelled.') {
  const entry = nativePorts.get(jobId);
  if (!entry) return;
  entry.cancelled = true;
  try {
    entry.port.postMessage({ type: 'cancel_job', jobId });
  } catch {
    // Ignore post errors on cancel
  }
  rejectAllPortWaiters(entry, reason);
  closeNativePort(jobId, { intentional: true });
}

async function startCompanionJob({
  jobId,
  filename,
  subfolder,
  videoContainer = 'ts',
  hasAudio = false,
  audioContainer
}) {
  if (!chrome.runtime?.connectNative) {
    throw new Error('Native messaging is not available.');
  }

  if (nativePorts.has(jobId)) {
    closeNativePort(jobId, { intentional: true });
  }

  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  const entry = {
    jobId,
    port,
    closing: false,
    cancelled: false,
    finished: false,
    startWaiter: null,
    chunkWaiters: new Map(),
    finishWaiter: null,
    finishPromise: null,
    doneResult: null,
    mseBytes: 0,
    lastMseReport: 0
  };
  nativePorts.set(jobId, entry);

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'job_started' && msg.ok) {
      if (entry.startWaiter) {
        clearTimeout(entry.startWaiter.timer);
        const { resolve } = entry.startWaiter;
        entry.startWaiter = null;
        resolve(msg);
      }
      return;
    }

    if (msg.type === 'chunk_ack' && msg.ok) {
      const queue = entry.chunkWaiters.get(msg.seq);
      if (queue && queue.length > 0) {
        const waiter = queue.shift();
        if (queue.length === 0) entry.chunkWaiters.delete(msg.seq);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
      return;
    }

    if (msg.type === 'job_progress') {
      if (entry.finishWaiter) {
        entry.finishWaiter.resetTimer();
      }
      updateDownloadJob(jobId, {
        status: 'remuxing',
        note: msg.message || 'Remuxing to faststart MP4…'
      }).catch(() => {});
      return;
    }

    if (msg.type === 'job_done' && msg.ok) {
      entry.finished = true;
      const result = {
        ok: true,
        outputPath: msg.outputPath,
        filename: msg.filename,
        byteLength: msg.byteLength,
        warnings: Array.isArray(msg.warnings) ? msg.warnings : []
      };
      entry.doneResult = result;
      updateDownloadJob(jobId, {
        status: 'completed',
        filename: msg.filename,
        outputPath: msg.outputPath,
        bytesDownloaded: msg.byteLength,
        progress: 100,
        note: result.warnings.length > 0
          ? `Faststart MP4 (FFmpeg) — ${result.warnings[0]}`
          : 'Faststart MP4 (FFmpeg)',
        error: null
      }).catch(() => {});
      cleanupJobDnrRule(jobId).catch(() => {});

      if (entry.finishWaiter) {
        clearTimeout(entry.finishWaiter.timer);
        const { resolve } = entry.finishWaiter;
        entry.finishWaiter = null;
        resolve(result);
      }
      closeNativePort(jobId, { intentional: true });
      return;
    }

    if (msg.type === 'job_cancelled') {
      entry.cancelled = true;
      closeNativePort(jobId, { intentional: true });
      return;
    }

    if (msg.ok === false || msg.type === 'error') {
      const errMsg = msg.error || 'FFmpeg Companion reported an error.';
      rejectAllPortWaiters(entry, errMsg);
      updateDownloadJob(jobId, {
        status: 'error',
        error: errMsg
      }).catch(() => {});
      cleanupJobDnrRule(jobId).catch(() => {});
      closeNativePort(jobId, { intentional: true });
    }
  });

  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message || 'FFmpeg Companion disconnected unexpectedly.';
    nativePorts.delete(jobId);
    if (!entry.closing && !entry.finished && !entry.cancelled) {
      rejectAllPortWaiters(entry, errMsg);
      updateDownloadJob(jobId, {
        status: 'error',
        error: errMsg
      }).catch(() => {});
      cleanupJobDnrRule(jobId).catch(() => {});
    }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.startWaiter = null;
      reject(new Error('FFmpeg Companion timed out starting job.'));
    }, 10000);
    entry.startWaiter = { resolve, reject, timer };
    try {
      port.postMessage({
        type: 'start_job',
        jobId,
        filename,
        subfolder: subfolder || '',
        outputFormat: 'mp4',
        videoContainer,
        hasAudio: Boolean(hasAudio),
        ...(audioContainer ? { audioContainer } : {})
      });
    } catch (err) {
      clearTimeout(timer);
      entry.startWaiter = null;
      reject(err);
    }
  });

  return { ok: true };
}

async function writeCompanionChunk({ jobId, track = 'video', partIndex = 0, seq = 0, dataBase64 }) {
  const entry = nativePorts.get(jobId);
  if (!entry || entry.closing || entry.cancelled) {
    throw new Error('FFmpeg Companion job is not active.');
  }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const queue = entry.chunkWaiters.get(seq);
      if (queue) {
        const idx = queue.findIndex((w) => w.timer === timer);
        if (idx >= 0) queue.splice(idx, 1);
        if (queue.length === 0) entry.chunkWaiters.delete(seq);
      }
      reject(new Error(`Timed out waiting for chunk_ack (seq ${seq}).`));
    }, 30000);

    const queue = entry.chunkWaiters.get(seq) || [];
    queue.push({ resolve, reject, timer });
    entry.chunkWaiters.set(seq, queue);

    try {
      entry.port.postMessage({
        type: 'write_chunk',
        jobId,
        track,
        partIndex,
        seq,
        dataBase64
      });
    } catch (err) {
      clearTimeout(timer);
      const q = entry.chunkWaiters.get(seq);
      if (q) {
        const idx = q.findIndex((w) => w.timer === timer);
        if (idx >= 0) q.splice(idx, 1);
        if (q.length === 0) entry.chunkWaiters.delete(seq);
      }
      reject(err);
    }
  });

  if (jobId.startsWith('mse_') && typeof dataBase64 === 'string') {
    entry.mseBytes += Math.floor((dataBase64.length * 3) / 4);
    const now = Date.now();
    if (now - entry.lastMseReport >= 250) {
      entry.lastMseReport = now;
      updateDownloadJob(jobId, {
        status: 'assembling',
        bytesDownloaded: entry.mseBytes,
        note: 'Exporting buffered MSE stream…'
      }).catch(() => {});
    }
  }

  return { ok: true };
}

async function finishCompanionJob(jobId) {
  const entry = nativePorts.get(jobId);
  if (!entry) {
    throw new Error('FFmpeg Companion job is not active.');
  }
  if (entry.doneResult) return entry.doneResult;
  if (entry.finishPromise) return entry.finishPromise;

  entry.finishPromise = new Promise((resolve, reject) => {
    const startTimer = () =>
      setTimeout(() => {
        entry.finishWaiter = null;
        reject(new Error('FFmpeg Companion timed out remuxing video.'));
      }, 300000);

    let timer = startTimer();
    entry.finishWaiter = {
      resolve,
      reject,
      get timer() {
        return timer;
      },
      resetTimer() {
        clearTimeout(timer);
        timer = startTimer();
      }
    };

    updateDownloadJob(jobId, {
      status: 'remuxing',
      note: 'Remuxing to faststart MP4…'
    }).catch(() => {});

    try {
      entry.port.postMessage({ type: 'finish_job', jobId });
    } catch (err) {
      clearTimeout(timer);
      entry.finishWaiter = null;
      reject(err);
    }
  });

  return entry.finishPromise;
}

// --- Network Probing & Inspection ---

function parseContentLengthHeader(headers) {
  const raw = headers.get('content-length');
  if (!raw) return null;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function fetchM3u8(url) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) return null;
  const text = await res.text();
  return parseM3u8(text, res.url || url);
}

async function probeDirectSize(url, headers = null) {
  return withDnrHeaders([url], headers, async () => {
    try {
      const headRes = await fetch(url, { method: 'HEAD', credentials: 'include' });
      if (headRes.ok) {
        const size =
          parseContentRangeTotal(headRes.headers.get('content-range')) ??
          parseContentLengthHeader(headRes.headers);
        if (size !== null) return size;
      }
    } catch {
      // Fall back to Range GET below
    }

    const controller = new AbortController();
    try {
      const rangeRes = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { Range: 'bytes=0-0' },
        signal: controller.signal
      });
      if (rangeRes.ok) {
        const rangeTotal = parseContentRangeTotal(rangeRes.headers.get('content-range'));
        if (rangeTotal !== null) return rangeTotal;
        if (rangeRes.status === 200) {
          return parseContentLengthHeader(rangeRes.headers);
        }
      }
    } catch {
      // Ignore probe errors
    } finally {
      controller.abort();
    }

    return null;
  });
}

async function probeUnclassifiedDomItem(url, headers = null) {
  return withDnrHeaders([url], headers, async () => {
    let contentType = '';
    let contentLength = null;
    let contentRange = null;

    try {
      const headRes = await fetch(url, { method: 'HEAD', credentials: 'include' });
      if (headRes.ok) {
        contentType = headRes.headers.get('content-type') || '';
        contentLength = parseContentLengthHeader(headRes.headers);
        contentRange = headRes.headers.get('content-range');
        const classified = classifyMediaRequest({ url, contentType, contentLength, contentRange });
        if (classified) return classified;
      }
    } catch {
      // Fall back to small Range GET
    }

    const controller = new AbortController();
    try {
      const rangeRes = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { Range: 'bytes=0-1023' },
        signal: controller.signal
      });
      if (rangeRes.ok) {
        contentType = rangeRes.headers.get('content-type') || contentType;
        contentLength = parseContentLengthHeader(rangeRes.headers) ?? contentLength;
        contentRange = rangeRes.headers.get('content-range') || contentRange;

        const classified = classifyMediaRequest({ url, contentType, contentLength, contentRange });
        if (classified) return classified;

        const textSnippet = (await rangeRes.text()).trimStart();
        if (textSnippet.startsWith('#EXTM3U')) {
          return classifyMediaRequest({
            url,
            contentType: 'application/vnd.apple.mpegurl'
          });
        }
        if (textSnippet.startsWith('<MPD') || textSnippet.includes('<MPD')) {
          return classifyMediaRequest({
            url,
            contentType: 'application/dash+xml'
          });
        }
      }
    } catch {
      // Ignore probe failure
    } finally {
      controller.abort();
    }

    return null;
  });
}

async function probeHlsMetadata(url, headers = null) {
  return withDnrHeaders(
    [url],
    headers,
    async () => {
      const parsed = await fetchM3u8(url);
      if (!parsed) return null;

      if (parsed.type === 'master' && parsed.variants.length > 0) {
        const hlsRelations = recordMasterHlsRelations(url, parsed);
        const top = parsed.variants[0];
        let estimatedSizeBytes = null;
        let duration;
        let isLive;
        let drmProtected = false;

        try {
          const subParsed = await fetchM3u8(top.url);
          if (subParsed && subParsed.type === 'media') {
            isLive = Boolean(subParsed.isLive);
            drmProtected = Boolean(subParsed.drmProtected);
            if (!subParsed.isLive) {
              if (subParsed.totalDuration > 0) {
                duration = subParsed.totalDuration;
              }
              estimatedSizeBytes = estimateHlsBytes(top.bandwidth, subParsed.totalDuration);
            }
          }
        } catch {
          // Variant fetch failed; still keep master dimensions if present
        }

        return {
          estimatedSizeBytes,
          duration,
          isLive,
          drmProtected,
          isMasterPlaylist: true,
          hlsRelations,
          hasSeparateAudio: Boolean(top.hasSeparateAudio),
          audioUrl: top.audioUri || null,
          width: top.width || undefined,
          height: top.height || undefined
        };
      }

      if (parsed.type === 'media') {
        const hlsRole = classifyHlsPlaylistRole(url, parsed);
        if (hlsRole === 'audio') {
          recordHlsAudioCandidate(url);
        }

        const isLive = Boolean(parsed.isLive);
        let estimatedSizeBytes = null;
        const duration = !isLive && parsed.totalDuration > 0 ? parsed.totalDuration : undefined;

        if (!isLive && parsed.segments.length > 0) {
          const repSeg = parsed.segments[Math.floor(parsed.segments.length / 2)];
          try {
            const headRes = await fetch(repSeg.uri, { method: 'HEAD', credentials: 'include' });
            if (headRes.ok) {
              const segBytes = parseContentLengthHeader(headRes.headers);
              if (segBytes !== null) {
                estimatedSizeBytes = Math.round(segBytes * parsed.segments.length);
              }
            }
          } catch {
            // Ignore segment HEAD errors
          }
        }

        return {
          estimatedSizeBytes,
          duration,
          isLive,
          isMasterPlaylist: false,
          hlsRole,
          drmProtected: Boolean(parsed.drmProtected)
        };
      }

      return null;
    },
    { allowAnyDomain: true }
  );
}

async function inspectHlsVariants(url, tabId = -1) {
  const headers = await resolveRequestHeaders(url, tabId);
  return withDnrHeaders(
    [url],
    headers,
    async () => {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) {
        throw new Error(`Could not inspect stream (HTTP ${res.status})`);
      }
      const text = await res.text();
      const parsed = parseM3u8(text, res.url || url);

      if (parsed.type === 'master' && parsed.variants.length > 0) {
        recordMasterHlsRelations(url, parsed);
        let totalDuration = 0;
        let isLive = false;
        let drmProtected = false;
        try {
          const subParsed = await fetchM3u8(parsed.variants[0].url);
          if (subParsed && subParsed.type === 'media') {
            totalDuration = subParsed.totalDuration || 0;
            isLive = Boolean(subParsed.isLive);
            drmProtected = Boolean(subParsed.drmProtected);
          }
        } catch {
          // Ignore variant duration lookup failure
        }

        parsed.totalDuration = totalDuration;
        parsed.isLive = isLive;
        parsed.drmProtected = drmProtected;
        parsed.variants = parsed.variants.map((v) => ({
          ...v,
          estimatedSizeBytes: isLive ? null : estimateHlsBytes(v.bandwidth, totalDuration)
        }));
      }

      return parsed;
    },
    { allowAnyDomain: true }
  );
}

async function inspectDashVariants(url, tabId = -1) {
  const headers = await resolveRequestHeaders(url, tabId);
  return withDnrHeaders(
    [url],
    headers,
    async () => {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) {
        throw new Error(`Could not inspect DASH manifest (HTTP ${res.status})`);
      }
      const xmlText = await res.text();
      const parsed = parseMpd(xmlText, res.url || url);

      if (parsed && Array.isArray(parsed.videoTracks)) {
        parsed.videoTracks = parsed.videoTracks.map((v) => ({
          ...v,
          estimatedSizeBytes: parsed.isLive
            ? null
            : estimateHlsBytes(v.bandwidth, parsed.totalDuration)
        }));
      }
      if (parsed && Array.isArray(parsed.audioTracks)) {
        parsed.hasSeparateAudio = parsed.audioTracks.length > 0;
      }
      return parsed;
    },
    { allowAnyDomain: true }
  );
}

async function enrichItemSize(tabId, item) {
  if (!item || !item.url || !item.dedupeKey) return;
  if (typeof tabId !== 'number' || tabId < 0) return;

  const isUnclassifiedDom = Boolean(item.unclassifiedDom);
  const needsDirect = item.kind === 'direct' && item.sizeBytes == null;
  const needsHls = item.kind === 'hls' && item.sizeBytes == null && item.estimatedSizeBytes == null;
  const needsDash = item.kind === 'dash' && item.sizeBytes == null && item.estimatedSizeBytes == null;
  if (!isUnclassifiedDom && !needsDirect && !needsHls && !needsDash) return;

  if (probingUrls.has(item.dedupeKey)) return;
  if (probingUrls.size >= MAX_PROBED_URLS) {
    const oldest = probingUrls.values().next().value;
    probingUrls.delete(oldest);
  }
  probingUrls.add(item.dedupeKey);

  try {
    const headers = await resolveRequestHeaders(item.url, tabId, {
      referer: item.referer,
      origin: item.origin
    });

    let workingItem = item;
    if (isUnclassifiedDom) {
      const classified = await probeUnclassifiedDomItem(item.url, headers);
      if (classified) {
        workingItem = {
          ...item,
          id: `${classified.kind}_${classified.dedupeKey}`,
          kind: classified.kind,
          ext: classified.ext,
          formatLabel: classified.formatLabel,
          mimeType: classified.mimeType,
          sizeBytes: classified.sizeBytes ?? item.sizeBytes,
          unclassifiedDom: false
        };
        await upsertTabMedia(tabId, [workingItem]);
      } else {
        // Fallback to direct MP4 only after probing failed to reveal HLS/DASH
        workingItem = {
          ...item,
          ext: 'mp4',
          formatLabel: 'MP4',
          mimeType: 'video/mp4',
          unclassifiedDom: false
        };
      }
    }

    if (workingItem.kind === 'direct' && workingItem.sizeBytes == null) {
      const sizeBytes = await probeDirectSize(workingItem.url, headers);
      if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0) {
        await upsertTabMedia(tabId, [{ ...workingItem, sizeBytes }]);
      }
      return;
    }

    if (workingItem.kind === 'hls') {
      const meta = await probeHlsMetadata(workingItem.url, headers);
      if (!meta) return;
      const hasInfo =
        meta.estimatedSizeBytes !== null ||
        meta.duration !== undefined ||
        meta.isLive !== undefined ||
        meta.width !== undefined ||
        meta.height !== undefined ||
        typeof meta.isMasterPlaylist === 'boolean' ||
        Boolean(meta.hlsRole) ||
        typeof meta.drmProtected === 'boolean';
      if (hasInfo) {
        await upsertTabMedia(
          tabId,
          [
            {
              ...workingItem,
              estimatedSizeBytes: meta.estimatedSizeBytes ?? null,
              duration: meta.duration,
              isLive: meta.isLive ?? false,
              drmProtected: Boolean(meta.drmProtected),
              isMasterPlaylist: meta.isMasterPlaylist,
              hlsRole: meta.hlsRole,
              hasSeparateAudio: Boolean(meta.hasSeparateAudio),
              audioUrl: meta.audioUrl ?? null,
              width: meta.width,
              height: meta.height
            }
          ],
          meta.hlsRelations ? { hlsRelations: meta.hlsRelations } : null
        );
      }
      return;
    }

    if (workingItem.kind === 'dash') {
      const parsed = await inspectDashVariants(workingItem.url, tabId);
      if (!parsed) return;
      const top = parsed.videoTracks?.[0];
      await upsertTabMedia(tabId, [
        {
          ...workingItem,
          estimatedSizeBytes: top?.estimatedSizeBytes ?? null,
          duration: !parsed.isLive && parsed.totalDuration > 0 ? parsed.totalDuration : undefined,
          isLive: Boolean(parsed.isLive),
          drmProtected: Boolean(parsed.drmProtected),
          hasSeparateAudio: Boolean(parsed.audioTracks?.length > 0),
          width: top?.width || undefined,
          height: top?.height || undefined
        }
      ]);
    }
  } catch {
    // Best-effort enrichment
  }
}

// --- Download Starters ---

async function startDirectDownload({ url, title, ext, tabId }) {
  const settings = await getSettings();
  const cleanedTitle = cleanVideoTitle(title, { pageUrl: url }) || getNameFromUrl(url);
  const filename = sanitizeFilename(
    cleanedTitle,
    ext || 'mp4',
    settings.subfolder
  );

  const headers = await resolveRequestHeaders(url, typeof tabId === 'number' ? tabId : -1);
  const host = safeHostFromUrl(url);
  const ruleId =
    headers.referer || headers.origin
      ? await addDnrHeaderRule({
          referer: headers.referer,
          origin: headers.origin,
          domains: host ? [host] : []
        })
      : null;

  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: Boolean(settings.saveAs)
    });
    if (ruleId != null) {
      downloadDnrRuleIds.set(String(downloadId), ruleId);
    }
    return { downloadId, filename };
  } catch (err) {
    await removeDnrRule(ruleId);
    throw err;
  }
}

async function startHlsDownload({ url, audioUrl = null, title, qualityLabel, tabId = -1 }) {
  const settings = await getSettings();
  const cleanedTitle = cleanVideoTitle(title, { pageUrl: url }) || getNameFromUrl(url);
  const label = qualityLabel
    ? `${cleanedTitle} (${qualityLabel})`
    : cleanedTitle;
  const baseFilename = sanitizeFilename(label, 'mp4', settings.subfolder);
  const jobId = `hls_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  let resolvedAudioUrl = audioUrl || null;
  if (!resolvedAudioUrl) {
    const childKey = getDedupeKey(url);
    resolvedAudioUrl = knownHlsChildren.get(childKey)?.audioUri || null;
    if (!resolvedAudioUrl && typeof tabId === 'number' && tabId >= 0) {
      try {
        const metaData = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
        resolvedAudioUrl = metaData[STORAGE_KEYS.TAB_META]?.[String(tabId)]?.hlsRelations?.[childKey]?.audioUri || null;
      } catch {
        // Ignore storage fallback error
      }
    }
    if (!resolvedAudioUrl) {
      const groupKey = getHlsAssetGroupKey(url);
      resolvedAudioUrl = (groupKey && knownHlsAudioByGroup.get(groupKey)?.url) || null;
    }
  }

  let companion = await checkCompanionStatus();
  if (!companion.connected) {
    companion = await checkCompanionStatus(true);
  }
  const headers = await resolveRequestHeaders(url, typeof tabId === 'number' ? tabId : -1);
  await registerJobDnrRule(jobId, headers, { urls: [url, resolvedAudioUrl].filter(Boolean), allowAnyDomain: true });

  await updateDownloadJob(jobId, {
    id: jobId,
    url,
    filename: baseFilename,
    status: 'preparing',
    progress: 0,
    completedSegments: 0,
    totalSegments: 0,
    bytesDownloaded: 0,
    error: null
  });

  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      jobId,
      url,
      audioUrl: resolvedAudioUrl,
      baseFilename,
      useNativeCompanion: Boolean(companion.connected),
      subfolder: settings.subfolder || ''
    });
  } catch (err) {
    await cleanupJobDnrRule(jobId);
    await updateDownloadJob(jobId, {
      status: 'error',
      error: err?.message || 'Failed to start HLS download.'
    });
    throw err;
  }

  return { jobId, filename: baseFilename };
}

async function startDashDownload({
  url,
  videoTrackId,
  audioTrackId,
  title,
  qualityLabel,
  tabId = -1
}) {
  const settings = await getSettings();
  const cleanedTitle = cleanVideoTitle(title, { pageUrl: url }) || getNameFromUrl(url);
  const label = qualityLabel
    ? `${cleanedTitle} (${qualityLabel})`
    : cleanedTitle;
  const baseFilename = sanitizeFilename(label, 'mp4', settings.subfolder);
  const jobId = `dash_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  let companion = await checkCompanionStatus();
  if (!companion.connected) {
    companion = await checkCompanionStatus(true);
  }
  const headers = await resolveRequestHeaders(url, typeof tabId === 'number' ? tabId : -1);
  await registerJobDnrRule(jobId, headers, { urls: [url], allowAnyDomain: true });

  await updateDownloadJob(jobId, {
    id: jobId,
    url,
    filename: baseFilename,
    status: 'preparing',
    progress: 0,
    completedSegments: 0,
    totalSegments: 0,
    bytesDownloaded: 0,
    error: null
  });

  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      jobId,
      url,
      videoTrackId: videoTrackId || undefined,
      audioTrackId: audioTrackId || undefined,
      baseFilename,
      useNativeCompanion: Boolean(companion.connected),
      subfolder: settings.subfolder || ''
    });
  } catch (err) {
    await cleanupJobDnrRule(jobId);
    await updateDownloadJob(jobId, {
      status: 'error',
      error: err?.message || 'Failed to start DASH download.'
    });
    throw err;
  }

  return { jobId, filename: baseFilename };
}

async function startMseDownload({ tabId, frameId, streamId, title }) {
  if (typeof tabId !== 'number' || tabId < 0 || !streamId) {
    return { ok: false, error: 'Invalid MSE stream target.' };
  }

  const companion = await checkCompanionStatus(true);
  if (!companion.connected) {
    return {
      ok: false,
      error: companion.error || 'FFmpeg Companion is required to download buffered MSE streams.'
    };
  }

  const data = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_MEDIA]: {} });
  const items = data[STORAGE_KEYS.TAB_MEDIA]?.[String(tabId)] || [];
  const item = items.find((x) => x.kind === 'mse' && x.streamId === streamId);

  const resolvedFrameId = typeof frameId === 'number' ? frameId : (item?.frameId ?? 0);
  const videoMime = item?.videoMime || '';
  const audioMime = item?.audioMime || '';
  const videoContainer = /webm/i.test(videoMime) ? 'webm' : 'mp4';
  const hasAudio = Boolean(item?.hasAudio);
  const audioContainer = hasAudio ? (/webm/i.test(audioMime) ? 'webm' : 'm4a') : undefined;

  const settings = await getSettings();
  const cleanedTitle = cleanVideoTitle(title || item?.title, { pageUrl: item?.url || '' }) || 'mse_video';
  const leafFilename = sanitizeFilename(cleanedTitle, 'mp4', '');
  const displayFilename = settings.subfolder ? `${settings.subfolder}/${leafFilename}` : leafFilename;
  const jobId = `mse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  await updateDownloadJob(jobId, {
    id: jobId,
    url: item?.url || '',
    filename: displayFilename,
    status: 'preparing',
    progress: 0,
    completedSegments: 0,
    totalSegments: 0,
    bytesDownloaded: 0,
    note: 'Starting FFmpeg Companion…',
    error: null
  });

  try {
    await startCompanionJob({
      jobId,
      filename: leafFilename,
      subfolder: settings.subfolder || '',
      videoContainer,
      hasAudio,
      audioContainer
    });
  } catch (err) {
    await updateDownloadJob(jobId, {
      status: 'error',
      error: err?.message || 'Could not start FFmpeg Companion.'
    });
    return { ok: false, error: err?.message || 'Could not start FFmpeg Companion.' };
  }

  await updateDownloadJob(jobId, {
    status: 'assembling',
    note: 'Exporting buffered MSE stream…'
  });

  const sendOptions = typeof resolvedFrameId === 'number' ? { frameId: resolvedFrameId } : undefined;
  chrome.tabs
    .sendMessage(tabId, { type: 'EXPORT_MSE_STREAM', jobId, streamId }, sendOptions)
    .then(async (res) => {
      if (res && res.ok === false) {
        const errMsg = res.error || 'Failed to export MSE stream from page.';
        cancelNativePortJob(jobId, errMsg);
        await updateDownloadJob(jobId, { status: 'error', error: errMsg });
        return;
      }
      if (nativePorts.has(jobId)) {
        await finishCompanionJob(jobId);
      }
    })
    .catch(async (err) => {
      const entry = nativePorts.get(jobId);
      if (entry && !entry.finished) {
        const errMsg = err?.message || 'Lost connection to page frame during MSE export.';
        cancelNativePortJob(jobId, errMsg);
        await updateDownloadJob(jobId, {
          status: 'error',
          error: errMsg
        });
      }
    });

  return { ok: true, jobId, filename: displayFilename };
}

// --- Top-level synchronous MV3 event registrations ---

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS });
  }
  cleanupStaleDnrRules().catch(() => {});
  initDevReloader().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  cleanupStaleDnrRules().catch(() => {});
  initDevReloader().catch(() => {});
});

cleanupStaleDnrRules().catch(() => {});
initDevReloader().catch(() => {});

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const referer = getHeader(details.requestHeaders, 'referer');
    const origin = getHeader(details.requestHeaders, 'origin') || safeOriginFromUrl(details.initiator);
    recordObservedHeaders(details.tabId, details.url, referer, origin);
  },
  {
    urls: ['<all_urls>'],
    types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'other']
  },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;

    const contentType = getHeader(details.responseHeaders, 'content-type');
    const contentLengthRaw = getHeader(details.responseHeaders, 'content-length');
    const contentRange = getHeader(details.responseHeaders, 'content-range');
    const contentLength = contentLengthRaw ? Number(contentLengthRaw) : null;

    const classified = classifyMediaRequest({
      url: details.url,
      contentType,
      contentLength,
      contentRange
    });

    if (!classified) return;

    const observed = requestHeadersByUrl.get(getDedupeKey(details.url));
    const item = {
      id: `${classified.kind}_${classified.dedupeKey}`,
      url: details.url,
      dedupeKey: classified.dedupeKey,
      kind: classified.kind,
      ext: classified.ext,
      formatLabel: classified.formatLabel,
      mimeType: classified.mimeType,
      sizeBytes: classified.sizeBytes,
      referer: observed?.referer || '',
      origin: observed?.origin || '',
      source: 'network',
      unclassifiedDom: false,
      detectedAt: Date.now()
    };

    upsertTabMedia(details.tabId, [item]).catch(() => {});
    if (item.sizeBytes == null) {
      enrichItemSize(details.tabId, item).catch(() => {});
    }
  },
  {
    urls: ['<all_urls>'],
    types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'other']
  },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabMedia(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const activeUrl = changeInfo.url || tab?.url || '';
  if (changeInfo.url) {
    const data = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
    const prevUrl = data[STORAGE_KEYS.TAB_META]?.[String(tabId)]?.lastMainUrl;
    const prevBase = prevUrl ? prevUrl.split('#')[0] : '';
    const nextBase = changeInfo.url.split('#')[0];

    if (prevBase !== nextBase) {
      await clearTabMedia(tabId);
      await upsertTabMedia(tabId, [], { lastMainUrl: changeInfo.url });
    }
  }

  if (changeInfo.title) {
    const cleanTitle = cleanVideoTitle(changeInfo.title, { pageUrl: activeUrl });
    if (cleanTitle && !isGenericTitle(cleanTitle)) {
      await upsertTabMedia(tabId, [], { pageTitle: cleanTitle });
    }
  }
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')) {
    return;
  }

  const directRuleId = downloadDnrRuleIds.get(String(delta.id));
  if (directRuleId != null) {
    downloadDnrRuleIds.delete(String(delta.id));
    removeDnrRule(directRuleId).catch(() => {});
  }

  serializeStorageOp(async () => {
    const data = await chrome.storage.session.get({ [STORAGE_KEYS.BLOB_MAP]: {} });
    const blobMap = data[STORAGE_KEYS.BLOB_MAP];
    const entry = blobMap[String(delta.id)];
    if (!entry) return;

    delete blobMap[String(delta.id)];
    await chrome.storage.session.set({ [STORAGE_KEYS.BLOB_MAP]: blobMap });

    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_REVOKE_BLOB',
      jobId: entry.jobId,
      blobUrl: entry.blobUrl
    }).catch(() => {});

    if (entry.jobId) {
      const jobsData = await chrome.storage.session.get({ [STORAGE_KEYS.JOBS]: {} });
      const jobs = jobsData[STORAGE_KEYS.JOBS];
      if (jobs[entry.jobId]) {
        jobs[entry.jobId] = {
          ...jobs[entry.jobId],
          status: delta.state.current === 'complete' ? 'completed' : 'error',
          error: delta.state.current === 'interrupted' ? 'Browser download was interrupted.' : null,
          updatedAt: Date.now()
        };
        await chrome.storage.session.set({ [STORAGE_KEYS.JOBS]: jobs });
      }
    }
  }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'CONTENT_VIDEOS_FOUND': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: false });
          return;
        }
        const payload = message.payload || {};
        const frameId = sender.frameId ?? 0;
        const tabUrl = sender.tab?.url || payload.pageUrl || '';
        const activeTitle = payload.activeMeta?.title || '';

        const items = [
          ...(payload.videos || []).map((v) => buildDomMediaItem(v, payload.pageTitle, tabUrl)),
          ...(payload.sniffedManifests || []).map((m) =>
            buildManifestMediaItem({
              url: m.url,
              kind: m.kind,
              mimeType: m.mimeType,
              pageTitle: payload.pageTitle || '',
              activeTitle,
              referer: tabUrl,
              source: 'page-hook'
            })
          ),
          ...(payload.hasActiveDrm ? [] : (payload.mseStreams || [])).map((s) =>
            buildMseMediaItem(s, payload.pageTitle || '', frameId, tabUrl, activeTitle)
          )
        ];

        if (payload.hasActiveDrm) {
          await removeMseItemsForFrame(tabId, frameId);
        }

        const metaPatch = {
          pageTitle: cleanVideoTitle(payload.pageTitle || '', { pageUrl: tabUrl }),
          pageThumbnail: sanitizeThumbnailUrl(payload.pageThumbnail),
          activeMeta: sanitizeActiveMeta(payload.activeMeta, tabUrl),
          lastMainUrl: sender.tab?.url || undefined
        };

        if (frameId === 0 || payload.hasBlobVideo) {
          metaPatch.hasBlobVideo = Boolean(payload.hasBlobVideo);
        }
        if (frameId === 0 || payload.hasActiveDrm) {
          metaPatch.hasActiveDrm = Boolean(payload.hasActiveDrm);
          metaPatch.drmKeySystem = payload.hasActiveDrm ? (payload.drmKeySystem || null) : null;
        }

        await upsertTabMedia(tabId, items, metaPatch);

        for (const item of items) {
          if (item.unclassifiedDom || (item.sizeBytes == null && item.estimatedSizeBytes == null)) {
            enrichItemSize(tabId, item).catch(() => {});
          }
        }

        sendResponse({ ok: true });
        return;
      }

      case 'PAGE_MANIFEST_SNIFFED': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: false });
          return;
        }
        const payload = message.payload || message;
        if (!payload?.url) {
          sendResponse({ ok: false });
          return;
        }
        const referer = payload.referer || sender.tab?.url || '';
        recordObservedHeaders(tabId, payload.url, referer, safeOriginFromUrl(referer));

        const item = buildManifestMediaItem({
          url: payload.url,
          kind: payload.kind,
          mimeType: payload.mimeType,
          pageTitle: payload.pageTitle || '',
          activeTitle: payload.activeTitle || '',
          referer,
          source: 'page-hook'
        });

        await upsertTabMedia(tabId, [item]);
        enrichItemSize(tabId, item).catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      case 'PAGE_DRM_DETECTED': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: false });
          return;
        }
        const payload = message.payload || message;
        const hasActiveDrm = Boolean(payload?.hasActiveDrm);
        const frameId = sender.frameId ?? 0;
        if (hasActiveDrm) {
          await removeMseItemsForFrame(tabId, frameId);
        }
        await upsertTabMedia(tabId, [], {
          hasActiveDrm,
          drmKeySystem: hasActiveDrm ? (payload?.keySystem || null) : null
        });
        sendResponse({ ok: true });
        return;
      }

      case 'PAGE_MSE_UPDATED': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: false });
          return;
        }
        const payload = message.payload || message;
        if (!payload?.stream?.streamId) {
          sendResponse({ ok: false });
          return;
        }
        const frameId = sender.frameId ?? 0;
        const item = buildMseMediaItem(
          payload.stream,
          payload.pageTitle || '',
          frameId,
          sender.tab?.url || '',
          payload.activeTitle || ''
        );
        await upsertTabMedia(tabId, [item]);
        sendResponse({ ok: true });
        return;
      }

      case 'GET_TAB_STATE': {
        const tabId = message.tabId;
        const [data, settings, companion] = await Promise.all([
          chrome.storage.session.get({
            [STORAGE_KEYS.TAB_MEDIA]: {},
            [STORAGE_KEYS.TAB_META]: {},
            [STORAGE_KEYS.JOBS]: {}
          }),
          getSettings(),
          checkCompanionStatus()
        ]);
        const key = String(tabId);
        sendResponse({
          items: data[STORAGE_KEYS.TAB_MEDIA][key] || [],
          meta: data[STORAGE_KEYS.TAB_META][key] || {},
          jobs: Object.values(data[STORAGE_KEYS.JOBS] || {}).sort(
            (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
          ),
          settings,
          companion,
          extensionId: chrome.runtime.id
        });
        return;
      }

      case 'CHECK_COMPANION': {
        const companion = await checkCompanionStatus(true);
        sendResponse({ ok: true, ...companion });
        return;
      }

      case 'RESCAN_TAB': {
        const tabId = message.tabId;
        try {
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ['content/content.js']
          });

          const frameResults = await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            func: () =>
              typeof window.__freeVideoDownloaderScan === 'function'
                ? window.__freeVideoDownloaderScan()
                : null
          });

          const tab = await chrome.tabs.get(tabId).catch(() => null);
          const tabUrl = tab?.url || '';

          let mergedItems = [];
          let anyFrameHasBlob = false;
          let anyFrameHasActiveDrm = false;
          let drmKeySystem = null;

          const mergedMeta = {
            hasBlobVideo: false,
            hasActiveDrm: false,
            drmKeySystem: null
          };

          for (const frame of frameResults || []) {
            const p = frame?.result;
            if (!p) continue;
            const frameId = frame.frameId ?? 0;

            const cleanedPageTitle = cleanVideoTitle(p.pageTitle || '', { pageUrl: tabUrl });
            if (cleanedPageTitle && (!mergedMeta.pageTitle || isGenericTitle(mergedMeta.pageTitle))) {
              mergedMeta.pageTitle = chooseBetterTitle(cleanedPageTitle, mergedMeta.pageTitle, tabUrl);
            }
            const cleanPageThumbnail = sanitizeThumbnailUrl(p.pageThumbnail);
            if (cleanPageThumbnail && !mergedMeta.pageThumbnail) {
              mergedMeta.pageThumbnail = cleanPageThumbnail;
            }
            if (p.hasBlobVideo) anyFrameHasBlob = true;
            if (p.hasActiveDrm) {
              anyFrameHasActiveDrm = true;
              if (!drmKeySystem && p.drmKeySystem) {
                drmKeySystem = p.drmKeySystem;
              }
            }
            if (p.activeMeta) {
              const cleanActive = sanitizeActiveMeta(p.activeMeta, tabUrl);
              if (!mergedMeta.activeMeta) {
                mergedMeta.activeMeta = cleanActive;
              } else if (cleanActive) {
                mergedMeta.activeMeta = {
                  ...mergedMeta.activeMeta,
                  title: chooseBetterTitle(cleanActive.title, mergedMeta.activeMeta.title, tabUrl),
                  poster: mergedMeta.activeMeta.poster || cleanActive.poster || null,
                  frameThumbnail:
                    mergedMeta.activeMeta.frameThumbnail || cleanActive.frameThumbnail || null
                };
              }
            }

            const frameActiveTitle = p.activeMeta?.title || '';
            for (const v of p.videos || []) {
              mergedItems.push(buildDomMediaItem(v, p.pageTitle, tabUrl));
            }
            for (const m of p.sniffedManifests || []) {
              mergedItems.push(
                buildManifestMediaItem({
                  url: m.url,
                  kind: m.kind,
                  mimeType: m.mimeType,
                  pageTitle: p.pageTitle || '',
                  activeTitle: frameActiveTitle,
                  referer: tabUrl,
                  source: 'page-hook'
                })
              );
            }
            if (p.hasActiveDrm) {
              await removeMseItemsForFrame(tabId, frameId);
            } else {
              for (const s of p.mseStreams || []) {
                mergedItems.push(
                  buildMseMediaItem(s, p.pageTitle || '', frameId, tabUrl, frameActiveTitle)
                );
              }
            }
          }

          mergedMeta.hasBlobVideo = Boolean(anyFrameHasBlob);
          mergedMeta.hasActiveDrm = Boolean(anyFrameHasActiveDrm);
          mergedMeta.drmKeySystem = anyFrameHasActiveDrm ? drmKeySystem : null;

          await upsertTabMedia(tabId, mergedItems, mergedMeta);
          for (const item of mergedItems) {
            if (item.unclassifiedDom || (item.sizeBytes == null && item.estimatedSizeBytes == null)) {
              enrichItemSize(tabId, item).catch(() => {});
            }
          }
          sendResponse({ ok: true, frames: frameResults?.length || 0 });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Cannot scan restricted page.' });
        }
        return;
      }

      case 'CLEAR_TAB_MEDIA': {
        await clearTabMedia(message.tabId);
        sendResponse({ ok: true });
        return;
      }

      case 'START_DIRECT_DOWNLOAD': {
        const res = await startDirectDownload(message);
        sendResponse({ ok: true, ...res });
        return;
      }

      case 'INSPECT_HLS': {
        const parsed = await inspectHlsVariants(message.url, message.tabId ?? -1);
        if (typeof message.tabId === 'number' && message.tabId >= 0 && typeof parsed?.drmProtected === 'boolean') {
          patchTabMediaItem(message.tabId, getDedupeKey(message.url), {
            drmProtected: parsed.drmProtected
          }).catch(() => {});
        }
        sendResponse({ ok: true, parsed });
        return;
      }

      case 'INSPECT_DASH': {
        const parsed = await inspectDashVariants(message.url, message.tabId ?? -1);
        if (typeof message.tabId === 'number' && message.tabId >= 0 && typeof parsed?.drmProtected === 'boolean') {
          patchTabMediaItem(message.tabId, getDedupeKey(message.url), {
            drmProtected: parsed.drmProtected
          }).catch(() => {});
        }
        sendResponse({ ok: true, parsed });
        return;
      }

      case 'START_HLS_DOWNLOAD': {
        const res = await startHlsDownload(message);
        sendResponse({ ok: true, ...res });
        return;
      }

      case 'START_DASH_DOWNLOAD': {
        const res = await startDashDownload(message);
        sendResponse({ ok: true, ...res });
        return;
      }

      case 'START_MSE_DOWNLOAD': {
        const res = await startMseDownload(message);
        sendResponse(res);
        return;
      }

      case 'CANCEL_HLS_DOWNLOAD': {
        await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_CANCEL_HLS',
          jobId: message.jobId
        }).catch(() => {});

        cancelNativePortJob(message.jobId, 'Download cancelled.');

        await cleanupJobDnrRule(message.jobId);
        await updateDownloadJob(message.jobId, { status: 'cancelled' });
        sendResponse({ ok: true });
        return;
      }

      case 'CLEAR_FINISHED_JOBS': {
        await serializeStorageOp(async () => {
          const data = await chrome.storage.session.get({ [STORAGE_KEYS.JOBS]: {} });
          const remaining = {};
          for (const [id, job] of Object.entries(data[STORAGE_KEYS.JOBS] || {})) {
            if (ACTIVE_JOB_STATUSES.has(job.status)) {
              remaining[id] = job;
            }
          }
          await chrome.storage.session.set({ [STORAGE_KEYS.JOBS]: remaining });
        });
        sendResponse({ ok: true });
        return;
      }

      case 'SAVE_SETTINGS': {
        const current = await getSettings();
        const merged = { ...current, ...(message.settings || {}) };
        const next = {
          ...merged,
          autoReload: merged.autoReload !== false
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
        await setDevReloadEnabled(next.autoReload).catch(() => {});
        sendResponse({ ok: true, settings: next });
        return;
      }

      case 'COMPANION_START_JOB': {
        await startCompanionJob(message);
        sendResponse({ ok: true });
        return;
      }

      case 'COMPANION_CHUNK': {
        await writeCompanionChunk(message);
        sendResponse({ ok: true });
        return;
      }

      case 'COMPANION_FINISH_JOB': {
        const res = await finishCompanionJob(message.jobId);
        sendResponse(res);
        return;
      }

      case 'HLS_PROGRESS': {
        await updateDownloadJob(message.jobId, {
          status: message.status,
          progress: message.progress ?? 0,
          completedSegments: message.completedSegments ?? 0,
          totalSegments: message.totalSegments ?? 0,
          bytesDownloaded: message.bytesDownloaded ?? 0,
          isLive: Boolean(message.isLive),
          ...(message.note ? { note: message.note } : {})
        });
        sendResponse({ ok: true });
        return;
      }

      case 'HLS_READY': {
        await cleanupJobDnrRule(message.jobId);
        const settings = await getSettings();
        const downloadId = await chrome.downloads.download({
          url: message.blobUrl,
          filename: message.filename,
          saveAs: Boolean(settings.saveAs)
        });
        await serializeStorageOp(async () => {
          const data = await chrome.storage.session.get({ [STORAGE_KEYS.BLOB_MAP]: {} });
          const blobMap = data[STORAGE_KEYS.BLOB_MAP];
          blobMap[String(downloadId)] = {
            jobId: message.jobId,
            blobUrl: message.blobUrl
          };
          await chrome.storage.session.set({ [STORAGE_KEYS.BLOB_MAP]: blobMap });
        });
        await updateDownloadJob(message.jobId, {
          status: 'saving',
          filename: message.filename,
          bytesDownloaded: message.byteLength,
          progress: 100,
          ...(message.note ? { note: message.note } : {})
        });
        sendResponse({ ok: true });
        return;
      }

      case 'HLS_ERROR': {
        await cleanupJobDnrRule(message.jobId);
        cancelNativePortJob(message.jobId, message.error || 'Download failed.');
        await updateDownloadJob(message.jobId, {
          status: 'error',
          error: message.error || 'Download failed.'
        });
        sendResponse({ ok: true });
        return;
      }

      case 'HLS_CANCELLED': {
        await cleanupJobDnrRule(message.jobId);
        cancelNativePortJob(message.jobId, 'Download cancelled.');
        await updateDownloadJob(message.jobId, {
          status: 'cancelled'
        });
        sendResponse({ ok: true });
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'Unexpected error' });
  });

  return true;
});

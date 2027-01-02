import { initDevReloader, setDevReloadEnabled } from './dev-reloader.js';
import { parseMpd } from './dash-utils.js';
import { defaults as DEFAULT_SETTINGS, normalizeSettings, planTracks, readSettings, shouldApplySkipIntro } from './download-policy.js';
import { browserState, claimJobs, patchJob, publicJob, settled } from './queue.js';
import { loadSubtitle } from './subtitles.js';
import { makeOutputName, validateExport } from './organize.js';
import { historyKey, readHistoryState, nextHistory, clearedHistory } from './history.js';
import { createMeter } from './rates.js';
import { fetchWithRetry } from '../offscreen/transfer.js';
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
  parseContentDispositionFilename,
  parseContentRangeTotal,
  parseM3u8,
  reconcileHlsItems,
  sanitizeThumbnailUrl
} from './media-utils.js';

const STORAGE_KEYS = {
  SIDECARS: 'subtitleSaves',
  TAB_MEDIA: 'tabMedia',
  TAB_META: 'tabMeta',
  JOBS: 'downloadJobs',
  SETTINGS: 'userSettings'
};

const MAX_ITEMS_PER_TAB = 80;
const measure = createMeter();
const NATIVE_HOST_NAME = 'com.freevideodownloader.companion';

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
    // The session outlives the worker. Reconnect existing rule IDs only to
    // their live owners so finishing or cancelling still removes them.
    const live = new Set(rules.map(rule => rule.id));
    for (const job of Object.values(await readJobs())) {
      if (settled.has(job.status) || !live.has(job.ruleId)) continue;
      activeDnrRuleIds.add(job.ruleId);
      if (job.kind === 'direct') downloadDnrRuleIds.set(String(job.downloadId), job.ruleId);
      else jobDnrRuleIds.set(job.id, job.ruleId);
    }
    const staleIds = rules
      .filter((r) => r.id >= DNR_RULE_ID_MIN && r.id <= DNR_RULE_ID_MAX && !activeDnrRuleIds.has(r.id))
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
  return readSettings(data[STORAGE_KEYS.SETTINGS]);
}

function chooseBetterTitle(incoming, existing, pageUrl = '', siteName = '') {
  const opts = siteName ? { pageUrl, siteName } : { pageUrl };
  const cleanIncoming = cleanVideoTitle(incoming, opts);
  const cleanExisting = cleanVideoTitle(existing, opts);
  const incomingUsable = Boolean(cleanIncoming) && !isGenericTitle(cleanIncoming);
  const existingUsable = Boolean(cleanExisting) && !isGenericTitle(cleanExisting);

  if (incomingUsable) return cleanIncoming;
  if (existingUsable) return cleanExisting;
  return cleanIncoming || cleanExisting || '';
}

function mergeFrameThumbnail(incoming, existing) {
  const nextThumb = sanitizeThumbnailUrl(incoming?.frameThumbnail);
  const prevThumb = sanitizeThumbnailUrl(existing?.frameThumbnail);
  const nextIntro = Boolean(incoming?.isIntroFrame);
  const prevIntro = Boolean(existing?.isIntroFrame);
  const nextTime = typeof incoming?.frameTimeSec === 'number' && Number.isFinite(incoming.frameTimeSec)
    ? incoming.frameTimeSec
    : undefined;
  const prevTime = typeof existing?.frameTimeSec === 'number' && Number.isFinite(existing.frameTimeSec)
    ? existing.frameTimeSec
    : undefined;

  let frameThumbnail = prevThumb || null;
  let isIntroFrame = prevThumb ? prevIntro : false;
  let frameTimeSec = prevThumb ? prevTime : undefined;

  if (nextThumb) {
    if (!prevThumb) {
      frameThumbnail = nextThumb;
      isIntroFrame = nextIntro;
      frameTimeSec = nextTime;
    } else if (prevIntro && !nextIntro) {
      // Post-intro valid frame ALWAYS replaces an intro frame.
      frameThumbnail = nextThumb;
      isIntroFrame = false;
      frameTimeSec = nextTime;
    } else if (!prevIntro && nextIntro) {
      // Intro frame NEVER overwrites an existing valid post-intro frame.
      frameThumbnail = prevThumb;
      isIntroFrame = false;
      frameTimeSec = prevTime;
    } else {
      frameThumbnail = nextThumb;
      isIntroFrame = nextIntro;
      frameTimeSec = nextTime ?? prevTime;
    }
  } else if (prevThumb) {
    frameThumbnail = prevThumb;
    isIntroFrame = prevIntro;
    frameTimeSec = prevTime;
  } else {
    frameThumbnail = null;
    isIntroFrame = false;
    frameTimeSec = nextTime ?? prevTime;
  }

  const result = { frameThumbnail };
  if (typeof incoming?.isIntroFrame === 'boolean' || typeof existing?.isIntroFrame === 'boolean' || isIntroFrame) {
    result.isIntroFrame = isIntroFrame;
  }
  if (frameTimeSec !== undefined) {
    result.frameTimeSec = frameTimeSec;
  }
  return result;
}

function sanitizeActiveMeta(meta, pageUrl = '', siteName = '') {
  if (!meta || typeof meta !== 'object') return null;
  const opts = siteName ? { pageUrl, siteName } : { pageUrl };
  const cleanedTitle = meta.title ? cleanVideoTitle(meta.title, opts) : '';
  const frameInfo = mergeFrameThumbnail(meta, null);
  return {
    ...meta,
    ...(cleanedTitle ? { title: cleanedTitle } : { title: '' }),
    poster: sanitizeThumbnailUrl(meta.poster),
    ...frameInfo
  };
}

function buildDomMediaItem(videoInfo, pageTitle, tabUrl = '', siteName = '') {
  const title = chooseBetterTitle(videoInfo?.title, pageTitle, tabUrl, siteName);
  const frameInfo = mergeFrameThumbnail(videoInfo, null);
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
      subtitleTracks: videoInfo.subtitleTracks || [],
      width: videoInfo.width || 0,
      height: videoInfo.height || 0,
      duration: videoInfo.duration ?? null,
      isPlaying: Boolean(videoInfo.isPlaying),
      poster: sanitizeThumbnailUrl(videoInfo.poster),
      ...frameInfo,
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
    subtitleTracks: videoInfo.subtitleTracks || [],
    width: videoInfo.width || 0,
    height: videoInfo.height || 0,
    duration: videoInfo.duration ?? null,
    isPlaying: Boolean(videoInfo.isPlaying),
    poster: sanitizeThumbnailUrl(videoInfo.poster),
    ...frameInfo,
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
  source = 'page-hook',
  siteName = ''
}) {
  const title = chooseBetterTitle(activeTitle, pageTitle, referer, siteName);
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

function buildMseMediaItem(stream, pageTitle, frameId = 0, tabUrl = '', activeTitle = '', siteName = '') {
  const title = chooseBetterTitle(activeTitle, pageTitle, tabUrl, siteName);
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
    const prevMeta = allMeta[key] || {};
    const patchFrameId = typeof metaPatch?.frameId === 'number' ? metaPatch.frameId : 0;
    const incomingSiteName = typeof metaPatch?.siteName === 'string' ? metaPatch.siteName.trim() : '';
    const resolvedSiteName = patchFrameId === 0
      ? (incomingSiteName || prevMeta.siteName || '')
      : (prevMeta.siteName || incomingSiteName || '');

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
        const mergedFrame = mergeFrameThumbnail(item, prev);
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
          title: chooseBetterTitle(item.title, prev.title, item.referer || prev.referer || '', resolvedSiteName),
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
          subtitleTracks: item.subtitleTracks ?? prev.subtitleTracks,
          poster: sanitizeThumbnailUrl(item.poster) || prev.poster || null,
          ...mergedFrame,
          detectedAt: Math.max(prev.detectedAt || 0, item.detectedAt || 0)
        };
      } else {
        const mergedFrame = mergeFrameThumbnail(item, null);
        list.unshift({
          ...item,
          title: cleanVideoTitle(item.title, {
            pageUrl: item.referer || '',
            ...(resolvedSiteName ? { siteName: resolvedSiteName } : {})
          }),
          estimatedSizeBytes: item.estimatedSizeBytes ?? null,
          isLive: item.isLive ?? false,
          drmProtected: Boolean(item.drmProtected),
          poster: sanitizeThumbnailUrl(item.poster) || null,
          ...mergedFrame
        });
      }
    }

    const pageUrlForTitles = metaPatch?.lastMainUrl || prevMeta.lastMainUrl || '';
    const titleOpts = resolvedSiteName ? { pageUrl: pageUrlForTitles, siteName: resolvedSiteName } : { pageUrl: pageUrlForTitles };
    const activeCleanTitle = cleanVideoTitle(metaPatch?.activeMeta?.title || '', titleOpts);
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
      const { frameId: _ignoredFrameId, ...cleanPatch } = metaPatch;
      const nextMeta = { ...prevMeta, ...cleanPatch };
      if (resolvedSiteName) {
        nextMeta.siteName = resolvedSiteName;
      }
      if ('pageTitle' in metaPatch) {
        const prevTitle = prevMeta.pageTitle || '';
        const prevUsable = Boolean(prevTitle) && !isGenericTitle(prevTitle);
        if (patchFrameId === 0 || !prevUsable) {
          nextMeta.pageTitle = chooseBetterTitle(
            metaPatch.pageTitle,
            prevMeta.pageTitle,
            pageUrlForTitles,
            resolvedSiteName
          );
        } else {
          nextMeta.pageTitle = prevTitle;
        }
        if (patchFrameId === 0) {
          const cleanMain = cleanVideoTitle(metaPatch.pageTitle, titleOpts);
          if (cleanMain && !isGenericTitle(cleanMain)) {
            nextMeta.mainFrameTitle = cleanMain;
          }
        }
      }
      if ('mainFrameTitle' in metaPatch && patchFrameId === 0) {
        const cleanMain = cleanVideoTitle(metaPatch.mainFrameTitle, titleOpts);
        if (cleanMain && !isGenericTitle(cleanMain)) {
          nextMeta.mainFrameTitle = cleanMain;
        }
      }
      if (Object.keys(mergedHlsRelations).length > 0) {
        nextMeta.hlsRelations = mergedHlsRelations;
      }

      if (prevMeta.activeMeta || metaPatch.activeMeta) {
        const prevActive = prevMeta.activeMeta || {};
        const nextActive = metaPatch.activeMeta || {};
        const mergedActiveFrame = mergeFrameThumbnail(nextActive, prevActive);
        nextMeta.activeMeta = {
          ...prevActive,
          ...nextActive,
          title: chooseBetterTitle(nextActive.title, prevActive.title, pageUrlForTitles, resolvedSiteName),
          poster:
            sanitizeThumbnailUrl(nextActive.poster) ||
            sanitizeThumbnailUrl(prevActive.poster) ||
            null,
          ...mergedActiveFrame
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

let creatingOffscreen;
async function ensureOffscreenDocument() {
  creatingOffscreen ??= (async () => {
    const contexts = await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']});
    if (contexts.length) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Download and assemble HLS/DASH video segments into a single video file.'
    });
  })().finally(() => { creatingOffscreen = null; });
  await creatingOffscreen;
}

function mergeJobWarnings(existing, incoming = []) {
  const base = String(existing || '').trim();
  const parts = base ? [base] : [];
  for (const raw of incoming) {
    const text = String(raw || '').trim();
    if (!text) continue;
    if (parts.some(p => p === text || p.includes(text))) continue;
    parts.push(text);
  }
  return parts.join(' ');
}

async function updateDownloadJob(jobId, patch) {
  const job = await editJobs(jobs => {
    let resolved = patch;
    if (patch && Array.isArray(patch.appendWarnings)) {
      const { appendWarnings, ...rest } = patch;
      resolved = { ...rest, warning: mergeJobWarnings(jobs[jobId]?.warning, appendWarnings) };
    }
    const next = patchJob(jobs, jobId, resolved);
    if (next) Object.assign(next, measure(next));
    return next;
  });
  if (job && settled.has(job.status)) {
    if (job.status === 'completed' && job.historyKey) {
      await serializeStorageOp(async () => {
        const data = await chrome.storage.local.get({userSettings:{},downloadHistory:null});
        if (!data.userSettings?.historyEnabled) return;
        const state = readHistoryState(data);
        const next = nextHistory(state, job);
        if (next !== state) await chrome.storage.local.set({downloadHistory:next});
      }).catch(() => {}); // Optional history must not block a saved video.
    }
    if (job.status === 'completed' && job.sidecar) saveSidecar(job).catch(() => {});
    pumpQueue().catch(() => {});
  }
  return job;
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
            supportsMkv: msg.supportsMkv === true,
            supportsSubtitles: msg.supportsSubtitles === true,
            supportsAudioExport: msg.supportsAudioExport === true,
            supportsTrim: msg.supportsTrim === true,
            supportsOpenEndTrim: msg.supportsOpenEndTrim === true,
            supportsSmartCut: msg.supportsSmartCut === true,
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
  outputFormat = 'mp4',
  exportOptions = null,
  encodeQuality,
  subtitle = null,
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
        note: [exportOptions?.audioFormat ? exportOptions.audioFormat.toUpperCase() + ' (FFmpeg)' :
          outputFormat === 'mkv' ? 'MKV (FFmpeg)' : 'Faststart MP4 (FFmpeg)', ...result.warnings].join(' · '),
        appendWarnings: result.warnings,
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
        outputFormat,
        ...(exportOptions ? {exportOptions} : {}),
        ...(encodeQuality === 'high' ? { encodeQuality: 'high' } : {}),
        subtitle,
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
      note: 'Finishing video…'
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

async function fetchManifest(url) {
  return fetchWithRetry(url, {
    init: { credentials: 'include' },
    signal: AbortSignal.timeout(25000),
    readBody: response => response.text(),
    makeHttpError: status => `Could not read stream manifest (HTTP ${status})`
  });
}

async function inspectHlsVariants(url, tabId = -1, forDownload = false) {
  const headers = await resolveRequestHeaders(url, tabId);
  return withDnrHeaders(
    [url],
    headers,
    async () => {
      const {res, data:text} = await fetchManifest(url);
      const parsed = parseM3u8(text, res.url || url);

      if (parsed.type === 'master' && parsed.variants.length > 0) {
        recordMasterHlsRelations(url, parsed);
        if (forDownload) return parsed; // Offscreen will inspect the selected rendition.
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
      const {res, data:xmlText} = await fetchManifest(url);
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

async function readJobs() {
  return (await chrome.storage.session.get({ [STORAGE_KEYS.JOBS]: {} }))[STORAGE_KEYS.JOBS];
}

function editJobs(fn) {
  return serializeStorageOp(async () => {
    const jobs = await readJobs();
    const result = fn(jobs);
    if (result != null) await chrome.storage.session.set({ [STORAGE_KEYS.JOBS]: jobs });
    return result;
  });
}

async function pumpQueue() {
  const { maxConcurrent } = await getSettings();
  const claims = await editJobs(jobs => {
    const ready = claimJobs(jobs, maxConcurrent);
    return ready.length ? ready : null;
  });
  for (const job of claims || []) {
    launchJob(job).catch(async err => {
      await cleanupJobDnrRule(job.id);
      await updateDownloadJob(job.id, {status:'error', error:err?.message || 'Download could not start.'});
    }).catch(() => {});
  }
}

const startKinds = new Map([
  ['START_DIRECT_DOWNLOAD','direct'], ['START_HLS_DOWNLOAD','hls'],
  ['START_DASH_DOWNLOAD','dash'], ['START_MSE_DOWNLOAD','mse']
]);

async function allowLocalHistory(tabId) {
  if (chrome.extension?.inIncognitoContext) return false;
  if (!chrome.tabs?.get) return true;
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return Boolean(tab && !tab.incognito);
}

function outputPathFor(request, options, plan = {}) {
  const direct = request.type === 'START_DIRECT_DOWNLOAD' && !request.exportOptions;
  const ext = request.exportOptions?.audioFormat || (direct ? request.ext || 'mp4' : options.outputFormat);
  if (!/^(mp4|m4v|webm|mov|mkv|ogv|flv|avi|3gp|mp3|m4a)$/i.test(ext)) {
    throw new Error('Unsupported output file type.');
  }
  const title = cleanVideoTitle(request.title, {pageUrl:request.url}) || getNameFromUrl(request.url) || 'Video';
  return makeOutputName({
    title, site:request.site || safeHostFromUrl(request.url), quality:plan.qualityLabel || request.qualityLabel ||
      (options.filenameTemplate && request.sourceHeight ? request.sourceHeight + 'p' : ''),
    language:plan.language || '', ext, settings:options, filenameOverride:request.filenameOverride,
    exportOptions:request.exportOptions, date:new Date(request.requestedAt)
  });
}

// Stage a whole selection before a single session write. Closing the popup
// or declining a duplicate warning cannot leave half of a batch queued.
async function enqueue(message) {
  await queueReady;
  const batch = message.type === 'START_BATCH';
  const items = batch ? message.items : [message];
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS_PER_TAB) {
    throw new Error('Select between 1 and 80 videos.');
  }
  const tabId = message.tabId;
  const result = await serializeStorageOp(async () => {
    const [options, session] = await Promise.all([getSettings(),
      chrome.storage.session.get({tabMedia:{},downloadJobs:{}})]);
    const detected = session.tabMedia[String(tabId)] || [];
    const jobs = session.downloadJobs;
    const pending = Object.values(jobs).filter(j => !settled.has(j.status));
    const history = options.historyEnabled && await allowLocalHistory(tabId)
      ? readHistoryState(await chrome.storage.local.get({downloadHistory:null})) : null;
    const staged = [];
    const seen = new Set();
    const now = Date.now();
    for (const item of items) {
      const kind = startKinds.get(item?.type);
      if (!kind || (batch && (kind === 'mse' || (item.tabId != null && item.tabId !== tabId)))) {
        throw new Error('Batch downloads require files or playlists from this tab.');
      }
      const source = detected.find(v => (v.kind === kind || (!batch && !v.kind)) && (kind === 'mse'
        ? v.streamId === item.streamId && v.frameId === item.frameId : v.url === item.url));
      if (batch && !source) throw new Error('The page changed. Rescan before downloading.');
      if (source?.drmProtected || detected.some(v => v.drmProtected && v.url && v.url === item.url)) {
        throw new Error('Protected video cannot be downloaded.');
      }
      if (kind !== 'mse' && !/^https?:\/\//i.test(item.url)) throw new Error('Unsupported video URL.');
      const key = source?.dedupeKey || item.url;
      if (batch && seen.has(key)) continue;
      seen.add(key);
      let exportOptions = validateExport(item.exportOptions);
      if (kind === 'mse' && exportOptions) throw new Error('Choose a file or playlist to export.');
      if (source?.isLive && exportOptions?.trim) throw new Error('Choose an on-demand video for trimming.');
      if (kind === 'mse' && pending.filter(j => !['paused','interrupted'].includes(j.status)).length >= options.maxConcurrent) {
        throw new Error('Buffered video cannot wait in the queue. Try again when a slot is free.');
      }
      const prefs = item.audioLanguage == null ? options : normalizeSettings({...options,audioLanguage:item.audioLanguage});
      const site = safeHostFromUrl(source?.pageUrl || source?.referrer || source?.referer || source?.url);
      let initialWarning = '';
      if (!exportOptions?.trim && item.skipIntroOverride !== 'off' &&
          shouldApplySkipIntro(prefs, site || safeHostFromUrl(item.url))) {
        const sourceDuration = Number(source?.duration);
        if (source?.isLive) {
          initialWarning = 'Skip intro is not applied to live streams.';
        } else if (kind === 'mse') {
          initialWarning = 'Skip intro is not supported for MSE streams; saved uncut.';
        } else if (Number.isFinite(sourceDuration) && sourceDuration > 0 && sourceDuration <= prefs.skipIntroSec) {
          initialWarning = `Skipped intro cut (${prefs.skipIntroSec}s) because video is only ${Math.round(sourceDuration * 10) / 10}s long; saved uncut.`;
        } else {
          exportOptions = {
            audioFormat: exportOptions?.audioFormat || null,
            trim: { start: prefs.skipIntroSec, end: null, mode: prefs.skipIntroMode, autoSkipIntro: true }
          };
        }
      }
      if (exportOptions && prefs.encodeQuality === 'high' && !exportOptions.encodeQuality) {
        exportOptions = { ...exportOptions, encodeQuality: 'high' };
      }
      const request = { ...item, tabId, requestedAt:now, exportOptions, sourceHeight:source?.height,
        site,
        url:kind === 'mse' ? source?.url || '' : item.url,
        subtitleTracks:kind === 'direct' ? source?.subtitleTracks || [] : [],
        ...(initialWarning ? { initialWarning } : {}) };
      const entry = {id:kind + '_' + crypto.randomUUID(), kind, request, options:prefs,
        filename:outputPathFor(request,prefs), queuedAt:now, status:'queued', progress:0};
      if (history && kind !== 'mse') {
        entry.historyKey = await historyKey(request,prefs);
        entry.historyGeneration = history.generation;
      }
      staged.push(entry);
    }
    if (pending.length + staged.length > MAX_ITEMS_PER_TAB) throw new Error('Queue full. Finish or cancel a download first.');
    const repeats = staged.filter(j => j.historyKey && history.entries.some(old => old.id === j.historyKey));
    if (repeats.length && message.allowDuplicate !== true) {
      return {ok:false,duplicate:true,error:repeats.length === 1
        ? 'This selection includes a previously saved video. Download again?'
        : repeats.length + ' selected videos were previously saved. Download them again?'};
    }
    for (const entry of staged) patchJob(jobs,entry.id,entry,now);
    await chrome.storage.session.set({downloadJobs:jobs});
    return {ok:true,staged};
  });
  if (!result.ok) return result;
  await pumpQueue();
  const jobs = await readJobs();
  const waiting = result.staged.filter(j => jobs[j.id]?.status === 'queued').length;
  if (batch) return {ok:true,count:result.staged.length,queued:waiting};
  const [entry] = result.staged;
  return {ok:true,jobId:entry.id,filename:entry.filename,queued:waiting > 0};
}

async function launchJob(job) {
  const {id:jobId, kind} = job;
  const options = readSettings(job.options);
  const request = {type:'START_' + kind.toUpperCase() + '_DOWNLOAD', requestedAt:job.queuedAt || Date.now(), ...job.request};
  if (job.resuming) {
    await resumeClaimed(job);
    return;
  }
  if (kind === 'mse') {
    if (request.initialWarning) await updateDownloadJob(jobId, { warning: request.initialWarning });
    const result = await startMseDownload({ ...request, jobId, settings:options, displayFilename:job.filename });
    if (!result.ok) throw new Error(result.error);
    return;
  }
  const parsed = kind === 'hls' ? await inspectHlsVariants(request.url, request.tabId, true)
    : kind === 'dash' ? await inspectDashVariants(request.url, request.tabId)
    : { subtitleTracks: request.subtitleTracks };
  let exportOptions = request.exportOptions;
  let droppedAutoSkipForLive = false;
  if (exportOptions?.trim?.autoSkipIntro && parsed.isLive) {
    droppedAutoSkipForLive = true;
    exportOptions = exportOptions.audioFormat
      ? {
          audioFormat: exportOptions.audioFormat,
          trim: null,
          ...(exportOptions.encodeQuality === 'high' ? { encodeQuality: 'high' } : {})
        }
      : null;
    request.exportOptions = exportOptions;
  }
  if (exportOptions && options.encodeQuality === 'high' && !exportOptions.encodeQuality) {
    exportOptions = { ...exportOptions, encodeQuality: 'high' };
    request.exportOptions = exportOptions;
  }
  const plan = planTracks(kind, parsed, exportOptions ? {...request,subtitleMode:'off'} : request, options);
  if (droppedAutoSkipForLive) plan.warnings.push('Skip intro is not applied to live streams.');
  if (request.initialWarning) plan.warnings.push(request.initialWarning);
  const companion = kind === 'direct' && !exportOptions ? null : await checkCompanionStatus();
  if (exportOptions?.audioFormat && !companion?.supportsAudioExport) {
    throw new Error('Audio extraction needs the updated FFmpeg Companion.');
  }
  if (exportOptions?.trim?.mode === 'smart') {
    if (!companion?.connected) {
      throw new Error('Smart cut requires the FFmpeg Companion.');
    }
    if (!companion?.supportsSmartCut) {
      throw new Error('Smart cut needs the updated FFmpeg Companion.');
    }
  }
  if (exportOptions?.trim && exportOptions.trim.end === null) {
    if (!companion?.connected) {
      throw new Error(exportOptions.trim.autoSkipIntro
        ? 'Skip intro requires the FFmpeg Companion. Start or install the Companion, or set Skip intro to 0s.'
        : 'Open-ended trimming requires the FFmpeg Companion.');
    }
    if (!companion?.supportsOpenEndTrim) {
      throw new Error(exportOptions.trim.autoSkipIntro
        ? 'Skip intro needs the updated FFmpeg Companion. Re-run install-companion.bat or set Skip intro to 0s.'
        : 'Open-ended trimming needs the updated FFmpeg Companion.');
    }
  } else if (exportOptions?.trim && !companion?.supportsTrim) {
    throw new Error('Trimming needs the updated FFmpeg Companion.');
  }
  if (exportOptions?.trim && parsed.isLive) throw new Error('Choose an on-demand video for trimming.');
  if (!exportOptions?.audioFormat && (kind !== 'direct' || exportOptions) && options.outputFormat === 'mkv' && !companion?.supportsMkv) {
    throw new Error('MKV needs the updated FFmpeg Companion. Choose MP4 or update the companion.');
  }
  const baseFilename = outputPathFor(request,options,plan);
  const settings = {...options, subfolder:baseFilename.split('/').slice(0,-1).join('/')};
  if (exportOptions?.trim && options.subtitleMode !== 'off') {
    plan.warnings.push(exportOptions.trim.autoSkipIntro ? 'Intro skip does not include subtitles.' : 'Clips do not include subtitles.');
  }
  let subtitle = null;
  let sidecar = plan.subtitle;
  if (plan.subtitle && plan.mode === 'embed') {
    if (companion?.supportsSubtitles) {
      try {
        const loaded = await loadSubtitle(plan.subtitle, AbortSignal.timeout(25000));
        if (new TextEncoder().encode(loaded.text).length <= 400000) {
          subtitle = { text:loaded.text, lang:/^[a-zA-Z0-9_-]{1,32}$/.test(loaded.lang) ? loaded.lang : 'und' };
          sidecar = null;
        } else plan.warnings.push('Subtitles too large to embed. Saving separately.');
      } catch {
        plan.warnings.push('Could not prepare subtitles. Saving video only.');
        sidecar = null;
      }
    } else plan.warnings.push('Embedding unavailable here. Saving subtitles separately.');
  }
  await updateDownloadJob(jobId, {
    filename:baseFilename, warning:plan.warnings.join(' '), sidecar:sidecar || null,
    saveAs:options.saveAs && !companion?.connected, subfolder:settings.subfolder,
    ...(droppedAutoSkipForLive ? { request: { ...job.request, exportOptions } } : {})
  });
  const args = { ...request, ...plan, jobId, settings, baseFilename, companion, subtitle };
  if (kind === 'direct' && exportOptions) {
    await ensureOffscreenDocument();
    const ack = await chrome.runtime.sendMessage({
      type:'OFFSCREEN_DOWNLOAD_DIRECT', jobId, url:request.url, baseFilename, exportOptions,
      useNativeCompanion:true, outputFormat:settings.outputFormat, subfolder:settings.subfolder
    });
    if (!ack?.ok) throw new Error(ack?.error || 'File export could not start.');
  } else if (kind === 'direct') {
    const { downloadId, filename } = await startDirectDownload(args);
    await updateDownloadJob(jobId, { downloadId, filename, status:'downloading',
      ruleId:downloadDnrRuleIds.get(String(downloadId)) ?? null });
    await syncBrowserJob(downloadId);
  } else if (kind === 'hls') {
    await startHlsDownload(args);
  } else {
    await startDashDownload(args);
  }
}

// Only save a sidecar after the video has been successfully written. A
// missing subtitle or a declined file dialog must never fail a completed video.
async function saveSidecar(job) {
  let warning = '';
  let blobUrl = null;
  const blobJobId = 'srt_' + job.id;
  try {
    const {text, lang} = await loadSubtitle(job.sidecar, AbortSignal.timeout(25000));
    const suffix = String(lang || '').replace(/[^a-z0-9-]/gi, '').slice(0, 24);
    let name = job.filename.split(/[\\/]/).pop();
    if (job.downloadId != null) {
      const [file] = await chrome.downloads.search({ id:job.downloadId });
      if (file?.filename) name = file.filename.split(/[\\/]/).pop();
    }
    const base = name.replace(/\.[^.]+$/, '') + (suffix ? '.' + suffix : '');
    const filename = (job.subfolder ? job.subfolder + '/' : '') + base + '.srt';
    let url = 'data:application/x-subrip;charset=utf-8,' + encodeURIComponent(text);
    if (url.length > 1024 * 1024) {
      await ensureOffscreenDocument();
      const result = await chrome.runtime.sendMessage({type:'OFFSCREEN_SUBTITLE_BLOB',jobId:blobJobId,text});
      if (!result?.ok || !result.blobUrl) throw new Error('Could not prepare a large subtitle.');
      url = blobUrl = result.blobUrl;
    }
    const id = await chrome.downloads.download({url, filename, saveAs:Boolean(job.saveAs)});
    await serializeStorageOp(async () => {
      const { subtitleSaves } = await chrome.storage.session.get({ [STORAGE_KEYS.SIDECARS]: {} });
      subtitleSaves[id] = { jobId:job.id, blobUrl, blobJobId };
      await chrome.storage.session.set({ [STORAGE_KEYS.SIDECARS]: subtitleSaves });
    });
    blobUrl = null; // Browser now owns the save; release on terminal state.
    await syncSidecar(id);
  } catch {
    if (blobUrl) releaseBlob(blobJobId, blobUrl);
    warning = 'Could not save subtitles. The video was saved.';
  }
  await editJobs(jobs => {
    const saved = jobs[job.id];
    if (!saved) return null;
    delete saved.sidecar;
    saved.warning = [saved.warning, warning].filter(Boolean).join(' ');
    return saved;
  });
}

function releaseBlob(jobId, blobUrl) {
  chrome.runtime.sendMessage({type:'OFFSCREEN_REVOKE_BLOB', jobId, blobUrl}).catch(() => {});
}

async function syncSidecar(id) {
  const { subtitleSaves } = await chrome.storage.session.get({ [STORAGE_KEYS.SIDECARS]: {} });
  if (!subtitleSaves[id]) return;
  const [file] = await chrome.downloads.search({id});
  if (file?.state === 'in_progress') return;
  const entry = await serializeStorageOp(async () => {
    const current = (await chrome.storage.session.get({ [STORAGE_KEYS.SIDECARS]: {} }))[STORAGE_KEYS.SIDECARS];
    const record = current[id];
    if (!record) return null;
    delete current[id];
    await chrome.storage.session.set({ [STORAGE_KEYS.SIDECARS]: current });
    return record;
  });
  if (!entry) return;
  if (entry.blobUrl) releaseBlob(entry.blobJobId, entry.blobUrl);
  if (file?.state !== 'complete') await editJobs(jobs => {
    const saved = jobs[entry.jobId];
    if (!saved) return null;
    saved.warning = 'Subtitle save interrupted. The video was saved.';
    return saved;
  });
}

async function syncBrowserJob(downloadId) {
  const job = Object.values(await readJobs()).find(j => j.downloadId === downloadId && !settled.has(j.status));
  if (!job) return syncSidecar(downloadId);
  const [file] = await chrome.downloads.search({ id:downloadId });
  if (!file) {
    await updateDownloadJob(job.id, {status:'error', error:'The browser no longer has this download.'});
    return;
  }
  const patch = browserState(file);
  if (job.status === 'saving' && file.state === 'in_progress') return;
  if (job.status === 'queued' && job.resuming && ['paused','interrupted'].includes(patch.status)) return;
  if (settled.has(patch.status)) {
    const rule = downloadDnrRuleIds.get(String(downloadId));
    downloadDnrRuleIds.delete(String(downloadId));
    await removeDnrRule(rule);
    if (job.blobUrl) {
      releaseBlob(job.id, job.blobUrl);
      patch.blobUrl = null;
    }
  }
  await updateDownloadJob(job.id, patch);
  if (patch.status === 'paused' || patch.status === 'interrupted') await pumpQueue();
}

async function resumeClaimed(job) {
  try {
    if (job.downloadId != null) {
      await chrome.downloads.resume(job.downloadId);
      await syncBrowserJob(job.downloadId);
    } else {
      const res = await chrome.runtime.sendMessage({type:'OFFSCREEN_RESUME', jobId:job.id});
      if (!res?.ok) throw new Error(res?.error || 'Stream is no longer paused.');
      // The last buffered packet may have already moved the job to finalization.
      await editJobs(jobs => jobs[job.id]?.status === 'preparing'
        ? patchJob(jobs, job.id, {status:'downloading', resuming:false, note:''}) : null);
    }
  } catch (error) {
    if (job.downloadId != null) {
      await syncBrowserJob(job.downloadId);
      await updateDownloadJob(job.id, {warning:'The browser could not resume this download.'});
      return;
    }
    throw error;
  }
}

async function controlJob(jobId, action) {
  await queueReady;
  const job = (await readJobs())[jobId];
  if (!job || !publicJob(job)['can' + action]) throw new Error('This action is not available now.');
  if (action === 'Resume') {
    await editJobs(jobs => {
      if (!jobs[jobId] || !publicJob(jobs[jobId]).canResume) throw new Error('This job is no longer paused.');
      return patchJob(jobs, jobId, {status:'queued', note:'', resuming:true, queuedAt:Date.now()});
    });
  } else if (job.downloadId != null) {
    if (action === 'Pause') await chrome.downloads.pause(job.downloadId);
    else {
      const [file] = await chrome.downloads.search({id:job.downloadId});
      if (file?.state === 'complete') return syncBrowserJob(job.downloadId);
      if (file?.state === 'in_progress') await chrome.downloads.cancel(job.downloadId);
    }
    if (action === 'Cancel') {
      await updateDownloadJob(jobId, {status:'cancelled'});
      const rule = downloadDnrRuleIds.get(String(job.downloadId));
      downloadDnrRuleIds.delete(String(job.downloadId));
      await removeDnrRule(rule);
    } else await syncBrowserJob(job.downloadId);
  } else if (action === 'Pause') {
    const res = await chrome.runtime.sendMessage({type:'OFFSCREEN_PAUSE', jobId});
    if (!res?.ok) throw new Error(res?.error || 'Stream is no longer downloading.');
    await editJobs(jobs => jobs[jobId]?.status === 'downloading'
      ? patchJob(jobs, jobId, {status:'paused', note:''}) : null);
  } else {
    const cancelled = await editJobs(jobs => {
      if (jobs[jobId]?.status !== job.status) throw new Error('Download changed. Try again.');
      return patchJob(jobs, jobId, {status:'cancelled'});
    });
    if (cancelled) measure(cancelled);
    if (cancelled && (job.status !== 'queued' || job.resuming)) {
      await chrome.runtime.sendMessage({type:'OFFSCREEN_CANCEL_HLS', jobId}).catch(() => {});
      cancelNativePortJob(jobId, 'Download cancelled.');
      await cleanupJobDnrRule(jobId);
    }
  }
  await pumpQueue();
}

// On MV3 worker wake reconnect only to jobs the browser or the offscreen
// document can actually confirm. Never restart an unknown transfer twice.
async function restoreQueue() {
  const { subtitleSaves } = await chrome.storage.session.get({ [STORAGE_KEYS.SIDECARS]: {} });
  await Promise.allSettled(Object.keys(subtitleSaves).map(id => syncSidecar(Number(id))));
  const jobs = Object.values(await readJobs());
  for (const job of jobs) {
    if (settled.has(job.status) || job.status === 'queued') continue;
    if (job.downloadId != null) {
      await syncBrowserJob(job.downloadId);
    } else {
      const result = await chrome.runtime.sendMessage({type:'OFFSCREEN_QUERY',jobId:job.id}).catch(() => null);
      if (!result?.active) {
        await cleanupJobDnrRule(job.id);
        await updateDownloadJob(job.id, {status:'error', error:'Transfer interrupted. Start the download again.'});
      } else if (result.paused || ['paused','preparing'].includes(job.status)) {
        await updateDownloadJob(job.id, {status:result.paused ? 'paused' : 'downloading', externalResume:true});
      }
    }
  }
  await pumpQueue();
}

async function startDirectDownload({ url, baseFilename:filename, tabId, settings }) {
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

async function startHlsDownload({ url, audioUrl = null, baseFilename, tabId = -1, jobId, settings, companion, subtitle, exportOptions }) {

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

  const headers = await resolveRequestHeaders(url, typeof tabId === 'number' ? tabId : -1);
  await registerJobDnrRule(jobId, headers, { urls: [url, resolvedAudioUrl].filter(Boolean), allowAnyDomain: true });

  await updateDownloadJob(jobId, {
    ruleId:jobDnrRuleIds.get(jobId) ?? null,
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
    const ack = await chrome.runtime.sendMessage({
      outputFormat: settings.outputFormat,
      subtitle,
      type: 'OFFSCREEN_DOWNLOAD_HLS',
      ...(exportOptions ? {exportOptions} : {}),
      jobId,
      url,
      audioUrl: resolvedAudioUrl,
      baseFilename,
      useNativeCompanion: Boolean(companion.connected),
      subfolder: settings.subfolder || ''
    });
    if (!ack?.ok) throw new Error(ack?.error || 'Stream worker did not start.');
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
  jobId, settings, companion, subtitle,
  url,
  videoTrackId,
  audioTrackId,
  baseFilename,
  exportOptions,
  tabId = -1
}) {

  const headers = await resolveRequestHeaders(url, typeof tabId === 'number' ? tabId : -1);
  await registerJobDnrRule(jobId, headers, { urls: [url], allowAnyDomain: true });

  await updateDownloadJob(jobId, {
    ruleId:jobDnrRuleIds.get(jobId) ?? null,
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
    const ack = await chrome.runtime.sendMessage({
      outputFormat: settings.outputFormat,
      subtitle,
      type: 'OFFSCREEN_DOWNLOAD_DASH',
      ...(exportOptions ? {exportOptions} : {}),
      jobId,
      url,
      videoTrackId: videoTrackId || undefined,
      audioTrackId: audioTrackId || undefined,
      baseFilename,
      useNativeCompanion: Boolean(companion.connected),
      subfolder: settings.subfolder || ''
    });
    if (!ack?.ok) throw new Error(ack?.error || 'Stream worker did not start.');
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

async function startMseDownload({ tabId, frameId, streamId, jobId, settings, displayFilename }) {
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

  if (settings.outputFormat === 'mkv' && !companion.supportsMkv) {
    throw new Error('MKV needs the updated FFmpeg Companion.');
  }
  const leafFilename = displayFilename.split('/').pop();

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
      outputFormat: settings.outputFormat,
      ...(settings.encodeQuality === 'high' ? { encodeQuality: 'high' } : {}),
      subfolder: displayFilename.split('/').slice(0,-1).join('/'),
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

const queueReady = cleanupStaleDnrRules().then(restoreQueue).catch(() => {});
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
    const contentDisposition = getHeader(details.responseHeaders, 'content-disposition');
    const contentLength = contentLengthRaw ? Number(contentLengthRaw) : null;

    const classified = classifyMediaRequest({
      url: details.url,
      contentType,
      contentLength,
      contentRange
    });

    if (!classified) return;

    const dispositionTitle = classified.kind === 'direct' && contentDisposition
      ? parseContentDispositionFilename(contentDisposition)
      : '';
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
      ...(dispositionTitle ? { title: dispositionTitle } : {}),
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
    const data = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
    const prevSiteName = data[STORAGE_KEYS.TAB_META]?.[String(tabId)]?.siteName || '';
    const cleanTitle = cleanVideoTitle(changeInfo.title, {
      pageUrl: activeUrl,
      ...(prevSiteName ? { siteName: prevSiteName } : {})
    });
    if (cleanTitle && !isGenericTitle(cleanTitle)) {
      await upsertTabMedia(tabId, [], { frameId: 0, pageTitle: cleanTitle, mainFrameTitle: cleanTitle });
    }
  }
});

chrome.downloads.onChanged.addListener(delta => {
  if (delta.state || delta.paused || delta.canResume || delta.error) {
    queueReady.then(() => syncBrowserJob(delta.id)).catch(() => {});
  }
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
        const metaStore = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
        const prevMeta = metaStore[STORAGE_KEYS.TAB_META]?.[String(tabId)] || {};
        const rawSiteName = typeof payload.siteName === 'string' ? payload.siteName.trim() : '';
        const effectiveSiteName = frameId === 0
          ? (rawSiteName || prevMeta.siteName || '')
          : (prevMeta.siteName || rawSiteName || '');
        const titleOpts = effectiveSiteName ? { pageUrl: tabUrl, siteName: effectiveSiteName } : { pageUrl: tabUrl };
        const incomingPageTitle = cleanVideoTitle(payload.pageTitle || '', titleOpts);
        const incomingUsable = Boolean(incomingPageTitle) && !isGenericTitle(incomingPageTitle);
        const fallbackInheritedTitle = chooseBetterTitle(
          prevMeta.mainFrameTitle || prevMeta.pageTitle || '',
          sender.tab?.title || '',
          tabUrl,
          effectiveSiteName
        );
        const effectiveItemPageTitle = incomingUsable
          ? incomingPageTitle
          : (fallbackInheritedTitle || incomingPageTitle);

        const items = [
          ...(payload.videos || []).map((v) => buildDomMediaItem(v, effectiveItemPageTitle, tabUrl, effectiveSiteName)),
          ...(payload.sniffedManifests || []).map((m) =>
            buildManifestMediaItem({
              url: m.url,
              kind: m.kind,
              mimeType: m.mimeType,
              pageTitle: effectiveItemPageTitle,
              activeTitle,
              referer: tabUrl,
              source: 'page-hook',
              siteName: effectiveSiteName
            })
          ),
          ...(payload.hasActiveDrm ? [] : (payload.mseStreams || [])).map((s) =>
            buildMseMediaItem(s, effectiveItemPageTitle, frameId, tabUrl, activeTitle, effectiveSiteName)
          )
        ];

        if (payload.hasActiveDrm) {
          await removeMseItemsForFrame(tabId, frameId);
        }

        const metaPatch = {
          frameId,
          pageTitle: effectiveItemPageTitle,
          ...(effectiveSiteName ? { siteName: effectiveSiteName } : {}),
          pageThumbnail: sanitizeThumbnailUrl(payload.pageThumbnail),
          activeMeta: sanitizeActiveMeta(payload.activeMeta, tabUrl, effectiveSiteName),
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
        const frameId = sender.frameId ?? 0;
        const referer = payload.referer || sender.tab?.url || '';
        recordObservedHeaders(tabId, payload.url, referer, safeOriginFromUrl(referer));

        const metaStore = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
        const prevMeta = metaStore[STORAGE_KEYS.TAB_META]?.[String(tabId)] || {};
        const rawSiteName = typeof payload.siteName === 'string' ? payload.siteName.trim() : '';
        const effectiveSiteName = frameId === 0
          ? (rawSiteName || prevMeta.siteName || '')
          : (prevMeta.siteName || rawSiteName || '');
        const titleOpts = effectiveSiteName ? { pageUrl: referer, siteName: effectiveSiteName } : { pageUrl: referer };
        const incomingPageTitle = cleanVideoTitle(payload.pageTitle || '', titleOpts);
        const incomingUsable = Boolean(incomingPageTitle) && !isGenericTitle(incomingPageTitle);
        const fallbackInheritedTitle = chooseBetterTitle(
          prevMeta.mainFrameTitle || prevMeta.pageTitle || '',
          sender.tab?.title || '',
          referer,
          effectiveSiteName
        );
        const effectivePageTitle = incomingUsable
          ? incomingPageTitle
          : (fallbackInheritedTitle || incomingPageTitle);

        const item = buildManifestMediaItem({
          url: payload.url,
          kind: payload.kind,
          mimeType: payload.mimeType,
          pageTitle: effectivePageTitle,
          activeTitle: payload.activeTitle || '',
          referer,
          source: 'page-hook',
          siteName: effectiveSiteName
        });

        const metaPatch = (effectivePageTitle || effectiveSiteName)
          ? {
              frameId,
              ...(effectivePageTitle ? { pageTitle: effectivePageTitle } : {}),
              ...(effectiveSiteName ? { siteName: effectiveSiteName } : {})
            }
          : null;

        await upsertTabMedia(tabId, [item], metaPatch);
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
        const tabUrl = sender.tab?.url || '';
        const metaStore = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
        const prevMeta = metaStore[STORAGE_KEYS.TAB_META]?.[String(tabId)] || {};
        const rawSiteName = typeof payload.siteName === 'string' ? payload.siteName.trim() : '';
        const effectiveSiteName = frameId === 0
          ? (rawSiteName || prevMeta.siteName || '')
          : (prevMeta.siteName || rawSiteName || '');
        const titleOpts = effectiveSiteName ? { pageUrl: tabUrl, siteName: effectiveSiteName } : { pageUrl: tabUrl };
        const incomingPageTitle = cleanVideoTitle(payload.pageTitle || '', titleOpts);
        const incomingUsable = Boolean(incomingPageTitle) && !isGenericTitle(incomingPageTitle);
        const fallbackInheritedTitle = chooseBetterTitle(
          prevMeta.mainFrameTitle || prevMeta.pageTitle || '',
          sender.tab?.title || '',
          tabUrl,
          effectiveSiteName
        );
        const effectivePageTitle = incomingUsable
          ? incomingPageTitle
          : (fallbackInheritedTitle || incomingPageTitle);

        const item = buildMseMediaItem(
          payload.stream,
          effectivePageTitle,
          frameId,
          tabUrl,
          payload.activeTitle || '',
          effectiveSiteName
        );
        const metaPatch = (effectivePageTitle || effectiveSiteName)
          ? {
              frameId,
              ...(effectivePageTitle ? { pageTitle: effectivePageTitle } : {}),
              ...(effectiveSiteName ? { siteName: effectiveSiteName } : {})
            }
          : null;
        await upsertTabMedia(tabId, [item], metaPatch);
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
        const jobs = Object.values(data[STORAGE_KEYS.JOBS] || {}).map(publicJob);
        // downloads.onChanged doesn't emit incremental byte counts. Read
        // them only while a popup is looking, without an onChanged loop.
        await Promise.all(jobs.filter(j => j.kind === 'direct' && j.downloadId != null && j.status === 'downloading').map(async j => {
          const [file] = await chrome.downloads.search({ id:j.downloadId }).catch(() => []);
          if (file?.state === 'in_progress' && !file.paused) {
            j.bytesDownloaded = file.bytesReceived || 0;
            j.totalBytes = file.totalBytes || 0;
            j.progress = browserState(file).progress;
            Object.assign(j, measure(j));
          } else {
            j.speedBps = j.etaSeconds = null;
          }
        }));
        for (const j of jobs) {
          if (j.status !== 'downloading' || (j.downloadId == null && Date.now() - j.updatedAt > 5000)) {
            j.speedBps = j.etaSeconds = null;
          }
        }
        jobs.sort((a,b) => {
          const rank = j => settled.has(j.status) ? 3 : j.status === 'queued' ? 2 :
            ['paused','interrupted'].includes(j.status) ? 1 : 0;
          return rank(a) - rank(b) || (settled.has(a.status) ? b.updatedAt - a.updatedAt : a.queuedAt - b.queuedAt);
        });
        const history = !sender.tab && settings.historyEnabled && await allowLocalHistory(tabId)
          ? readHistoryState(await chrome.storage.local.get({downloadHistory:null})).entries : [];
        sendResponse({
          history,
          items: data[STORAGE_KEYS.TAB_MEDIA][key] || [],
          meta: data[STORAGE_KEYS.TAB_META][key] || {},
          jobs,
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
          const metaStore = await chrome.storage.session.get({ [STORAGE_KEYS.TAB_META]: {} });
          const prevMeta = metaStore[STORAGE_KEYS.TAB_META]?.[String(tabId)] || {};

          // Process main frame (frameId === 0) first so subframes inherit main-frame title/siteName.
          const orderedFrames = [...(frameResults || [])].sort((a, b) => (a?.frameId ?? 0) - (b?.frameId ?? 0));
          const mainFrameResult = orderedFrames.find((f) => (f?.frameId ?? 0) === 0)?.result || null;
          const mainSiteName = typeof mainFrameResult?.siteName === 'string' ? mainFrameResult.siteName.trim() : '';
          const firstSubSiteName = orderedFrames
            .map((f) => (typeof f?.result?.siteName === 'string' ? f.result.siteName.trim() : ''))
            .find(Boolean) || '';
          const resolvedSiteName = mainSiteName || prevMeta.siteName || firstSubSiteName || '';
          const rescanTitleOpts = resolvedSiteName ? { pageUrl: tabUrl, siteName: resolvedSiteName } : { pageUrl: tabUrl };
          const tabTitleFallback = cleanVideoTitle(tab?.title || '', rescanTitleOpts);
          const mainFrameCleanTitle = cleanVideoTitle(mainFrameResult?.pageTitle || '', rescanTitleOpts);

          let mergedItems = [];
          let anyFrameHasBlob = false;
          let anyFrameHasActiveDrm = false;
          let drmKeySystem = null;

          const mergedMeta = {
            frameId: 0,
            hasBlobVideo: false,
            hasActiveDrm: false,
            drmKeySystem: null,
            ...(resolvedSiteName ? { siteName: resolvedSiteName } : {})
          };

          if (mainFrameCleanTitle && !isGenericTitle(mainFrameCleanTitle)) {
            mergedMeta.pageTitle = mainFrameCleanTitle;
            mergedMeta.mainFrameTitle = mainFrameCleanTitle;
          } else if (tabTitleFallback && !isGenericTitle(tabTitleFallback)) {
            mergedMeta.pageTitle = tabTitleFallback;
            mergedMeta.mainFrameTitle = tabTitleFallback;
          } else if (prevMeta.mainFrameTitle && !isGenericTitle(prevMeta.mainFrameTitle)) {
            mergedMeta.pageTitle = prevMeta.mainFrameTitle;
            mergedMeta.mainFrameTitle = prevMeta.mainFrameTitle;
          } else if (prevMeta.pageTitle && !isGenericTitle(prevMeta.pageTitle)) {
            mergedMeta.pageTitle = prevMeta.pageTitle;
          }

          for (const frame of orderedFrames) {
            const p = frame?.result;
            if (!p) continue;
            const frameId = frame.frameId ?? 0;

            const cleanedPageTitle = cleanVideoTitle(p.pageTitle || '', rescanTitleOpts);
            const cleanedUsable = Boolean(cleanedPageTitle) && !isGenericTitle(cleanedPageTitle);
            if (frameId === 0 && cleanedUsable) {
              mergedMeta.pageTitle = cleanedPageTitle;
              mergedMeta.mainFrameTitle = cleanedPageTitle;
            } else if (cleanedUsable && (!mergedMeta.pageTitle || isGenericTitle(mergedMeta.pageTitle))) {
              mergedMeta.pageTitle = cleanedPageTitle;
            }

            const frameItemPageTitle = cleanedUsable
              ? cleanedPageTitle
              : (mergedMeta.mainFrameTitle || mergedMeta.pageTitle || tabTitleFallback || cleanedPageTitle || '');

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
              const cleanActive = sanitizeActiveMeta(p.activeMeta, tabUrl, resolvedSiteName);
              if (!mergedMeta.activeMeta) {
                mergedMeta.activeMeta = cleanActive;
              } else if (cleanActive) {
                const mergedActiveFrame = mergeFrameThumbnail(cleanActive, mergedMeta.activeMeta);
                mergedMeta.activeMeta = {
                  ...mergedMeta.activeMeta,
                  title: chooseBetterTitle(cleanActive.title, mergedMeta.activeMeta.title, tabUrl, resolvedSiteName),
                  poster: mergedMeta.activeMeta.poster || cleanActive.poster || null,
                  ...mergedActiveFrame
                };
              }
            }

            const frameActiveTitle = p.activeMeta?.title || '';
            for (const v of p.videos || []) {
              mergedItems.push(buildDomMediaItem(v, frameItemPageTitle, tabUrl, resolvedSiteName));
            }
            for (const m of p.sniffedManifests || []) {
              mergedItems.push(
                buildManifestMediaItem({
                  url: m.url,
                  kind: m.kind,
                  mimeType: m.mimeType,
                  pageTitle: frameItemPageTitle,
                  activeTitle: frameActiveTitle,
                  referer: tabUrl,
                  source: 'page-hook',
                  siteName: resolvedSiteName
                })
              );
            }
            if (p.hasActiveDrm) {
              await removeMseItemsForFrame(tabId, frameId);
            } else {
              for (const s of p.mseStreams || []) {
                mergedItems.push(
                  buildMseMediaItem(s, frameItemPageTitle, frameId, tabUrl, frameActiveTitle, resolvedSiteName)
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

      case 'START_BATCH':
      case 'START_DIRECT_DOWNLOAD':
      case 'START_HLS_DOWNLOAD':
      case 'START_DASH_DOWNLOAD':
      case 'START_MSE_DOWNLOAD': {
        sendResponse(await enqueue(message));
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

      case 'PAUSE_DOWNLOAD':
      case 'RESUME_DOWNLOAD':
      case 'CANCEL_HLS_DOWNLOAD': {
        await controlJob(message.jobId, message.type === 'PAUSE_DOWNLOAD' ? 'Pause'
          : message.type === 'RESUME_DOWNLOAD' ? 'Resume' : 'Cancel');
        sendResponse({ ok: true });
        return;
      }

      case 'CLEAR_FINISHED_JOBS': {
        await serializeStorageOp(async () => {
          const data = await chrome.storage.session.get({ [STORAGE_KEYS.JOBS]: {} });
          const remaining = {};
          for (const [id, job] of Object.entries(data[STORAGE_KEYS.JOBS] || {})) {
            if (!settled.has(job.status)) {
              remaining[id] = job;
            }
          }
          await chrome.storage.session.set({ [STORAGE_KEYS.JOBS]: remaining });
        });
        sendResponse({ ok: true });
        return;
      }

      case 'CLEAR_HISTORY': {
        if (sender.tab) throw new Error('Use the extension popup to clear history.');
        await serializeStorageOp(async () => {
          const state = readHistoryState(await chrome.storage.local.get({downloadHistory:null}));
          await chrome.storage.local.set({downloadHistory:clearedHistory(state)});
        });
        sendResponse({ok:true});
        return;
      }
      case 'SAVE_SETTINGS': {
        const next = await serializeStorageOp(async () => {
          const current = await getSettings();
          const updated = normalizeSettings({ ...current, ...(message.settings || {}) });
          const changes = { [STORAGE_KEYS.SETTINGS]: updated };
          if (current.historyEnabled && !updated.historyEnabled) {
            const state = readHistoryState(await chrome.storage.local.get({downloadHistory:null}));
            changes.downloadHistory = clearedHistory(state);
          }
          await chrome.storage.local.set(changes);
          return updated;
        });
        await queueReady;
        await pumpQueue();
        await setDevReloadEnabled(next.autoReload).catch(() => {});
        sendResponse({ ok: true, settings: next });
        return;
      }

      case 'COMPANION_START_JOB': {
        const job = (await readJobs())[message.jobId];
        if (!job || settled.has(job.status)) throw new Error('Download no longer active.');
        const encodeQuality = job.options?.encodeQuality === 'high' ? 'high' : undefined;
        await startCompanionJob({
          ...message,
          exportOptions: job.request?.exportOptions || null,
          ...(encodeQuality ? { encodeQuality } : {})
        });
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
          totalBytes: Number.isFinite(message.totalBytes) ? message.totalBytes : 0,
          isLive: Boolean(message.isLive),
          ...(message.note ? { note: message.note } : {})
        });
        sendResponse({ ok: true });
        return;
      }

      case 'HLS_READY': {
        await queueReady;
        await cleanupJobDnrRule(message.jobId);
        const job = (await readJobs())[message.jobId];
        if (!job || settled.has(job.status)) throw new Error('Download no longer active.');
        let downloadId;
        try {
          downloadId = await chrome.downloads.download({
            url: message.blobUrl,
            filename: message.filename,
            saveAs: Boolean(job.options.saveAs)
          });
        } catch (error) {
          await updateDownloadJob(job.id, {status:'error', error:error?.message || 'Browser save failed.'});
          throw error; // The offscreen owner revokes the blob on negative acknowledgement.
        }
        await updateDownloadJob(message.jobId, {
          status: 'saving',
          ruleId:null,
          downloadId,
          blobUrl: message.blobUrl,
          filename: message.filename,
          bytesDownloaded: message.byteLength,
          progress: 100,
          ...(message.note ? { note: message.note } : {})
        });
        await syncBrowserJob(downloadId);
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

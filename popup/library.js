/**
 * Pure helper utilities for library settings, reversible video filtering,
 * batch selection/deduplication, speed/ETA formatting, and local history.
 */

export const DEFAULT_LIBRARY_SETTINGS = {
  historyEnabled: false,
  filenameTemplate: '',
  organizeBy: 'none',
  minDuration: 0,
  minSizeMB: 0,
  hiddenDomains: [],
  hideAds: false
};

export const VALID_ORGANIZE_BY = new Set(['none', 'site', 'date', 'type']);
export const FILENAME_TEMPLATE_TOKENS = [
  '{title}',
  '{quality}',
  '{language}',
  '{date}',
  '{site}',
  '{type}'
];

const INVALID_TEMPLATE_CHARS_REGEX = /[<>:"|?*\\/\x00-\x1f]/;
const DOMAIN_LABEL_REGEX = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const MB_BYTES = 1024 * 1024;
const BATCH_ELIGIBLE_KINDS = new Set(['direct', 'hls', 'dash']);

const AD_HOST_SUFFIXES = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'googletagmanager.com',
  'imasdk.googleapis.com',
  '2mdn.net',
  'adnxs.com',
  'advertising.com',
  'amazon-adsystem.com',
  'adsystem.com',
  'outbrain.com',
  'taboola.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'criteo.com',
  'criteo.net',
  'moatads.com',
  'spotxchange.com',
  'springserve.com',
  'innovid.com',
  'serving-sys.com',
  'flashtalking.com',
  'popads.net',
  'exoclick.com',
  'juicyads.com',
  'trafficjunky.net',
  'adsafeprotected.com',
  'adroll.com',
  'scorecardresearch.com',
  'bidswitch.net',
  'casalemedia.com',
  'teads.tv',
  'mgid.com'
];

const AD_PATH_SEGMENTS = new Set([
  'ad',
  'ads',
  'adv',
  'advert',
  'adserver',
  'preroll',
  'midroll',
  'postroll',
  'vast',
  'vpaid'
]);

const AD_FILENAME_MARKER_REGEX = /(?:^|[-_./])(preroll|midroll|postroll|ad[-_]?break|vast[-_]?ad|advert(?:isement)?)(?:$|[-_./])/i;

const FILTER_REASON_LABELS = {
  short: 'Short',
  tiny: 'Tiny',
  ad: 'Ad',
  domain: 'Hidden domain'
};

export function normalizeOrganizeBy(value) {
  const str = String(value || '').trim().toLowerCase();
  return VALID_ORGANIZE_BY.has(str) ? str : DEFAULT_LIBRARY_SETTINGS.organizeBy;
}

export function normalizeDomain(raw) {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim().toLowerCase();
  if (!candidate) return '';

  if (/^https?:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return '';
    }
  } else {
    // Strip path/query/hash/port if a user pasted host/path or host:port
    candidate = candidate.split(/[/?#]/)[0].split(':')[0];
  }

  candidate = candidate.replace(/\.+$/g, '').replace(/^www\./, '');
  if (!candidate || candidate.length > 253) return '';
  if (candidate.includes('*') || candidate.includes('..') || /\s/.test(candidate)) return '';

  const labels = candidate.split('.');
  if (labels.some((label) => !DOMAIN_LABEL_REGEX.test(label))) return '';
  return candidate;
}

export function parseHiddenDomains(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[\s,;]+/);
  const seen = new Set();
  const result = [];
  for (const part of parts) {
    const normalized = normalizeDomain(String(part ?? ''));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function validateHiddenDomains(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[\s,;]+/);
  const seen = new Set();
  const result = [];
  for (const part of parts) {
    const trimmed = String(part ?? '').trim();
    if (!trimmed) continue;
    const normalized = normalizeDomain(trimmed);
    if (!normalized) {
      return {
        ok: false,
        error: `Invalid domain "${trimmed}". Use hostnames like ads.example.com separated by commas.`
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return { ok: true, value: result };
}

export function formatHiddenDomains(domains) {
  return parseHiddenDomains(domains).join(', ');
}

export function validateNonNegativeNumber(raw, fieldLabel) {
  if (raw === '' || raw === null || raw === undefined) {
    return { ok: true, value: 0 };
  }
  const str = String(raw).trim();
  if (!str) return { ok: true, value: 0 };
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${fieldLabel} must be 0 or a positive number.` };
  }
  return { ok: true, value: num };
}

export function validateMinDuration(raw) {
  return validateNonNegativeNumber(raw, 'Min duration');
}

export function validateMinSizeMB(raw) {
  return validateNonNegativeNumber(raw, 'Min size');
}

export function validateFilenameTemplate(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (trimmed.length > 120) {
    return { ok: false, error: 'Filename template must be 120 characters or fewer.' };
  }
  if (INVALID_TEMPLATE_CHARS_REGEX.test(trimmed)) {
    return { ok: false, error: 'Filename template cannot contain slashes or <>:"|?* characters.' };
  }
  if (trimmed.includes('..')) {
    return { ok: false, error: 'Filename template cannot contain .. sequences.' };
  }
  return { ok: true, value: trimmed };
}

function normalizeNonNegativeNumber(raw) {
  if (raw === '' || raw === null || raw === undefined) return 0;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

export function normalizeLibrarySettings(raw = {}) {
  return {
    historyEnabled: Boolean(raw.historyEnabled),
    filenameTemplate: typeof raw.filenameTemplate === 'string' ? raw.filenameTemplate.trim() : '',
    organizeBy: normalizeOrganizeBy(raw.organizeBy),
    minDuration: normalizeNonNegativeNumber(raw.minDuration),
    minSizeMB: normalizeNonNegativeNumber(raw.minSizeMB),
    hiddenDomains: parseHiddenDomains(raw.hiddenDomains),
    hideAds: Boolean(raw.hideAds)
  };
}

export function getHostnameFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hostMatchesDomain(host, domain) {
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

export function isDomainHidden(rawUrl, hiddenDomains) {
  const list = parseHiddenDomains(hiddenDomains);
  if (list.length === 0) return false;
  const host = getHostnameFromUrl(rawUrl);
  if (!host) return false;
  return list.some((domain) => hostMatchesDomain(host, domain));
}

export function isLikelyAdItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.isAd === true) return true;

  const rawUrl = typeof item.url === 'string' ? item.url : '';
  if (!rawUrl) return false;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (AD_HOST_SUFFIXES.some((suffix) => hostMatchesDomain(host, suffix))) {
    return true;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i].toLowerCase();
    // Directory segments (or exact marker filename stem)
    if (i < segments.length - 1 && AD_PATH_SEGMENTS.has(seg)) {
      return true;
    }
    if (i === segments.length - 1) {
      const stem = seg.replace(/\.[^.]+$/, '');
      if (AD_PATH_SEGMENTS.has(stem) || AD_FILENAME_MARKER_REGEX.test(seg)) {
        return true;
      }
    }
  }

  for (const [k, v] of parsed.searchParams.entries()) {
    const key = k.toLowerCase();
    const val = String(v || '').toLowerCase();
    if (key === 'ad_type' || key === 'adformat' || key === 'vast' || key === 'preroll') {
      return true;
    }
    if (key === 'type' && (val === 'ad' || val === 'preroll' || val === 'midroll' || val === 'postroll')) {
      return true;
    }
  }

  return false;
}

export function getItemKnownDuration(item, tabMeta = {}) {
  const directDuration = Number(item?.duration);
  if (Number.isFinite(directDuration) && directDuration > 0) {
    return directDuration;
  }
  if (item?.isPlaying) {
    const activeDuration = Number(tabMeta?.activeMeta?.duration);
    if (Number.isFinite(activeDuration) && activeDuration > 0) {
      return activeDuration;
    }
  }
  return null;
}

export function getItemKnownBytes(item) {
  const exact = Number(item?.sizeBytes);
  if (Number.isFinite(exact) && exact > 0) return exact;
  const est = Number(item?.estimatedSizeBytes);
  if (Number.isFinite(est) && est > 0) return est;
  return null;
}

export function getFilterReasons(item, settings = {}, tabMeta = {}) {
  const reasons = [];
  if (!item) return reasons;

  const minDuration = normalizeNonNegativeNumber(settings.minDuration);
  if (minDuration > 0) {
    const knownDuration = getItemKnownDuration(item, tabMeta);
    // Never suppress items with unknown duration
    if (knownDuration !== null && knownDuration < minDuration) {
      reasons.push('short');
    }
  }

  const minSizeMB = normalizeNonNegativeNumber(settings.minSizeMB);
  if (minSizeMB > 0) {
    const knownBytes = getItemKnownBytes(item);
    // Never suppress items with unknown size
    if (knownBytes !== null && knownBytes < minSizeMB * MB_BYTES) {
      reasons.push('tiny');
    }
  }

  if (settings.hideAds === true && isLikelyAdItem(item)) {
    reasons.push('ad');
  }

  if (Array.isArray(settings.hiddenDomains) && settings.hiddenDomains.length > 0) {
    if (isDomainHidden(item.url, settings.hiddenDomains)) {
      reasons.push('domain');
    }
  }

  return reasons;
}

export function partitionMediaItems(items, settings = {}, tabMeta = {}) {
  const list = Array.isArray(items) ? items : [];
  const visible = [];
  const hidden = [];
  const reasonCounts = { short: 0, tiny: 0, ad: 0, domain: 0 };

  for (const item of list) {
    const reasons = getFilterReasons(item, settings, tabMeta);
    if (reasons.length === 0) {
      visible.push({ item, reasons: [] });
    } else {
      hidden.push({ item, reasons });
      for (const reason of reasons) {
        if (reason in reasonCounts) {
          reasonCounts[reason] += 1;
        }
      }
    }
  }

  return { visible, hidden, reasonCounts };
}

export function formatFilterReasonLabel(reason) {
  return FILTER_REASON_LABELS[reason] || reason;
}

export function formatHiddenSummary(reasonCounts, totalHidden) {
  const count = Number(totalHidden) || 0;
  if (count <= 0) return '';
  const parts = [];
  if (reasonCounts?.short > 0) parts.push(`${reasonCounts.short} short`);
  if (reasonCounts?.tiny > 0) parts.push(`${reasonCounts.tiny} tiny`);
  if (reasonCounts?.ad > 0) parts.push(`${reasonCounts.ad} ad`);
  if (reasonCounts?.domain > 0) parts.push(`${reasonCounts.domain} domain`);
  return parts.length > 0 ? `${count} hidden (${parts.join(', ')})` : `${count} hidden`;
}

export function isBatchEligible(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.drmProtected === true) return false;
  return BATCH_ELIGIBLE_KINDS.has(item.kind);
}

export function getBatchDedupeKey(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.dedupeKey === 'string' && item.dedupeKey.trim()) {
    return `${item.kind || 'media'}:${item.dedupeKey.trim()}`;
  }
  return `${item.kind || 'media'}:${item.url || item.id || ''}`;
}

export function dedupeBatchItems(items) {
  const list = Array.isArray(items) ? items : [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (!isBatchEligible(item)) continue;
    const key = getBatchDedupeKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

export function buildStartPayload(item, title, tabId) {
  if (!isBatchEligible(item)) return null;
  if (item.kind === 'direct') {
    return {
      type: 'START_DIRECT_DOWNLOAD',
      url: item.url,
      title,
      ext: item.ext || 'mp4',
      tabId
    };
  }
  if (item.kind === 'hls') {
    return {
      type: 'START_HLS_DOWNLOAD',
      url: item.url,
      audioUrl: item.audioUrl || null,
      title,
      tabId
    };
  }
  if (item.kind === 'dash') {
    return {
      type: 'START_DASH_DOWNLOAD',
      url: item.url,
      title,
      tabId
    };
  }
  return null;
}

export function formatSpeed(speedBps) {
  if (typeof speedBps !== 'number' || !Number.isFinite(speedBps) || speedBps <= 0) {
    return '';
  }
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let val = speedBps;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatEta(etaSeconds) {
  if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return '';
  }
  const total = Math.round(etaSeconds);
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad(m)}m`;
  return `${m}m ${pad(s)}s`;
}

export function formatHistoryDate(completedAt) {
  const ts = Number(completedAt);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    const date = new Date(ts);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

export function normalizeHistoryEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.filename === 'string')
    .map((entry, idx) => ({
      id: entry.id != null ? String(entry.id) : `hist-${idx}-${entry.completedAt || 0}`,
      filename: entry.filename,
      completedAt: Number.isFinite(Number(entry.completedAt)) ? Number(entry.completedAt) : 0,
      bytes: Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) > 0 ? Number(entry.bytes) : 0,
      kind: typeof entry.kind === 'string' ? entry.kind : ''
    }))
    .sort((a, b) => b.completedAt - a.completedAt);
}

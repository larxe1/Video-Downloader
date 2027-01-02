import {
  cleanVideoTitle,
  estimateHlsBytes,
  formatBytes,
  formatDuration,
  getNameFromUrl,
  isGenericTitle
} from '../background/media-utils.js';
import { createExportPanel } from './export-panel.js';
import {
  DEFAULT_LIBRARY_SETTINGS,
  buildStartPayload,
  dedupeBatchItems,
  formatEta,
  formatFilterReasonLabel,
  formatHiddenDomains,
  formatHiddenSummary,
  formatHistoryDate,
  formatSpeed,
  getBatchDedupeKey,
  getHostnameFromUrl,
  isBatchEligible,
  isDomainHidden,
  normalizeHistoryEntries,
  normalizeLibrarySettings,
  normalizeOrganizeBy,
  partitionMediaItems,
  validateFilenameTemplate,
  validateHiddenDomains,
  validateMinDuration,
  validateMinSizeMB
} from './library.js';

const elements = {
  companionBanner: document.getElementById('companion-banner'),
  companionStatusText: document.getElementById('companion-status-text'),
  companionCopyCmdBtn: document.getElementById('companion-copy-cmd-btn'),
  companionRecheckBtn: document.getElementById('companion-recheck-btn'),
  duplicateConfirm: document.getElementById('duplicate-confirm'),
  duplicateConfirmText: document.getElementById('duplicate-confirm-text'),
  duplicateConfirmYes: document.getElementById('duplicate-confirm-yes'),
  duplicateConfirmNo: document.getElementById('duplicate-confirm-no'),
  videoCount: document.getElementById('video-count'),
  reloadExtBtn: document.getElementById('reload-ext-btn'),
  rescanBtn: document.getElementById('rescan-btn'),
  clearBtn: document.getElementById('clear-btn'),
  jobsSection: document.getElementById('jobs-section'),
  jobsList: document.getElementById('jobs-list'),
  clearJobsBtn: document.getElementById('clear-jobs-btn'),
  filterBar: document.getElementById('filter-bar'),
  filterSummary: document.getElementById('filter-summary'),
  toggleHiddenBtn: document.getElementById('toggle-hidden-btn'),
  batchBar: document.getElementById('batch-bar'),
  selectAllBtn: document.getElementById('select-all-btn'),
  clearSelectionBtn: document.getElementById('clear-selection-btn'),
  batchDownloadBtn: document.getElementById('batch-download-btn'),
  videosList: document.getElementById('videos-list'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyDesc: document.getElementById('empty-desc'),
  optMaxConcurrent: document.getElementById('opt-max-concurrent'),
  optMaxHeight: document.getElementById('opt-max-height'),
  optCodecPreference: document.getElementById('opt-codec-preference'),
  optEncodeQuality: document.getElementById('opt-encode-quality'),
  optOutputFormat: document.getElementById('opt-output-format'),
  optAudioLang: document.getElementById('opt-audio-lang'),
  optSubtitleMode: document.getElementById('opt-subtitle-mode'),
  optSubtitleLang: document.getElementById('opt-subtitle-lang'),
  optSubfolder: document.getElementById('opt-subfolder'),
  optSkipIntroSec: document.getElementById('opt-skip-intro-sec'),
  optSkipIntroMode: document.getElementById('opt-skip-intro-mode'),
  optSkipIntroDomains: document.getElementById('opt-skip-intro-domains'),
  optSaveAs: document.getElementById('opt-save-as'),
  optAutoReload: document.getElementById('opt-auto-reload'),
  optFilenameTemplate: document.getElementById('opt-filename-template'),
  optOrganizeBy: document.getElementById('opt-organize-by'),
  optMinDuration: document.getElementById('opt-min-duration'),
  optMinSizeMB: document.getElementById('opt-min-size-mb'),
  optHiddenDomains: document.getElementById('opt-hidden-domains'),
  optHideAds: document.getElementById('opt-hide-ads'),
  optHistoryEnabled: document.getElementById('opt-history-enabled'),
  settingsHint: document.getElementById('settings-hint'),
  historyDisclosure: document.getElementById('history-disclosure'),
  historyCount: document.getElementById('history-count'),
  historyNote: document.getElementById('history-note'),
  clearHistoryBtn: document.getElementById('clear-history-btn'),
  historyList: document.getElementById('history-list'),
  historyEmpty: document.getElementById('history-empty'),
  statusMessage: document.getElementById('status-message')
};

const DEFAULT_SETTINGS = {
  maxConcurrent: 2,
  maxHeight: 0,
  codecPreference: 'auto',
  encodeQuality: 'balanced',
  outputFormat: 'mp4',
  audioLanguage: '',
  subtitleMode: 'off',
  subtitleLanguage: '',
  saveAs: false,
  subfolder: 'FreeVideoDownloader',
  autoReload: true,
  skipIntroSec: 0,
  skipIntroMode: 'fast',
  skipIntroDomains: [],
  ...DEFAULT_LIBRARY_SETTINGS
};

const VALID_MAX_HEIGHTS = new Set([0, 480, 720, 1080, 1440, 2160]);
const VALID_CODEC_PREFERENCES = new Set(['auto', 'compat', 'modern']);
const VALID_ENCODE_QUALITIES = new Set(['balanced', 'high']);
const VALID_OUTPUT_FORMATS = new Set(['mp4', 'mkv']);
const VALID_SUBTITLE_MODES = new Set(['off', 'sidecar', 'embed']);
const VALID_SKIP_INTRO_MODES = new Set(['fast', 'smart', 'precise']);
const MAX_SKIP_INTRO_SEC = 3600;
const MAX_SKIP_INTRO_DOMAINS = 100;
const BCP47_REGEX = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const INVALID_SUBFOLDER_CHARS_REGEX = /[<>:"|?*\x00-\x1f]/;

const DIRECT_POLL_INTERVAL_MS = 1000;

let currentTab = null;
let latestCompanion = { connected: false };
let latestSettings = { ...DEFAULT_SETTINGS, hiddenDomains: [], skipIntroDomains: [] };
let latestJobs = [];
let latestHistory = [];
let latestTabState = null;
let latestExtensionId = chrome.runtime?.id || '';
let settingsErrorMessage = '';
let showHidden = false;
let pendingConfirm = null;
let directPollTimer = null;
let directPollInFlight = false;
let jobsPollActive = false;
const inspectedHlsCache = new Map();
const inspectedDashCache = new Map();
const pendingJobActions = new Map();
const videoUiState = new Map();
const videoCardEntries = new Map();
const customTitles = new Map();
const jobElements = new Map();
const selectedBatchKeys = new Set();
let renderedBatchEntries = [];

function setStatus(text) {
  if (elements.statusMessage) {
    elements.statusMessage.textContent = text;
  }
}

function requestUserConfirmation({ text, confirmLabel = 'Confirm', cancelLabel = 'Cancel' }) {
  if (pendingConfirm) {
    const prev = pendingConfirm;
    pendingConfirm = null;
    prev.resolve(false);
  }

  if (
    !elements.duplicateConfirm ||
    !elements.duplicateConfirmText ||
    !elements.duplicateConfirmYes ||
    !elements.duplicateConfirmNo
  ) {
    return Promise.resolve(false);
  }

  const returnFocusEl = (typeof document !== 'undefined' && document.activeElement)
    ? document.activeElement
    : null;

  elements.duplicateConfirmText.textContent = text;
  elements.duplicateConfirmYes.textContent = confirmLabel;
  elements.duplicateConfirmNo.textContent = cancelLabel;
  elements.duplicateConfirm.hidden = false;

  if (typeof elements.duplicateConfirm.scrollIntoView === 'function') {
    elements.duplicateConfirm.scrollIntoView({ block: 'nearest' });
  }
  if (typeof elements.duplicateConfirmNo.focus === 'function') {
    elements.duplicateConfirmNo.focus();
  }

  return new Promise((resolve) => {
    pendingConfirm = {
      resolve: (accepted) => {
        if (elements.duplicateConfirm) {
          elements.duplicateConfirm.hidden = true;
        }
        if (
          returnFocusEl &&
          returnFocusEl.parentNode &&
          !returnFocusEl.hidden &&
          !returnFocusEl.disabled &&
          typeof returnFocusEl.focus === 'function'
        ) {
          returnFocusEl.focus();
        }
        resolve(Boolean(accepted));
      }
    };
  });
}

function settlePendingConfirmation(accepted) {
  if (!pendingConfirm) return;
  const active = pendingConfirm;
  pendingConfirm = null;
  active.resolve(accepted);
}

export async function startDownload(payload) {
  const res = await chrome.runtime.sendMessage(payload);
  if (res && !res.ok && res.duplicate) {
    const isBatch = payload?.type === 'START_BATCH';
    const promptText = res.error
      || (isBatch
        ? 'One or more videos in this batch were already started or saved. Download the batch again?'
        : 'This video was already started or saved. Download again?');
    const confirmed = await requestUserConfirmation({
      text: promptText,
      confirmLabel: 'Download again',
      cancelLabel: 'Cancel'
    });
    if (!confirmed) {
      return res;
    }
    return chrome.runtime.sendMessage({
      ...payload,
      allowDuplicate: true
    });
  }
  return res;
}

function normalizeMaxConcurrent(value) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return DEFAULT_SETTINGS.maxConcurrent;
  return Math.min(4, Math.max(1, num));
}

function normalizeMaxHeight(value) {
  const num = Number.parseInt(value, 10);
  return VALID_MAX_HEIGHTS.has(num) ? num : DEFAULT_SETTINGS.maxHeight;
}

function normalizeCodecPreference(value) {
  const str = String(value || '').toLowerCase();
  return VALID_CODEC_PREFERENCES.has(str) ? str : DEFAULT_SETTINGS.codecPreference;
}

function normalizeEncodeQuality(value) {
  const str = String(value || '').toLowerCase();
  return VALID_ENCODE_QUALITIES.has(str) ? str : DEFAULT_SETTINGS.encodeQuality;
}

function normalizeOutputFormat(value) {
  const str = String(value || '').toLowerCase();
  return VALID_OUTPUT_FORMATS.has(str) ? str : DEFAULT_SETTINGS.outputFormat;
}

function normalizeSubtitleMode(value) {
  const str = String(value || '').toLowerCase();
  return VALID_SUBTITLE_MODES.has(str) ? str : DEFAULT_SETTINGS.subtitleMode;
}

function normalizeSkipIntroSec(value) {
  if (value === '' || value === null || value === undefined) return DEFAULT_SETTINGS.skipIntroSec;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_SKIP_INTRO_SEC) {
    return DEFAULT_SETTINGS.skipIntroSec;
  }
  return num;
}

function normalizeSkipIntroMode(value) {
  const str = String(value || '').toLowerCase();
  return VALID_SKIP_INTRO_MODES.has(str) ? str : DEFAULT_SETTINGS.skipIntroMode;
}

function normalizeSkipIntroDomains(raw) {
  const check = validateHiddenDomains(raw);
  if (!check.ok || check.value.length > MAX_SKIP_INTRO_DOMAINS) return [];
  return check.value;
}

function normalizeSettings(raw = {}) {
  return {
    maxConcurrent: normalizeMaxConcurrent(raw.maxConcurrent),
    maxHeight: normalizeMaxHeight(raw.maxHeight),
    codecPreference: normalizeCodecPreference(raw.codecPreference),
    encodeQuality: normalizeEncodeQuality(raw.encodeQuality),
    outputFormat: normalizeOutputFormat(raw.outputFormat),
    audioLanguage: typeof raw.audioLanguage === 'string' ? raw.audioLanguage.trim() : '',
    subtitleMode: normalizeSubtitleMode(raw.subtitleMode),
    subtitleLanguage: typeof raw.subtitleLanguage === 'string' ? raw.subtitleLanguage.trim() : '',
    saveAs: Boolean(raw.saveAs),
    subfolder: typeof raw.subfolder === 'string' ? raw.subfolder.trim() : DEFAULT_SETTINGS.subfolder,
    autoReload: raw.autoReload !== false,
    skipIntroSec: normalizeSkipIntroSec(raw.skipIntroSec),
    skipIntroMode: normalizeSkipIntroMode(raw.skipIntroMode),
    skipIntroDomains: normalizeSkipIntroDomains(raw.skipIntroDomains),
    ...normalizeLibrarySettings(raw)
  };
}

function validateSkipIntroSec(raw) {
  if (raw === '' || raw === null || raw === undefined) {
    return { ok: true, value: 0 };
  }
  const str = String(raw).trim();
  if (!str) {
    return { ok: true, value: 0 };
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0 || num > MAX_SKIP_INTRO_SEC) {
    return { ok: false, error: 'Skip intro seconds must be between 0 and 3600.' };
  }
  return { ok: true, value: num };
}

function validateSkipIntroDomains(raw) {
  const check = validateHiddenDomains(raw);
  if (!check.ok) {
    return {
      ok: false,
      error: check.error.replace(/^Invalid domain/, 'Invalid skip intro site')
    };
  }
  if (check.value.length > MAX_SKIP_INTRO_DOMAINS) {
    return {
      ok: false,
      error: `Enter up to ${MAX_SKIP_INTRO_DOMAINS} skip intro sites.`
    };
  }
  return check;
}

function validateSubfolder(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (/^[a-zA-Z]:/.test(trimmed) || /^[\\/]/.test(trimmed)) {
    return { ok: false, error: 'Use a relative subfolder under Downloads (no drive or leading slash).' };
  }
  if (INVALID_SUBFOLDER_CHARS_REGEX.test(trimmed)) {
    return { ok: false, error: 'Subfolder cannot contain <>:"|?* or control characters.' };
  }
  const normalizedParts = [];
  for (const rawPart of trimmed.split(/[\\/]+/)) {
    const part = rawPart.trim();
    if (!part || part === '.') continue;
    if (part === '..') {
      return { ok: false, error: 'Subfolder cannot contain .. path segments.' };
    }
    const cleaned = part.replace(/[. ]+$/g, '');
    if (!cleaned) {
      return { ok: false, error: 'Subfolder name is invalid.' };
    }
    normalizedParts.push(cleaned);
  }
  return { ok: true, value: normalizedParts.join('/') };
}

function validateLanguageTag(raw, fieldLabel) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (!BCP47_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `${fieldLabel} must be a BCP47 code like en, es, ja, or en-US (blank for Auto).`
    };
  }
  return { ok: true, value: trimmed };
}

function getEffectiveSubtitleMode(overrideMode = '') {
  if (overrideMode && VALID_SUBTITLE_MODES.has(overrideMode)) {
    return overrideMode;
  }
  return normalizeSubtitleMode(latestSettings.subtitleMode);
}

function getStreamFormatLabel() {
  return latestSettings.outputFormat === 'mkv' && latestCompanion.connected ? 'MKV' : 'MP4';
}

function formatSubtitleModeLabel(mode) {
  if (mode === 'sidecar') return 'Separate file';
  if (mode === 'embed') return 'Embed';
  return 'Off';
}

function formatStartFeedback(res, fallbackLabel) {
  const target = res?.filename || fallbackLabel || 'video';
  if (res?.queued) {
    return {
      statusText: `Queued ${target}`,
      buttonText: 'Queued'
    };
  }
  return {
    statusText: `Downloading ${target}`,
    buttonText: 'Started'
  };
}

function getVideoItemKey(item) {
  if (item?.id) return String(item.id);
  return `${item?.kind || 'media'}:${item?.url || item?.streamId || ''}`;
}

function getVideoUiState(item) {
  const key = getVideoItemKey(item);
  if (!videoUiState.has(key)) {
    videoUiState.set(key, {
      variantsOpen: false,
      exportOpen: false,
      selectedVariantUrl: '',
      selectedVideoTrackId: '',
      selectedAudioTrackId: '',
      selectedSubtitleMode: '',
      selectedSubtitleTrackId: ''
    });
  }
  return videoUiState.get(key);
}

function getMatchingHlsAudioOptions(parsed, variant) {
  const audioTracks = Array.isArray(parsed?.audioTracks) ? parsed.audioTracks : [];
  if (audioTracks.length === 0) return [];

  const targetGroup = variant?.audioGroupId || '';
  const anyVariantHasGroup = Array.isArray(parsed?.variants)
    && parsed.variants.some((v) => Boolean(v?.audioGroupId));

  const options = [];
  for (let i = 0; i < audioTracks.length; i += 1) {
    const track = audioTracks[i];
    if (!track || !track.uri) continue;
    if (targetGroup) {
      if (track.groupId === targetGroup) {
        options.push({ value: String(i), track });
      }
    } else if (!anyVariantHasGroup || variant?.hasSeparateAudio) {
      if (!track.groupId || !anyVariantHasGroup) {
        options.push({ value: String(i), track });
      }
    }
  }
  return options;
}

function getMatchingSubtitleOptions(subtitleTracks, targetGroupId = '') {
  const tracks = Array.isArray(subtitleTracks) ? subtitleTracks : [];
  if (tracks.length === 0) return [];

  const anyTrackHasGroup = tracks.some((t) => Boolean(t?.groupId));
  const options = [];
  for (const track of tracks) {
    if (!track) continue;
    const id = track.id != null ? String(track.id) : '';
    if (!id) continue;
    if (targetGroupId) {
      if (track.groupId === targetGroupId) {
        options.push({ value: id, track });
      }
    } else if (!anyTrackHasGroup || !track.groupId) {
      options.push({ value: id, track });
    }
  }
  return options;
}

function withCustomFilenameOverride(payload, itemKey) {
  const customTitle = itemKey ? customTitles.get(itemKey) : '';
  if (customTitle && !payload.filenameOverride) {
    payload.filenameOverride = customTitle;
  }
  return payload;
}

function getEffectiveCardTitle(item, fallbackTitle) {
  const itemKey = getVideoItemKey(item);
  return customTitles.get(itemKey) || videoCardEntries.get(itemKey)?.displayTitle || fallbackTitle;
}

function formatAudioChannelsLabel(channels) {
  const num = Number(channels);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 8) return '7.1';
  if (num >= 6) return '5.1';
  return '';
}

function formatHlsAudioLabel(track, index) {
  const parts = [];
  const name = (track?.name || '').trim() || `Audio ${index + 1}`;
  const lang = (track?.language || '').trim();
  parts.push(lang && !name.toLowerCase().includes(lang.toLowerCase()) ? `${name} (${lang})` : name);
  const channelsLabel = formatAudioChannelsLabel(track?.channels);
  if (channelsLabel) parts.push(channelsLabel);
  if (track?.bandwidth > 0) parts.push(`${Math.round(track.bandwidth / 1000)} kbps`);
  if (track?.isDefault) parts.push('Default');
  return parts.join(' · ');
}

function formatDashAudioLabel(track, index) {
  const parts = [];
  const lang = (track?.lang || '').trim();
  parts.push(lang || `Audio ${index + 1}`);
  const channelsLabel = formatAudioChannelsLabel(track?.channels);
  if (channelsLabel) parts.push(channelsLabel);
  if (track?.bandwidth > 0) {
    parts.push(`${Math.round(track.bandwidth / 1000)} kbps`);
  }
  return parts.join(' · ');
}

function formatSubtitleLabel(track, index) {
  const label = (track?.label || '').trim();
  const lang = (track?.lang || '').trim();
  if (label && lang && !label.toLowerCase().includes(lang.toLowerCase())) {
    return `${label} (${lang})`;
  }
  return label || lang || `Subtitle ${index + 1}`;
}

function formatVariantOptionLabel(variant, totalDuration) {
  const est = formatBytes(
    variant.estimatedSizeBytes || estimateHlsBytes(variant.bandwidth, totalDuration)
  );
  const label = variant.detailLabel || variant.qualityLabel || (variant.height ? `${variant.height}p` : 'Video');
  return est ? `${label} (~${est})` : label;
}

function appendSubtitlePayload(payload, uiState, matchingSubOptions, { allowEmbed = true } = {}) {
  let modeOverride = VALID_SUBTITLE_MODES.has(uiState.selectedSubtitleMode)
    ? uiState.selectedSubtitleMode
    : '';
  if (!allowEmbed && modeOverride === 'embed') {
    modeOverride = 'sidecar';
  }
  if (modeOverride) {
    payload.subtitleMode = modeOverride;
  }
  const rawEffective = getEffectiveSubtitleMode(modeOverride);
  const effectiveMode = !allowEmbed && rawEffective === 'embed' ? 'sidecar' : rawEffective;
  if (
    effectiveMode !== 'off' &&
    uiState.selectedSubtitleTrackId &&
    matchingSubOptions.some((opt) => opt.value === uiState.selectedSubtitleTrackId)
  ) {
    payload.subtitleTrackId = uiState.selectedSubtitleTrackId;
  }
}

function createControlRow(labelText, controlEl) {
  const row = document.createElement('div');
  row.className = 'variant-control-row';
  const label = document.createElement('label');
  label.className = 'variant-control-label';
  label.textContent = labelText;
  if (controlEl.id) {
    label.setAttribute('for', controlEl.id);
  }
  row.appendChild(label);
  row.appendChild(controlEl);
  return row;
}

function populateSelectOptions(selectEl, defaultLabel, items, selectedValue) {
  selectEl.replaceChildren();
  if (defaultLabel !== null) {
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = defaultLabel;
    selectEl.appendChild(defOpt);
  }
  for (const item of items) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    selectEl.appendChild(opt);
  }
  const hasMatch = items.some((item) => item.value === selectedValue);
  selectEl.value = hasMatch ? selectedValue : (defaultLabel !== null ? '' : (items[0]?.value || ''));
  return selectEl.value;
}

function createSubtitleControls(uiState, initialOptions, ariaPrefix = '', { allowEmbed = true } = {}) {
  const wrapper = document.createElement('div');
  wrapper.className = 'variant-controls';

  const modeSelect = document.createElement('select');
  modeSelect.className = 'field-control variant-select';
  modeSelect.setAttribute('aria-label', `${ariaPrefix}Subtitle mode`.trim());

  const getDefaultModeOptionLabel = () => {
    const globalMode = normalizeSubtitleMode(latestSettings.subtitleMode);
    if (!allowEmbed && globalMode === 'embed') {
      return 'Use default (Separate file fallback)';
    }
    return `Use default (${formatSubtitleModeLabel(globalMode)})`;
  };

  const defaultModeOpt = document.createElement('option');
  defaultModeOpt.value = '';
  defaultModeOpt.textContent = getDefaultModeOptionLabel();
  modeSelect.appendChild(defaultModeOpt);

  const modeItems = [
    { value: 'off', label: 'Off' },
    { value: 'sidecar', label: 'Separate file' },
    ...(allowEmbed ? [{ value: 'embed', label: 'Embed (Companion)' }] : [])
  ];
  for (const item of modeItems) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    modeSelect.appendChild(opt);
  }
  if (!allowEmbed && uiState.selectedSubtitleMode === 'embed') {
    uiState.selectedSubtitleMode = 'sidecar';
  }
  modeSelect.value = VALID_SUBTITLE_MODES.has(uiState.selectedSubtitleMode)
    ? uiState.selectedSubtitleMode
    : '';

  const trackSelect = document.createElement('select');
  trackSelect.className = 'field-control variant-select';
  trackSelect.setAttribute('aria-label', `${ariaPrefix}Subtitle track`.trim());

  const hintEl = document.createElement('p');
  hintEl.className = 'variant-note';
  hintEl.hidden = true;

  let currentOptions = initialOptions;

  const syncTrackAndHint = () => {
    const rawEffective = getEffectiveSubtitleMode(uiState.selectedSubtitleMode);
    const effectiveMode = !allowEmbed && rawEffective === 'embed' ? 'sidecar' : rawEffective;
    trackSelect.disabled = effectiveMode === 'off' || currentOptions.length === 0;
    if (allowEmbed && effectiveMode === 'embed' && !latestCompanion.connected) {
      hintEl.className = 'variant-note';
      hintEl.textContent = 'Embedding subtitles requires FFmpeg Companion.';
      hintEl.hidden = false;
    } else if (effectiveMode === 'off') {
      hintEl.className = 'variant-note is-muted';
      hintEl.textContent = allowEmbed
        ? 'Choose Separate file or Embed to include subtitles.'
        : 'Choose Separate file to include subtitles.';
      hintEl.hidden = false;
    } else {
      hintEl.textContent = '';
      hintEl.hidden = true;
    }
  };

  const syncSettings = () => {
    defaultModeOpt.textContent = getDefaultModeOptionLabel();
    syncTrackAndHint();
  };

  const setOptions = (options) => {
    currentOptions = options;
    const mapped = options.map((opt, idx) => ({
      value: opt.value,
      label: formatSubtitleLabel(opt.track, idx)
    }));
    uiState.selectedSubtitleTrackId = populateSelectOptions(
      trackSelect,
      'Default / Auto',
      mapped,
      uiState.selectedSubtitleTrackId
    );
    wrapper.hidden = options.length === 0;
    syncTrackAndHint();
  };

  modeSelect.addEventListener('change', () => {
    const nextVal = VALID_SUBTITLE_MODES.has(modeSelect.value) ? modeSelect.value : '';
    uiState.selectedSubtitleMode = !allowEmbed && nextVal === 'embed' ? 'sidecar' : nextVal;
    syncTrackAndHint();
  });

  trackSelect.addEventListener('change', () => {
    uiState.selectedSubtitleTrackId = trackSelect.value;
    syncTrackAndHint();
  });

  wrapper.appendChild(createControlRow('Subtitles', modeSelect));
  wrapper.appendChild(createControlRow('Subtitle track', trackSelect));
  wrapper.appendChild(hintEl);

  setOptions(initialOptions);

  return {
    element: wrapper,
    modeSelect,
    trackSelect,
    setOptions,
    syncSettings,
    getOptions: () => currentOptions
  };
}

function getHostname(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function sortMediaItems(items) {
  const rankKind = { direct: 0, hls: 1, dash: 2, mse: 3 };
  return [...items].sort((a, b) => {
    if (Boolean(b.isPlaying) !== Boolean(a.isPlaying)) {
      return b.isPlaying ? 1 : -1;
    }
    const kindDiff = (rankKind[a.kind] ?? 4) - (rankKind[b.kind] ?? 4);
    if (kindDiff !== 0) return kindDiff;
    if (a.kind === 'hls' && b.kind === 'hls' && Boolean(b.isMasterPlaylist) !== Boolean(a.isMasterPlaylist)) {
      return b.isMasterPlaylist ? 1 : -1;
    }
    if ((b.height || 0) !== (a.height || 0)) {
      return (b.height || 0) - (a.height || 0);
    }
    if ((b.sizeBytes || 0) !== (a.sizeBytes || 0)) {
      return (b.sizeBytes || 0) - (a.sizeBytes || 0);
    }
    return (b.detectedAt || 0) - (a.detectedAt || 0);
  });
}

function createBadge(text, extraClass = '') {
  const span = document.createElement('span');
  span.className = `badge ${extraClass}`.trim();
  span.textContent = text;
  return span;
}

function isSafeThumbnailUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  return /^(https?:\/\/|data:image\/)/i.test(trimmed);
}

function getThumbnailCandidates(item, tabMeta) {
  const primary = [item?.poster];
  const deferred = [];
  if (item?.frameThumbnail) {
    if (item?.isIntroFrame) deferred.push(item.frameThumbnail);
    else primary.push(item.frameThumbnail);
  }
  primary.push(tabMeta?.activeMeta?.poster);
  if (tabMeta?.activeMeta?.frameThumbnail) {
    if (tabMeta?.activeMeta?.isIntroFrame) deferred.push(tabMeta.activeMeta.frameThumbnail);
    else primary.push(tabMeta.activeMeta.frameThumbnail);
  }
  primary.push(tabMeta?.pageThumbnail);
  const rawCandidates = [...primary, ...deferred];
  const seen = new Set();
  const result = [];
  for (const raw of rawCandidates) {
    if (!isSafeThumbnailUrl(raw)) continue;
    const trimmed = raw.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function createThumbSvg() {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'media-thumb-fallback-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const rect = document.createElementNS(svgNs, 'rect');
  rect.setAttribute('x', '2');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '20');
  rect.setAttribute('height', '16');
  rect.setAttribute('rx', '3');

  const polygon = document.createElementNS(svgNs, 'polygon');
  polygon.setAttribute('points', '10,9 16,12 10,15');
  polygon.setAttribute('fill', 'currentColor');
  polygon.setAttribute('stroke', 'none');

  svg.appendChild(rect);
  svg.appendChild(polygon);
  return svg;
}

function createMediaThumbnail(item, tabMeta) {
  const thumb = document.createElement('div');
  thumb.className = 'media-thumb';

  const fallback = document.createElement('div');
  fallback.className = 'media-thumb-fallback';
  fallback.setAttribute('aria-hidden', 'true');
  fallback.appendChild(createThumbSvg());

  const label = document.createElement('span');
  label.className = 'media-thumb-fallback-label';
  label.textContent = (item?.formatLabel || item?.ext || 'VIDEO').toUpperCase();
  fallback.appendChild(label);

  thumb.appendChild(fallback);

  const candidates = getThumbnailCandidates(item, tabMeta);
  if (candidates.length > 0) {
    let idx = 0;
    const img = document.createElement('img');
    img.className = 'media-thumb-img';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';

    img.addEventListener('load', () => {
      if (img.naturalWidth > 0) {
        img.classList.add('is-loaded');
        fallback.hidden = true;
      }
    });

    img.addEventListener('error', () => {
      idx += 1;
      if (idx < candidates.length) {
        img.src = candidates[idx];
      } else {
        img.remove();
        fallback.hidden = false;
      }
    });

    img.src = candidates[0];
    if (img.complete && img.naturalWidth > 0) {
      img.classList.add('is-loaded');
      fallback.hidden = true;
    }
    thumb.appendChild(img);
  }

  return thumb;
}

function syncOpenVariantControls() {
  for (const entry of videoCardEntries.values()) {
    if (typeof entry.syncSettings === 'function') {
      entry.syncSettings();
    }
  }
}

function renderCompanionBanner(companion, extensionId) {
  latestCompanion = companion || { connected: false };
  if (extensionId) latestExtensionId = extensionId;

  if (latestCompanion.connected) {
    elements.companionBanner.classList.add('is-connected');
    elements.companionBanner.classList.remove('is-disconnected');
    elements.companionBanner.title = '';
    elements.companionStatusText.textContent = latestCompanion.ffmpegVersion
      ? `FFmpeg Companion connected (${latestCompanion.ffmpegVersion})`
      : 'FFmpeg Companion connected';
    elements.companionCopyCmdBtn.hidden = true;
  } else {
    elements.companionBanner.classList.remove('is-connected');
    elements.companionBanner.classList.add('is-disconnected');
    elements.companionBanner.title = latestCompanion.error || '';
    elements.companionStatusText.textContent = latestCompanion.error
      ? 'FFmpeg Companion disconnected — click Copy setup cmd or Recheck'
      : 'Built-in MP4 mode active — install FFmpeg Companion for DASH, dual-audio & large files';
    elements.companionCopyCmdBtn.hidden = false;
  }

  syncOpenVariantControls();
}

function isLegacyJobCancellable(job) {
  return ['queued', 'preparing', 'downloading', 'assembling', 'remuxing', 'paused', 'interrupted'].includes(
    job?.status
  );
}

function shouldShowJobProgress(job) {
  if (['preparing', 'downloading', 'assembling', 'remuxing', 'saving', 'paused'].includes(job.status)) {
    return true;
  }
  return job.status === 'interrupted' && Number(job.progress) > 0 && Number(job.progress) < 100;
}

function buildJobStatusInfo(job) {
  const sizeStr = formatBytes(job.bytesDownloaded);
  if (job.status === 'queued') {
    return {
      text: job.note || 'Queued — waiting for an open slot…',
      className: 'job-meta'
    };
  }
  if (job.status === 'paused') {
    const progressPart = Number(job.progress) > 0 ? `${job.progress}%` : '';
    const parts = [job.note || 'Paused', progressPart, sizeStr].filter(Boolean);
    return {
      text: parts.join(' · '),
      className: 'job-meta'
    };
  }
  if (job.status === 'interrupted') {
    return {
      text: job.note || job.error || 'Interrupted — resume if available or retry.',
      className: 'job-warn'
    };
  }
  if (job.status === 'preparing') {
    return {
      text: job.note || (job.kind === 'direct' ? 'Preparing download…' : 'Reading stream playlist…'),
      className: 'job-meta'
    };
  }
  if (job.status === 'downloading') {
    const speedStr = formatSpeed(job.speedBps);
    const etaStr = formatEta(job.etaSeconds);
    const extraParts = [
      sizeStr,
      speedStr,
      etaStr ? `ETA ${etaStr}` : ''
    ].filter(Boolean);
    const suffix = extraParts.length > 0 ? ` · ${extraParts.join(' · ')}` : '';
    if (job.totalSegments > 0) {
      return {
        text: `Downloading ${job.completedSegments}/${job.totalSegments} parts (${job.progress || 0}%)${suffix}`,
        className: 'job-meta'
      };
    }
    const pct = Number(job.progress) > 0 ? ` (${job.progress}%)` : '…';
    return {
      text: `Downloading${pct}${suffix}`,
      className: 'job-meta'
    };
  }
  if (job.status === 'assembling') {
    return {
      text: job.note || `Combining segments…${sizeStr ? ` · ${sizeStr}` : ''}`,
      className: 'job-meta'
    };
  }
  if (job.status === 'remuxing') {
    return {
      text: job.note || 'Remuxing stream…',
      className: 'job-meta'
    };
  }
  if (job.status === 'saving') {
    return {
      text: job.note || 'Saving to Downloads…',
      className: 'job-meta'
    };
  }
  if (job.status === 'completed') {
    const parts = [job.note || 'Saved to Downloads', sizeStr].filter(Boolean);
    return {
      text: parts.join(' · '),
      className: 'job-meta'
    };
  }
  if (job.status === 'cancelled') {
    return {
      text: job.note || 'Cancelled',
      className: 'job-meta'
    };
  }
  if (job.status === 'error') {
    return {
      text: job.error || 'Download failed.',
      className: 'job-error'
    };
  }
  return {
    text: job.note || '',
    className: 'job-meta'
  };
}

async function runJobAction(jobId, action, messageType, successText, fallbackError) {
  if (!jobId || pendingJobActions.has(jobId)) return;
  pendingJobActions.set(jobId, action);
  syncJobActionButtons(jobId);
  try {
    const res = await chrome.runtime.sendMessage({ type: messageType, jobId });
    if (res?.ok) {
      setStatus(successText);
    } else {
      setStatus(res?.error || fallbackError);
    }
  } catch (err) {
    setStatus(err?.message || fallbackError);
  } finally {
    pendingJobActions.delete(jobId);
    syncJobActionButtons(jobId);
    refreshState({ jobsOnly: true }).catch(() => {});
  }
}

function syncJobActionButtons(jobId) {
  const entry = jobElements.get(jobId);
  if (!entry) return;
  const busy = pendingJobActions.has(jobId);
  entry.pauseBtn.disabled = busy;
  entry.resumeBtn.disabled = busy;
  entry.cancelBtn.disabled = busy;
}

function createJobCardEntry(jobId) {
  const li = document.createElement('li');
  li.className = 'job-card';
  li.dataset.jobId = jobId;

  const topRow = document.createElement('div');
  topRow.className = 'job-row';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'job-title-wrap';

  const name = document.createElement('span');
  name.className = 'job-name';

  const kindBadge = document.createElement('span');
  kindBadge.className = 'badge job-kind-badge';
  kindBadge.hidden = true;

  titleWrap.appendChild(name);
  titleWrap.appendChild(kindBadge);

  const actions = document.createElement('div');
  actions.className = 'job-actions';

  const pauseBtn = document.createElement('button');
  pauseBtn.type = 'button';
  pauseBtn.className = 'btn btn-ghost btn-xs';
  pauseBtn.textContent = 'Pause';
  pauseBtn.hidden = true;
  pauseBtn.addEventListener('click', () => {
    runJobAction(jobId, 'pause', 'PAUSE_DOWNLOAD', 'Download paused.', 'Could not pause download.');
  });

  const resumeBtn = document.createElement('button');
  resumeBtn.type = 'button';
  resumeBtn.className = 'btn btn-ghost btn-xs';
  resumeBtn.textContent = 'Resume';
  resumeBtn.hidden = true;
  resumeBtn.addEventListener('click', () => {
    runJobAction(jobId, 'resume', 'RESUME_DOWNLOAD', 'Download resumed.', 'Could not resume download.');
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-ghost btn-xs';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.hidden = true;
  cancelBtn.addEventListener('click', () => {
    runJobAction(jobId, 'cancel', 'CANCEL_HLS_DOWNLOAD', 'Download cancelled.', 'Could not cancel download.');
  });

  actions.appendChild(pauseBtn);
  actions.appendChild(resumeBtn);
  actions.appendChild(cancelBtn);

  topRow.appendChild(titleWrap);
  topRow.appendChild(actions);

  const progress = document.createElement('progress');
  progress.max = 100;
  progress.hidden = true;

  const meta = document.createElement('div');
  meta.className = 'job-meta';

  const warning = document.createElement('div');
  warning.className = 'job-warning';
  warning.hidden = true;

  li.appendChild(topRow);
  li.appendChild(progress);
  li.appendChild(meta);
  li.appendChild(warning);

  return { li, name, kindBadge, pauseBtn, resumeBtn, cancelBtn, progress, meta, warning };
}

function updateJobCardEntry(entry, job) {
  if (entry.rateExpiry != null) {
    clearTimeout(entry.rateExpiry);
    entry.rateExpiry = null;
  }
  // Segment updates are event driven. Expire an old estimate even if a
  // stalled transfer never emits a new progress event.
  if (job.status === 'downloading' && job.speedBps && job.downloadId == null && job.updatedAt) {
    entry.rateExpiry = setTimeout(() => {
      entry.meta.textContent = buildJobStatusInfo({...job, speedBps:null, etaSeconds:null}).text;
    }, Math.max(0, job.updatedAt + 5000 - Date.now()));
  }
  const shortFilename = job.filename?.split('/').pop() || 'Video download';
  if (entry.name.textContent !== shortFilename) {
    entry.name.textContent = shortFilename;
  }
  const fullPath = job.outputPath || job.filename || '';
  if (entry.name.title !== fullPath) {
    entry.name.title = fullPath;
  }

  const kindText = typeof job.kind === 'string' && job.kind ? job.kind.toUpperCase() : '';
  entry.kindBadge.hidden = !kindText;
  if (kindText && entry.kindBadge.textContent !== kindText) {
    entry.kindBadge.textContent = kindText;
  }

  const canPause = job.canPause === true;
  const canResume = job.canResume === true;
  const canCancel = typeof job.canCancel === 'boolean' ? job.canCancel : isLegacyJobCancellable(job);

  entry.pauseBtn.hidden = !canPause;
  entry.resumeBtn.hidden = !canResume;
  entry.cancelBtn.hidden = !canCancel;

  entry.pauseBtn.setAttribute('aria-label', `Pause download ${shortFilename}`);
  entry.resumeBtn.setAttribute('aria-label', `Resume download ${shortFilename}`);
  entry.cancelBtn.setAttribute('aria-label', `Cancel download ${shortFilename}`);

  syncJobActionButtons(job.id);

  const showProgress = shouldShowJobProgress(job);
  entry.progress.hidden = !showProgress;
  if (showProgress) {
    if (job.status === 'remuxing') {
      entry.progress.removeAttribute('value');
    } else {
      entry.progress.value = job.progress || 0;
    }
  }

  const statusInfo = buildJobStatusInfo(job);
  if (entry.meta.className !== statusInfo.className) {
    entry.meta.className = statusInfo.className;
  }
  if (entry.meta.textContent !== statusInfo.text) {
    entry.meta.textContent = statusInfo.text;
  }

  const warnText = typeof job.warning === 'string' ? job.warning.trim() : '';
  entry.warning.hidden = !warnText;
  if (entry.warning.textContent !== warnText) {
    entry.warning.textContent = warnText;
  }
}

function stopDirectJobPolling() {
  jobsPollActive = false;
  if (directPollTimer !== null) {
    if (typeof clearTimeout === 'function') {
      clearTimeout(directPollTimer);
    }
    directPollTimer = null;
  }
}

function hasActiveDownloadingDirectJob(jobs) {
  if (!Array.isArray(jobs)) return false;
  return jobs.some((job) => job && job.kind === 'direct' && job.status === 'downloading');
}

function scheduleDirectJobPolling(jobs) {
  const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  const shouldPoll = isVisible && !elements.jobsSection.hidden && hasActiveDownloadingDirectJob(jobs);
  if (!shouldPoll) {
    stopDirectJobPolling();
    return;
  }
  jobsPollActive = true;
  if (directPollTimer !== null || directPollInFlight) return;
  if (typeof setTimeout !== 'function') return;

  directPollTimer = setTimeout(async () => {
    directPollTimer = null;
    if (!jobsPollActive) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      stopDirectJobPolling();
      return;
    }
    directPollInFlight = true;
    try {
      await refreshState({ jobsOnly: true });
    } catch {
      // Ignore transient poll errors; next tick reschedules only if active direct job remains
    } finally {
      directPollInFlight = false;
      if (jobsPollActive) {
        scheduleDirectJobPolling(latestJobs);
      }
    }
  }, DIRECT_POLL_INTERVAL_MS);
}

function renderJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  latestJobs = list;
  if (list.length === 0) {
    for (const entry of jobElements.values()) {
      if (entry.rateExpiry != null) clearTimeout(entry.rateExpiry);
    }
    elements.jobsList.replaceChildren();
    jobElements.clear();
    elements.jobsSection.hidden = true;
    stopDirectJobPolling();
    return;
  }

  elements.jobsSection.hidden = false;
  const activeIds = new Set();

  for (let i = 0; i < list.length; i += 1) {
    const job = list[i];
    if (!job || !job.id) continue;
    activeIds.add(job.id);

    let entry = jobElements.get(job.id);
    if (!entry) {
      entry = createJobCardEntry(job.id);
      jobElements.set(job.id, entry);
    }
    updateJobCardEntry(entry, job);

    const existingAtIndex = elements.jobsList.children[i];
    if (existingAtIndex !== entry.li) {
      elements.jobsList.insertBefore(entry.li, existingAtIndex || null);
    }
  }

  for (const [id, entry] of jobElements.entries()) {
    if (!activeIds.has(id)) {
      if (entry.rateExpiry != null) clearTimeout(entry.rateExpiry);
      entry.li.remove();
      jobElements.delete(id);
    }
  }

  scheduleDirectJobPolling(list);
}

async function copyTextWithFeedback(text, button, labelText, statusText) {
  try {
    await navigator.clipboard.writeText(text);
    const original = button.textContent;
    button.textContent = labelText;
    setStatus(statusText);
    setTimeout(() => {
      button.textContent = original;
    }, 1500);
  } catch {
    setStatus('Could not copy to clipboard.');
  }
}

function renderDirectSubtitlesBox(container, item, title) {
  container.replaceChildren();
  const uiState = getVideoUiState(item);
  const subOptions = getMatchingSubtitleOptions(item.subtitleTracks, '');
  if (subOptions.length === 0) {
    container.hidden = true;
    return () => {};
  }

  container.hidden = false;
  const subControls = createSubtitleControls(uiState, subOptions, `${title} `, { allowEmbed: false });
  container.appendChild(subControls.element);

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'btn btn-primary btn-sm variant-btn';
  downloadBtn.textContent = 'Download with options';
  downloadBtn.setAttribute('aria-label', `Download ${title} with subtitle options`);
  downloadBtn.addEventListener('click', async () => {
    downloadBtn.disabled = true;
    setStatus('Starting download…');
    try {
      const itemKey = getVideoItemKey(item);
      const effectiveTitle = getEffectiveCardTitle(item, title);
      const payload = withCustomFilenameOverride({
        type: 'START_DIRECT_DOWNLOAD',
        url: item.url,
        title: effectiveTitle,
        ext: item.ext || 'mp4',
        tabId: currentTab?.id
      }, itemKey);
      appendSubtitlePayload(payload, uiState, subControls.getOptions(), { allowEmbed: false });
      const res = await startDownload(payload);
      if (!res?.ok) {
        setStatus(res?.error || 'Download failed.');
      } else {
        const feedback = formatStartFeedback(res, effectiveTitle);
        downloadBtn.textContent = feedback.buttonText;
        setStatus(feedback.statusText);
        setTimeout(() => {
          downloadBtn.textContent = 'Download with options';
        }, 1800);
      }
    } catch (err) {
      setStatus(err?.message || 'Download failed.');
    } finally {
      downloadBtn.disabled = false;
    }
  });
  container.appendChild(downloadBtn);
  return () => subControls.syncSettings();
}

function renderHlsVariantsBox(container, item, title, parsed) {
  container.replaceChildren();
  container.hidden = false;

  if (parsed.drmProtected) {
    const note = document.createElement('p');
    note.className = 'variant-note';
    note.textContent = 'DRM Protected stream — encrypted playback cannot be downloaded.';
    container.appendChild(note);
    return;
  }

  const uiState = getVideoUiState(item);

  if (parsed.type === 'master' && parsed.variants.length > 0) {
    const hasAudioChoices = Array.isArray(parsed.audioTracks) && parsed.audioTracks.some((t) => Boolean(t?.uri));
    const hasSubtitleChoices = Array.isArray(parsed.subtitleTracks)
      && parsed.subtitleTracks.some((t) => t && t.id != null && String(t.id));
    const anySeparateAudio = parsed.variants.some((v) => v.hasSeparateAudio);
    let subControlsRef = null;
    let separateAudioNoteEl = null;

    const syncSeparateAudioNote = () => {
      if (!separateAudioNoteEl) return;
      if (latestCompanion.connected) {
        separateAudioNoteEl.className = 'variant-note is-info';
        separateAudioNoteEl.textContent = `Separate audio and video tracks will be muxed automatically into ${getStreamFormatLabel()}.`;
      } else {
        separateAudioNoteEl.className = 'variant-note';
        separateAudioNoteEl.textContent =
          'This stream keeps audio on a separate track; install FFmpeg Companion to mux audio & video automatically into MP4.';
      }
    };

    if (!hasAudioChoices && !hasSubtitleChoices) {
      const list = document.createElement('ul');
      list.className = 'variants-list';

      for (const variant of parsed.variants) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-primary btn-sm variant-btn';
        const est = formatBytes(
          variant.estimatedSizeBytes || estimateHlsBytes(variant.bandwidth, parsed.totalDuration)
        );
        btn.textContent = `Download ${variant.qualityLabel}${est ? ` (~${est})` : ''}`;
        btn.setAttribute(
          'aria-label',
          `Download ${title} in ${variant.qualityLabel}${est ? `, estimated ${est}` : ''}`
        );
        if (est) {
          btn.title = 'Estimated size from stream bitrate and duration';
        }
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          setStatus(`Starting ${variant.qualityLabel} stream download…`);
          try {
            const itemKey = getVideoItemKey(item);
            const effectiveTitle = getEffectiveCardTitle(item, title);
            const res = await startDownload(withCustomFilenameOverride({
              type: 'START_HLS_DOWNLOAD',
              url: item.url,
              variantUrl: variant.url,
              title: effectiveTitle,
              qualityLabel: variant.qualityLabel,
              tabId: currentTab?.id
            }, itemKey));
            if (!res?.ok) {
              setStatus(res?.error || 'Failed to start stream download.');
            } else {
              const feedback = formatStartFeedback(res, `${variant.qualityLabel} stream`);
              setStatus(feedback.statusText);
            }
          } catch (err) {
            setStatus(err?.message || 'Failed to start stream download.');
          } finally {
            btn.disabled = false;
          }
        });
        li.appendChild(btn);
        list.appendChild(li);
      }

      container.appendChild(list);
    } else {
      const controls = document.createElement('div');
      controls.className = 'variant-controls';

      const qualitySelect = document.createElement('select');
      qualitySelect.className = 'field-control variant-select';
      qualitySelect.setAttribute('aria-label', `${title} Quality`);
      const variantItems = parsed.variants.map((v) => ({
        value: v.url,
        label: formatVariantOptionLabel(v, parsed.totalDuration)
      }));
      uiState.selectedVariantUrl = populateSelectOptions(
        qualitySelect,
        null,
        variantItems,
        uiState.selectedVariantUrl
      );
      controls.appendChild(createControlRow('Quality', qualitySelect));

      const audioSelect = document.createElement('select');
      audioSelect.className = 'field-control variant-select';
      audioSelect.setAttribute('aria-label', `${title} Audio track`);
      const audioRow = createControlRow('Audio', audioSelect);
      controls.appendChild(audioRow);

      let currentAudioOptions = [];
      const getSelectedVariant = () =>
        parsed.variants.find((v) => v.url === uiState.selectedVariantUrl) || parsed.variants[0];

      const subControls = createSubtitleControls(
        uiState,
        getMatchingSubtitleOptions(parsed.subtitleTracks, getSelectedVariant().subtitleGroupId || ''),
        `${title} `
      );
      subControlsRef = subControls;
      controls.appendChild(subControls.element);

      const downloadBtn = document.createElement('button');
      downloadBtn.type = 'button';
      downloadBtn.className = 'btn btn-primary btn-sm variant-btn';

      const syncForVariant = () => {
        const chosen = getSelectedVariant();
        currentAudioOptions = getMatchingHlsAudioOptions(parsed, chosen);
        const audioItems = currentAudioOptions.map((opt, idx) => ({
          value: opt.value,
          label: formatHlsAudioLabel(opt.track, idx)
        }));
        uiState.selectedAudioTrackId = populateSelectOptions(
          audioSelect,
          'Default audio',
          audioItems,
          uiState.selectedAudioTrackId
        );
        audioRow.hidden = currentAudioOptions.length === 0;

        const subOpts = getMatchingSubtitleOptions(parsed.subtitleTracks, chosen.subtitleGroupId || '');
        subControls.setOptions(subOpts);

        const label = chosen.qualityLabel || (chosen.height ? `${chosen.height}p` : 'Stream');
        downloadBtn.textContent = `Download ${label}`;
        downloadBtn.setAttribute('aria-label', `Download ${title} in ${label}`);
      };

      qualitySelect.addEventListener('change', () => {
        uiState.selectedVariantUrl = qualitySelect.value;
        syncForVariant();
      });

      audioSelect.addEventListener('change', () => {
        uiState.selectedAudioTrackId = audioSelect.value;
      });

      downloadBtn.addEventListener('click', async () => {
        const chosen = getSelectedVariant();
        const label = chosen.qualityLabel || (chosen.height ? `${chosen.height}p` : 'Stream');
        downloadBtn.disabled = true;
        setStatus(`Starting ${label} stream download…`);
        try {
          const itemKey = getVideoItemKey(item);
          const effectiveTitle = getEffectiveCardTitle(item, title);
          const payload = withCustomFilenameOverride({
            type: 'START_HLS_DOWNLOAD',
            url: item.url,
            variantUrl: chosen.url,
            title: effectiveTitle,
            qualityLabel: label,
            tabId: currentTab?.id
          }, itemKey);
          if (
            uiState.selectedAudioTrackId &&
            currentAudioOptions.some((opt) => opt.value === uiState.selectedAudioTrackId)
          ) {
            payload.audioTrackId = uiState.selectedAudioTrackId;
          }
          appendSubtitlePayload(payload, uiState, subControls.getOptions());

          const res = await startDownload(payload);
          if (!res?.ok) {
            setStatus(res?.error || 'Failed to start stream download.');
          } else {
            const feedback = formatStartFeedback(res, `${label} stream`);
            setStatus(feedback.statusText);
          }
        } catch (err) {
          setStatus(err?.message || 'Failed to start stream download.');
        } finally {
          downloadBtn.disabled = false;
        }
      });

      syncForVariant();
      controls.appendChild(downloadBtn);
      container.appendChild(controls);
    }

    if (anySeparateAudio) {
      separateAudioNoteEl = document.createElement('p');
      syncSeparateAudioNote();
      container.appendChild(separateAudioNoteEl);
    }
    return () => {
      subControlsRef?.syncSettings();
      syncSeparateAudioNote();
    };
  }

  const singleSubOptions = getMatchingSubtitleOptions(parsed.subtitleTracks, '');
  let subControls = null;
  if (singleSubOptions.length > 0) {
    subControls = createSubtitleControls(uiState, singleSubOptions, `${title} `);
    container.appendChild(subControls.element);
  }

  const singleBtn = document.createElement('button');
  singleBtn.type = 'button';
  singleBtn.className = 'btn btn-primary btn-sm';
  const singleEst = formatBytes(item.estimatedSizeBytes || parsed.estimatedSizeBytes);
  const durationStr = formatDuration(parsed.totalDuration || item.duration);
  const singleDetails = [
    durationStr,
    singleEst ? `~${singleEst}` : parsed.isLive || item.isLive ? 'Live' : ''
  ].filter(Boolean);
  singleBtn.textContent = `Download Stream${singleDetails.length > 0 ? ` (${singleDetails.join(' · ')})` : ''}`;
  singleBtn.addEventListener('click', async () => {
    singleBtn.disabled = true;
    try {
      const itemKey = getVideoItemKey(item);
      const effectiveTitle = getEffectiveCardTitle(item, title);
      const payload = withCustomFilenameOverride({
        type: 'START_HLS_DOWNLOAD',
        url: item.url,
        audioUrl: item.audioUrl || null,
        title: effectiveTitle,
        tabId: currentTab?.id
      }, itemKey);
      if (subControls) {
        appendSubtitlePayload(payload, uiState, subControls.getOptions());
      }
      const res = await startDownload(payload);
      if (!res?.ok) {
        setStatus(res?.error || 'Failed to start stream download.');
      } else {
        const feedback = formatStartFeedback(res, effectiveTitle);
        setStatus(feedback.statusText);
      }
    } catch (err) {
      setStatus(err?.message || 'Failed to start stream download.');
    } finally {
      singleBtn.disabled = false;
    }
  });
  container.appendChild(singleBtn);
  return () => {
    subControls?.syncSettings();
  };
}

function renderDashVariantsBox(container, item, title, parsed) {
  container.replaceChildren();
  container.hidden = false;

  if (parsed.drmProtected) {
    const schemes = parsed.drmSchemes?.length ? ` (${parsed.drmSchemes.join(', ')})` : '';
    const note = document.createElement('p');
    note.className = 'variant-note';
    note.textContent = `DRM Protected stream${schemes} — cannot be downloaded.`;
    container.appendChild(note);
    return;
  }

  const videoTracks = parsed.videoTracks || [];
  if (videoTracks.length === 0) {
    const note = document.createElement('p');
    note.className = 'variant-note';
    note.textContent = 'No downloadable DASH video tracks found in manifest.';
    container.appendChild(note);
    return;
  }

  const uiState = getVideoUiState(item);
  const audioTracks = Array.isArray(parsed.audioTracks) ? parsed.audioTracks : [];
  const subOptions = getMatchingSubtitleOptions(parsed.subtitleTracks, '');
  const hasAudioChoices = audioTracks.length > 0;
  const hasSubtitleChoices = subOptions.length > 0;
  let subControlsRef = null;
  let separateAudioNoteEl = null;

  const syncSeparateAudioNote = () => {
    if (!separateAudioNoteEl) return;
    if (latestCompanion.connected) {
      separateAudioNoteEl.className = 'variant-note is-info';
      separateAudioNoteEl.textContent = `Video and audio tracks will be muxed automatically into ${getStreamFormatLabel()}.`;
    } else {
      separateAudioNoteEl.className = 'variant-note';
      separateAudioNoteEl.textContent =
        'DASH stream has separate audio; install FFmpeg Companion to mux audio & video into MP4.';
    }
  };

  if (!hasAudioChoices && !hasSubtitleChoices) {
    const list = document.createElement('ul');
    list.className = 'variants-list';

    for (const track of videoTracks) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-sm variant-btn';
      const est = formatBytes(
        track.estimatedSizeBytes || estimateHlsBytes(track.bandwidth, parsed.totalDuration)
      );
      const label = track.qualityLabel || (track.height ? `${track.height}p` : 'Video');
      btn.textContent = `Download ${label}${est ? ` (~${est})` : ''}`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        setStatus(`Starting ${label} DASH download…`);
        try {
          const itemKey = getVideoItemKey(item);
          const effectiveTitle = getEffectiveCardTitle(item, title);
          const res = await startDownload(withCustomFilenameOverride({
            type: 'START_DASH_DOWNLOAD',
            url: item.url,
            videoTrackId: String(track.id),
            title: effectiveTitle,
            qualityLabel: label,
            tabId: currentTab?.id
          }, itemKey));
          if (!res?.ok) {
            setStatus(res?.error || 'Failed to start DASH download.');
          } else {
            const feedback = formatStartFeedback(res, `${label} DASH stream`);
            setStatus(feedback.statusText);
          }
        } catch (err) {
          setStatus(err?.message || 'Failed to start DASH download.');
        } finally {
          btn.disabled = false;
        }
      });
      li.appendChild(btn);
      list.appendChild(li);
    }

    container.appendChild(list);
  } else {
    const controls = document.createElement('div');
    controls.className = 'variant-controls';

    const qualitySelect = document.createElement('select');
    qualitySelect.className = 'field-control variant-select';
    qualitySelect.setAttribute('aria-label', `${title} Quality`);
    const videoItems = videoTracks.map((t) => ({
      value: String(t.id),
      label: formatVariantOptionLabel(t, parsed.totalDuration)
    }));
    uiState.selectedVideoTrackId = populateSelectOptions(
      qualitySelect,
      null,
      videoItems,
      uiState.selectedVideoTrackId
    );
    controls.appendChild(createControlRow('Quality', qualitySelect));

    const audioOptions = audioTracks.map((t, idx) => ({
      value: String(t.id),
      label: formatDashAudioLabel(t, idx)
    }));
    if (audioOptions.length > 0) {
      const audioSelect = document.createElement('select');
      audioSelect.className = 'field-control variant-select';
      audioSelect.setAttribute('aria-label', `${title} Audio track`);
      uiState.selectedAudioTrackId = populateSelectOptions(
        audioSelect,
        'Default audio',
        audioOptions,
        uiState.selectedAudioTrackId
      );
      audioSelect.addEventListener('change', () => {
        uiState.selectedAudioTrackId = audioSelect.value;
      });
      controls.appendChild(createControlRow('Audio', audioSelect));
    }

    let subControls = null;
    if (hasSubtitleChoices) {
      subControls = createSubtitleControls(uiState, subOptions, `${title} `);
      subControlsRef = subControls;
      controls.appendChild(subControls.element);
    }

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'btn btn-primary btn-sm variant-btn';

    const getSelectedVideo = () =>
      videoTracks.find((t) => String(t.id) === uiState.selectedVideoTrackId) || videoTracks[0];

    const syncDownloadLabel = () => {
      const chosen = getSelectedVideo();
      const label = chosen.qualityLabel || (chosen.height ? `${chosen.height}p` : 'Video');
      downloadBtn.textContent = `Download ${label}`;
      downloadBtn.setAttribute('aria-label', `Download ${title} in ${label}`);
    };

    qualitySelect.addEventListener('change', () => {
      uiState.selectedVideoTrackId = qualitySelect.value;
      syncDownloadLabel();
    });

    downloadBtn.addEventListener('click', async () => {
      const chosen = getSelectedVideo();
      const label = chosen.qualityLabel || (chosen.height ? `${chosen.height}p` : 'Video');
      downloadBtn.disabled = true;
      setStatus(`Starting ${label} DASH download…`);
      try {
        const itemKey = getVideoItemKey(item);
        const effectiveTitle = getEffectiveCardTitle(item, title);
        const payload = withCustomFilenameOverride({
          type: 'START_DASH_DOWNLOAD',
          url: item.url,
          videoTrackId: String(chosen.id),
          title: effectiveTitle,
          qualityLabel: label,
          tabId: currentTab?.id
        }, itemKey);
        if (
          uiState.selectedAudioTrackId &&
          audioOptions.some((opt) => opt.value === uiState.selectedAudioTrackId)
        ) {
          payload.audioTrackId = uiState.selectedAudioTrackId;
        }
        if (subControls) {
          appendSubtitlePayload(payload, uiState, subControls.getOptions());
        }

        const res = await startDownload(payload);
        if (!res?.ok) {
          setStatus(res?.error || 'Failed to start DASH download.');
        } else {
          const feedback = formatStartFeedback(res, `${label} DASH stream`);
          setStatus(feedback.statusText);
        }
      } catch (err) {
        setStatus(err?.message || 'Failed to start DASH download.');
      } finally {
        downloadBtn.disabled = false;
      }
    });

    syncDownloadLabel();
    controls.appendChild(downloadBtn);
    container.appendChild(controls);
  }

  if (audioTracks.length > 0) {
    separateAudioNoteEl = document.createElement('p');
    syncSeparateAudioNote();
    container.appendChild(separateAudioNoteEl);
  }
  return () => {
    subControlsRef?.syncSettings();
    syncSeparateAudioNote();
  };
}

function getExportSnapshotSig(settings = latestSettings, companion = latestCompanion) {
  return JSON.stringify({
    outputFormat: settings?.outputFormat || 'mp4',
    maxHeight: settings?.maxHeight || 0,
    codecPreference: normalizeCodecPreference(settings?.codecPreference),
    encodeQuality: normalizeEncodeQuality(settings?.encodeQuality),
    audioLanguage: settings?.audioLanguage || '',
    subtitleMode: settings?.subtitleMode || 'off',
    subtitleLanguage: settings?.subtitleLanguage || '',
    subfolder: settings?.subfolder || '',
    filenameTemplate: settings?.filenameTemplate || '',
    organizeBy: settings?.organizeBy || 'none',
    skipIntroSec: normalizeSkipIntroSec(settings?.skipIntroSec),
    skipIntroMode: normalizeSkipIntroMode(settings?.skipIntroMode),
    skipIntroDomains: Array.isArray(settings?.skipIntroDomains) ? settings.skipIntroDomains : [],
    connected: Boolean(companion?.connected),
    supportsAudioExport: Boolean(companion?.supportsAudioExport),
    supportsTrim: Boolean(companion?.supportsTrim),
    supportsOpenEndTrim: Boolean(companion?.supportsOpenEndTrim),
    supportsSmartCut: Boolean(companion?.supportsSmartCut)
  });
}

function isFocusInsideContainer(container) {
  if (!container || typeof document === 'undefined') return false;
  let node = document.activeElement;
  while (node) {
    if (node === container) return true;
    node = node.parentNode || null;
  }
  return false;
}

function syncBatchToolbar() {
  if (!elements.batchBar) return;
  const distinctEligibleKeys = new Set(renderedBatchEntries.map((entry) => entry.batchKey));
  for (const key of Array.from(selectedBatchKeys)) {
    if (!distinctEligibleKeys.has(key)) {
      selectedBatchKeys.delete(key);
    }
  }
  const selectedCount = selectedBatchKeys.size;
  const showBatchBar = distinctEligibleKeys.size >= 2 || selectedCount > 0;
  elements.batchBar.hidden = !showBatchBar;
  if (elements.batchDownloadBtn) {
    elements.batchDownloadBtn.disabled = selectedCount === 0;
    elements.batchDownloadBtn.textContent = selectedCount > 0
      ? `Download selected (${selectedCount})`
      : 'Download selected';
  }
  if (elements.selectAllBtn) {
    elements.selectAllBtn.disabled = distinctEligibleKeys.size === 0 || selectedCount >= distinctEligibleKeys.size;
  }
  if (elements.clearSelectionBtn) {
    elements.clearSelectionBtn.disabled = selectedCount === 0;
  }
}

function syncCardCheckboxes() {
  for (const entry of videoCardEntries.values()) {
    if (entry.checkbox) {
      entry.checkbox.checked = Boolean(entry.batchKey && selectedBatchKeys.has(entry.batchKey));
    }
  }
}

async function toggleHiddenDomain(hostname) {
  const normalized = getHostnameFromUrl(`https://${hostname}/`);
  if (!normalized) return;
  const currentList = Array.isArray(latestSettings.hiddenDomains) ? latestSettings.hiddenDomains : [];
  const exists = currentList.includes(normalized);
  const nextDomains = exists
    ? currentList.filter((d) => d !== normalized)
    : [...currentList, normalized];

  const nextSettings = {
    ...latestSettings,
    hiddenDomains: nextDomains
  };

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      settings: nextSettings
    });
    if (!res?.ok) {
      setStatus(res?.error || 'Could not update hidden domains.');
      return;
    }
    renderSettings(res.settings || nextSettings, { preserveFocused: false });
    if (latestTabState) {
      renderVideos(latestTabState);
    }
    setStatus(exists ? `Showing videos from ${normalized}.` : `Hidden videos from ${normalized}.`);
  } catch (err) {
    setStatus(err?.message || 'Could not update hidden domains.');
  }
}

function renderHistory(history) {
  latestHistory = normalizeHistoryEntries(history);
  if (elements.historyCount) {
    elements.historyCount.textContent = String(latestHistory.length);
    elements.historyCount.hidden = latestHistory.length === 0;
  }
  if (elements.historyNote) {
    elements.historyNote.textContent = latestSettings.historyEnabled
      ? 'Stored locally (up to 200 items). Turning off clears saved history.'
      : 'History is off in settings. Turning off clears saved history.';
  }
  if (elements.clearHistoryBtn) {
    elements.clearHistoryBtn.hidden = latestHistory.length === 0;
  }
  if (!elements.historyList || !elements.historyEmpty) return;

  elements.historyList.replaceChildren();
  if (latestHistory.length === 0) {
    elements.historyEmpty.hidden = false;
    elements.historyEmpty.textContent = latestSettings.historyEnabled
      ? 'No completed downloads recorded yet.'
      : 'No download history recorded yet.';
    return;
  }

  elements.historyEmpty.hidden = true;
  for (const entry of latestHistory) {
    const li = document.createElement('li');
    li.className = 'history-item';
    li.dataset.historyId = entry.id;

    const top = document.createElement('div');
    top.className = 'history-item-top';

    const name = document.createElement('span');
    name.className = 'history-name';
    name.textContent = entry.filename.split(/[\\/]/).pop() || entry.filename;
    name.title = entry.filename;
    top.appendChild(name);

    if (entry.kind) {
      top.appendChild(createBadge(entry.kind.toUpperCase(), 'job-kind-badge'));
    }
    li.appendChild(top);

    const metaParts = [
      formatBytes(entry.bytes),
      formatHistoryDate(entry.completedAt)
    ].filter(Boolean);
    if (metaParts.length > 0) {
      const meta = document.createElement('div');
      meta.className = 'history-meta';
      meta.textContent = metaParts.join(' · ');
      li.appendChild(meta);
    }

    elements.historyList.appendChild(li);
  }
}

function getVideoControlsSignature(item, displayTitle) {
  const subtitleSig = Array.isArray(item?.subtitleTracks)
    ? item.subtitleTracks
      .map((t) => `${t?.id ?? ''}|${t?.lang ?? ''}|${t?.label ?? ''}|${t?.groupId ?? ''}`)
      .join(',')
    : '';
  return [
    item?.kind || '',
    item?.url || '',
    item?.audioUrl || '',
    item?.streamId || '',
    item?.frameId ?? '',
    item?.ext || '',
    item?.formatLabel || '',
    item?.drmProtected === true ? '1' : '0',
    latestCompanion.connected ? '1' : '0',
    displayTitle || '',
    subtitleSig
  ].join('\0');
}

function getVideoMetaSignature(item, tabMeta, controlsSig, filterReasons = []) {
  return [
    controlsSig,
    filterReasons.join(','),
    item?.isPlaying ? '1' : '0',
    item?.width || 0,
    item?.height || 0,
    tabMeta?.activeMeta?.width || 0,
    tabMeta?.activeMeta?.height || 0,
    item?.sizeBytes || 0,
    item?.estimatedSizeBytes || 0,
    item?.isLive ? '1' : '0',
    item?.duration || 0,
    tabMeta?.activeMeta?.duration || 0,
    item?.hasSeparateAudio ? '1' : '0',
    item?.hasVideo ? '1' : '0',
    item?.hasAudio ? '1' : '0',
    item?.poster || '',
    item?.frameThumbnail || '',
    item?.frameTimeSec ?? '',
    item?.isIntroFrame ? '1' : '0',
    tabMeta?.activeMeta?.poster || '',
    tabMeta?.activeMeta?.frameThumbnail || '',
    tabMeta?.activeMeta?.frameTimeSec ?? '',
    tabMeta?.activeMeta?.isIntroFrame ? '1' : '0',
    tabMeta?.pageThumbnail || ''
  ].join('\0');
}

function createRenamePencilSvg() {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute('d', 'M12 20h9');
  const pencil = document.createElementNS(svgNs, 'path');
  pencil.setAttribute('d', 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z');
  svg.appendChild(path);
  svg.appendChild(pencil);
  return svg;
}

function buildVideoTopElement(
  item,
  tabMeta,
  displayTitle,
  isDrmProtected,
  { filterReasons = [], checkbox = null, canRename = false, itemKey = '', onRenameCommit = null } = {}
) {
  const top = document.createElement('div');
  top.className = 'media-top';
  if (checkbox) {
    const selectWrap = document.createElement('div');
    selectWrap.className = 'media-select-wrap';
    selectWrap.appendChild(checkbox);
    top.appendChild(selectWrap);
  }
  top.appendChild(createMediaThumbnail(item, tabMeta));

  const info = document.createElement('div');
  info.className = 'media-info';

  const titleRow = document.createElement('div');
  titleRow.className = 'media-title-row';

  const titleEl = document.createElement('p');
  titleEl.className = 'media-title';
  titleEl.textContent = displayTitle;
  titleRow.appendChild(titleEl);

  if (canRename && itemKey) {
    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'btn btn-ghost btn-icon media-rename-btn';
    renameBtn.title = 'Rename video';
    renameBtn.setAttribute('aria-label', 'Rename video');
    renameBtn.appendChild(createRenamePencilSvg());

    const startInlineRename = () => {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'field-control media-title-input';
      input.setAttribute('aria-label', 'Rename video title');
      input.value = customTitles.get(itemKey) || titleEl.textContent || '';

      let finished = false;
      const restoreTitleRow = () => {
        titleRow.replaceChildren(titleEl, renameBtn);
      };
      const commitRename = () => {
        if (finished) return;
        finished = true;
        const trimmed = String(input.value ?? '').trim();
        if (trimmed) {
          customTitles.set(itemKey, trimmed);
        } else {
          customTitles.delete(itemKey);
        }
        restoreTitleRow();
        if (typeof onRenameCommit === 'function') {
          onRenameCommit(titleEl, trimmed);
        }
      };
      const cancelRename = () => {
        if (finished) return;
        finished = true;
        restoreTitleRow();
      };

      input.addEventListener('keydown', (event) => {
        if (event?.key === 'Enter') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          commitRename();
        } else if (event?.key === 'Escape') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          cancelRename();
        }
      });
      input.addEventListener('blur', () => {
        commitRename();
      });

      titleRow.replaceChildren(input);
      if (typeof input.focus === 'function') input.focus();
      if (typeof input.select === 'function') input.select();
    };

    renameBtn.addEventListener('click', startInlineRename);
    titleRow.appendChild(renameBtn);
  }

  info.appendChild(titleRow);

  const metaRow = document.createElement('div');
  metaRow.className = 'media-meta';
  metaRow.appendChild(createBadge(item.formatLabel || 'VIDEO'));

  if (item.isPlaying) {
    metaRow.appendChild(createBadge('Playing', 'badge-playing'));
  }

  if (isDrmProtected) {
    metaRow.appendChild(createBadge('DRM Protected', 'badge-danger'));
  }

  if (filterReasons.length > 0) {
    const labels = filterReasons.map(formatFilterReasonLabel).join(', ');
    metaRow.appendChild(createBadge(`Filtered: ${labels}`, 'badge-filtered'));
  }

  if (item.kind === 'hls' && item.hasSeparateAudio && !latestCompanion.connected) {
    const b = createBadge('Companion needed for audio', 'badge-warn');
    b.title = 'This stream has a separate audio track. Install or reconnect FFmpeg Companion to include audio.';
    metaRow.appendChild(b);
  }

  if (item.kind === 'mse' && item.hasVideo && !item.hasAudio) {
    const b = createBadge('No audio buffered', 'badge-warn');
    b.title = 'No audio track has been buffered yet (video may be muted). Unmute the video or download the HLS stream instead.';
    metaRow.appendChild(b);
  }

  const allowActiveDims = item.kind !== 'hls' || item.isMasterPlaylist !== false;
  const activeWidth = item.width || (allowActiveDims ? tabMeta.activeMeta?.width : 0) || 0;
  const activeHeight = item.height || (allowActiveDims ? tabMeta.activeMeta?.height : 0) || 0;
  if (activeHeight > 0) {
    metaRow.appendChild(createBadge(`${activeHeight}p`));
  } else if (activeWidth > 0) {
    metaRow.appendChild(createBadge(`${activeWidth}px`));
  }

  const exactSize = formatBytes(item.sizeBytes);
  const estSize = !exactSize ? formatBytes(item.estimatedSizeBytes) : '';
  if (exactSize) {
    metaRow.appendChild(createBadge(exactSize, 'badge-size'));
  } else if (estSize) {
    const b = createBadge(`~${estSize}`, 'badge-size');
    b.title = 'Estimated size';
    metaRow.appendChild(b);
  } else if (item.isLive) {
    metaRow.appendChild(createBadge('Live stream', 'badge-muted'));
  } else {
    metaRow.appendChild(createBadge('Size unknown', 'badge-muted'));
  }

  const durationVal = item.duration || tabMeta.activeMeta?.duration;
  const durStr = formatDuration(durationVal);
  if (durStr) {
    metaRow.appendChild(createBadge(durStr));
  }

  const host = getHostname(item.url);
  if (host) {
    const hostEl = document.createElement('span');
    hostEl.className = 'media-host';
    hostEl.textContent = host;
    metaRow.appendChild(hostEl);
  }

  info.appendChild(metaRow);
  top.appendChild(info);
  return top;
}

function renderVideos(tabState) {
  latestTabState = tabState || { items: [], meta: {} };
  const sorted = sortMediaItems(latestTabState.items || []);
  const tabMeta = latestTabState.meta || {};
  const { visible, hidden, reasonCounts } = partitionMediaItems(sorted, latestSettings, tabMeta);
  const reasonsByItem = new Map();
  for (const entry of visible) reasonsByItem.set(entry.item, entry.reasons);
  for (const entry of hidden) reasonsByItem.set(entry.item, entry.reasons);

  const renderedEntries = showHidden
    ? sorted.map((item) => ({ item, reasons: reasonsByItem.get(item) || [] }))
    : visible;

  if (elements.filterBar) {
    const hasHidden = hidden.length > 0;
    elements.filterBar.hidden = !hasHidden;
    if (hasHidden) {
      if (elements.filterSummary) {
        elements.filterSummary.textContent = formatHiddenSummary(reasonCounts, hidden.length);
      }
      if (elements.toggleHiddenBtn) {
        elements.toggleHiddenBtn.textContent = showHidden ? 'Hide filtered' : 'Show hidden';
        elements.toggleHiddenBtn.setAttribute('aria-pressed', showHidden ? 'true' : 'false');
      }
    } else if (showHidden) {
      showHidden = false;
    }
  }

  const resolveDisplayTitle = (item) => {
    const itemKey = getVideoItemKey(item);
    const customTitle = customTitles.get(itemKey);
    if (customTitle) {
      return customTitle;
    }
    const pageUrl = currentTab?.url || '';
    const siteName = tabMeta?.siteName || '';
    const candidates = [
      item.title,
      tabMeta.activeMeta?.title,
      tabMeta.pageTitle,
      currentTab?.title,
      getNameFromUrl(item.url)
    ];
    for (const candidate of candidates) {
      const cleaned = cleanVideoTitle(candidate, { pageUrl, siteName });
      if (cleaned && !isGenericTitle(cleaned)) {
        return cleaned;
      }
    }
    return 'Video';
  };

  renderedBatchEntries = [];
  for (const { item } of renderedEntries) {
    if (isBatchEligible(item)) {
      renderedBatchEntries.push({
        item,
        batchKey: getBatchDedupeKey(item),
        title: resolveDisplayTitle(item)
      });
    }
  }
  syncBatchToolbar();

  if (sorted.length === 0) {
    elements.videosList.replaceChildren();
    videoCardEntries.clear();
    elements.videoCount.textContent = 'No videos found yet';
    elements.emptyState.hidden = false;

    if (tabMeta.hasActiveDrm === true) {
      elements.emptyTitle.textContent = 'DRM-protected video detected';
      elements.emptyDesc.textContent = tabMeta.drmKeySystem
        ? `This video uses hardware/EME DRM (${tabMeta.drmKeySystem}) and cannot be downloaded.`
        : 'This video uses DRM encryption and cannot be downloaded.';
    } else if (tabMeta.hasBlobVideo && !tabMeta.hasActiveDrm) {
      elements.emptyTitle.textContent = 'Streaming player detected';
      elements.emptyDesc.textContent =
        'Streaming player detected — play for a few seconds or click Rescan.';
    } else {
      elements.emptyTitle.textContent = 'No videos detected on this tab yet';
      elements.emptyDesc.textContent =
        'Start playing the video for a couple of seconds, then click Rescan.';
    }
    return;
  }

  if (hidden.length > 0 && !showHidden) {
    elements.videoCount.textContent = `${visible.length} shown · ${hidden.length} hidden`;
  } else {
    elements.videoCount.textContent =
      sorted.length === 1 ? '1 video detected' : `${sorted.length} videos detected`;
  }

  if (renderedEntries.length === 0) {
    elements.videosList.replaceChildren();
    videoCardEntries.clear();
    elements.emptyState.hidden = false;
    elements.emptyTitle.textContent = 'All detected videos are hidden';
    elements.emptyDesc.textContent =
      'Click Show hidden above or adjust your filters in Download settings.';
    return;
  }

  elements.emptyState.hidden = true;

  const activeKeys = new Set();

  for (let i = 0; i < renderedEntries.length; i += 1) {
    const { item, reasons } = renderedEntries[i];
    const itemKey = getVideoItemKey(item);
    activeKeys.add(itemKey);

    const displayTitle = resolveDisplayTitle(item);
    const isDrmProtected = item.drmProtected === true;
    const isEligible = isBatchEligible(item);
    const batchKey = isEligible ? getBatchDedupeKey(item) : '';
    const controlsSig = getVideoControlsSignature(item, displayTitle);
    const metaSig = getVideoMetaSignature(item, tabMeta, controlsSig, reasons);

    const handleInlineRenameCommit = (titleNode) => {
      const currentEntry = videoCardEntries.get(itemKey);
      if (!currentEntry) return;
      const nextTitle = resolveDisplayTitle(currentEntry.item);
      currentEntry.displayTitle = nextTitle;
      if (titleNode) {
        titleNode.textContent = nextTitle;
      }
      if (currentEntry.checkbox) {
        currentEntry.checkbox.setAttribute('aria-label', `Select ${nextTitle} for batch download`);
      }
      const latestMeta = latestTabState?.meta || tabMeta;
      currentEntry.controlsSig = getVideoControlsSignature(currentEntry.item, nextTitle);
      currentEntry.metaSig = getVideoMetaSignature(
        currentEntry.item,
        latestMeta,
        currentEntry.controlsSig,
        currentEntry.filterReasons || []
      );
      for (const batchEntry of renderedBatchEntries) {
        if (getVideoItemKey(batchEntry.item) === itemKey) {
          batchEntry.title = nextTitle;
        }
      }
      if (typeof currentEntry.onTitleChanged === 'function') {
        currentEntry.onTitleChanged(nextTitle);
      }
    };

    let entry = videoCardEntries.get(itemKey);
    if (entry && entry.controlsSig === controlsSig) {
      entry.item = item;
      entry.displayTitle = displayTitle;
      entry.batchKey = batchKey;
      entry.filterReasons = reasons;
      if (reasons.length > 0) {
        entry.li.classList.add('is-filtered');
      } else {
        entry.li.classList.remove('is-filtered');
      }
      if (entry.checkbox) {
        entry.checkbox.checked = Boolean(batchKey && selectedBatchKeys.has(batchKey));
      }
      if (entry.metaSig !== metaSig) {
        const nextTop = buildVideoTopElement(item, tabMeta, displayTitle, isDrmProtected, {
          filterReasons: reasons,
          checkbox: entry.checkbox,
          canRename: isEligible,
          itemKey,
          onRenameCommit: handleInlineRenameCommit
        });
        entry.li.insertBefore(nextTop, entry.top);
        entry.top.remove();
        entry.top = nextTop;
        entry.metaSig = metaSig;
      }
      if (typeof entry.syncSettings === 'function') {
        entry.syncSettings();
      }
      const existingAtIndex = elements.videosList.children[i];
      if (existingAtIndex !== entry.li) {
        elements.videosList.insertBefore(entry.li, existingAtIndex || null);
      }
      continue;
    }

    if (entry) {
      entry.li.remove();
    }

    const li = document.createElement('li');
    li.className = reasons.length > 0 ? 'media-card is-filtered' : 'media-card';
    li.dataset.itemKey = itemKey;

    let checkbox = null;
    if (isEligible) {
      checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'media-select-checkbox';
      checkbox.checked = selectedBatchKeys.has(batchKey);
      checkbox.setAttribute('aria-label', `Select ${displayTitle} for batch download`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          selectedBatchKeys.add(batchKey);
        } else {
          selectedBatchKeys.delete(batchKey);
        }
        syncCardCheckboxes();
        syncBatchToolbar();
      });
    }

    const top = buildVideoTopElement(item, tabMeta, displayTitle, isDrmProtected, {
      filterReasons: reasons,
      checkbox,
      canRename: isEligible,
      itemKey,
      onRenameCommit: handleInlineRenameCommit
    });
    li.appendChild(top);

    const actions = document.createElement('div');
    actions.className = 'media-actions';

    const variantsBox = document.createElement('div');
    variantsBox.className = 'variants-box';
    variantsBox.hidden = true;

    const exportBox = document.createElement('div');
    exportBox.className = 'export-box';
    exportBox.hidden = true;

    const exportPanelMount = document.createElement('div');
    exportPanelMount.className = 'export-panel-mount';
    exportBox.appendChild(exportPanelMount);

    const uiState = getVideoUiState(item);
    let syncCardSettings = null;
    let exportSnapSig = '';
    let exportDirty = false;
    let domainToggleBtn = null;
    const itemHost = getHostnameFromUrl(item.url);

    exportPanelMount.addEventListener('input', () => {
      exportDirty = true;
    });
    exportPanelMount.addEventListener('change', () => {
      exportDirty = true;
    });

    const syncDomainToggle = () => {
      if (!domainToggleBtn || !itemHost) return;
      const hiddenNow = isDomainHidden(item.url, latestSettings.hiddenDomains);
      domainToggleBtn.textContent = hiddenNow ? `Unhide ${itemHost}` : `Hide ${itemHost}`;
      domainToggleBtn.setAttribute('aria-label', hiddenNow ? `Unhide videos from ${itemHost}` : `Hide videos from ${itemHost}`);
    };

    const mountExportPanel = () => {
      const currentEntry = videoCardEntries.get(itemKey);
      const currentItem = currentEntry?.item || item;
      const currentTitle = currentEntry?.displayTitle || displayTitle;
      exportPanelMount.replaceChildren();
      exportDirty = false;
      const panelEl = createExportPanel({
        item: currentItem,
        title: currentTitle,
        tabId: currentTab?.id,
        settings: { ...latestSettings },
        companion: { ...latestCompanion },
        startDownload,
        setStatus,
        getDefaultFilenameOverride: () => customTitles.get(itemKey) || ''
      });
      if (panelEl) {
        exportPanelMount.appendChild(panelEl);
      }
      exportSnapSig = getExportSnapshotSig(latestSettings, latestCompanion);
      syncDomainToggle();
    };

    const syncExportSettings = () => {
      syncDomainToggle();
      if (!uiState.exportOpen || exportBox.hidden) return;
      const nextSig = getExportSnapshotSig(latestSettings, latestCompanion);
      if (nextSig !== exportSnapSig && !exportDirty && !isFocusInsideContainer(exportBox)) {
        mountExportPanel();
      }
    };

    const onTitleChanged = () => {
      if (!uiState.exportOpen || exportBox.hidden) return;
      if (!exportDirty && !isFocusInsideContainer(exportBox)) {
        mountExportPanel();
      }
    };

    if (item.kind === 'direct') {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn btn-primary btn-sm';
      dlBtn.textContent = 'Download';
      dlBtn.disabled = isDrmProtected;
      dlBtn.setAttribute('aria-label', `Download ${displayTitle} (${item.formatLabel})`);
      if (isDrmProtected) {
        dlBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        dlBtn.addEventListener('click', async () => {
          dlBtn.disabled = true;
          setStatus('Starting download…');
          try {
            const effectiveTitle = getEffectiveCardTitle(item, displayTitle);
            const res = await startDownload(withCustomFilenameOverride({
              type: 'START_DIRECT_DOWNLOAD',
              url: item.url,
              title: effectiveTitle,
              ext: item.ext || 'mp4',
              tabId: currentTab?.id
            }, itemKey));
            if (res?.ok) {
              const feedback = formatStartFeedback(res, effectiveTitle);
              dlBtn.textContent = feedback.buttonText;
              setStatus(feedback.statusText);
              setTimeout(() => {
                dlBtn.textContent = 'Download';
              }, 1800);
            } else {
              setStatus(res?.error || 'Download failed.');
            }
          } catch (err) {
            setStatus(err?.message || 'Download failed.');
          } finally {
            dlBtn.disabled = false;
          }
        });
      }
      actions.appendChild(dlBtn);

      const hasDirectSubtitles = getMatchingSubtitleOptions(item.subtitleTracks, '').length > 0;
      if (hasDirectSubtitles) {
        const subBtn = document.createElement('button');
        subBtn.type = 'button';
        subBtn.className = 'btn btn-secondary btn-sm';
        subBtn.textContent = 'Subtitles';
        subBtn.disabled = isDrmProtected;
        subBtn.setAttribute('aria-label', `Choose subtitles for ${displayTitle}`);
        subBtn.addEventListener('click', () => {
          if (!variantsBox.hidden) {
            variantsBox.hidden = true;
            uiState.variantsOpen = false;
            syncCardSettings = null;
            return;
          }
          uiState.variantsOpen = true;
          syncCardSettings = renderDirectSubtitlesBox(variantsBox, item, displayTitle);
        });
        actions.appendChild(subBtn);
        if (uiState.variantsOpen && !isDrmProtected) {
          syncCardSettings = renderDirectSubtitlesBox(variantsBox, item, displayTitle);
        }
      }
    } else if (item.kind === 'hls') {
      const dlBestBtn = document.createElement('button');
      dlBestBtn.type = 'button';
      dlBestBtn.className = 'btn btn-primary btn-sm';
      dlBestBtn.textContent = 'Download';
      dlBestBtn.disabled = isDrmProtected;
      dlBestBtn.setAttribute('aria-label', `Download ${displayTitle} HLS stream`);
      if (isDrmProtected) {
        dlBestBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        dlBestBtn.addEventListener('click', async () => {
          dlBestBtn.disabled = true;
          setStatus('Preparing HLS stream…');
          try {
            const effectiveTitle = getEffectiveCardTitle(item, displayTitle);
            const res = await startDownload(withCustomFilenameOverride({
              type: 'START_HLS_DOWNLOAD',
              url: item.url,
              audioUrl: item.audioUrl || null,
              title: effectiveTitle,
              tabId: currentTab?.id
            }, itemKey));
            if (!res?.ok) {
              setStatus(res?.error || 'Could not start stream download.');
            } else {
              const feedback = formatStartFeedback(res, effectiveTitle);
              setStatus(feedback.statusText);
            }
          } catch (err) {
            setStatus(err?.message || 'Could not start stream download.');
          } finally {
            dlBestBtn.disabled = false;
          }
        });
      }
      actions.appendChild(dlBestBtn);

      const qualitiesBtn = document.createElement('button');
      qualitiesBtn.type = 'button';
      qualitiesBtn.className = 'btn btn-secondary btn-sm';
      qualitiesBtn.textContent = 'Qualities';
      qualitiesBtn.disabled = isDrmProtected;
      qualitiesBtn.setAttribute('aria-label', `Choose quality for ${displayTitle}`);
      qualitiesBtn.addEventListener('click', async () => {
        if (!variantsBox.hidden) {
          variantsBox.hidden = true;
          uiState.variantsOpen = false;
          syncCardSettings = null;
          return;
        }
        if (inspectedHlsCache.has(item.url)) {
          uiState.variantsOpen = true;
          syncCardSettings = renderHlsVariantsBox(variantsBox, item, displayTitle, inspectedHlsCache.get(item.url));
          return;
        }
        qualitiesBtn.disabled = true;
        qualitiesBtn.textContent = 'Loading…';
        try {
          const res = await chrome.runtime.sendMessage({
            type: 'INSPECT_HLS',
            url: item.url,
            tabId: currentTab?.id
          });
          if (res?.ok && res.parsed) {
            inspectedHlsCache.set(item.url, res.parsed);
            uiState.variantsOpen = true;
            syncCardSettings = renderHlsVariantsBox(variantsBox, item, displayTitle, res.parsed);
          } else {
            setStatus(res?.error || 'Could not inspect stream qualities.');
          }
        } catch (err) {
          setStatus(err?.message || 'Could not inspect stream qualities.');
        } finally {
          qualitiesBtn.disabled = false;
          qualitiesBtn.textContent = 'Qualities';
        }
      });
      actions.appendChild(qualitiesBtn);
      if (uiState.variantsOpen && inspectedHlsCache.has(item.url) && !isDrmProtected) {
        syncCardSettings = renderHlsVariantsBox(variantsBox, item, displayTitle, inspectedHlsCache.get(item.url));
      }
    } else if (item.kind === 'dash') {
      const dlDashBtn = document.createElement('button');
      dlDashBtn.type = 'button';
      dlDashBtn.className = 'btn btn-primary btn-sm';
      dlDashBtn.textContent = 'Download';
      dlDashBtn.disabled = isDrmProtected;
      dlDashBtn.setAttribute('aria-label', `Download ${displayTitle} DASH stream`);
      if (isDrmProtected) {
        dlDashBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        dlDashBtn.addEventListener('click', async () => {
          dlDashBtn.disabled = true;
          setStatus('Preparing DASH stream…');
          try {
            const effectiveTitle = getEffectiveCardTitle(item, displayTitle);
            const res = await startDownload(withCustomFilenameOverride({
              type: 'START_DASH_DOWNLOAD',
              url: item.url,
              title: effectiveTitle,
              tabId: currentTab?.id
            }, itemKey));
            if (!res?.ok) {
              setStatus(res?.error || 'Could not start DASH download.');
            } else {
              const feedback = formatStartFeedback(res, effectiveTitle);
              setStatus(feedback.statusText);
            }
          } catch (err) {
            setStatus(err?.message || 'Could not start DASH download.');
          } finally {
            dlDashBtn.disabled = false;
          }
        });
      }
      actions.appendChild(dlDashBtn);

      const qualitiesBtn = document.createElement('button');
      qualitiesBtn.type = 'button';
      qualitiesBtn.className = 'btn btn-secondary btn-sm';
      qualitiesBtn.textContent = 'Qualities';
      qualitiesBtn.disabled = isDrmProtected;
      qualitiesBtn.setAttribute('aria-label', `Choose DASH quality for ${displayTitle}`);
      qualitiesBtn.addEventListener('click', async () => {
        if (!variantsBox.hidden) {
          variantsBox.hidden = true;
          uiState.variantsOpen = false;
          syncCardSettings = null;
          return;
        }
        if (inspectedDashCache.has(item.url)) {
          uiState.variantsOpen = true;
          syncCardSettings = renderDashVariantsBox(variantsBox, item, displayTitle, inspectedDashCache.get(item.url));
          return;
        }
        qualitiesBtn.disabled = true;
        qualitiesBtn.textContent = 'Loading…';
        try {
          const res = await chrome.runtime.sendMessage({
            type: 'INSPECT_DASH',
            url: item.url,
            tabId: currentTab?.id
          });
          if (res?.ok && res.parsed) {
            inspectedDashCache.set(item.url, res.parsed);
            uiState.variantsOpen = true;
            syncCardSettings = renderDashVariantsBox(variantsBox, item, displayTitle, res.parsed);
          } else {
            setStatus(res?.error || 'Could not inspect DASH qualities.');
          }
        } catch (err) {
          setStatus(err?.message || 'Could not inspect DASH qualities.');
        } finally {
          qualitiesBtn.disabled = false;
          qualitiesBtn.textContent = 'Qualities';
        }
      });
      actions.appendChild(qualitiesBtn);
      if (uiState.variantsOpen && inspectedDashCache.has(item.url) && !isDrmProtected) {
        syncCardSettings = renderDashVariantsBox(variantsBox, item, displayTitle, inspectedDashCache.get(item.url));
      }
    } else if (item.kind === 'mse') {
      const dlMseBtn = document.createElement('button');
      dlMseBtn.type = 'button';
      dlMseBtn.className = 'btn btn-primary btn-sm';
      dlMseBtn.textContent = 'Download';
      dlMseBtn.disabled = isDrmProtected;
      dlMseBtn.setAttribute('aria-label', `Download ${displayTitle} MSE stream`);
      if (isDrmProtected) {
        dlMseBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        if (!latestCompanion.connected) {
          dlMseBtn.title = 'Requires FFmpeg Companion';
        }
        dlMseBtn.addEventListener('click', async () => {
          dlMseBtn.disabled = true;
          setStatus(
            latestCompanion.connected
              ? 'Exporting buffered MSE stream…'
              : 'FFmpeg Companion required for MSE download…'
          );
          try {
            const effectiveTitle = getEffectiveCardTitle(item, displayTitle);
            const res = await startDownload(withCustomFilenameOverride({
              type: 'START_MSE_DOWNLOAD',
              tabId: currentTab?.id,
              frameId: item.frameId,
              streamId: item.streamId,
              title: effectiveTitle
            }, itemKey));
            if (!res?.ok) {
              setStatus(res?.error || 'Could not export MSE stream.');
            } else {
              const feedback = formatStartFeedback(res, effectiveTitle);
              setStatus(feedback.statusText);
            }
          } catch (err) {
            setStatus(err?.message || 'Could not export MSE stream.');
          } finally {
            dlMseBtn.disabled = false;
          }
        });
      }
      actions.appendChild(dlMseBtn);

      if (!latestCompanion.connected) {
        actions.appendChild(createBadge('Companion required', 'badge-warn'));
      }
    }

    if (isEligible) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'btn btn-secondary btn-sm';
      moreBtn.textContent = 'More';
      moreBtn.setAttribute('aria-label', `More export options for ${displayTitle}`);
      moreBtn.setAttribute('aria-expanded', uiState.exportOpen ? 'true' : 'false');
      moreBtn.addEventListener('click', () => {
        if (!exportBox.hidden) {
          exportBox.hidden = true;
          uiState.exportOpen = false;
          moreBtn.setAttribute('aria-expanded', 'false');
          return;
        }
        uiState.exportOpen = true;
        exportBox.hidden = false;
        moreBtn.setAttribute('aria-expanded', 'true');
        mountExportPanel();
      });
      actions.appendChild(moreBtn);

      if (itemHost) {
        const domainRow = document.createElement('div');
        domainRow.className = 'export-domain-row';
        const domainLabel = document.createElement('span');
        domainLabel.className = 'export-domain-label';
        domainLabel.textContent = itemHost;
        domainToggleBtn = document.createElement('button');
        domainToggleBtn.type = 'button';
        domainToggleBtn.className = 'btn btn-ghost btn-xs';
        domainToggleBtn.addEventListener('click', () => {
          toggleHiddenDomain(itemHost);
        });
        syncDomainToggle();
        domainRow.appendChild(domainLabel);
        domainRow.appendChild(domainToggleBtn);
        exportBox.appendChild(domainRow);
      }

      if (uiState.exportOpen) {
        exportBox.hidden = false;
        mountExportPanel();
      }
    }

    if (item.url && /^https?:\/\//i.test(item.url)) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-secondary btn-sm';
      copyBtn.textContent = 'Copy URL';
      copyBtn.setAttribute('aria-label', `Copy video link for ${displayTitle}`);
      copyBtn.addEventListener('click', () =>
        copyTextWithFeedback(item.url, copyBtn, 'Copied', 'Video link copied to clipboard.')
      );
      actions.appendChild(copyBtn);
    }

    li.appendChild(actions);
    li.appendChild(variantsBox);
    if (isEligible) {
      li.appendChild(exportBox);
    }

    entry = {
      li,
      top,
      item,
      displayTitle,
      checkbox,
      batchKey,
      filterReasons: reasons,
      controlsSig,
      metaSig,
      onTitleChanged: isEligible ? onTitleChanged : null,
      syncSettings: () => {
        syncCardSettings?.();
        if (isEligible) syncExportSettings();
      }
    };
    videoCardEntries.set(itemKey, entry);

    const existingAtIndex = elements.videosList.children[i];
    if (existingAtIndex !== li) {
      elements.videosList.insertBefore(li, existingAtIndex || null);
    }
  }

  for (const [key, entry] of videoCardEntries.entries()) {
    if (!activeKeys.has(key)) {
      entry.li.remove();
      videoCardEntries.delete(key);
    }
  }
}

function updateSettingsHint(errorText = '') {
  if (!elements.settingsHint) return;
  if (errorText) {
    elements.settingsHint.className = 'settings-hint is-error';
    elements.settingsHint.textContent = errorText;
    elements.settingsHint.hidden = false;
    return;
  }
  const format = normalizeOutputFormat(elements.optOutputFormat?.value ?? latestSettings.outputFormat);
  const subMode = normalizeSubtitleMode(elements.optSubtitleMode?.value ?? latestSettings.subtitleMode);
  const skipIntroSec = normalizeSkipIntroSec(elements.optSkipIntroSec?.value ?? latestSettings.skipIntroSec);
  const skipIntroMode = normalizeSkipIntroMode(elements.optSkipIntroMode?.value ?? latestSettings.skipIntroMode);
  if (skipIntroSec > 0 && !latestCompanion.connected) {
    elements.settingsHint.className = 'settings-hint is-warn';
    elements.settingsHint.textContent = 'Skip intro requires the FFmpeg Companion. Matching downloads will stop until it is connected.';
    elements.settingsHint.hidden = false;
  } else if (skipIntroSec > 0 && skipIntroMode === 'smart' && latestCompanion.connected && latestCompanion.supportsSmartCut === false) {
    elements.settingsHint.className = 'settings-hint is-warn';
    elements.settingsHint.textContent = 'Smart cut needs the updated FFmpeg Companion.';
    elements.settingsHint.hidden = false;
  } else if (format === 'mkv' && !latestCompanion.connected) {
    elements.settingsHint.className = 'settings-hint is-warn';
    elements.settingsHint.textContent = 'MKV applies to streams only and requires FFmpeg Companion.';
    elements.settingsHint.hidden = false;
  } else if (subMode === 'embed' && !latestCompanion.connected) {
    elements.settingsHint.className = 'settings-hint is-warn';
    elements.settingsHint.textContent = 'Embedding subtitles requires FFmpeg Companion.';
    elements.settingsHint.hidden = false;
  } else if (format === 'mkv') {
    elements.settingsHint.className = 'settings-hint';
    elements.settingsHint.textContent = 'MKV applies to HLS, DASH, and MSE streams only.';
    elements.settingsHint.hidden = false;
  } else {
    elements.settingsHint.className = 'settings-hint';
    elements.settingsHint.textContent = '';
    elements.settingsHint.hidden = true;
  }
}

function renderSettings(settings = {}, { preserveFocused = false } = {}) {
  const normalized = normalizeSettings(settings);
  latestSettings = normalized;

  const active = preserveFocused ? document.activeElement : null;
  const setIfUnfocused = (el, apply) => {
    if (!el || (active && active === el)) return;
    apply(el);
  };

  setIfUnfocused(elements.optMaxConcurrent, (el) => {
    el.value = String(normalized.maxConcurrent);
  });
  setIfUnfocused(elements.optMaxHeight, (el) => {
    el.value = String(normalized.maxHeight);
  });
  setIfUnfocused(elements.optCodecPreference, (el) => {
    el.value = normalized.codecPreference;
  });
  setIfUnfocused(elements.optEncodeQuality, (el) => {
    el.value = normalized.encodeQuality;
  });
  setIfUnfocused(elements.optOutputFormat, (el) => {
    el.value = normalized.outputFormat;
  });
  setIfUnfocused(elements.optAudioLang, (el) => {
    el.value = normalized.audioLanguage;
  });
  setIfUnfocused(elements.optSubtitleMode, (el) => {
    el.value = normalized.subtitleMode;
  });
  setIfUnfocused(elements.optSubtitleLang, (el) => {
    el.value = normalized.subtitleLanguage;
  });
  setIfUnfocused(elements.optSubfolder, (el) => {
    el.value = normalized.subfolder;
  });
  setIfUnfocused(elements.optSkipIntroSec, (el) => {
    el.value = String(normalized.skipIntroSec);
  });
  setIfUnfocused(elements.optSkipIntroMode, (el) => {
    el.value = normalized.skipIntroMode;
  });
  setIfUnfocused(elements.optSkipIntroDomains, (el) => {
    el.value = formatHiddenDomains(normalized.skipIntroDomains);
  });
  setIfUnfocused(elements.optSaveAs, (el) => {
    el.checked = normalized.saveAs;
  });
  setIfUnfocused(elements.optAutoReload, (el) => {
    el.checked = normalized.autoReload;
  });
  setIfUnfocused(elements.optFilenameTemplate, (el) => {
    el.value = normalized.filenameTemplate;
  });
  setIfUnfocused(elements.optOrganizeBy, (el) => {
    el.value = normalized.organizeBy;
  });
  setIfUnfocused(elements.optMinDuration, (el) => {
    el.value = String(normalized.minDuration);
  });
  setIfUnfocused(elements.optMinSizeMB, (el) => {
    el.value = String(normalized.minSizeMB);
  });
  setIfUnfocused(elements.optHiddenDomains, (el) => {
    el.value = formatHiddenDomains(normalized.hiddenDomains);
  });
  setIfUnfocused(elements.optHideAds, (el) => {
    el.checked = normalized.hideAds;
  });
  setIfUnfocused(elements.optHistoryEnabled, (el) => {
    el.checked = normalized.historyEnabled;
  });

  if (elements.optSubtitleLang) {
    elements.optSubtitleLang.disabled = normalized.subtitleMode === 'off';
  }
  if (elements.optSkipIntroMode) {
    elements.optSkipIntroMode.disabled = normalized.skipIntroSec <= 0;
  }

  if (elements.historyNote) {
    elements.historyNote.textContent = normalized.historyEnabled
      ? 'Stored locally (up to 200 items). Turning off clears saved history.'
      : 'History is off in settings. Turning off clears saved history.';
  }

  updateSettingsHint(settingsErrorMessage);
  syncOpenVariantControls();
}

async function settingsChanged(statusText = 'Settings saved.') {
  const audioCheck = validateLanguageTag(elements.optAudioLang?.value ?? '', 'Audio language');
  if (!audioCheck.ok) {
    settingsErrorMessage = audioCheck.error;
    updateSettingsHint(audioCheck.error);
    setStatus(audioCheck.error);
    return;
  }

  const subLangCheck = validateLanguageTag(elements.optSubtitleLang?.value ?? '', 'Subtitle language');
  if (!subLangCheck.ok) {
    settingsErrorMessage = subLangCheck.error;
    updateSettingsHint(subLangCheck.error);
    setStatus(subLangCheck.error);
    return;
  }

  const subfolderCheck = validateSubfolder(elements.optSubfolder?.value ?? '');
  if (!subfolderCheck.ok) {
    settingsErrorMessage = subfolderCheck.error;
    updateSettingsHint(subfolderCheck.error);
    setStatus(subfolderCheck.error);
    return;
  }

  const skipIntroSecCheck = validateSkipIntroSec(
    elements.optSkipIntroSec ? elements.optSkipIntroSec.value : latestSettings.skipIntroSec
  );
  if (!skipIntroSecCheck.ok) {
    settingsErrorMessage = skipIntroSecCheck.error;
    updateSettingsHint(skipIntroSecCheck.error);
    setStatus(skipIntroSecCheck.error);
    return;
  }

  const rawSkipIntroMode = String(
    elements.optSkipIntroMode ? elements.optSkipIntroMode.value : latestSettings.skipIntroMode
  ).toLowerCase();
  if (!VALID_SKIP_INTRO_MODES.has(rawSkipIntroMode)) {
    const errMsg = 'Intro cut mode must be fast, smart, or precise.';
    settingsErrorMessage = errMsg;
    updateSettingsHint(errMsg);
    setStatus(errMsg);
    return;
  }

  const skipIntroDomainsCheck = validateSkipIntroDomains(
    elements.optSkipIntroDomains
      ? elements.optSkipIntroDomains.value
      : formatHiddenDomains(latestSettings.skipIntroDomains)
  );
  if (!skipIntroDomainsCheck.ok) {
    settingsErrorMessage = skipIntroDomainsCheck.error;
    updateSettingsHint(skipIntroDomainsCheck.error);
    setStatus(skipIntroDomainsCheck.error);
    return;
  }

  const templateCheck = validateFilenameTemplate(elements.optFilenameTemplate?.value ?? '');
  if (!templateCheck.ok) {
    settingsErrorMessage = templateCheck.error;
    updateSettingsHint(templateCheck.error);
    setStatus(templateCheck.error);
    return;
  }

  const minDurationCheck = validateMinDuration(elements.optMinDuration?.value ?? '');
  if (!minDurationCheck.ok) {
    settingsErrorMessage = minDurationCheck.error;
    updateSettingsHint(minDurationCheck.error);
    setStatus(minDurationCheck.error);
    return;
  }

  const minSizeCheck = validateMinSizeMB(elements.optMinSizeMB?.value ?? '');
  if (!minSizeCheck.ok) {
    settingsErrorMessage = minSizeCheck.error;
    updateSettingsHint(minSizeCheck.error);
    setStatus(minSizeCheck.error);
    return;
  }

  const hiddenDomainsCheck = validateHiddenDomains(elements.optHiddenDomains?.value ?? '');
  if (!hiddenDomainsCheck.ok) {
    settingsErrorMessage = hiddenDomainsCheck.error;
    updateSettingsHint(hiddenDomainsCheck.error);
    setStatus(hiddenDomainsCheck.error);
    return;
  }

  const nextHistoryEnabled = elements.optHistoryEnabled
    ? Boolean(elements.optHistoryEnabled.checked)
    : latestSettings.historyEnabled;

  if (latestSettings.historyEnabled && !nextHistoryEnabled && latestHistory.length > 0) {
    const confirmed = await requestUserConfirmation({
      text: 'Turning off history will clear your saved download history. Continue?',
      confirmLabel: 'Turn off & clear',
      cancelLabel: 'Cancel'
    });
    if (!confirmed) {
      if (elements.optHistoryEnabled) {
        elements.optHistoryEnabled.checked = true;
      }
      setStatus('Kept local history enabled.');
      return;
    }
  }

  settingsErrorMessage = '';
  const nextSettings = {
    maxConcurrent: normalizeMaxConcurrent(elements.optMaxConcurrent?.value),
    maxHeight: normalizeMaxHeight(elements.optMaxHeight?.value),
    codecPreference: normalizeCodecPreference(elements.optCodecPreference?.value ?? latestSettings.codecPreference),
    encodeQuality: normalizeEncodeQuality(elements.optEncodeQuality?.value ?? latestSettings.encodeQuality),
    outputFormat: normalizeOutputFormat(elements.optOutputFormat?.value),
    audioLanguage: audioCheck.value,
    subtitleMode: normalizeSubtitleMode(elements.optSubtitleMode?.value),
    subtitleLanguage: subLangCheck.value,
    saveAs: Boolean(elements.optSaveAs?.checked),
    subfolder: subfolderCheck.value,
    autoReload: Boolean(elements.optAutoReload?.checked),
    skipIntroSec: skipIntroSecCheck.value,
    skipIntroMode: rawSkipIntroMode,
    skipIntroDomains: skipIntroDomainsCheck.value,
    historyEnabled: nextHistoryEnabled,
    filenameTemplate: templateCheck.value,
    organizeBy: normalizeOrganizeBy(elements.optOrganizeBy?.value ?? latestSettings.organizeBy),
    minDuration: minDurationCheck.value,
    minSizeMB: minSizeCheck.value,
    hiddenDomains: hiddenDomainsCheck.value,
    hideAds: elements.optHideAds ? Boolean(elements.optHideAds.checked) : latestSettings.hideAds
  };

  if (elements.optSubtitleLang) {
    elements.optSubtitleLang.disabled = nextSettings.subtitleMode === 'off';
  }
  if (elements.optSkipIntroMode) {
    elements.optSkipIntroMode.disabled = nextSettings.skipIntroSec <= 0;
  }
  updateSettingsHint('');

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      settings: nextSettings
    });
    if (!res?.ok) {
      const errMsg = res?.error || 'Could not save settings.';
      settingsErrorMessage = errMsg;
      renderSettings(res?.settings || latestSettings, { preserveFocused: false });
      setStatus(errMsg);
      return;
    }

    settingsErrorMessage = '';
    renderSettings(res.settings || nextSettings, { preserveFocused: false });
    if (latestTabState) {
      renderVideos(latestTabState);
    }
    if (!latestSettings.historyEnabled) {
      renderHistory([]);
    }

    if (latestSettings.skipIntroSec > 0 && !latestCompanion.connected) {
      setStatus('Skip intro requires the FFmpeg Companion. Matching downloads will stop until it is connected.');
    } else if (latestSettings.outputFormat === 'mkv' && !latestCompanion.connected) {
      setStatus('MKV saved for streams (connect FFmpeg Companion to use).');
    } else if (latestSettings.subtitleMode === 'embed' && !latestCompanion.connected) {
      setStatus('Embed saved (connect FFmpeg Companion to use).');
    } else {
      setStatus(statusText);
    }
  } catch (err) {
    const errMsg = err?.message || 'Could not save settings.';
    settingsErrorMessage = errMsg;
    renderSettings(latestSettings, { preserveFocused: false });
    setStatus(errMsg);
  }
}

async function refreshState({ jobsOnly = false, historyOnly = false, preserveFocusedSettings = false } = {}) {
  if (!currentTab) return;
  const state = await chrome.runtime.sendMessage({
    type: 'GET_TAB_STATE',
    tabId: currentTab.id
  });

  if (!state) return;

  if (jobsOnly) {
    renderJobs(state.jobs || []);
    return;
  }

  if (historyOnly) {
    renderHistory(state.history);
    return;
  }

  renderCompanionBanner(state.companion, state.extensionId);
  if (state.settings) {
    renderSettings(state.settings, { preserveFocused: preserveFocusedSettings });
  } else {
    updateSettingsHint(settingsErrorMessage);
  }
  renderJobs(state.jobs || []);
  renderHistory(state.history);
  renderVideos(state);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;

  if (!currentTab || !currentTab.url || (!currentTab.url.startsWith('http://') && !currentTab.url.startsWith('https://'))) {
    elements.videoCount.textContent = 'Open a video webpage';
    elements.rescanBtn.disabled = true;
    elements.clearBtn.disabled = true;
    elements.emptyState.hidden = false;
    elements.emptyTitle.textContent = 'Not a standard webpage';
    elements.emptyDesc.textContent = 'Switch to a tab with a playing video, then open this extension again.';
    try {
      const state = await chrome.runtime.sendMessage({
        type: 'GET_TAB_STATE',
        tabId: currentTab?.id ?? -1
      });
      if (state) {
        renderCompanionBanner(state.companion, state.extensionId);
        if (state.settings) renderSettings(state.settings);
        if (state.jobs) renderJobs(state.jobs);
        renderHistory(state.history);
      }
    } catch {
      // Ignore if background is still waking up
    }
    return;
  }

  await refreshState();

  // Trigger a lightweight page scan so already-loaded <video> tags appear immediately
  chrome.runtime.sendMessage({ type: 'RESCAN_TAB', tabId: currentTab.id }).catch(() => {});
}

elements.companionRecheckBtn.addEventListener('click', async () => {
  elements.companionRecheckBtn.disabled = true;
  setStatus('Checking FFmpeg Companion…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CHECK_COMPANION' });
    renderCompanionBanner(res, latestExtensionId);
    if (res?.connected) {
      setStatus(`FFmpeg Companion connected (${res.ffmpegVersion || 'ready'}).`);
    } else {
      setStatus(res?.error || 'FFmpeg Companion not detected.');
    }
    await refreshState();
  } catch {
    setStatus('Could not check FFmpeg Companion.');
  } finally {
    elements.companionRecheckBtn.disabled = false;
  }
});

elements.companionCopyCmdBtn.addEventListener('click', async () => {
  const extId = latestExtensionId || chrome.runtime?.id || '<EXTENSION_ID>';
  let nativeHostDir = '';

  try {
    const manifestUrl = chrome.runtime.getURL(
      'native-host/com.freevideodownloader.companion.json'
    );
    const res = await fetch(manifestUrl);
    if (res.ok) {
      const manifest = await res.json();
      const manifestPath = typeof manifest?.path === 'string' ? manifest.path.trim() : '';
      if (manifestPath) {
        const lastSep = Math.max(manifestPath.lastIndexOf('\\'), manifestPath.lastIndexOf('/'));
        if (lastSep > 0) {
          nativeHostDir = manifestPath.slice(0, lastSep);
        }
      }
    }
  } catch {
    // Manifest may not have been generated yet; fall back to relative path command
  }

  const cmd = nativeHostDir
    ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${nativeHostDir}\\install-companion.ps1" -ExtensionId ${extId}`
    : `powershell -NoProfile -ExecutionPolicy Bypass -File ".\\native-host\\install-companion.ps1" -ExtensionId ${extId}`;

  const statusNote = nativeHostDir
    ? 'Setup command copied — paste anywhere in PowerShell or CMD.'
    : 'Copied — run from the extension folder or double-click native-host\\install-companion.bat.';

  await copyTextWithFeedback(
    cmd,
    elements.companionCopyCmdBtn,
    'Copied',
    statusNote
  );
});

elements.reloadExtBtn.addEventListener('click', () => {
  elements.reloadExtBtn.disabled = true;
  setStatus('Reloading extension…');
  chrome.runtime.reload();
});

elements.rescanBtn.addEventListener('click', async () => {
  if (!currentTab) return;
  elements.rescanBtn.disabled = true;
  setStatus('Scanning page for videos…');
  const res = await chrome.runtime.sendMessage({ type: 'RESCAN_TAB', tabId: currentTab.id });
  elements.rescanBtn.disabled = false;
  await refreshState();
  setStatus(res?.ok ? 'Page scan complete.' : (res?.error || 'Could not scan this page.'));
});

elements.clearBtn.addEventListener('click', async () => {
  if (!currentTab) return;
  await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: currentTab.id });
  await refreshState();
  setStatus('Cleared detected videos for this tab.');
});

elements.clearJobsBtn.addEventListener('click', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CLEAR_FINISHED_JOBS' });
    if (res && res.ok === false) {
      setStatus(res.error || 'Could not clear finished downloads.');
      return;
    }
  } catch (err) {
    setStatus(err?.message || 'Could not clear finished downloads.');
    return;
  }
  await refreshState({ jobsOnly: true });
});

elements.optMaxConcurrent.addEventListener('change', () => settingsChanged('Simultaneous downloads setting saved.'));
elements.optMaxHeight.addEventListener('change', () => settingsChanged('Max quality setting saved.'));
if (elements.optCodecPreference) {
  elements.optCodecPreference.addEventListener('change', () => settingsChanged('Codec preference saved.'));
}
if (elements.optEncodeQuality) {
  elements.optEncodeQuality.addEventListener('change', () => settingsChanged('Re-encode quality saved.'));
}
elements.optOutputFormat.addEventListener('change', () => settingsChanged('Stream format setting saved.'));
elements.optAudioLang.addEventListener('change', () => settingsChanged('Audio language saved.'));
elements.optSubtitleMode.addEventListener('change', () => settingsChanged('Subtitle mode saved.'));
elements.optSubtitleLang.addEventListener('change', () => settingsChanged('Subtitle language saved.'));
elements.optSubfolder.addEventListener('change', () => settingsChanged('Download folder setting saved.'));
if (elements.optSkipIntroSec) {
  elements.optSkipIntroSec.addEventListener('change', () => settingsChanged('Skip intro setting saved.'));
}
if (elements.optSkipIntroMode) {
  elements.optSkipIntroMode.addEventListener('change', () => settingsChanged('Intro cut mode saved.'));
}
if (elements.optSkipIntroDomains) {
  elements.optSkipIntroDomains.addEventListener('change', () => settingsChanged('Skip intro sites saved.'));
}
elements.optSaveAs.addEventListener('change', () => settingsChanged('Save prompt setting saved.'));
elements.optAutoReload.addEventListener('change', () =>
  settingsChanged(elements.optAutoReload.checked ? 'Auto-reload enabled.' : 'Auto-reload disabled.')
);

if (elements.duplicateConfirmYes) {
  elements.duplicateConfirmYes.addEventListener('click', () => settlePendingConfirmation(true));
}
if (elements.duplicateConfirmNo) {
  elements.duplicateConfirmNo.addEventListener('click', () => settlePendingConfirmation(false));
}
if (elements.duplicateConfirm) {
  elements.duplicateConfirm.addEventListener('keydown', (event) => {
    if (event?.key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      settlePendingConfirmation(false);
    }
  });
}

if (elements.toggleHiddenBtn) {
  elements.toggleHiddenBtn.addEventListener('click', () => {
    showHidden = !showHidden;
    if (latestTabState) {
      renderVideos(latestTabState);
    }
  });
}

if (elements.selectAllBtn) {
  elements.selectAllBtn.addEventListener('click', () => {
    for (const entry of renderedBatchEntries) {
      selectedBatchKeys.add(entry.batchKey);
    }
    syncCardCheckboxes();
    syncBatchToolbar();
  });
}

if (elements.clearSelectionBtn) {
  elements.clearSelectionBtn.addEventListener('click', () => {
    selectedBatchKeys.clear();
    syncCardCheckboxes();
    syncBatchToolbar();
  });
}

if (elements.batchDownloadBtn) {
  elements.batchDownloadBtn.addEventListener('click', async () => {
    if (!currentTab || selectedBatchKeys.size === 0) return;
    const selectedEntries = [];
    const seenKeys = new Set();
    for (const entry of renderedBatchEntries) {
      if (!selectedBatchKeys.has(entry.batchKey) || seenKeys.has(entry.batchKey)) continue;
      seenKeys.add(entry.batchKey);
      selectedEntries.push(entry);
    }
    const eligibleItems = dedupeBatchItems(selectedEntries.map((entry) => entry.item));
    const titleByItem = new Map(selectedEntries.map((entry) => [entry.item, entry.title]));
    const batchPayloads = eligibleItems
      .map((item) => {
        const itemKey = getVideoItemKey(item);
        const itemTitle = customTitles.get(itemKey) || titleByItem.get(item) || 'Video';
        const payload = buildStartPayload(item, itemTitle, currentTab.id);
        return payload ? withCustomFilenameOverride(payload, itemKey) : null;
      })
      .filter(Boolean);

    if (batchPayloads.length === 0) {
      setStatus('No eligible videos selected.');
      return;
    }

    elements.batchDownloadBtn.disabled = true;
    setStatus(`Starting ${batchPayloads.length} ${batchPayloads.length === 1 ? 'download' : 'downloads'}…`);
    try {
      const res = await startDownload({
        type: 'START_BATCH',
        tabId: currentTab.id,
        items: batchPayloads
      });
      if (!res?.ok) {
        setStatus(res?.error || 'Could not start batch download.');
        return;
      }
      const total = Number(res.count ?? batchPayloads.length) || batchPayloads.length;
      const queued = Number(res.queued ?? 0) || 0;
      const started = Math.max(0, total - queued);
      if (queued > 0 && started === 0) {
        setStatus(`Queued ${queued} ${queued === 1 ? 'download' : 'downloads'}.`);
      } else if (queued > 0) {
        setStatus(`Started ${started}, queued ${queued} downloads.`);
      } else {
        setStatus(`Started ${total} ${total === 1 ? 'download' : 'downloads'}.`);
      }
      selectedBatchKeys.clear();
      syncCardCheckboxes();
    } catch (err) {
      setStatus(err?.message || 'Could not start batch download.');
    } finally {
      syncBatchToolbar();
    }
  });
}

if (elements.optFilenameTemplate) {
  elements.optFilenameTemplate.addEventListener('change', () => settingsChanged('Filename template saved.'));
}
if (elements.optOrganizeBy) {
  elements.optOrganizeBy.addEventListener('change', () => settingsChanged('Organization setting saved.'));
}
if (elements.optMinDuration) {
  elements.optMinDuration.addEventListener('change', () => settingsChanged('Minimum duration filter saved.'));
}
if (elements.optMinSizeMB) {
  elements.optMinSizeMB.addEventListener('change', () => settingsChanged('Minimum size filter saved.'));
}
if (elements.optHiddenDomains) {
  elements.optHiddenDomains.addEventListener('change', () => settingsChanged('Hidden domains saved.'));
}
if (elements.optHideAds) {
  elements.optHideAds.addEventListener('change', () =>
    settingsChanged(elements.optHideAds.checked ? 'Likely ads hidden.' : 'Likely ads shown.')
  );
}
if (elements.optHistoryEnabled) {
  elements.optHistoryEnabled.addEventListener('change', () =>
    settingsChanged(
      elements.optHistoryEnabled.checked
        ? 'Local download history enabled.'
        : 'Local download history disabled and cleared.'
    )
  );
}

if (elements.clearHistoryBtn) {
  elements.clearHistoryBtn.addEventListener('click', async () => {
    const confirmed = await requestUserConfirmation({
      text: 'Clear all saved local download history?',
      confirmLabel: 'Clear history',
      cancelLabel: 'Cancel'
    });
    if (!confirmed) {
      setStatus('History clear cancelled.');
      return;
    }

    elements.clearHistoryBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CLEAR_HISTORY' });
      if (!res?.ok) {
        setStatus(res?.error || 'Could not clear history.');
        return;
      }
      renderHistory([]);
      setStatus('Download history cleared.');
    } catch (err) {
      setStatus(err?.message || 'Could not clear history.');
    } finally {
      elements.clearHistoryBtn.disabled = false;
    }
  });
}

if (typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopDirectJobPolling();
    } else {
      scheduleDirectJobPolling(latestJobs);
    }
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'session') {
    const mediaChanged = Boolean(changes.tabMedia || changes.tabMeta);
    const jobsChanged = Boolean(changes.downloadJobs);
    if (mediaChanged) {
      refreshState({ jobsOnly: false, preserveFocusedSettings: true }).catch(() => {});
    } else if (jobsChanged) {
      refreshState({ jobsOnly: true }).catch(() => {});
    }
  } else if (areaName === 'local') {
    if (changes.userSettings?.newValue) {
      renderSettings(changes.userSettings.newValue, { preserveFocused: true });
      if (latestTabState) {
        renderVideos(latestTabState);
      }
    }
    if (changes.downloadHistory) {
      refreshState({ historyOnly: true }).catch(() => {});
    }
  }
});

init().catch(() => {
  setStatus('Could not load extension state.');
});

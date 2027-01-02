import { makeOutputName } from '../background/organize.js';
import { getHostnameFromUrl, parseHiddenDomains } from './library.js';

const MAX_TRIM_SECONDS = 604800;
const BCP47_REGEX = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const PLAIN_SECONDS_REGEX = /^\d+(?:\.\d+)?$/;
const MM_SS_REGEX = /^(\d+):([0-5]\d(?:\.\d+)?)$/;
const HH_MM_SS_REGEX = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/;

let nextPanelId = 0;

function parseTimeInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) {
    return { empty: true, ok: true, seconds: null };
  }

  let total = NaN;
  if (PLAIN_SECONDS_REGEX.test(text)) {
    total = Number(text);
  } else if (MM_SS_REGEX.test(text)) {
    const [, mins, secs] = text.match(MM_SS_REGEX);
    total = Number(mins) * 60 + Number(secs);
  } else if (HH_MM_SS_REGEX.test(text)) {
    const [, hours, mins, secs] = text.match(HH_MM_SS_REGEX);
    total = Number(hours) * 3600 + Number(mins) * 60 + Number(secs);
  } else {
    return { empty: false, ok: false, error: 'Use seconds, MM:SS, or HH:MM:SS.' };
  }

  if (!Number.isFinite(total) || total < 0 || total > MAX_TRIM_SECONDS) {
    return {
      empty: false,
      ok: false,
      error: `Time must be between 0 and ${MAX_TRIM_SECONDS} seconds (7 days).`
    };
  }

  return { empty: false, ok: true, seconds: Number(total.toFixed(6)) };
}

function getSiteHostname(item) {
  const candidates = [item?.pageUrl, item?.referrer, item?.referer, item?.url];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(String(candidate));
      if (parsed.hostname) return parsed.hostname;
    } catch {
      // Ignore invalid URL candidate and try next fallback.
    }
  }
  return '';
}

function templateUsesQuality(settings) {
  return /\{quality\}/.test(String(settings?.filenameTemplate || ''));
}

function getKnownItemQuality(item) {
  if (item?.qualityLabel) return String(item.qualityLabel).trim();
  if (Number.isFinite(item?.height) && item.height > 0) return `${item.height}p`;
  return '';
}

function getPreviewQuality(item, settings) {
  const known = getKnownItemQuality(item);
  const itemKind = item?.kind || 'direct';
  if (itemKind === 'direct') {
    return templateUsesQuality(settings) ? known : '';
  }
  if (known) return known;
  if (Number.isFinite(settings?.maxHeight) && settings.maxHeight > 0) {
    return `Up to ${settings.maxHeight}p`;
  }
  return '';
}

function getPreviewExt({ item, settings, companion, audioFormat, trim }) {
  if (audioFormat === 'mp3' || audioFormat === 'm4a') return audioFormat;
  const itemKind = item?.kind || 'direct';
  if (itemKind === 'direct' && !trim) {
    return String(item?.ext || 'mp4').replace(/^\./, '').toLowerCase() || 'mp4';
  }
  return settings?.outputFormat === 'mkv' && companion?.connected ? 'mkv' : 'mp4';
}

function hostMatchesSkipDomain(host, domain) {
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

function getNormalizedItemHost(item) {
  const candidates = [item?.pageUrl, item?.referrer, item?.referer, item?.url];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const host = getHostnameFromUrl(String(candidate));
    if (host) return host;
  }
  return '';
}

function doesGlobalSkipIntroApply(item, settings) {
  const sec = Number(settings?.skipIntroSec);
  if (!(Number.isFinite(sec) && sec > 0)) return false;
  if (item?.isLive) return false;
  if (item?.kind === 'mse' || item?.type === 'mse') return false;
  const domains = parseHiddenDomains(settings?.skipIntroDomains);
  if (domains.length === 0) return true;
  const host = getNormalizedItemHost(item);
  if (!host) return false;
  return domains.some((domain) => hostMatchesSkipDomain(host, domain));
}

function buildTrimState(startRaw, endRaw, modeRaw, { canTrim, canOpenEndTrim, canSmartCut, connected }) {
  if (!canTrim) {
    return { ok: true, trim: null };
  }
  const startParsed = parseTimeInput(startRaw);
  const endParsed = parseTimeInput(endRaw);
  if (startParsed.empty && endParsed.empty) {
    return { ok: true, trim: null };
  }
  if (startParsed.empty && !endParsed.empty) {
    return { ok: false, error: 'Enter a clip start time, or leave both blank.' };
  }
  if (!startParsed.ok) {
    return { ok: false, error: `Clip start: ${startParsed.error}` };
  }
  const mode = modeRaw === 'precise' ? 'precise' : (modeRaw === 'smart' ? 'smart' : 'fast');
  if (mode === 'smart' && !canSmartCut) {
    return {
      ok: false,
      error: connected
        ? 'Smart cut needs the updated FFmpeg Companion.'
        : 'Smart cut requires the FFmpeg Companion.'
    };
  }
  if (endParsed.empty) {
    if (startParsed.seconds <= 0) {
      return { ok: false, error: 'Clip start must be greater than 0 when clip end is blank.' };
    }
    if (!canOpenEndTrim) {
      return {
        ok: false,
        error: connected
          ? 'Update FFmpeg Companion to support open-ended clipping (blank clip end).'
          : 'Connect FFmpeg Companion to support open-ended clipping (blank clip end).'
      };
    }
    return {
      ok: true,
      trim: {
        start: startParsed.seconds,
        end: null,
        mode
      }
    };
  }
  if (!endParsed.ok) {
    return { ok: false, error: `Clip end: ${endParsed.error}` };
  }
  if (endParsed.seconds <= startParsed.seconds) {
    return { ok: false, error: 'Clip end time must be after start time.' };
  }
  return {
    ok: true,
    trim: {
      start: startParsed.seconds,
      end: endParsed.seconds,
      mode
    }
  };
}

function validateAudioLanguage(raw, isStream) {
  if (!isStream) return { ok: true, value: '' };
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: true, value: '' };
  if (!BCP47_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: 'Audio language must be a BCP47 code like en, es, ja, or en-US.'
    };
  }
  return { ok: true, value: trimmed };
}

function buildBasePayload({ item, title, tabId }) {
  const kind = item?.kind || 'direct';
  if (kind === 'direct') {
    return {
      type: 'START_DIRECT_DOWNLOAD',
      tabId,
      title,
      url: item.url,
      ext: item.ext || 'mp4'
    };
  }
  if (kind === 'hls') {
    return {
      type: 'START_HLS_DOWNLOAD',
      tabId,
      title,
      url: item.url,
      audioUrl: item.audioUrl || null
    };
  }
  if (kind === 'dash') {
    return {
      type: 'START_DASH_DOWNLOAD',
      tabId,
      title,
      url: item.url
    };
  }
  throw new Error('Export options are not supported for this media type.');
}

function createRow(doc, labelText, controlEl, id) {
  const row = doc.createElement('div');
  row.className = 'variant-control-row';
  const label = doc.createElement('label');
  label.className = 'variant-control-label';
  label.textContent = labelText;
  if (id) {
    controlEl.id = id;
    label.setAttribute('for', id);
  }
  row.appendChild(label);
  row.appendChild(controlEl);
  return row;
}

function createSelectOption(doc, value, text) {
  const opt = doc.createElement('option');
  opt.value = value;
  opt.textContent = text;
  return opt;
}

function formatSkipModeLabel(mode) {
  if (mode === 'precise') return 'precise';
  if (mode === 'smart') return 'Smart';
  return 'fast';
}

function getCapabilityNote({ connected, canAudioExport, canTrim, canOpenEndTrim, canSmartCut, skipIntroApplies, globalSkipMode }) {
  if (!connected) {
    if (skipIntroApplies) {
      return 'FFmpeg Companion disconnected — skip intro requires the Companion; custom filename still works, or set Intro skip to Off for this download.';
    }
    return 'FFmpeg Companion disconnected — custom filename still works; connect it for audio-only export and clipping.';
  }
  if (!canAudioExport && !canTrim) {
    return skipIntroApplies
      ? 'Update FFmpeg Companion to enable audio-only export, clipping, and skip intro. Custom filename still works.'
      : 'Update FFmpeg Companion to enable audio-only export and clipping. Custom filename still works.';
  }
  if (!canAudioExport) {
    return 'Update FFmpeg Companion to enable MP3/M4A audio-only export.';
  }
  if (!canTrim) {
    return skipIntroApplies
      ? 'Update FFmpeg Companion to enable video clipping and skip intro.'
      : 'Update FFmpeg Companion to enable video clipping.';
  }
  if (!canOpenEndTrim) {
    return skipIntroApplies
      ? 'Update FFmpeg Companion to enable open-ended clipping and global skip intro, or set Intro skip to Off for this download.'
      : 'Update FFmpeg Companion to enable open-ended clipping (blank clip end).';
  }
  if (!canSmartCut && skipIntroApplies && globalSkipMode === 'smart') {
    return 'Smart cut needs the updated FFmpeg Companion. Update it or set Intro skip to Off for this download.';
  }
  return '';
}

function getSubmitLabel(exportOptions) {
  if (exportOptions?.audioFormat && exportOptions?.trim) return 'Export Audio Clip';
  if (exportOptions?.audioFormat) return 'Export Audio';
  if (exportOptions?.trim) return 'Export Clip';
  return 'Download';
}

export function createExportPanel({
  item,
  title,
  tabId,
  settings,
  companion,
  startDownload,
  setStatus,
  defaultFilenameOverride = '',
  getDefaultFilenameOverride = null
}) {
  const doc = globalThis.document;
  const safeSettings = settings || {};
  const safeCompanion = companion || {};
  const notify = typeof setStatus === 'function' ? setStatus : () => {};
  const kind = item?.kind || 'direct';
  const isStream = kind === 'hls' || kind === 'dash';
  const connected = Boolean(safeCompanion.connected);
  const canAudioExport = Boolean(connected && safeCompanion.supportsAudioExport);
  const canTrim = Boolean(connected && safeCompanion.supportsTrim);
  const canOpenEndTrim = Boolean(connected && safeCompanion.supportsOpenEndTrim);
  const canSmartCut = Boolean(connected && safeCompanion.supportsSmartCut);
  const globalSkipIntroApplies = doesGlobalSkipIntroApply(item, safeSettings);
  const globalSkipSec = Number(safeSettings.skipIntroSec);
  const globalSkipMode = safeSettings.skipIntroMode === 'precise'
    ? 'precise'
    : (safeSettings.skipIntroMode === 'smart' ? 'smart' : 'fast');
  const globalSkipModeLabel = formatSkipModeLabel(globalSkipMode);
  const panelPrefix = `export-panel-${++nextPanelId}`;
  const displayTitle = String(title || item?.title || 'Video');
  const site = getSiteHostname(item);
  const previewQuality = getPreviewQuality(item, safeSettings);

  const root = doc.createElement('div');
  root.className = 'variant-controls';
  root.dataset.exportPanel = 'true';

  const filenameInput = doc.createElement('input');
  filenameInput.type = 'text';
  filenameInput.className = 'field-control variant-select';
  filenameInput.placeholder = 'Optional filename stem (no path)';
  filenameInput.setAttribute('aria-label', `${displayTitle} custom filename`);
  root.appendChild(createRow(doc, 'Filename', filenameInput, `${panelPrefix}-filename`));

  const formatSelect = doc.createElement('select');
  formatSelect.className = 'field-control variant-select';
  formatSelect.setAttribute('aria-label', `${displayTitle} export format`);
  formatSelect.appendChild(createSelectOption(doc, '', 'Video (default)'));
  formatSelect.appendChild(createSelectOption(doc, 'mp3', 'Audio only (MP3)'));
  formatSelect.appendChild(createSelectOption(doc, 'm4a', 'Audio only (M4A)'));
  formatSelect.value = '';
  formatSelect.disabled = !canAudioExport;
  if (!canAudioExport) {
    formatSelect.title = connected
      ? 'FFmpeg Companion audio export support required'
      : 'Connect FFmpeg Companion for audio-only export';
  }
  root.appendChild(createRow(doc, 'Format', formatSelect, `${panelPrefix}-format`));

  let audioLangInput = null;
  if (isStream) {
    audioLangInput = doc.createElement('input');
    audioLangInput.type = 'text';
    audioLangInput.className = 'field-control variant-select';
    audioLangInput.placeholder = safeSettings.audioLanguage
      ? `Auto (${safeSettings.audioLanguage})`
      : 'Auto (default)';
    audioLangInput.setAttribute('aria-label', `${displayTitle} audio language override`);
    root.appendChild(createRow(doc, 'Audio lang', audioLangInput, `${panelPrefix}-audio-lang`));
  }

  const startInput = doc.createElement('input');
  startInput.type = 'text';
  startInput.className = 'field-control variant-select';
  startInput.placeholder = '0, 1:30, or 0:01:30';
  startInput.setAttribute('aria-label', `${displayTitle} clip start time`);
  startInput.disabled = !canTrim;
  if (!canTrim) {
    startInput.title = connected
      ? 'FFmpeg Companion trim support required'
      : 'Connect FFmpeg Companion to clip videos';
  }
  root.appendChild(createRow(doc, 'Clip start', startInput, `${panelPrefix}-start`));

  const endInput = doc.createElement('input');
  endInput.type = 'text';
  endInput.className = 'field-control variant-select';
  endInput.placeholder = 'optional (to end)';
  endInput.setAttribute('aria-label', `${displayTitle} clip end time`);
  endInput.disabled = !canTrim;
  if (!canTrim) {
    endInput.title = connected
      ? 'FFmpeg Companion trim support required'
      : 'Connect FFmpeg Companion to clip videos';
  }
  root.appendChild(createRow(doc, 'Clip end', endInput, `${panelPrefix}-end`));

  const modeSelect = doc.createElement('select');
  modeSelect.className = 'field-control variant-select';
  modeSelect.setAttribute('aria-label', `${displayTitle} clip cut mode`);
  modeSelect.appendChild(createSelectOption(doc, 'fast', 'Fast (keyframe)'));
  const smartCutOpt = createSelectOption(doc, 'smart', 'Smart (exact, fast)');
  smartCutOpt.disabled = !canSmartCut;
  if (!canSmartCut) {
    smartCutOpt.title = connected
      ? 'Update FFmpeg Companion to enable Smart cut'
      : 'Connect FFmpeg Companion to enable Smart cut';
  }
  modeSelect.appendChild(smartCutOpt);
  modeSelect.appendChild(createSelectOption(doc, 'precise', 'Precise (re-encode)'));
  modeSelect.value = 'fast';
  modeSelect.disabled = !canTrim;
  root.appendChild(createRow(doc, 'Cut mode', modeSelect, `${panelPrefix}-mode`));

  let introSkipSelect = null;
  if (globalSkipIntroApplies) {
    introSkipSelect = doc.createElement('select');
    introSkipSelect.className = 'field-control variant-select';
    introSkipSelect.dataset.field = 'intro-skip';
    introSkipSelect.setAttribute('data-field', 'intro-skip');
    introSkipSelect.setAttribute('aria-label', `${displayTitle} intro skip override`);
    introSkipSelect.appendChild(
      createSelectOption(doc, 'global', `Global default (skip ${globalSkipSec}s, ${globalSkipModeLabel})`)
    );
    introSkipSelect.appendChild(createSelectOption(doc, 'off', 'Off for this download'));
    introSkipSelect.value = 'global';
    root.appendChild(createRow(doc, 'Intro skip', introSkipSelect, `${panelPrefix}-intro-skip`));
  }

  const previewNote = doc.createElement('p');
  previewNote.className = 'variant-note is-muted';
  previewNote.setAttribute('aria-live', 'polite');
  root.appendChild(previewNote);

  const capabilityText = getCapabilityNote({
    connected,
    canAudioExport,
    canTrim,
    canOpenEndTrim,
    canSmartCut,
    skipIntroApplies: globalSkipIntroApplies,
    globalSkipMode
  });
  if (capabilityText) {
    const capNote = doc.createElement('p');
    capNote.className = 'variant-note';
    capNote.textContent = capabilityText;
    root.appendChild(capNote);
  }

  const honestyNote = doc.createElement('p');
  honestyNote.className = 'variant-note is-muted';
  root.appendChild(honestyNote);

  const submitBtn = doc.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'btn btn-primary btn-sm variant-btn';
  submitBtn.textContent = 'Download';
  submitBtn.setAttribute('aria-label', `Export ${displayTitle}`);
  root.appendChild(submitBtn);

  let isSubmitting = false;

  const evaluateState = () => {
    const typedFilename = String(filenameInput.value ?? '').trim();
    const fallbackFilename = typeof getDefaultFilenameOverride === 'function'
      ? String(getDefaultFilenameOverride() ?? '').trim()
      : String(defaultFilenameOverride ?? '').trim();
    const filenameOverride = typedFilename || fallbackFilename;
    const audioFormat = canAudioExport && (formatSelect.value === 'mp3' || formatSelect.value === 'm4a')
      ? formatSelect.value
      : null;
    const langState = validateAudioLanguage(audioLangInput?.value ?? '', isStream);
    const hasManualClipInput = canTrim && (
      Boolean(String(startInput.value ?? '').trim()) ||
      Boolean(String(endInput.value ?? '').trim())
    );
    const trimState = buildTrimState(startInput.value, endInput.value, modeSelect.value, {
      canTrim,
      canOpenEndTrim,
      canSmartCut,
      connected
    });

    modeSelect.disabled = !canTrim || !hasManualClipInput;

    if (introSkipSelect) {
      introSkipSelect.disabled = hasManualClipInput;
      introSkipSelect.title = hasManualClipInput
        ? 'Manual clip overrides global intro skip.'
        : '';
    }

    const skipIntroOverride = globalSkipIntroApplies && !hasManualClipInput && introSkipSelect?.value === 'off'
      ? 'off'
      : '';
    const autoSkipActive = globalSkipIntroApplies && !hasManualClipInput && skipIntroOverride !== 'off';

    const manualTrim = trimState.ok ? trimState.trim : null;
    const exportOptions = audioFormat || manualTrim ? { audioFormat, trim: manualTrim } : null;
    const effectiveTrim = manualTrim || (autoSkipActive
      ? { start: globalSkipSec, end: null, mode: globalSkipMode, autoSkipIntro: true }
      : null);
    const previewExportOptions = audioFormat || effectiveTrim
      ? { audioFormat, trim: effectiveTrim }
      : null;
    const smartCutBlocked = autoSkipActive && globalSkipMode === 'smart' && !canSmartCut;
    const submitBlockedByCap = (autoSkipActive && !canOpenEndTrim) || smartCutBlocked;

    if (!langState.ok) {
      return {
        valid: false,
        canSubmit: false,
        error: langState.error,
        filenameOverride,
        audioLanguage: '',
        exportOptions,
        previewExportOptions,
        skipIntroOverride,
        autoSkipActive,
        hasManualClipInput,
        previewPath: ''
      };
    }

    if (!trimState.ok) {
      return {
        valid: false,
        canSubmit: false,
        error: trimState.error,
        filenameOverride,
        audioLanguage: langState.value,
        exportOptions,
        previewExportOptions,
        skipIntroOverride,
        autoSkipActive,
        hasManualClipInput,
        previewPath: ''
      };
    }

    const previewExt = getPreviewExt({
      item,
      settings: safeSettings,
      companion: safeCompanion,
      audioFormat,
      trim: effectiveTrim
    });
    const effectiveLanguage = isStream ? (langState.value || safeSettings.audioLanguage || '') : '';
    const isEstimate = isStream || (templateUsesQuality(safeSettings) && !getKnownItemQuality(item));

    try {
      const previewPath = makeOutputName({
        title: displayTitle,
        site,
        quality: previewQuality,
        language: effectiveLanguage,
        ext: previewExt,
        settings: safeSettings,
        filenameOverride: filenameOverride || undefined,
        exportOptions: previewExportOptions || undefined
      });
      return {
        valid: true,
        canSubmit: !submitBlockedByCap,
        error: '',
        filenameOverride,
        audioLanguage: langState.value,
        exportOptions,
        previewExportOptions,
        skipIntroOverride,
        autoSkipActive,
        hasManualClipInput,
        previewPath,
        isEstimate
      };
    } catch (err) {
      return {
        valid: false,
        canSubmit: false,
        error: err?.message || 'Invalid filename or folder settings.',
        filenameOverride,
        audioLanguage: langState.value,
        exportOptions,
        previewExportOptions,
        skipIntroOverride,
        autoSkipActive,
        hasManualClipInput,
        previewPath: '',
        isEstimate: false
      };
    }
  };

  const syncUi = () => {
    const state = evaluateState();
    const processingActive = Boolean(state.previewExportOptions);

    if (state.valid) {
      previewNote.className = 'variant-note is-muted';
      previewNote.textContent = state.isEstimate
        ? `Save as (estimate): ${state.previewPath}`
        : `Save as: ${state.previewPath}`;
    } else {
      previewNote.className = 'variant-note';
      previewNote.textContent = state.error;
    }

    if (state.autoSkipActive && !canOpenEndTrim) {
      honestyNote.textContent = connected
        ? `Global intro skip (${globalSkipSec}s, ${globalSkipModeLabel}) requires updated FFmpeg Companion support. Update it or set Intro skip to Off for this download.`
        : `Global intro skip (${globalSkipSec}s, ${globalSkipModeLabel}) requires the FFmpeg Companion. Connect it or set Intro skip to Off for this download.`;
    } else if (state.autoSkipActive && globalSkipMode === 'smart' && !canSmartCut) {
      honestyNote.textContent = connected
        ? `Global intro skip (${globalSkipSec}s, Smart) needs the updated FFmpeg Companion. Update it or set Intro skip to Off for this download.`
        : `Global intro skip (${globalSkipSec}s, Smart) requires the FFmpeg Companion. Connect it or set Intro skip to Off for this download.`;
    } else if (state.hasManualClipInput && globalSkipIntroApplies) {
      honestyNote.textContent =
        `Manual clip overrides global intro skip (${globalSkipSec}s). Full source may be fetched before processing. Fast cuts may align to keyframes. Subtitles are not included on clips or audio.`;
    } else if (state.autoSkipActive) {
      honestyNote.textContent =
        `Global intro skip (${globalSkipSec}s, ${globalSkipModeLabel}) applies. Full source may be fetched before processing. Fast cuts may align to keyframes. Subtitles are not included.`;
    } else if (processingActive) {
      honestyNote.textContent =
        'Full source may be fetched before processing. Fast cuts may align to keyframes. Subtitles are not included on clips or audio.';
    } else if (canAudioExport || canTrim) {
      honestyNote.textContent =
        'Audio export and clipping may fetch the full source; fast cuts may align to keyframes. No subtitles on processed clips or audio.';
    } else {
      honestyNote.textContent =
        'When enabled, audio export and clipping may fetch the full source and fast cuts may align to keyframes. No subtitles on processed clips or audio.';
    }

    if (!isSubmitting) {
      submitBtn.textContent = getSubmitLabel(state.exportOptions);
      submitBtn.disabled = !state.canSubmit;
    } else {
      submitBtn.disabled = true;
    }

    return state;
  };

  const onFieldChange = () => {
    syncUi();
  };

  filenameInput.addEventListener('input', onFieldChange);
  filenameInput.addEventListener('change', onFieldChange);
  formatSelect.addEventListener('change', onFieldChange);
  if (audioLangInput) {
    audioLangInput.addEventListener('input', onFieldChange);
    audioLangInput.addEventListener('change', onFieldChange);
  }
  startInput.addEventListener('input', onFieldChange);
  startInput.addEventListener('change', onFieldChange);
  endInput.addEventListener('input', onFieldChange);
  endInput.addEventListener('change', onFieldChange);
  modeSelect.addEventListener('change', onFieldChange);
  if (introSkipSelect) {
    introSkipSelect.addEventListener('change', onFieldChange);
  }

  submitBtn.addEventListener('click', async () => {
    if (isSubmitting) return;
    const state = syncUi();
    if (!state.canSubmit) {
      notify(state.error || 'Connect or update FFmpeg Companion, or set Intro skip to Off for this download.');
      return;
    }

    let payload;
    try {
      payload = buildBasePayload({ item, title: displayTitle, tabId });
    } catch (err) {
      const msg = err?.message || 'Could not start export.';
      previewNote.className = 'variant-note';
      previewNote.textContent = msg;
      notify(msg);
      return;
    }

    if (state.filenameOverride) {
      payload.filenameOverride = state.filenameOverride;
    }
    if (isStream && state.audioLanguage) {
      payload.audioLanguage = state.audioLanguage;
    }
    if (state.exportOptions) {
      payload.exportOptions = state.exportOptions;
    }
    if (state.skipIntroOverride === 'off') {
      payload.skipIntroOverride = 'off';
    }

    isSubmitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Starting…';
    notify('Starting export…');

    try {
      const res = await startDownload(payload);
      if (res?.ok) {
        const target = res.filename || state.previewPath || displayTitle;
        notify(res.queued ? `Queued ${target}` : `Downloading ${target}`);
      } else {
        notify(res?.error || 'Export failed.');
      }
    } catch (err) {
      notify(err?.message || 'Export failed.');
    } finally {
      isSubmitting = false;
      syncUi();
    }
  });

  syncUi();
  return root;
}

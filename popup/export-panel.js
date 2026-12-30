import { makeOutputName } from '../background/organize.js';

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

function buildTrimState(startRaw, endRaw, modeRaw, canTrim) {
  if (!canTrim) {
    return { ok: true, trim: null };
  }
  const startParsed = parseTimeInput(startRaw);
  const endParsed = parseTimeInput(endRaw);
  if (startParsed.empty && endParsed.empty) {
    return { ok: true, trim: null };
  }
  if (startParsed.empty || endParsed.empty) {
    return { ok: false, error: 'Enter both clip start and end times, or leave both blank.' };
  }
  if (!startParsed.ok) {
    return { ok: false, error: `Clip start: ${startParsed.error}` };
  }
  if (!endParsed.ok) {
    return { ok: false, error: `Clip end: ${endParsed.error}` };
  }
  if (endParsed.seconds <= startParsed.seconds) {
    return { ok: false, error: 'Clip end time must be after start time.' };
  }
  const mode = modeRaw === 'precise' ? 'precise' : 'fast';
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

function getCapabilityNote({ connected, canAudioExport, canTrim }) {
  if (!connected) {
    return 'FFmpeg Companion disconnected — custom filename still works; connect it for audio-only export and clipping.';
  }
  if (!canAudioExport && !canTrim) {
    return 'Update FFmpeg Companion to enable audio-only export and clipping. Custom filename still works.';
  }
  if (!canAudioExport) {
    return 'Update FFmpeg Companion to enable MP3/M4A audio-only export.';
  }
  if (!canTrim) {
    return 'Update FFmpeg Companion to enable video clipping.';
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
  setStatus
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
  endInput.placeholder = '45, 2:15, or 0:02:15';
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
  modeSelect.appendChild(createSelectOption(doc, 'precise', 'Precise (re-encode)'));
  modeSelect.value = 'fast';
  modeSelect.disabled = !canTrim;
  root.appendChild(createRow(doc, 'Cut mode', modeSelect, `${panelPrefix}-mode`));

  const previewNote = doc.createElement('p');
  previewNote.className = 'variant-note is-muted';
  previewNote.setAttribute('aria-live', 'polite');
  root.appendChild(previewNote);

  const capabilityText = getCapabilityNote({ connected, canAudioExport, canTrim });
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
    const filenameOverride = String(filenameInput.value ?? '').trim();
    const audioFormat = canAudioExport && (formatSelect.value === 'mp3' || formatSelect.value === 'm4a')
      ? formatSelect.value
      : null;
    const langState = validateAudioLanguage(audioLangInput?.value ?? '', isStream);
    const trimState = buildTrimState(startInput.value, endInput.value, modeSelect.value, canTrim);

    modeSelect.disabled = !canTrim || (!String(startInput.value ?? '').trim() && !String(endInput.value ?? '').trim());

    const trim = trimState.ok ? trimState.trim : null;
    const exportOptions = audioFormat || trim ? { audioFormat, trim } : null;

    if (!langState.ok) {
      return {
        valid: false,
        error: langState.error,
        filenameOverride,
        audioLanguage: '',
        exportOptions,
        previewPath: ''
      };
    }

    if (!trimState.ok) {
      return {
        valid: false,
        error: trimState.error,
        filenameOverride,
        audioLanguage: langState.value,
        exportOptions,
        previewPath: ''
      };
    }

    const previewExt = getPreviewExt({
      item,
      settings: safeSettings,
      companion: safeCompanion,
      audioFormat,
      trim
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
        exportOptions: exportOptions || undefined
      });
      return {
        valid: true,
        error: '',
        filenameOverride,
        audioLanguage: langState.value,
        exportOptions,
        previewPath,
        isEstimate
      };
    } catch (err) {
      return {
        valid: false,
        error: err?.message || 'Invalid filename or folder settings.',
        filenameOverride,
        audioLanguage: langState.value,
        exportOptions,
        previewPath: '',
        isEstimate: false
      };
    }
  };

  const syncUi = () => {
    const state = evaluateState();
    const processingActive = Boolean(state.exportOptions);

    if (state.valid) {
      previewNote.className = 'variant-note is-muted';
      previewNote.textContent = state.isEstimate
        ? `Save as (estimate): ${state.previewPath}`
        : `Save as: ${state.previewPath}`;
    } else {
      previewNote.className = 'variant-note';
      previewNote.textContent = state.error;
    }

    if (processingActive) {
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
      submitBtn.disabled = !state.valid;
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

  submitBtn.addEventListener('click', async () => {
    if (isSubmitting) return;
    const state = syncUi();
    if (!state.valid) {
      notify(state.error);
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

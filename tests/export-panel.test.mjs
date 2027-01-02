import test from 'node:test';
import assert from 'node:assert/strict';
import { createExportPanel } from '../popup/export-panel.js';

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }
  _syncFromString(str) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this._className = '';
    this.classList = new FakeClassList(this);
    this._textContent = '';
    this._value = '';
    this.disabled = false;
    this.hidden = false;
    this.title = '';
    this.id = '';
    this.type = '';
    this.placeholder = '';
  }

  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || '');
    this.classList._syncFromString(this._className);
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    this.children = [];
    this._textContent = String(val ?? '');
  }

  get value() {
    return this._value;
  }
  set value(val) {
    this._value = String(val ?? '');
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name, val) {
    this.attributes.set(name, String(val));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatch(type) {
    const handlers = this.listeners.get(type) || [];
    return handlers.map((fn) => fn({ type, target: this }));
  }

  setValue(val, eventType = 'input') {
    this.value = val;
    this.dispatch(eventType);
    if (eventType !== 'change') this.dispatch('change');
  }

  click() {
    if (this.disabled) return [];
    return this.dispatch('click');
  }
}

class FakeDocument {
  createElement(tagName) {
    return new FakeElement(tagName);
  }
}

function findAll(root, predicate, out = []) {
  if (predicate(root)) out.push(root);
  for (const child of root.children) {
    findAll(child, predicate, out);
  }
  return out;
}

function findByAriaLabel(root, substring) {
  return findAll(root, (el) => (el.getAttribute('aria-label') || '').includes(substring))[0] || null;
}

function setupPanel(overrides = {}) {
  globalThis.document = new FakeDocument();
  const statuses = [];
  const calls = [];
  const startDownload = overrides.startDownload || (async (payload) => {
    calls.push(payload);
    return { ok: true, jobId: 'job-1', filename: 'Videos/example.mp4', queued: false };
  });

  const panel = createExportPanel({
    item: overrides.item ?? {
      kind: 'direct',
      url: 'https://cdn.example.com/media/clip.mp4',
      pageUrl: 'https://www.example.com/watch?v=1',
      ext: 'mp4',
      qualityLabel: '720p'
    },
    title: overrides.title ?? 'Sample Video',
    tabId: overrides.tabId ?? 42,
    settings: overrides.settings ?? {
      filenameTemplate: '',
      organizeBy: 'none',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: ''
    },
    companion: overrides.companion ?? {
      connected: true,
      supportsAudioExport: true,
      supportsTrim: true,
      supportsOpenEndTrim: true,
      supportsSmartCut: true
    },
    startDownload,
    setStatus: (msg) => statuses.push(msg),
    defaultFilenameOverride: overrides.defaultFilenameOverride ?? '',
    getDefaultFilenameOverride: overrides.getDefaultFilenameOverride ?? null
  });

  const filenameInput = findByAriaLabel(panel, 'custom filename');
  const formatSelect = findByAriaLabel(panel, 'export format');
  const audioLangInput = findByAriaLabel(panel, 'audio language override');
  const startInput = findByAriaLabel(panel, 'clip start time');
  const endInput = findByAriaLabel(panel, 'clip end time');
  const modeSelect = findByAriaLabel(panel, 'clip cut mode');
  const introSkipSelect = findAll(panel, (el) => el.dataset.field === 'intro-skip')[0] || null;
  const submitBtn = findAll(panel, (el) => el.tagName === 'BUTTON')[0];
  const notes = findAll(panel, (el) => el.classList.contains('variant-note'));
  const previewNote = notes[0];

  return {
    panel,
    filenameInput,
    formatSelect,
    audioLangInput,
    startInput,
    endInput,
    modeSelect,
    introSkipSelect,
    submitBtn,
    notes,
    previewNote,
    statuses,
    calls
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test('direct panel uses existing classes, live preview, rename payload, and omits exportOptions', async () => {
  const ctx = setupPanel({
    settings: {
      filenameTemplate: '',
      organizeBy: 'site',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: 'Saved'
    }
  });

  assert.ok(ctx.panel.classList.contains('variant-controls'));
  assert.ok(ctx.filenameInput.classList.contains('field-control'));
  assert.ok(ctx.submitBtn.classList.contains('btn'));
  assert.ok(ctx.submitBtn.classList.contains('btn-sm'));
  assert.ok(ctx.submitBtn.classList.contains('btn-primary'));
  assert.ok(ctx.previewNote.classList.contains('variant-note'));
  assert.equal(ctx.audioLangInput, null);

  assert.equal(ctx.previewNote.textContent, 'Save as: Saved/www.example.com/Sample Video.mp4');

  const allNoteText = ctx.notes.map((n) => n.textContent).join(' ');
  assert.match(allNoteText, /full source/i);
  assert.match(allNoteText, /keyframes/i);
  assert.match(allNoteText, /subtitles/i);

  ctx.filenameInput.setValue('My Custom Name');
  assert.equal(ctx.previewNote.textContent, 'Save as: Saved/www.example.com/My Custom Name.mp4');
  assert.equal(ctx.submitBtn.disabled, false);

  await Promise.all(ctx.submitBtn.click());
  await flush();

  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(ctx.calls[0], {
    type: 'START_DIRECT_DOWNLOAD',
    tabId: 42,
    title: 'Sample Video',
    url: 'https://cdn.example.com/media/clip.mp4',
    ext: 'mp4',
    filenameOverride: 'My Custom Name'
  });
  assert.equal('exportOptions' in ctx.calls[0], false);
  assert.equal(ctx.statuses.at(-1), 'Downloading Videos/example.mp4');
});

test('invalid filename stems disable submit and display validation error', () => {
  const ctx = setupPanel();

  for (const bad of ['folder/name', 'folder\\name', 'CON', 'trailing.', 'a'.repeat(101)]) {
    ctx.filenameInput.setValue(bad);
    assert.equal(ctx.submitBtn.disabled, true, `expected disabled for ${bad}`);
    assert.match(ctx.previewNote.textContent, /100 characters|path|reserved/i);
  }

  ctx.filenameInput.setValue('Safe Name');
  assert.equal(ctx.submitBtn.disabled, false);
  assert.match(ctx.previewNote.textContent, /^Save as:/);
});

test('audio-only MP3/M4A updates preview extension, type folder, and payload', async () => {
  const ctx = setupPanel({
    settings: {
      filenameTemplate: '{title}-{type}',
      organizeBy: 'type',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: ''
    }
  });

  ctx.formatSelect.setValue('mp3', 'change');
  assert.equal(ctx.previewNote.textContent, 'Save as: Audio/Sample Video-Audio.mp3');
  assert.equal(ctx.submitBtn.textContent, 'Export Audio');

  await Promise.all(ctx.submitBtn.click());
  await flush();

  assert.deepEqual(ctx.calls[0].exportOptions, { audioFormat: 'mp3', trim: null });
  assert.equal('subtitleMode' in ctx.calls[0], false);

  ctx.formatSelect.setValue('m4a', 'change');
  assert.equal(ctx.previewNote.textContent, 'Save as: Audio/Sample Video-Audio.m4a');

  await Promise.all(ctx.submitBtn.click());
  await flush();

  assert.deepEqual(ctx.calls[1].exportOptions, { audioFormat: 'm4a', trim: null });
});

test('clip trim supports seconds, MM:SS, HH:MM:SS, fast/precise, and audio+trim combo', async () => {
  const ctx = setupPanel({
    settings: {
      filenameTemplate: '',
      organizeBy: 'type',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: ''
    }
  });

  assert.equal(ctx.modeSelect.disabled, true);

  ctx.startInput.setValue('1:30');
  ctx.endInput.setValue('0:02:05.5');
  assert.equal(ctx.modeSelect.disabled, false);
  ctx.modeSelect.setValue('precise', 'change');

  assert.equal(ctx.previewNote.textContent, 'Save as: Clips/Sample Video [90-125.5s].mp4');
  assert.equal(ctx.submitBtn.textContent, 'Export Clip');

  await Promise.all(ctx.submitBtn.click());
  await flush();

  assert.deepEqual(ctx.calls[0].exportOptions, {
    audioFormat: null,
    trim: { start: 90, end: 125.5, mode: 'precise' }
  });

  ctx.formatSelect.setValue('mp3', 'change');
  ctx.startInput.setValue('0');
  ctx.endInput.setValue('45');
  ctx.modeSelect.setValue('fast', 'change');

  assert.equal(ctx.submitBtn.textContent, 'Export Audio Clip');
  assert.equal(ctx.previewNote.textContent, 'Save as: Audio/Sample Video [0-45s].mp3');

  await Promise.all(ctx.submitBtn.click());
  await flush();

  assert.deepEqual(ctx.calls[1].exportOptions, {
    audioFormat: 'mp3',
    trim: { start: 0, end: 45, mode: 'fast' }
  });
});

test('invalid clip ranges disable submit with clear messages', () => {
  const ctx = setupPanel();

  assert.equal(ctx.endInput.placeholder, 'optional (to end)');

  // End-only clip rejected
  ctx.endInput.setValue('10');
  assert.equal(ctx.submitBtn.disabled, true);
  assert.equal(ctx.previewNote.textContent, 'Enter a clip start time, or leave both blank.');

  // Start of 0 with blank end rejected
  ctx.startInput.setValue('0');
  ctx.endInput.setValue('');
  assert.equal(ctx.submitBtn.disabled, true);
  assert.equal(ctx.previewNote.textContent, 'Clip start must be greater than 0 when clip end is blank.');

  // Start-only > 0 is valid open-ended trim
  ctx.startInput.setValue('10');
  assert.equal(ctx.submitBtn.disabled, false);

  ctx.endInput.setValue('10');
  assert.equal(ctx.submitBtn.disabled, true);
  assert.match(ctx.previewNote.textContent, /after start/i);

  ctx.endInput.setValue('5');
  assert.equal(ctx.submitBtn.disabled, true);
  assert.match(ctx.previewNote.textContent, /after start/i);

  ctx.startInput.setValue('-1');
  ctx.endInput.setValue('10');
  assert.equal(ctx.submitBtn.disabled, true);
  assert.match(ctx.previewNote.textContent, /seconds, MM:SS, or HH:MM:SS/i);

  ctx.startInput.setValue('1:60');
  ctx.endInput.setValue('2:00');
  assert.equal(ctx.submitBtn.disabled, true);

  ctx.startInput.setValue('0');
  ctx.endInput.setValue('604801');
  assert.equal(ctx.submitBtn.disabled, true);
  assert.match(ctx.previewNote.textContent, /604800/);

  ctx.endInput.setValue('604800');
  assert.equal(ctx.submitBtn.disabled, false);
});

test('open-ended start-only trim emits end: null and gates on supportsOpenEndTrim', async () => {
  const ctx = setupPanel({
    settings: {
      filenameTemplate: '',
      organizeBy: 'type',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: ''
    }
  });

  ctx.startInput.setValue('15');
  assert.equal(ctx.endInput.value, '');
  assert.equal(ctx.modeSelect.disabled, false);
  assert.equal(ctx.submitBtn.disabled, false);
  assert.equal(ctx.submitBtn.textContent, 'Export Clip');
  assert.equal(ctx.previewNote.textContent, 'Save as: Clips/Sample Video [from 15s].mp4');

  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.deepEqual(ctx.calls[0].exportOptions, {
    audioFormat: null,
    trim: { start: 15, end: null, mode: 'fast' }
  });

  ctx.startInput.setValue('1:05');
  ctx.modeSelect.setValue('precise', 'change');
  assert.equal(ctx.previewNote.textContent, 'Save as: Clips/Sample Video [from 65s].mp4');

  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.deepEqual(ctx.calls[1].exportOptions, {
    audioFormat: null,
    trim: { start: 65, end: null, mode: 'precise' }
  });

  // Companion lacking supportsOpenEndTrim blocks open-ended trim submit, keeps bounded trim working
  const noOpenEnd = setupPanel({
    companion: {
      connected: true,
      supportsAudioExport: true,
      supportsTrim: true,
      supportsOpenEndTrim: false
    }
  });
  noOpenEnd.startInput.setValue('10');
  assert.equal(noOpenEnd.submitBtn.disabled, true);
  assert.match(noOpenEnd.previewNote.textContent, /Update FFmpeg Companion.*open-ended/i);

  noOpenEnd.endInput.setValue('20');
  assert.equal(noOpenEnd.submitBtn.disabled, false);
  assert.match(noOpenEnd.previewNote.textContent, /^Save as:/);
});

test('global skip intro renders Intro skip override, previews effective output, and gates offline/outdated Companion', async () => {
  const ctx = setupPanel({
    item: {
      kind: 'direct',
      url: 'https://cdn.example.com/media/clip.webm',
      pageUrl: 'https://www.example.com/watch?v=1',
      ext: 'webm',
      qualityLabel: '720p'
    },
    settings: {
      filenameTemplate: '',
      organizeBy: 'type',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mkv',
      subfolder: '',
      skipIntroSec: 30,
      skipIntroMode: 'precise',
      skipIntroDomains: ['example.com']
    }
  });

  assert.ok(ctx.introSkipSelect);
  assert.equal(ctx.introSkipSelect.getAttribute('data-field'), 'intro-skip');
  assert.deepEqual(
    ctx.introSkipSelect.children.map((o) => o.value),
    ['global', 'off']
  );
  assert.match(ctx.introSkipSelect.children[0].textContent, /Global default \(skip 30s, precise\)/);

  // Effective preview keeps Videos folder, omits [from 30s] suffix, and uses mkv because intro cut runs
  assert.equal(ctx.previewNote.textContent, 'Save as: Videos/Sample Video.mkv');
  assert.equal(ctx.submitBtn.disabled, false);

  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.equal('skipIntroOverride' in ctx.calls[0], false);
  assert.equal('exportOptions' in ctx.calls[0], false);

  // Switching to Off restores original webm preview and sends skipIntroOverride: 'off'
  ctx.introSkipSelect.setValue('off', 'change');
  assert.equal(ctx.previewNote.textContent, 'Save as: Videos/Sample Video.webm');
  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.equal(ctx.calls[1].skipIntroOverride, 'off');
  assert.equal('exportOptions' in ctx.calls[1], false);

  // Typing a manual clip disables intro skip selector and overrides global skip intro
  ctx.startInput.setValue('12');
  ctx.endInput.setValue('25');
  assert.equal(ctx.introSkipSelect.disabled, true);
  assert.equal(ctx.previewNote.textContent, 'Save as: Clips/Sample Video [12-25s].mkv');
  assert.match(ctx.notes.map((n) => n.textContent).join(' '), /Manual clip overrides global intro skip/i);
  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.equal('skipIntroOverride' in ctx.calls[2], false);
  assert.deepEqual(ctx.calls[2].exportOptions, {
    audioFormat: null,
    trim: { start: 12, end: 25, mode: 'fast' }
  });

  // Non-matching domain, live item, and MSE item do not render Intro skip selector
  const nonMatch = setupPanel({
    item: {
      kind: 'direct',
      url: 'https://cdn.other.org/video.mp4',
      pageUrl: 'https://other.org/watch',
      ext: 'mp4'
    },
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 30,
      skipIntroMode: 'fast',
      skipIntroDomains: ['example.com']
    }
  });
  assert.equal(nonMatch.introSkipSelect, null);

  const liveItem = setupPanel({
    item: {
      kind: 'hls',
      url: 'https://www.example.com/live.m3u8',
      pageUrl: 'https://www.example.com/live',
      isLive: true
    },
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 30,
      skipIntroMode: 'fast',
      skipIntroDomains: []
    }
  });
  assert.equal(liveItem.introSkipSelect, null);

  const mseItem = setupPanel({
    item: {
      kind: 'mse',
      url: 'https://www.example.com/blob',
      pageUrl: 'https://www.example.com/watch'
    },
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 30,
      skipIntroMode: 'fast',
      skipIntroDomains: []
    }
  });
  assert.equal(mseItem.introSkipSelect, null);

  // Offline Companion disables submit while global intro skip is active, re-enables when set to 'off'
  const offlineSkip = setupPanel({
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 20,
      skipIntroMode: 'fast',
      skipIntroDomains: []
    },
    companion: { connected: false, supportsAudioExport: false, supportsTrim: false, supportsOpenEndTrim: false }
  });
  assert.ok(offlineSkip.introSkipSelect);
  assert.equal(offlineSkip.submitBtn.disabled, true);
  assert.match(offlineSkip.notes.map((n) => n.textContent).join(' '), /skip intro requires the.*Companion/i);
  offlineSkip.introSkipSelect.setValue('off', 'change');
  assert.equal(offlineSkip.submitBtn.disabled, false);

  // Connected Companion lacking supportsOpenEndTrim disables submit until switched to 'off'
  const outdatedSkip = setupPanel({
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 20,
      skipIntroMode: 'fast',
      skipIntroDomains: []
    },
    companion: { connected: true, supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: false }
  });
  assert.equal(outdatedSkip.submitBtn.disabled, true);
  assert.match(outdatedSkip.notes.map((n) => n.textContent).join(' '), /update.*FFmpeg Companion/i);
  outdatedSkip.introSkipSelect.setValue('off', 'change');
  assert.equal(outdatedSkip.submitBtn.disabled, false);
});

test('companion capability gating disables unsupported processing but keeps rename working', async () => {
  const disconnected = setupPanel({
    companion: { connected: false, supportsAudioExport: true, supportsTrim: true }
  });
  assert.equal(disconnected.formatSelect.disabled, true);
  assert.equal(disconnected.startInput.disabled, true);
  assert.equal(disconnected.endInput.disabled, true);
  assert.equal(disconnected.modeSelect.disabled, true);
  assert.equal(disconnected.filenameInput.disabled, false);

  disconnected.filenameInput.setValue('Renamed Offline');
  disconnected.formatSelect.value = 'mp3';
  disconnected.startInput.value = '10';
  disconnected.endInput.value = '20';
  disconnected.formatSelect.dispatch('change');

  assert.equal(disconnected.submitBtn.disabled, false);
  await Promise.all(disconnected.submitBtn.click());
  await flush();
  assert.equal(disconnected.calls[0].filenameOverride, 'Renamed Offline');
  assert.equal('exportOptions' in disconnected.calls[0], false);

  const audioOnly = setupPanel({
    companion: { connected: true, supportsAudioExport: true, supportsTrim: false }
  });
  assert.equal(audioOnly.formatSelect.disabled, false);
  assert.equal(audioOnly.startInput.disabled, true);
  assert.equal(audioOnly.endInput.disabled, true);

  const trimOnly = setupPanel({
    companion: { connected: true, supportsAudioExport: false, supportsTrim: true }
  });
  assert.equal(trimOnly.formatSelect.disabled, true);
  assert.equal(trimOnly.startInput.disabled, false);
  assert.equal(trimOnly.endInput.disabled, false);
});

test('HLS and DASH support audioLanguage override, MKV preview, and correct payload shapes', async () => {
  const hls = setupPanel({
    item: {
      kind: 'hls',
      url: 'https://cdn.example.com/live/master.m3u8',
      pageUrl: 'https://stream.example.org/show',
      audioUrl: 'https://cdn.example.com/live/audio.m3u8'
    },
    settings: {
      filenameTemplate: '{title}-{language}',
      organizeBy: 'none',
      maxHeight: 1080,
      audioLanguage: 'en',
      outputFormat: 'mkv',
      subfolder: ''
    }
  });

  assert.ok(hls.audioLangInput);
  assert.equal(hls.previewNote.textContent, 'Save as (estimate): Sample Video-en.mkv');

  await Promise.all(hls.submitBtn.click());
  await flush();
  assert.deepEqual(hls.calls[0], {
    type: 'START_HLS_DOWNLOAD',
    tabId: 42,
    title: 'Sample Video',
    url: 'https://cdn.example.com/live/master.m3u8',
    audioUrl: 'https://cdn.example.com/live/audio.m3u8'
  });

  hls.audioLangInput.setValue('bad lang!');
  assert.equal(hls.submitBtn.disabled, true);
  assert.match(hls.previewNote.textContent, /BCP47/i);

  hls.audioLangInput.setValue('ja');
  assert.equal(hls.submitBtn.disabled, false);
  assert.equal(hls.previewNote.textContent, 'Save as (estimate): Sample Video-ja.mkv');

  await Promise.all(hls.submitBtn.click());
  await flush();
  assert.equal(hls.calls[1].audioLanguage, 'ja');

  const dash = setupPanel({
    item: {
      kind: 'dash',
      url: 'https://cdn.example.com/dash/manifest.mpd',
      pageUrl: 'https://stream.example.org/movie'
    },
    settings: {
      filenameTemplate: '',
      organizeBy: 'none',
      maxHeight: 720,
      audioLanguage: '',
      outputFormat: 'mkv',
      subfolder: ''
    },
    companion: { connected: false, supportsAudioExport: false, supportsTrim: false }
  });

  assert.equal(dash.previewNote.textContent, 'Save as (estimate): Sample Video (Up to 720p).mp4');
  dash.audioLangInput.setValue('es-419');
  await Promise.all(dash.submitBtn.click());
  await flush();
  assert.deepEqual(dash.calls[0], {
    type: 'START_DASH_DOWNLOAD',
    tabId: 42,
    title: 'Sample Video',
    url: 'https://cdn.example.com/dash/manifest.mpd',
    audioLanguage: 'es-419'
  });
});

test('direct preview honors outputFormat on trim, {quality} template only, Default language, and item.referer', () => {
  const directTrim = setupPanel({
    item: {
      kind: 'direct',
      url: 'https://cdn.example.net/clip.webm',
      referer: 'https://media.example.tv/watch/99',
      ext: 'webm',
      qualityLabel: '1080p'
    },
    settings: {
      filenameTemplate: '{site}-{title}-{language}',
      organizeBy: 'none',
      maxHeight: 1080,
      audioLanguage: 'ja',
      outputFormat: 'mkv',
      subfolder: ''
    }
  });

  // Unprocessed direct keeps original ext and shows Default language (not ja preference)
  assert.equal(directTrim.previewNote.textContent, 'Save as: media.example.tv-Sample Video-Default.webm');

  // Trimmed direct uses settings.outputFormat (mkv when connected)
  directTrim.startInput.setValue('5');
  directTrim.endInput.setValue('15');
  assert.equal(directTrim.previewNote.textContent, 'Save as: media.example.tv-Sample Video-Default [5-15s].mkv');

  // Direct with {quality} in template uses known quality; marks estimate if unknown
  const withQuality = setupPanel({
    item: {
      kind: 'direct',
      url: 'https://cdn.example.net/clip.mp4',
      ext: 'mp4',
      qualityLabel: '720p'
    },
    settings: {
      filenameTemplate: '{title} ({quality})',
      organizeBy: 'none',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: ''
    }
  });
  assert.equal(withQuality.previewNote.textContent, 'Save as: Sample Video (720p).mp4');

  const withUnknownQuality = setupPanel({
    item: {
      kind: 'direct',
      url: 'https://cdn.example.net/clip.mp4',
      ext: 'mp4'
    },
    settings: {
      filenameTemplate: '{title} ({quality})',
      organizeBy: 'none',
      maxHeight: 1080,
      audioLanguage: '',
      outputFormat: 'mp4',
      subfolder: ''
    }
  });
  assert.equal(withUnknownQuality.previewNote.textContent, 'Save as (estimate): Sample Video (Original).mp4');
});

test('submit handles queued result, error result, thrown error, and double-click guard', async () => {
  let resolveCall;
  let invocations = 0;
  const ctx = setupPanel({
    startDownload: () => {
      invocations += 1;
      return new Promise((resolve) => {
        resolveCall = resolve;
      });
    }
  });

  ctx.submitBtn.click();
  assert.equal(ctx.submitBtn.disabled, true);
  assert.equal(ctx.submitBtn.textContent, 'Starting…');
  ctx.submitBtn.click();
  assert.equal(invocations, 1);

  resolveCall({ ok: true, jobId: 'q1', filename: 'queued-file.mp4', queued: true });
  await flush();
  assert.equal(ctx.statuses.at(-1), 'Queued queued-file.mp4');
  assert.equal(ctx.submitBtn.disabled, false);

  const errCtx = setupPanel({
    startDownload: async () => ({ ok: false, error: 'Disk full' })
  });
  await Promise.all(errCtx.submitBtn.click());
  await flush();
  assert.equal(errCtx.statuses.at(-1), 'Disk full');

  const throwCtx = setupPanel({
    startDownload: async () => {
      throw new Error('Bridge offline');
    }
  });
  await Promise.all(throwCtx.submitBtn.click());
  await flush();
  assert.equal(throwCtx.statuses.at(-1), 'Bridge offline');
});

test('smart cut option gates on supportsSmartCut and reflects Smart in global Intro skip label', async () => {
  const supported = setupPanel({
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 20,
      skipIntroMode: 'smart',
      skipIntroDomains: []
    },
    companion: {
      connected: true,
      supportsAudioExport: true,
      supportsTrim: true,
      supportsOpenEndTrim: true,
      supportsSmartCut: true
    }
  });

  assert.deepEqual(
    supported.modeSelect.children.map((o) => o.value),
    ['fast', 'smart', 'precise']
  );
  assert.equal(supported.modeSelect.children[1].textContent, 'Smart (exact, fast)');
  assert.equal(supported.modeSelect.children[1].disabled, false);
  assert.equal(supported.introSkipSelect.children[0].textContent, 'Global default (skip 20s, Smart)');
  assert.equal(supported.submitBtn.disabled, false);

  supported.startInput.setValue('10');
  supported.endInput.setValue('30');
  supported.modeSelect.setValue('smart', 'change');
  assert.equal(supported.submitBtn.disabled, false);
  await Promise.all(supported.submitBtn.click());
  await flush();
  assert.deepEqual(supported.calls[0].exportOptions, {
    audioFormat: null,
    trim: { start: 10, end: 30, mode: 'smart' }
  });

  // Companion lacking supportsSmartCut disables smart option & blocks global smart intro skip
  const unsupported = setupPanel({
    settings: {
      outputFormat: 'mp4',
      skipIntroSec: 20,
      skipIntroMode: 'smart',
      skipIntroDomains: []
    },
    companion: {
      connected: true,
      supportsAudioExport: true,
      supportsTrim: true,
      supportsOpenEndTrim: true,
      supportsSmartCut: false
    }
  });
  assert.equal(unsupported.modeSelect.children[1].disabled, true);
  assert.equal(unsupported.submitBtn.disabled, true);
  assert.match(unsupported.notes.map((n) => n.textContent).join(' '), /Smart cut needs the updated FFmpeg Companion/i);

  // Switching intro skip to Off re-enables submit
  unsupported.introSkipSelect.setValue('off', 'change');
  assert.equal(unsupported.submitBtn.disabled, false);

  // Forcing manual smart mode while unsupported returns clear validation error
  unsupported.startInput.setValue('10');
  unsupported.endInput.setValue('20');
  unsupported.modeSelect.setValue('smart', 'change');
  assert.equal(unsupported.submitBtn.disabled, true);
  assert.match(unsupported.previewNote.textContent, /Smart cut needs the updated FFmpeg Companion/i);
});

test('typed filename in More overrides inline card rename defaultFilenameOverride', async () => {
  const ctx = setupPanel({
    defaultFilenameOverride: 'Inline Renamed Title'
  });

  assert.equal(ctx.previewNote.textContent, 'Save as: Inline Renamed Title.mp4');
  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.equal(ctx.calls[0].filenameOverride, 'Inline Renamed Title');

  ctx.filenameInput.setValue('More Custom Name');
  assert.equal(ctx.previewNote.textContent, 'Save as: More Custom Name.mp4');
  await Promise.all(ctx.submitBtn.click());
  await flush();
  assert.equal(ctx.calls[1].filenameOverride, 'More Custom Name');
});

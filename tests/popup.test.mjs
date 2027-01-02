import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POPUP_HTML_PATH = path.resolve(__dirname, '../popup/popup.html');
const POPUP_CSS_PATH = path.resolve(__dirname, '../popup/popup.css');
const POPUP_JS_URL = new URL('../popup/popup.js', import.meta.url).href;
const popupHtml = fs.readFileSync(POPUP_HTML_PATH, 'utf8');
const popupCss = fs.readFileSync(POPUP_CSS_PATH, 'utf8');

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }
  _syncFromString(str) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  _syncToString() {
    this.owner._className = Array.from(this.set).join(' ');
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
    this._syncToString();
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
    this._syncToString();
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tagName, doc) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this._className = '';
    this.classList = new FakeClassList(this);
    this._textContent = '';
    this._value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.title = '';
    this.id = '';
    this.type = '';
    this.max = 100;
    this.naturalWidth = 0;
    this.complete = false;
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
    if (this.tagName === 'SELECT') {
      const opts = this.children.filter((c) => c.tagName === 'OPTION');
      if (opts.some((o) => o.value === this._value)) return this._value;
      return opts[0]?.value ?? this._value;
    }
    return this._value;
  }
  set value(val) {
    this._value = String(val ?? '');
  }

  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    if (this.tagName === 'SELECT' && this._value === '' && child.tagName === 'OPTION') {
      this._value = child.value;
    }
    return child;
  }

  insertBefore(child, refNode) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    if (!refNode) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(refNode);
    if (idx === -1) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = '';
    for (const n of nodes) this.appendChild(n);
  }

  setAttribute(name, val) {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === 'id') {
      this.id = str;
      this.ownerDocument.elementsById.set(str, this);
    } else if (name === 'class') {
      this.className = str;
    } else if (name === 'type') {
      this.type = str;
    } else if (name === 'value') {
      this._value = str;
    } else if (name === 'title') {
      this.title = str;
    }
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'value') this._value = '';
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  async dispatch(type) {
    const handlers = this.listeners.get(type) || [];
    for (const h of handlers) {
      await h({ type, target: this, currentTarget: this, preventDefault() {} });
    }
  }

  async click() {
    if (this.disabled) return;
    await this.dispatch('click');
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  queryAll(predicate, out = []) {
    for (const child of this.children) {
      if (predicate(child)) out.push(child);
      child.queryAll(predicate, out);
    }
    return out;
  }

  queryOne(predicate) {
    return this.queryAll(predicate)[0] || null;
  }
}

class FakeDocument {
  constructor() {
    this.elementsById = new Map();
    this.body = new FakeElement('body', this);
    this.activeElement = null;
    this.visibilityState = 'visible';
    this.docListeners = new Map();
    this._seedStaticPopupIds();
  }

  addEventListener(type, handler) {
    if (!this.docListeners.has(type)) this.docListeners.set(type, []);
    this.docListeners.get(type).push(handler);
  }

  async dispatch(type) {
    const handlers = this.docListeners.get(type) || [];
    for (const h of handlers) {
      await h({ type, target: this });
    }
  }

  _seedStaticPopupIds() {
    const idTags = {
      'companion-banner': 'section',
      'companion-status-text': 'p',
      'companion-copy-cmd-btn': 'button',
      'companion-recheck-btn': 'button',
      'duplicate-confirm': 'section',
      'duplicate-confirm-text': 'p',
      'duplicate-confirm-yes': 'button',
      'duplicate-confirm-no': 'button',
      'video-count': 'p',
      'reload-ext-btn': 'button',
      'rescan-btn': 'button',
      'clear-btn': 'button',
      'jobs-section': 'section',
      'jobs-heading': 'h2',
      'jobs-list': 'ul',
      'clear-jobs-btn': 'button',
      'filter-bar': 'div',
      'filter-summary': 'span',
      'toggle-hidden-btn': 'button',
      'batch-bar': 'div',
      'select-all-btn': 'button',
      'clear-selection-btn': 'button',
      'batch-download-btn': 'button',
      'videos-list': 'ul',
      'empty-state': 'div',
      'empty-title': 'p',
      'empty-desc': 'p',
      'opt-max-concurrent': 'select',
      'opt-max-height': 'select',
      'opt-codec-preference': 'select',
      'opt-encode-quality': 'select',
      'opt-output-format': 'select',
      'opt-audio-lang': 'input',
      'opt-subtitle-mode': 'select',
      'opt-subtitle-lang': 'input',
      'opt-subfolder': 'input',
      'opt-skip-intro-sec': 'input',
      'opt-skip-intro-mode': 'select',
      'opt-skip-intro-domains': 'input',
      'opt-save-as': 'input',
      'opt-auto-reload': 'input',
      'opt-filename-template': 'input',
      'opt-organize-by': 'select',
      'opt-min-duration': 'input',
      'opt-min-size-mb': 'input',
      'opt-hidden-domains': 'input',
      'opt-hide-ads': 'input',
      'opt-history-enabled': 'input',
      'settings-hint': 'p',
      'history-disclosure': 'details',
      'history-count': 'span',
      'history-note': 'p',
      'clear-history-btn': 'button',
      'history-list': 'ul',
      'history-empty': 'p',
      'status-message': 'p'
    };

    for (const [id, tag] of Object.entries(idTags)) {
      const el = this.createElement(tag);
      el.setAttribute('id', id);
      this.body.appendChild(el);
    }

    // Seed conservative defaults matching popup.html
    for (const v of ['1', '2', '3', '4']) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = v;
      this.getElementById('opt-max-concurrent').appendChild(opt);
    }
    this.getElementById('opt-max-concurrent').value = '2';

    for (const [v, label] of [
      ['0', 'Best'],
      ['2160', '2160p (4K)'],
      ['1440', '1440p (2K)'],
      ['1080', '1080p'],
      ['720', '720p'],
      ['480', '480p']
    ]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-max-height').appendChild(opt);
    }
    this.getElementById('opt-max-height').value = '0';

    for (const [v, label] of [
      ['auto', 'Auto (best quality)'],
      ['compat', 'Compatibility (H.264)'],
      ['modern', 'Modern (AV1 / HEVC / VP9)']
    ]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-codec-preference').appendChild(opt);
    }
    this.getElementById('opt-codec-preference').value = 'auto';

    for (const [v, label] of [
      ['balanced', 'Balanced (faster)'],
      ['high', 'High quality (slower)']
    ]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-encode-quality').appendChild(opt);
    }
    this.getElementById('opt-encode-quality').value = 'balanced';

    for (const [v, label] of [['mp4', 'MP4'], ['mkv', 'MKV (Companion)']]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-output-format').appendChild(opt);
    }
    this.getElementById('opt-output-format').value = 'mp4';

    for (const [v, label] of [['off', 'Off'], ['sidecar', 'Separate file'], ['embed', 'Embed (Companion)']]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-subtitle-mode').appendChild(opt);
    }
    this.getElementById('opt-subtitle-mode').value = 'off';

    for (const [v, label] of [['none', 'None'], ['site', 'By site'], ['date', 'By date'], ['type', 'By type']]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-organize-by').appendChild(opt);
    }
    this.getElementById('opt-organize-by').value = 'none';
    this.getElementById('opt-min-duration').value = '0';
    this.getElementById('opt-min-size-mb').value = '0';
    this.getElementById('opt-hide-ads').checked = false;
    this.getElementById('opt-history-enabled').checked = false;

    for (const [v, label] of [
      ['fast', 'Fast (keyframe)'],
      ['smart', 'Smart (exact, fast)'],
      ['precise', 'Precise (re-encode)']
    ]) {
      const opt = this.createElement('option');
      opt.value = v;
      opt.textContent = label;
      this.getElementById('opt-skip-intro-mode').appendChild(opt);
    }
    this.getElementById('opt-skip-intro-sec').value = '0';
    this.getElementById('opt-skip-intro-mode').value = 'fast';
    this.getElementById('opt-skip-intro-domains').value = '';

    this.getElementById('opt-auto-reload').checked = true;
    this.getElementById('opt-save-as').checked = false;
    this.getElementById('settings-hint').hidden = true;
    this.getElementById('duplicate-confirm').hidden = true;
    this.getElementById('filter-bar').hidden = true;
    this.getElementById('batch-bar').hidden = true;
  }

  createElement(tag) {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns, tag) {
    return new FakeElement(tag, this);
  }

  getElementById(id) {
    return this.elementsById.get(id) || null;
  }
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

let caseCounter = 0;

async function loadPopupFixture({
  tab = { id: 7, url: 'https://example.com/watch', title: 'Watch Page' },
  initialState = {},
  onMessage = null
} = {}) {
  const doc = new FakeDocument();
  const sentMessages = [];
  const storageListeners = [];
  const timers = [];

  let currentState = {
    extensionId: 'ext-test-id',
    companion: { connected: false },
    settings: {
      maxConcurrent: 2,
      maxHeight: 0,
      outputFormat: 'mp4',
      audioLanguage: '',
      subtitleMode: 'off',
      subtitleLanguage: '',
      saveAs: false,
      subfolder: '',
      autoReload: true
    },
    items: [],
    meta: {},
    jobs: [],
    ...initialState
  };

  const chromeMock = {
    tabs: {
      async query() {
        return tab ? [tab] : [];
      }
    },
    runtime: {
      id: 'ext-test-id',
      getURL(p) {
        return `chrome-extension://ext-test-id/${p}`;
      },
      reload() {},
      async sendMessage(msg) {
        sentMessages.push(msg);
        if (onMessage) {
          const override = await onMessage(msg, currentState);
          if (override !== undefined) return override;
        }
        if (msg.type === 'GET_TAB_STATE') return structuredClone(currentState);
        if (msg.type === 'RESCAN_TAB') return { ok: true };
        if (msg.type === 'SAVE_SETTINGS') {
          currentState.settings = { ...currentState.settings, ...msg.settings };
          return { ok: true, settings: structuredClone(currentState.settings) };
        }
        return { ok: true };
      }
    },
    storage: {
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        }
      }
    }
  };

  const origDoc = globalThis.document;
  const origChrome = globalThis.chrome;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origNavigator = globalThis.navigator;
  let nextTimerId = 1;

  globalThis.document = doc;
  globalThis.chrome = chromeMock;
  globalThis.setTimeout = (fn, delay = 0) => {
    const entry = { id: nextTimerId++, fn, delay, cleared: false };
    timers.push(entry);
    return entry.id;
  };
  globalThis.clearTimeout = (id) => {
    for (const t of timers) {
      if (t.id === id) t.cleared = true;
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { async writeText() {} } }
  });

  caseCounter += 1;
  await import(`${POPUP_JS_URL}?case=${caseCounter}`);
  await flushMicrotasks();

  const cleanup = () => {
    globalThis.document = origDoc;
    globalThis.chrome = origChrome;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    if (origNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: origNavigator
      });
    }
  };

  return {
    doc,
    sentMessages,
    getPendingTimers: () => timers.filter((t) => !t.cleared),
    getState: () => currentState,
    setState(patch) {
      currentState = { ...currentState, ...patch };
    },
    async emitStorageChange(changes, areaName = 'session') {
      for (const fn of storageListeners) fn(changes, areaName);
      await flushMicrotasks();
    },
    async runNextTimer(delayFilter = null) {
      const idx = timers.findIndex((t) => !t.cleared && (delayFilter === null || t.delay === delayFilter));
      if (idx === -1) return false;
      const [entry] = timers.splice(idx, 1);
      entry.cleared = true;
      await entry.fn();
      await flushMicrotasks();
      return true;
    },
    flushTimers() {
      while (timers.length) {
        const entry = timers.shift();
        if (!entry.cleared) entry.fn();
      }
    },
    cleanup
  };
}

test('popup.html contains all smart settings controls with conservative defaults', () => {
  const requiredIds = [
    'opt-max-concurrent',
    'opt-max-height',
    'opt-codec-preference',
    'opt-encode-quality',
    'opt-output-format',
    'opt-audio-lang',
    'opt-subtitle-mode',
    'opt-subtitle-lang',
    'opt-subfolder',
    'opt-skip-intro-sec',
    'opt-skip-intro-mode',
    'opt-skip-intro-domains',
    'opt-save-as',
    'opt-auto-reload',
    'settings-hint',
    'jobs-section',
    'jobs-list',
    'videos-list',
    'status-message'
  ];
  for (const id of requiredIds) {
    assert.ok(popupHtml.includes(`id="${id}"`), `Missing #${id} in popup.html`);
  }
  assert.match(popupHtml, /<option value="2" selected>2<\/option>/);
  assert.match(popupHtml, /<option value="0" selected>Best<\/option>/);
  assert.match(popupHtml, /<option value="mp4" selected>MP4<\/option>/);
  assert.match(popupHtml, /<option value="off" selected>Off<\/option>/);
  assert.match(popupHtml, /Simultaneous downloads/);
  assert.doesNotMatch(popupHtml, /Max concurrent/);
  assert.match(popupHtml, /browser-saved files/i);
  assert.match(popupHtml, /id="opt-subfolder"[^>]*value="FreeVideoDownloader"/);
  assert.match(popupHtml, /id="opt-skip-intro-sec"[^>]*min="0"[^>]*max="3600"[^>]*step="1"[^>]*value="0"/);
  assert.match(popupHtml, /id="opt-skip-intro-mode"/);
  assert.match(popupHtml, /<option value="1440">1440p \(2K\)<\/option>/);
  assert.match(popupHtml, /<option value="480">480p<\/option>/);
  assert.match(popupHtml, /<option value="smart">Smart \(exact, fast\)<\/option>/);
  assert.match(popupHtml, /<option value="auto" selected>Auto \(best quality\)<\/option>/);
  assert.match(popupHtml, /<option value="compat">Compatibility \(H\.264\)<\/option>/);
  assert.match(popupHtml, /<option value="modern">Modern \(AV1 \/ HEVC \/ VP9\)<\/option>/);
  assert.match(popupHtml, /<option value="balanced" selected>Balanced \(faster\)<\/option>/);
  assert.match(popupHtml, /<option value="high">High quality \(slower\)<\/option>/);
  assert.match(popupHtml, /id="opt-skip-intro-domains"[^>]*placeholder="All sites if blank \(e\.g\. example\.com\)"/);
  assert.match(popupCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
});

test('settings load, save, validate safely, and never report false Saved', async () => {
  let saveResponder = null;
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: false },
      settings: {
        maxConcurrent: 2,
        maxHeight: 1080,
        outputFormat: 'mp4',
        audioLanguage: 'ja',
        subtitleMode: 'sidecar',
        subtitleLanguage: 'en',
        saveAs: false,
        subfolder: 'Anime',
        autoReload: true
      }
    },
    onMessage: async (msg) => {
      if (msg.type === 'SAVE_SETTINGS' && saveResponder) {
        return saveResponder(msg);
      }
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    assert.equal(doc.getElementById('opt-max-concurrent').value, '2');
    assert.equal(doc.getElementById('opt-max-height').value, '1080');
    assert.equal(doc.getElementById('opt-audio-lang').value, 'ja');
    assert.equal(doc.getElementById('opt-subtitle-mode').value, 'sidecar');
    assert.equal(doc.getElementById('opt-subtitle-lang').value, 'en');
    assert.equal(doc.getElementById('opt-subfolder').value, 'Anime');

    // Invalid subfolder rejected locally without calling SAVE_SETTINGS
    sentMessages.length = 0;
    doc.getElementById('opt-subfolder').value = '../escape';
    await doc.getElementById('opt-subfolder').dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    assert.match(doc.getElementById('status-message').textContent, /\.\./);
    assert.equal(doc.getElementById('settings-hint').hidden, false);

    // Invalid BCP47 language rejected locally
    doc.getElementById('opt-subfolder').value = 'My Clips\\Week 1';
    doc.getElementById('opt-audio-lang').value = 'english!';
    await doc.getElementById('opt-audio-lang').dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    assert.match(doc.getElementById('status-message').textContent, /BCP47/);

    // Valid save normalizes subfolder backslashes and sends all contract fields
    doc.getElementById('opt-audio-lang').value = 'en-US';
    doc.getElementById('opt-max-concurrent').value = '3';
    doc.getElementById('opt-output-format').value = 'mkv';
    await doc.getElementById('opt-output-format').dispatch('change');

    const saveMsg = sentMessages.find((m) => m.type === 'SAVE_SETTINGS');
    assert.ok(saveMsg);
    assert.deepEqual(saveMsg.settings, {
      maxConcurrent: 3,
      maxHeight: 1080,
      codecPreference: 'auto',
      encodeQuality: 'balanced',
      outputFormat: 'mkv',
      audioLanguage: 'en-US',
      subtitleMode: 'sidecar',
      subtitleLanguage: 'en',
      saveAs: false,
      subfolder: 'My Clips/Week 1',
      autoReload: true,
      skipIntroSec: 0,
      skipIntroMode: 'fast',
      skipIntroDomains: [],
      historyEnabled: false,
      filenameTemplate: '',
      organizeBy: 'none',
      minDuration: 0,
      minSizeMB: 0,
      hiddenDomains: [],
      hideAds: false
    });
    // Honest warning because companion is disconnected
    assert.match(doc.getElementById('settings-hint').textContent, /Companion/i);
    assert.match(doc.getElementById('status-message').textContent, /Companion/i);
    assert.equal(doc.getElementById('opt-subfolder').value, 'My Clips/Week 1');

    // Failed save must NOT claim saved and must revert controls
    saveResponder = async () => ({ ok: false, error: 'Storage read-only' });
    doc.getElementById('opt-max-concurrent').value = '4';
    await doc.getElementById('opt-max-concurrent').dispatch('change');
    assert.equal(doc.getElementById('status-message').textContent, 'Storage read-only');
    assert.doesNotMatch(doc.getElementById('status-message').textContent, /saved/i);
    assert.equal(doc.getElementById('opt-max-concurrent').value, '3');

    // Rejected promise must NOT claim saved and must revert controls
    saveResponder = async () => {
      throw new Error('Worker offline');
    };
    doc.getElementById('opt-max-height').value = '720';
    await doc.getElementById('opt-max-height').dispatch('change');
    assert.equal(doc.getElementById('status-message').textContent, 'Worker offline');
    assert.equal(doc.getElementById('opt-max-height').value, '1080');
  } finally {
    fx.cleanup();
  }
});

test('quick Download sends no overrides and handles queued vs started honestly (no Saved!)', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      items: [
        {
          id: 'dir-1',
          kind: 'direct',
          url: 'https://cdn.example.com/movie.mp4',
          title: 'Movie',
          formatLabel: 'MP4',
          ext: 'mp4',
          subtitleTracks: [{ id: 's1', lang: 'en', label: 'English', url: 'https://cdn.example.com/en.vtt' }]
        },
        {
          id: 'hls-1',
          kind: 'hls',
          url: 'https://cdn.example.com/master.m3u8',
          title: 'Stream HLS',
          formatLabel: 'HLS'
        },
        {
          id: 'dash-1',
          kind: 'dash',
          url: 'https://cdn.example.com/manifest.mpd',
          title: 'Stream DASH',
          formatLabel: 'DASH'
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'START_DIRECT_DOWNLOAD') {
        return { ok: true, jobId: 'j-dir', filename: 'Movie.mp4', queued: true };
      }
      if (msg.type === 'START_HLS_DOWNLOAD') {
        return { ok: true, jobId: 'j-hls', filename: 'Stream.mp4', queued: false };
      }
      if (msg.type === 'START_DASH_DOWNLOAD') {
        return { ok: false, error: 'Companion required' };
      }
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const videosList = doc.getElementById('videos-list');
    const cards = videosList.children;
    assert.equal(cards.length, 3);

    const directBtn = cards[0].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download');
    await directBtn.click();
    const directMsg = sentMessages.find((m) => m.type === 'START_DIRECT_DOWNLOAD');
    assert.equal('subtitleTrackId' in directMsg, false);
    assert.equal('subtitleMode' in directMsg, false);
    assert.equal('subtitleTracks' in directMsg, false);
    assert.equal(directBtn.textContent, 'Queued');
    assert.doesNotMatch(directBtn.textContent, /Saved/i);
    assert.equal(doc.getElementById('status-message').textContent, 'Queued Movie.mp4');

    const hlsBtn = cards[1].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download');
    await hlsBtn.click();
    const hlsMsg = sentMessages.find((m) => m.type === 'START_HLS_DOWNLOAD');
    assert.equal('variantUrl' in hlsMsg, false);
    assert.equal('audioTrackId' in hlsMsg, false);
    assert.equal('subtitleTrackId' in hlsMsg, false);
    assert.equal('subtitleMode' in hlsMsg, false);
    assert.equal(doc.getElementById('status-message').textContent, 'Downloading Stream.mp4');

    const dashBtn = cards[2].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download');
    await dashBtn.click();
    const dashMsg = sentMessages.find((m) => m.type === 'START_DASH_DOWNLOAD');
    assert.equal('videoTrackId' in dashMsg, false);
    assert.equal('audioTrackId' in dashMsg, false);
    assert.equal('subtitleTrackId' in dashMsg, false);
    assert.equal('subtitleMode' in dashMsg, false);
    assert.equal(doc.getElementById('status-message').textContent, 'Companion required');
  } finally {
    fx.cleanup();
  }
});

test('HLS qualities flow sends master URL, variantUrl, group-matched audio index and subtitles', async () => {
  const masterUrl = 'https://cdn.example.com/master.m3u8';
  const parsedMaster = {
    type: 'master',
    totalDuration: 120,
    variants: [
      {
        url: 'https://cdn.example.com/1080.m3u8',
        height: 1080,
        bandwidth: 4_000_000,
        qualityLabel: '1080p',
        audioGroupId: 'grp-a',
        subtitleGroupId: 'sub-a',
        hasSeparateAudio: true
      },
      {
        url: 'https://cdn.example.com/720.m3u8',
        height: 720,
        bandwidth: 2_000_000,
        qualityLabel: '720p',
        audioGroupId: 'grp-b',
        subtitleGroupId: 'sub-b',
        hasSeparateAudio: true
      }
    ],
    audioTracks: [
      { groupId: 'grp-a', name: 'English', language: 'en', uri: 'https://cdn.example.com/a-en.m3u8', isDefault: true },
      { groupId: 'grp-a', name: 'Spanish', language: 'es', uri: 'https://cdn.example.com/a-es.m3u8', isDefault: false },
      { groupId: 'grp-b', name: 'English', language: 'en', uri: 'https://cdn.example.com/b-en.m3u8', isDefault: true },
      { groupId: 'grp-b', name: 'French', language: 'fr', uri: 'https://cdn.example.com/b-fr.m3u8', isDefault: false }
    ],
    subtitleTracks: [
      { id: 'sa-en', lang: 'en', label: 'English', url: 'https://cdn.example.com/sa-en.vtt', groupId: 'sub-a' },
      { id: 'sb-fr', lang: 'fr', label: 'French', url: 'https://cdn.example.com/sb-fr.vtt', groupId: 'sub-b' }
    ]
  };

  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true },
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: '',
        autoReload: true
      },
      items: [{ id: 'hls-master', kind: 'hls', url: masterUrl, title: 'Feature Film', formatLabel: 'HLS' }]
    },
    onMessage: async (msg) => {
      if (msg.type === 'INSPECT_HLS') return { ok: true, parsed: parsedMaster };
      if (msg.type === 'START_HLS_DOWNLOAD') return { ok: true, jobId: 'j1', filename: 'Feature.mp4', queued: false };
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const card = doc.getElementById('videos-list').children[0];
    const qualitiesBtn = card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Qualities');
    await qualitiesBtn.click();
    await flushMicrotasks();

    const qualitySel = card.queryOne((el) => el.tagName === 'SELECT' && /Quality$/.test(el.getAttribute('aria-label') || ''));
    const audioSel = card.queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    const subModeSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle mode$/.test(el.getAttribute('aria-label') || ''));
    const subTrackSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle track$/.test(el.getAttribute('aria-label') || ''));

    // Only grp-a audio indices ('0', '1') and sub-a subtitle ('sa-en') appear for 1080p
    assert.deepEqual(
      audioSel.children.map((o) => o.value),
      ['', '0', '1']
    );
    assert.deepEqual(
      subTrackSel.children.map((o) => o.value),
      ['', 'sa-en']
    );
    // Global subtitleMode is 'off', so track dropdown starts disabled
    assert.equal(subTrackSel.disabled, true);

    // Select Spanish audio (index '1'), override subtitleMode to 'sidecar', select 'sa-en'
    audioSel.value = '1';
    await audioSel.dispatch('change');
    subModeSel.value = 'sidecar';
    await subModeSel.dispatch('change');
    assert.equal(subTrackSel.disabled, false);
    subTrackSel.value = 'sa-en';
    await subTrackSel.dispatch('change');

    const dlBtn = card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download 1080p');
    await dlBtn.click();

    const start1 = sentMessages.filter((m) => m.type === 'START_HLS_DOWNLOAD').at(-1);
    assert.deepEqual(start1, {
      type: 'START_HLS_DOWNLOAD',
      url: masterUrl,
      variantUrl: 'https://cdn.example.com/1080.m3u8',
      title: 'Feature Film',
      qualityLabel: '1080p',
      tabId: 7,
      audioTrackId: '1',
      subtitleMode: 'sidecar',
      subtitleTrackId: 'sa-en'
    });
    assert.equal('subtitleTracks' in start1, false);
    assert.equal('audioUrl' in start1, false);

    // Switch to 720p (grp-b / sub-b): previous selections reset to default
    qualitySel.value = 'https://cdn.example.com/720.m3u8';
    await qualitySel.dispatch('change');
    assert.deepEqual(
      audioSel.children.map((o) => o.value),
      ['', '2', '3']
    );
    assert.deepEqual(
      subTrackSel.children.map((o) => o.value),
      ['', 'sb-fr']
    );
    assert.equal(audioSel.value, '');
    assert.equal(subTrackSel.value, '');

    const dl720Btn = card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download 720p');
    await dl720Btn.click();
    const start2 = sentMessages.filter((m) => m.type === 'START_HLS_DOWNLOAD').at(-1);
    assert.equal(start2.url, masterUrl);
    assert.equal(start2.variantUrl, 'https://cdn.example.com/720.m3u8');
    assert.equal('audioTrackId' in start2, false);
    assert.equal('subtitleTrackId' in start2, false);
    assert.equal(start2.subtitleMode, 'sidecar');
  } finally {
    fx.cleanup();
  }
});

test('DASH qualities flow sends actual string IDs and omits default audioTrackId', async () => {
  const dashUrl = 'https://cdn.example.com/video.mpd';
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true },
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'sidecar',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: '',
        autoReload: true
      },
      items: [{ id: 'dash-1', kind: 'dash', url: dashUrl, title: 'Docu', formatLabel: 'DASH' }]
    },
    onMessage: async (msg) => {
      if (msg.type === 'INSPECT_DASH') {
        return {
          ok: true,
          parsed: {
            type: 'dash',
            totalDuration: 60,
            videoTracks: [
              { id: 'v_1080', height: 1080, bandwidth: 3_000_000, qualityLabel: '1080p' },
              { id: 'v_720', height: 720, bandwidth: 1_500_000, qualityLabel: '720p' }
            ],
            audioTracks: [
              { id: 'aud_en', lang: 'en', bandwidth: 128_000 },
              { id: 'aud_de', lang: 'de', bandwidth: 128_000 }
            ],
            subtitleTracks: [
              { id: 'sub_de', lang: 'de', label: 'German', url: 'https://cdn.example.com/de.vtt' }
            ]
          }
        };
      }
      if (msg.type === 'START_DASH_DOWNLOAD') return { ok: true, jobId: 'jd1', filename: 'Docu.mp4', queued: true };
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const card = doc.getElementById('videos-list').children[0];
    const qualitiesBtn = card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Qualities');
    await qualitiesBtn.click();
    await flushMicrotasks();

    const dlBtn = card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download 1080p');
    // Default audio & default subtitleMode -> both omitted
    await dlBtn.click();
    const first = sentMessages.filter((m) => m.type === 'START_DASH_DOWNLOAD').at(-1);
    assert.equal(first.videoTrackId, 'v_1080');
    assert.equal('audioTrackId' in first, false);
    assert.equal('subtitleMode' in first, false);
    assert.equal('subtitleTrackId' in first, false);
    assert.equal(doc.getElementById('status-message').textContent, 'Queued Docu.mp4');

    // Explicit audio & subtitle track (leaving mode at Use default -> sidecar)
    const audioSel = card.queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    const subTrackSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle track$/.test(el.getAttribute('aria-label') || ''));
    audioSel.value = 'aud_de';
    await audioSel.dispatch('change');
    subTrackSel.value = 'sub_de';
    await subTrackSel.dispatch('change');
    await dlBtn.click();

    const second = sentMessages.filter((m) => m.type === 'START_DASH_DOWNLOAD').at(-1);
    assert.equal(second.audioTrackId, 'aud_de');
    assert.equal(second.subtitleTrackId, 'sub_de');
    assert.equal('subtitleMode' in second, false);
    assert.equal('subtitleTracks' in second, false);
  } finally {
    fx.cleanup();
  }
});

test('direct video subtitle options shown only when subtitles available and omit raw tracks', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      items: [
        {
          id: 'dir-no-sub',
          kind: 'direct',
          url: 'https://cdn.example.com/plain.mp4',
          title: 'Plain',
          formatLabel: 'MP4',
          ext: 'mp4'
        },
        {
          id: 'dir-with-sub',
          kind: 'direct',
          url: 'https://cdn.example.com/subbed.mp4',
          title: 'Subbed',
          formatLabel: 'MP4',
          ext: 'mp4',
          subtitleTracks: [
            { id: 'cc-es', lang: 'es', label: 'Spanish', url: 'https://cdn.example.com/es.vtt' }
          ]
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'START_DIRECT_DOWNLOAD') return { ok: true, jobId: 'jds', filename: 'Subbed.mp4', queued: false };
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const cards = doc.getElementById('videos-list').children;
    assert.equal(cards[0].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Subtitles'), null);

    const subBtn = cards[1].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Subtitles');
    assert.ok(subBtn);
    await subBtn.click();

    const modeSel = cards[1].queryOne((el) => el.tagName === 'SELECT' && /Subtitle mode$/.test(el.getAttribute('aria-label') || ''));
    const trackSel = cards[1].queryOne((el) => el.tagName === 'SELECT' && /Subtitle track$/.test(el.getAttribute('aria-label') || ''));
    modeSel.value = 'sidecar';
    await modeSel.dispatch('change');
    trackSel.value = 'cc-es';
    await trackSel.dispatch('change');

    const dlWithOpts = cards[1].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download with options');
    await dlWithOpts.click();

    const msg = sentMessages.filter((m) => m.type === 'START_DIRECT_DOWNLOAD').at(-1);
    assert.deepEqual(msg, {
      type: 'START_DIRECT_DOWNLOAD',
      url: 'https://cdn.example.com/subbed.mp4',
      title: 'Subbed',
      ext: 'mp4',
      tabId: 7,
      subtitleMode: 'sidecar',
      subtitleTrackId: 'cc-es'
    });
    assert.equal('subtitleTracks' in msg, false);
  } finally {
    fx.cleanup();
  }
});

test('queue jobs honor status, kind, warning, booleans, and honest error feedback', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      jobs: [
        {
          id: 'job-dl',
          kind: 'hls',
          filename: 'Downloads/video-a.mp4',
          status: 'downloading',
          completedSegments: 5,
          totalSegments: 10,
          progress: 50,
          bytesDownloaded: 5_242_880,
          canPause: true,
          canResume: false,
          canCancel: true
        },
        {
          id: 'job-paused',
          kind: 'direct',
          filename: 'Downloads/video-b.mp4',
          status: 'paused',
          progress: 30,
          canPause: false,
          canResume: true,
          canCancel: true
        },
        {
          id: 'job-queued',
          kind: 'dash',
          filename: 'Downloads/video-c.mp4',
          status: 'queued',
          canPause: false,
          canResume: false,
          canCancel: true
        },
        {
          id: 'job-interrupted',
          kind: 'direct',
          filename: 'Downloads/video-d.mp4',
          status: 'interrupted',
          progress: 45,
          canPause: false,
          canResume: true,
          canCancel: false
        },
        {
          id: 'job-done-warn',
          kind: 'hls',
          filename: 'Downloads/video-e.mkv',
          status: 'completed',
          warning: 'Subtitle track failed to download.',
          canPause: false,
          canResume: false,
          canCancel: false
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'PAUSE_DOWNLOAD') return { ok: false, error: 'Pause not supported for job' };
      if (msg.type === 'RESUME_DOWNLOAD') return { ok: true };
      if (msg.type === 'CANCEL_HLS_DOWNLOAD') return { ok: false, error: 'Already saving' };
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const jobCards = doc.getElementById('jobs-list').children;
    assert.equal(jobCards.length, 5);

    const dlPause = jobCards[0].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Pause');
    const dlResume = jobCards[0].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Resume');
    const dlCancel = jobCards[0].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel');
    assert.equal(dlPause.hidden, false);
    assert.equal(dlResume.hidden, true);
    assert.equal(dlCancel.hidden, false);

    // Failed Pause shows real error, never claims paused
    await dlPause.click();
    await flushMicrotasks();
    assert.deepEqual(
      sentMessages.find((m) => m.type === 'PAUSE_DOWNLOAD'),
      { type: 'PAUSE_DOWNLOAD', jobId: 'job-dl' }
    );
    assert.equal(doc.getElementById('status-message').textContent, 'Pause not supported for job');

    // Interrupted job respects canCancel: false and canResume: true
    const intResume = jobCards[3].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Resume');
    const intCancel = jobCards[3].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel');
    assert.equal(intResume.hidden, false);
    assert.equal(intCancel.hidden, true);
    await intResume.click();
    await flushMicrotasks();
    assert.deepEqual(
      sentMessages.find((m) => m.type === 'RESUME_DOWNLOAD'),
      { type: 'RESUME_DOWNLOAD', jobId: 'job-interrupted' }
    );
    assert.equal(doc.getElementById('status-message').textContent, 'Download resumed.');

    // Failed Cancel shows real error
    const queuedCancel = jobCards[2].queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Cancel');
    await queuedCancel.click();
    await flushMicrotasks();
    assert.deepEqual(
      sentMessages.find((m) => m.type === 'CANCEL_HLS_DOWNLOAD'),
      { type: 'CANCEL_HLS_DOWNLOAD', jobId: 'job-queued' }
    );
    assert.equal(doc.getElementById('status-message').textContent, 'Already saving');

    // Completed job warning text visible
    const warnEl = jobCards[4].queryOne((el) => el.classList.contains('job-warning'));
    assert.equal(warnEl.hidden, false);
    assert.equal(warnEl.textContent, 'Subtitle track failed to download.');

    const kindBadge = jobCards[4].queryOne((el) => el.classList.contains('job-kind-badge'));
    assert.equal(kindBadge.hidden, false);
    assert.equal(kindBadge.textContent, 'HLS');
  } finally {
    fx.cleanup();
  }
});

test('controls stay stable across downloadJobs progress updates and tabMedia refreshes', async () => {
  let resolvePause = null;
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true },
      items: [{ id: 'hls-stable', kind: 'hls', url: 'https://cdn.example.com/m.m3u8', title: 'Stable Stream', formatLabel: 'HLS' }],
      jobs: [
        {
          id: 'j-live',
          kind: 'hls',
          filename: 'Stable.mp4',
          status: 'downloading',
          completedSegments: 1,
          totalSegments: 10,
          progress: 10,
          canPause: true,
          canResume: false,
          canCancel: true
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'INSPECT_HLS') {
        return {
          ok: true,
          parsed: {
            type: 'master',
            variants: [{ url: 'https://cdn.example.com/v1.m3u8', height: 1080, qualityLabel: '1080p', audioGroupId: 'a1' }],
            audioTracks: [
              { groupId: 'a1', name: 'English', language: 'en', uri: 'https://cdn.example.com/a1.m3u8', isDefault: true },
              { groupId: 'a1', name: 'Japanese', language: 'ja', uri: 'https://cdn.example.com/a2.m3u8', isDefault: false }
            ],
            subtitleTracks: [
              { id: 's-en', lang: 'en', label: 'English', url: 'https://cdn.example.com/en.vtt' }
            ]
          }
        };
      }
      if (msg.type === 'PAUSE_DOWNLOAD') {
        return new Promise((resolve) => {
          resolvePause = () => resolve({ ok: true });
        });
      }
      return undefined;
    }
  });

  try {
    const { doc } = fx;
    // Open Qualities panel and select Japanese audio + embed subtitles
    const videoCard = doc.getElementById('videos-list').children[0];
    await videoCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Qualities').click();
    await flushMicrotasks();

    const audioSel = videoCard.queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    const subModeSel = videoCard.queryOne((el) => el.tagName === 'SELECT' && /Subtitle mode$/.test(el.getAttribute('aria-label') || ''));
    audioSel.value = '1';
    await audioSel.dispatch('change');
    subModeSel.value = 'embed';
    await subModeSel.dispatch('change');

    // Focus subfolder input and type uncommitted draft
    const subfolderInput = doc.getElementById('opt-subfolder');
    subfolderInput.focus();
    subfolderInput.value = 'Draft/Folder';

    // Grab exact DOM reference to job Pause button
    const pauseBtnBefore = doc.getElementById('jobs-list').children[0]
      .queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Pause');

    // Start in-flight Pause
    const pausePromise = pauseBtnBefore.click();
    assert.equal(pauseBtnBefore.disabled, true);

    // Emit progress tick while Pause is in-flight
    fx.setState({
      jobs: [
        {
          id: 'j-live',
          kind: 'hls',
          filename: 'Stable.mp4',
          status: 'downloading',
          completedSegments: 4,
          totalSegments: 10,
          progress: 40,
          canPause: true,
          canResume: false,
          canCancel: true
        }
      ]
    });
    await fx.emitStorageChange({ downloadJobs: { newValue: {} } }, 'session');

    // Exact same button instance, still disabled while in-flight
    const pauseBtnAfter = doc.getElementById('jobs-list').children[0]
      .queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Pause');
    assert.equal(pauseBtnAfter, pauseBtnBefore);
    assert.equal(pauseBtnAfter.disabled, true);

    // Draft in focused subfolder input untouched
    assert.equal(subfolderInput.value, 'Draft/Folder');

    // Exact same Qualities select DOM nodes and selections untouched
    const audioSelAfter = doc.getElementById('videos-list').children[0]
      .queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    assert.equal(audioSelAfter, audioSel);
    assert.equal(audioSelAfter.value, '1');

    // Resolve Pause
    resolvePause();
    await pausePromise;
    await flushMicrotasks();
    assert.equal(pauseBtnAfter.disabled, false);

    // Even when tabMedia changes (e.g. size/isPlaying updates), exact DOM nodes & selections stay intact
    fx.setState({
      items: [{
        id: 'hls-stable',
        kind: 'hls',
        url: 'https://cdn.example.com/m.m3u8',
        title: 'Stable Stream',
        formatLabel: 'HLS',
        isPlaying: true,
        estimatedSizeBytes: 12_345_678
      }]
    });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');
    const reopenedAudio = doc.getElementById('videos-list').children[0]
      .queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    const reopenedMode = doc.getElementById('videos-list').children[0]
      .queryOne((el) => el.tagName === 'SELECT' && /Subtitle mode$/.test(el.getAttribute('aria-label') || ''));
    assert.equal(reopenedAudio, audioSel);
    assert.equal(reopenedMode, subModeSel);
    assert.equal(reopenedAudio.value, '1');
    assert.equal(reopenedMode.value, 'embed');
    // Still focused subfolder draft preserved
    assert.equal(subfolderInput.value, 'Draft/Folder');
  } finally {
    fx.cleanup();
  }
});

test('HLS variant with missing or unmatched audioGroupId never offers unrelated group audio', async () => {
  const masterUrl = 'https://cdn.example.com/groups.m3u8';
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true },
      items: [{ id: 'hls-grp', kind: 'hls', url: masterUrl, title: 'Groups', formatLabel: 'HLS' }]
    },
    onMessage: async (msg) => {
      if (msg.type === 'INSPECT_HLS') {
        return {
          ok: true,
          parsed: {
            type: 'master',
            variants: [
              { url: 'https://cdn.example.com/v-a.m3u8', height: 1080, qualityLabel: '1080p', audioGroupId: 'grp-a', hasSeparateAudio: true },
              { url: 'https://cdn.example.com/v-missing.m3u8', height: 720, qualityLabel: '720p', audioGroupId: 'grp-missing', hasSeparateAudio: false },
              { url: 'https://cdn.example.com/v-empty.m3u8', height: 480, qualityLabel: '480p', audioGroupId: '', hasSeparateAudio: false }
            ],
            audioTracks: [
              { groupId: 'grp-a', name: 'English', language: 'en', uri: 'https://cdn.example.com/a-en.m3u8', isDefault: true },
              { groupId: 'grp-b', name: 'French', language: 'fr', uri: 'https://cdn.example.com/b-fr.m3u8', isDefault: false }
            ],
            subtitleTracks: []
          }
        };
      }
      if (msg.type === 'START_HLS_DOWNLOAD') return { ok: true, jobId: 'jg', filename: 'Groups.mp4', queued: false };
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const card = doc.getElementById('videos-list').children[0];
    await card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Qualities').click();
    await flushMicrotasks();

    const qualitySel = card.queryOne((el) => el.tagName === 'SELECT' && /Quality$/.test(el.getAttribute('aria-label') || ''));
    const audioSel = card.queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));

    // grp-a only includes index '0', never grp-b index '1'
    assert.deepEqual(audioSel.children.map((o) => o.value), ['', '0']);
    audioSel.value = '0';
    await audioSel.dispatch('change');

    // Switch to grp-missing -> no audio choices, audioTrackId omitted on submit
    qualitySel.value = 'https://cdn.example.com/v-missing.m3u8';
    await qualitySel.dispatch('change');
    assert.deepEqual(audioSel.children.map((o) => o.value), ['']);
    assert.equal(audioSel.parentNode.hidden, true);
    await card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download 720p').click();
    const msgMissing = sentMessages.filter((m) => m.type === 'START_HLS_DOWNLOAD').at(-1);
    assert.equal('audioTrackId' in msgMissing, false);

    // Switch to empty audioGroupId while other variants use groups -> no unrelated audio offered
    qualitySel.value = 'https://cdn.example.com/v-empty.m3u8';
    await qualitySel.dispatch('change');
    assert.deepEqual(audioSel.children.map((o) => o.value), ['']);
    assert.equal(audioSel.parentNode.hidden, true);
    await card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download 480p').click();
    const msgEmpty = sentMessages.filter((m) => m.type === 'START_HLS_DOWNLOAD').at(-1);
    assert.equal('audioTrackId' in msgEmpty, false);
  } finally {
    fx.cleanup();
  }
});

test('polls GET_TAB_STATE every 1s only while visible direct job is downloading, without overlap', async () => {
  let resolvePoll = null;
  let pollCount = 0;

  const fx = await loadPopupFixture({
    initialState: {
      jobs: [
        {
          id: 'dir-job',
          kind: 'direct',
          filename: 'Downloads/big.mp4',
          status: 'downloading',
          progress: 25,
          bytesDownloaded: 2_000_000,
          canPause: true,
          canResume: false,
          canCancel: true
        }
      ]
    },
    onMessage: async (msg, state) => {
      if (msg.type === 'GET_TAB_STATE') {
        pollCount += 1;
        if (pollCount === 2) {
          return new Promise((resolve) => {
            resolvePoll = () => resolve(structuredClone(state));
          });
        }
      }
      return undefined;
    }
  });

  try {
    // Exactly one 1000ms poll timer scheduled after initial load
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 1);

    // First poll runs while direct job stays downloading -> in-flight, no overlapping timer
    fx.setState({
      jobs: [
        {
          id: 'dir-job',
          kind: 'direct',
          filename: 'Downloads/big.mp4',
          status: 'downloading',
          progress: 60,
          bytesDownloaded: 5_000_000,
          canPause: true,
          canResume: false,
          canCancel: true
        }
      ]
    });
    const ran1 = fx.runNextTimer(1000);
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 0);
    resolvePoll();
    await ran1;
    await flushMicrotasks();

    // Progress updated in place and next single 1000ms timer scheduled
    const metaText = fx.doc.getElementById('jobs-list').children[0]
      .queryOne((el) => el.classList.contains('job-meta')).textContent;
    assert.match(metaText, /60%/);
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 1);

    // Hiding popup stops polling
    fx.doc.visibilityState = 'hidden';
    await fx.doc.dispatch('visibilitychange');
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 0);

    // Showing popup resumes polling for active direct download
    fx.doc.visibilityState = 'visible';
    await fx.doc.dispatch('visibilitychange');
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 1);

    // Transitioning direct job to completed stops polling
    fx.setState({
      jobs: [
        {
          id: 'dir-job',
          kind: 'direct',
          filename: 'Downloads/big.mp4',
          status: 'completed',
          bytesDownloaded: 8_000_000,
          canPause: false,
          canResume: false,
          canCancel: false
        }
      ]
    });
    await fx.runNextTimer(1000);
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 0);
  } finally {
    fx.cleanup();
  }
});

test('does not poll GET_TAB_STATE for non-direct downloading jobs', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      jobs: [
        {
          id: 'hls-job',
          kind: 'hls',
          filename: 'stream.mp4',
          status: 'downloading',
          completedSegments: 1,
          totalSegments: 5,
          progress: 20,
          canPause: true,
          canResume: false,
          canCancel: true
        }
      ]
    }
  });
  try {
    assert.equal(fx.getPendingTimers().filter((t) => t.delay === 1000).length, 0);
  } finally {
    fx.cleanup();
  }
});

test('direct subtitles omit manual embed and label global embed as separate-file fallback', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: false },
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'embed',
        subtitleLanguage: '',
        saveAs: false,
        autoReload: true
      },
      items: [
        {
          id: 'dir-emb-fb',
          kind: 'direct',
          url: 'https://cdn.example.com/clip.mp4',
          title: 'Clip',
          formatLabel: 'MP4',
          ext: 'mp4',
          subtitleTracks: [
            { id: 'cc-en', lang: 'en', label: 'English', url: 'https://cdn.example.com/en.vtt' }
          ]
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'START_DIRECT_DOWNLOAD') return { ok: true, jobId: 'j1', filename: 'Clip.mp4', queued: false };
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    // Omitted subfolder defaults to 'FreeVideoDownloader'
    assert.equal(doc.getElementById('opt-subfolder').value, 'FreeVideoDownloader');

    const card = doc.getElementById('videos-list').children[0];
    await card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Subtitles').click();

    const modeSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle mode$/.test(el.getAttribute('aria-label') || ''));
    const trackSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle track$/.test(el.getAttribute('aria-label') || ''));

    // No manual embed option offered for direct videos
    assert.deepEqual(modeSel.children.map((o) => o.value), ['', 'off', 'sidecar']);
    assert.match(modeSel.children[0].textContent, /Separate file fallback/i);
    // Track dropdown stays enabled because fallback is sidecar, not off
    assert.equal(trackSel.disabled, false);

    trackSel.value = 'cc-en';
    await trackSel.dispatch('change');
    await card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download with options').click();

    const msg = sentMessages.filter((m) => m.type === 'START_DIRECT_DOWNLOAD').at(-1);
    assert.equal(msg.subtitleTrackId, 'cc-en');
    assert.equal('subtitleMode' in msg, false);
  } finally {
    fx.cleanup();
  }
});

test('changing settings refreshes open subtitle defaults and mux format notes without losing manual choices', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true },
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: 'FreeVideoDownloader',
        autoReload: true
      },
      items: [
        {
          id: 'hls-sync',
          kind: 'hls',
          url: 'https://cdn.example.com/sync.m3u8',
          title: 'Sync Stream',
          formatLabel: 'HLS'
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'INSPECT_HLS') {
        return {
          ok: true,
          parsed: {
            type: 'master',
            variants: [
              { url: 'https://cdn.example.com/v1.m3u8', height: 1080, qualityLabel: '1080p', audioGroupId: 'a1', hasSeparateAudio: true }
            ],
            audioTracks: [
              { groupId: 'a1', name: 'English', language: 'en', uri: 'https://cdn.example.com/a1.m3u8', isDefault: true },
              { groupId: 'a1', name: 'Spanish', language: 'es', uri: 'https://cdn.example.com/a2.m3u8', isDefault: false }
            ],
            subtitleTracks: [
              { id: 's-en', lang: 'en', label: 'English', url: 'https://cdn.example.com/en.vtt' }
            ]
          }
        };
      }
      return undefined;
    }
  });

  try {
    const { doc } = fx;
    const card = doc.getElementById('videos-list').children[0];
    await card.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Qualities').click();
    await flushMicrotasks();

    const audioSel = card.queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    const modeSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle mode$/.test(el.getAttribute('aria-label') || ''));
    const trackSel = card.queryOne((el) => el.tagName === 'SELECT' && /Subtitle track$/.test(el.getAttribute('aria-label') || ''));
    const muxNote = card.queryOne((el) => el.tagName === 'P' && el.classList.contains('is-info'));

    // Initially global subtitleMode is 'off', format is MP4
    assert.match(modeSel.children[0].textContent, /Off/);
    assert.equal(trackSel.disabled, true);
    assert.match(muxNote.textContent, /MP4/);

    // User makes a manual audio choice while leaving subtitle mode at Use default
    audioSel.value = '1';
    await audioSel.dispatch('change');

    // Change global outputFormat to mkv and subtitleMode to sidecar
    doc.getElementById('opt-output-format').value = 'mkv';
    doc.getElementById('opt-subtitle-mode').value = 'sidecar';
    await doc.getElementById('opt-subtitle-mode').dispatch('change');

    // Same select nodes preserved, manual audio choice preserved, default subtitle label & mux note refreshed
    assert.match(modeSel.children[0].textContent, /Separate file/);
    assert.equal(trackSel.disabled, false);
    assert.equal(audioSel.value, '1');
    assert.match(muxNote.textContent, /MKV/);

    // Explicit blank subfolder stays blank when saved
    doc.getElementById('opt-subfolder').value = '';
    await doc.getElementById('opt-subfolder').dispatch('change');
    assert.equal(doc.getElementById('opt-subfolder').value, '');
  } finally {
    fx.cleanup();
  }
});

test('popup.html includes library settings, history, filter, batch, and duplicate confirmation controls', () => {
  const newIds = [
    'duplicate-confirm',
    'duplicate-confirm-text',
    'duplicate-confirm-yes',
    'duplicate-confirm-no',
    'filter-bar',
    'filter-summary',
    'toggle-hidden-btn',
    'batch-bar',
    'select-all-btn',
    'clear-selection-btn',
    'batch-download-btn',
    'opt-filename-template',
    'opt-organize-by',
    'opt-min-duration',
    'opt-min-size-mb',
    'opt-hidden-domains',
    'opt-hide-ads',
    'opt-history-enabled',
    'history-disclosure',
    'history-count',
    'history-note',
    'clear-history-btn',
    'history-list',
    'history-empty'
  ];
  for (const id of newIds) {
    assert.ok(popupHtml.includes(`id="${id}"`), `Missing #${id} in popup.html`);
  }
  assert.match(popupHtml, /<option value="none" selected>None<\/option>/);
  assert.match(popupHtml, /\{title\}/);
  assert.match(popupHtml, /\{quality\}/);
  assert.match(popupHtml, /\{language\}/);
  assert.match(popupHtml, /\{date\}/);
  assert.match(popupHtml, /\{site\}/);
  assert.match(popupHtml, /\{type\}/);
  assert.match(popupHtml, /turning off clears it/i);
});

test('library settings validate, persist all 16 fields, and confirm before turning off nonempty history', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: 'FreeVideoDownloader',
        autoReload: true,
        historyEnabled: true,
        filenameTemplate: '',
        organizeBy: 'none',
        minDuration: 0,
        minSizeMB: 0,
        hiddenDomains: [],
        hideAds: false
      },
      history: [
        { id: 'h1|mp4|en', filename: 'FreeVideoDownloader/Clip.mp4', completedAt: 1700000000000, bytes: 2_000_000, kind: 'direct' }
      ]
    }
  });

  try {
    const { doc, sentMessages } = fx;

    // Invalid filename template rejected locally
    doc.getElementById('opt-filename-template').value = 'bad/slash';
    await doc.getElementById('opt-filename-template').dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    assert.match(doc.getElementById('status-message').textContent, /slashes/i);

    // Invalid minDuration rejected locally
    doc.getElementById('opt-filename-template').value = '{title} - {quality}';
    doc.getElementById('opt-min-duration').value = '-10';
    await doc.getElementById('opt-min-duration').dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);

    // Invalid hidden domain rejected locally
    doc.getElementById('opt-min-duration').value = '30';
    doc.getElementById('opt-hidden-domains').value = '*.ads.example';
    await doc.getElementById('opt-hidden-domains').dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);

    // Valid save sends all 16 contract fields
    doc.getElementById('opt-hidden-domains').value = 'www.Ads.Example.com, promo.site';
    doc.getElementById('opt-min-size-mb').value = '2.5';
    doc.getElementById('opt-organize-by').value = 'site';
    doc.getElementById('opt-hide-ads').checked = true;
    await doc.getElementById('opt-hide-ads').dispatch('change');

    const save1 = sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').at(-1);
    assert.equal(save1.settings.filenameTemplate, '{title} - {quality}');
    assert.equal(save1.settings.organizeBy, 'site');
    assert.equal(save1.settings.minDuration, 30);
    assert.equal(save1.settings.minSizeMB, 2.5);
    assert.deepEqual(save1.settings.hiddenDomains, ['ads.example.com', 'promo.site']);
    assert.equal(save1.settings.hideAds, true);
    assert.equal(save1.settings.historyEnabled, true);

    // Disabling history with existing entries requires real confirmation; Cancel reverts checkbox
    sentMessages.length = 0;
    doc.getElementById('opt-history-enabled').checked = false;
    const cancelTurnOff = doc.getElementById('opt-history-enabled').dispatch('change');
    await flushMicrotasks();
    assert.equal(doc.getElementById('duplicate-confirm').hidden, false);
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    await doc.getElementById('duplicate-confirm-no').click();
    await cancelTurnOff;
    assert.equal(doc.getElementById('opt-history-enabled').checked, true);
    assert.equal(doc.getElementById('history-list').children.length, 1);

    // Confirming disables history, sends SAVE_SETTINGS, and clears local history UI
    doc.getElementById('opt-history-enabled').checked = false;
    const confirmTurnOff = doc.getElementById('opt-history-enabled').dispatch('change');
    await flushMicrotasks();
    await doc.getElementById('duplicate-confirm-yes').click();
    await confirmTurnOff;
    const save2 = sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').at(-1);
    assert.equal(save2.settings.historyEnabled, false);
    assert.equal(doc.getElementById('history-list').children.length, 0);
  } finally {
    fx.cleanup();
  }
});

test('reversible filters never suppress unknown size/duration and support Show hidden toggle', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: '',
        autoReload: true,
        historyEnabled: false,
        filenameTemplate: '',
        organizeBy: 'none',
        minDuration: 60,
        minSizeMB: 5,
        hiddenDomains: ['blocked.example'],
        hideAds: true
      },
      items: [
        { id: 'keep', kind: 'direct', url: 'https://good.example/movie.mp4', title: 'Keep Movie', formatLabel: 'MP4', duration: 120, sizeBytes: 10 * 1024 * 1024 },
        { id: 'unknown', kind: 'hls', url: 'https://good.example/stream.m3u8', title: 'Unknown Stream', formatLabel: 'HLS' },
        { id: 'short', kind: 'direct', url: 'https://good.example/short.mp4', title: 'Short Clip', formatLabel: 'MP4', duration: 10, sizeBytes: 20 * 1024 * 1024 },
        { id: 'ad', kind: 'direct', url: 'https://cdn.doubleclick.net/spot.mp4', title: 'Ad Spot', formatLabel: 'MP4', duration: 120, sizeBytes: 20 * 1024 * 1024 },
        { id: 'dom', kind: 'direct', url: 'https://sub.blocked.example/v.mp4', title: 'Blocked Site', formatLabel: 'MP4', duration: 120, sizeBytes: 20 * 1024 * 1024 }
      ]
    }
  });

  try {
    const { doc } = fx;
    const videosList = doc.getElementById('videos-list');
    assert.equal(videosList.children.length, 2);
    assert.equal(doc.getElementById('filter-bar').hidden, false);
    assert.match(doc.getElementById('filter-summary').textContent, /3 hidden/);
    assert.equal(doc.getElementById('video-count').textContent, '2 shown · 3 hidden');

    // Toggle Show hidden reveals all 5 cards with Filtered badges
    await doc.getElementById('toggle-hidden-btn').click();
    assert.equal(videosList.children.length, 5);
    assert.equal(doc.getElementById('toggle-hidden-btn').textContent, 'Hide filtered');
    assert.ok(videosList.children.some((card) => card.classList.contains('is-filtered')));

    // Toggle back hides them again
    await doc.getElementById('toggle-hidden-btn').click();
    assert.equal(videosList.children.length, 2);
    assert.equal(doc.getElementById('toggle-hidden-btn').textContent, 'Show hidden');
  } finally {
    fx.cleanup();
  }
});

test('batch selection skips MSE/DRM, dedupes distinct items, and confirms duplicates atomically', async () => {
  let batchCalls = 0;
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true },
      items: [
        { id: 'd1', kind: 'direct', url: 'https://cdn.example.com/a.mp4', title: 'Video A', formatLabel: 'MP4', ext: 'mp4' },
        { id: 'd2', kind: 'direct', url: 'https://cdn.example.com/a.mp4', title: 'Video A Dup', formatLabel: 'MP4', ext: 'mp4' },
        { id: 'h1', kind: 'hls', url: 'https://cdn.example.com/b.m3u8', title: 'Stream B', formatLabel: 'HLS' },
        { id: 'mse1', kind: 'mse', streamId: 's1', frameId: 0, title: 'MSE Video', formatLabel: 'MSE' },
        { id: 'drm1', kind: 'hls', url: 'https://cdn.example.com/drm.m3u8', title: 'DRM Video', formatLabel: 'HLS', drmProtected: true }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'START_BATCH') {
        batchCalls += 1;
        if (!msg.allowDuplicate) {
          return { ok: false, duplicate: true, error: 'Stream B was already downloaded.' };
        }
        return { ok: true, count: msg.items.length, queued: 1 };
      }
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const cards = doc.getElementById('videos-list').children;
    assert.equal(cards.length, 5);
    assert.equal(doc.getElementById('batch-bar').hidden, false);

    // MSE and DRM cards must NOT render batch checkboxes
    const mseCard = cards.find((c) => c.dataset.itemKey === 'mse1');
    const drmCard = cards.find((c) => c.dataset.itemKey === 'drm1');
    assert.equal(mseCard.queryOne((el) => el.classList.contains('media-select-checkbox')), null);
    assert.equal(drmCard.queryOne((el) => el.classList.contains('media-select-checkbox')), null);

    // Select all selects only 2 distinct eligible items (d1/d2 share dedupe key, h1 distinct)
    await doc.getElementById('select-all-btn').click();
    assert.equal(doc.getElementById('batch-download-btn').textContent, 'Download selected (2)');
    assert.equal(doc.getElementById('batch-download-btn').disabled, false);

    // Clear resets selection
    await doc.getElementById('clear-selection-btn').click();
    assert.equal(doc.getElementById('batch-download-btn').disabled, true);

    // Select all and submit -> duplicate triggers confirmation for entire batch (no partial resend)
    await doc.getElementById('select-all-btn').click();
    const clickCancel = doc.getElementById('batch-download-btn').click();
    await flushMicrotasks();
    assert.equal(doc.getElementById('duplicate-confirm').hidden, false);
    assert.equal(batchCalls, 1);

    // Cancelling leaves selection intact and does NOT resend allowDuplicate
    await doc.getElementById('duplicate-confirm-no').click();
    await clickCancel;
    assert.equal(batchCalls, 1);
    assert.equal(doc.getElementById('batch-download-btn').textContent, 'Download selected (2)');

    // Confirming resends entire batch with allowDuplicate: true and tabId at batch root
    const clickConfirm = doc.getElementById('batch-download-btn').click();
    await flushMicrotasks();
    await doc.getElementById('duplicate-confirm-yes').click();
    await clickConfirm;

    const confirmedMsg = sentMessages.filter((m) => m.type === 'START_BATCH').at(-1);
    assert.equal(confirmedMsg.tabId, 7);
    assert.equal(confirmedMsg.allowDuplicate, true);
    assert.equal(confirmedMsg.items.length, 2);
    assert.deepEqual(
      confirmedMsg.items.map((i) => ({ type: i.type, kind: i.url.endsWith('.m3u8') ? 'hls' : 'direct', url: i.url })),
      [
        { type: 'START_DIRECT_DOWNLOAD', kind: 'direct', url: 'https://cdn.example.com/a.mp4' },
        { type: 'START_HLS_DOWNLOAD', kind: 'hls', url: 'https://cdn.example.com/b.m3u8' }
      ]
    );
    assert.equal(doc.getElementById('status-message').textContent, 'Started 1, queued 1 downloads.');
    assert.equal(doc.getElementById('batch-download-btn').disabled, true);
  } finally {
    fx.cleanup();
  }
});

test('single download duplicate waits for real confirmation before resending allowDuplicate', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      items: [
        { id: 'd-dup', kind: 'direct', url: 'https://cdn.example.com/dup.mp4', title: 'Dup Video', formatLabel: 'MP4', ext: 'mp4' }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'START_DIRECT_DOWNLOAD') {
        if (!msg.allowDuplicate) {
          return { ok: false, duplicate: true, error: 'Already downloaded Dup Video.' };
        }
        return { ok: true, jobId: 'j-dup', filename: 'Dup Video.mp4', queued: false };
      }
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const dlBtn = doc.getElementById('videos-list').children[0]
      .queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download');

    const pCancel = dlBtn.click();
    await flushMicrotasks();
    assert.equal(doc.getElementById('duplicate-confirm').hidden, false);
    await doc.getElementById('duplicate-confirm-no').click();
    await pCancel;
    assert.equal(sentMessages.filter((m) => m.type === 'START_DIRECT_DOWNLOAD').length, 1);
    assert.equal(doc.getElementById('status-message').textContent, 'Already downloaded Dup Video.');

    const pConfirm = dlBtn.click();
    await flushMicrotasks();
    await doc.getElementById('duplicate-confirm-yes').click();
    await pConfirm;
    const calls = sentMessages.filter((m) => m.type === 'START_DIRECT_DOWNLOAD');
    assert.equal(calls.length, 3);
    assert.equal(calls[0].allowDuplicate, undefined);
    assert.equal(calls[1].allowDuplicate, undefined);
    assert.equal(calls[2].allowDuplicate, true);
    assert.equal(doc.getElementById('status-message').textContent, 'Downloading Dup Video.mp4');
  } finally {
    fx.cleanup();
  }
});

test('job progress renders numeric speedBps and etaSeconds and omits null values', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      jobs: [
        {
          id: 'j-speed',
          kind: 'hls',
          filename: 'fast.mp4',
          status: 'downloading',
          completedSegments: 5,
          totalSegments: 10,
          progress: 50,
          bytesDownloaded: 5 * 1024 * 1024,
          speedBps: 1.5 * 1024 * 1024,
          etaSeconds: 65,
          canPause: true,
          canResume: false,
          canCancel: true
        },
        {
          id: 'j-null',
          kind: 'direct',
          filename: 'unknown.mp4',
          status: 'downloading',
          progress: 20,
          bytesDownloaded: 1024 * 1024,
          speedBps: null,
          etaSeconds: null,
          canPause: true,
          canResume: false,
          canCancel: true
        }
      ]
    }
  });

  try {
    const jobCards = fx.doc.getElementById('jobs-list').children;
    const fastMeta = jobCards[0].queryOne((el) => el.classList.contains('job-meta')).textContent;
    const nullMeta = jobCards[1].queryOne((el) => el.classList.contains('job-meta')).textContent;
    assert.match(fastMeta, /1\.5 MB\/s/);
    assert.match(fastMeta, /ETA 1m 05s/);
    assert.doesNotMatch(nullMeta, /null|NaN|ETA|\/s/);
  } finally {
    fx.cleanup();
  }
});

test('history refreshes on local downloadHistory change and confirms CLEAR_HISTORY honestly', async () => {
  let clearReply = { ok: false, error: 'Storage locked' };
  const fx = await loadPopupFixture({
    initialState: {
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: '',
        autoReload: true,
        historyEnabled: true,
        filenameTemplate: '',
        organizeBy: 'none',
        minDuration: 0,
        minSizeMB: 0,
        hiddenDomains: [],
        hideAds: false
      },
      history: [
        { id: 'old|mp4', filename: 'FreeVideoDownloader/Old.mp4', completedAt: 1000, bytes: 1024, kind: 'direct' },
        { id: 'new|mkv|ja', filename: 'FreeVideoDownloader/New.mkv', completedAt: 2000, bytes: 2048, kind: 'hls' }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'CLEAR_HISTORY') return clearReply;
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const historyList = doc.getElementById('history-list');
    assert.equal(historyList.children.length, 2);
    assert.equal(historyList.children[0].dataset.historyId, 'new|mkv|ja');
    assert.equal(doc.getElementById('history-count').textContent, '2');

    // Storage downloadHistory update triggers GET_TAB_STATE history refresh
    fx.setState({
      history: [
        { id: 'latest|mp4', filename: 'FreeVideoDownloader/Latest.mp4', completedAt: 3000, bytes: 4096, kind: 'dash' },
        { id: 'new|mkv|ja', filename: 'FreeVideoDownloader/New.mkv', completedAt: 2000, bytes: 2048, kind: 'hls' }
      ]
    });
    await fx.emitStorageChange({ downloadHistory: { newValue: [] } }, 'local');
    assert.equal(historyList.children[0].dataset.historyId, 'latest|mp4');

    // Cancelling CLEAR_HISTORY does not send message
    const cancelClear = doc.getElementById('clear-history-btn').click();
    await flushMicrotasks();
    assert.equal(doc.getElementById('duplicate-confirm').hidden, false);
    await doc.getElementById('duplicate-confirm-no').click();
    await cancelClear;
    assert.equal(sentMessages.filter((m) => m.type === 'CLEAR_HISTORY').length, 0);

    // Failed CLEAR_HISTORY keeps list intact and reports error
    const failClear = doc.getElementById('clear-history-btn').click();
    await flushMicrotasks();
    await doc.getElementById('duplicate-confirm-yes').click();
    await failClear;
    assert.equal(doc.getElementById('status-message').textContent, 'Storage locked');
    assert.equal(historyList.children.length, 2);

    // Successful CLEAR_HISTORY { ok: true } clears list
    clearReply = { ok: true };
    const okClear = doc.getElementById('clear-history-btn').click();
    await flushMicrotasks();
    await doc.getElementById('duplicate-confirm-yes').click();
    await okClear;
    assert.equal(historyList.children.length, 0);
    assert.equal(doc.getElementById('history-empty').hidden, false);
    assert.equal(doc.getElementById('status-message').textContent, 'Download history cleared.');
  } finally {
    fx.cleanup();
  }
});

test('skip intro settings validate, persist, disable mode at 0, and show offline warning', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: false },
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: 'FreeVideoDownloader',
        autoReload: true,
        skipIntroSec: 0,
        skipIntroMode: 'fast',
        skipIntroDomains: []
      }
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const secInput = doc.getElementById('opt-skip-intro-sec');
    const modeSelect = doc.getElementById('opt-skip-intro-mode');
    const domainsInput = doc.getElementById('opt-skip-intro-domains');
    const hint = doc.getElementById('settings-hint');

    assert.equal(secInput.value, '0');
    assert.equal(modeSelect.value, 'fast');
    assert.equal(modeSelect.disabled, true);
    assert.equal(domainsInput.value, '');

    // Out-of-range seconds rejected locally
    secInput.value = '3601';
    await secInput.dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    assert.match(hint.textContent, /0 and 3600/);

    secInput.value = '-5';
    await secInput.dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    assert.match(hint.textContent, /0 and 3600/);

    // Invalid domain rejected locally
    secInput.value = '45';
    domainsInput.value = '*.bad.example';
    await domainsInput.dispatch('change');
    assert.equal(sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').length, 0);
    assert.match(hint.textContent, /skip intro site/i);

    // Valid save enables mode, normalizes domains, and shows honest offline Companion warning
    domainsInput.value = 'www.Example.com, sub.site.org';
    modeSelect.value = 'precise';
    await modeSelect.dispatch('change');

    const saveMsg = sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').at(-1);
    assert.equal(saveMsg.settings.skipIntroSec, 45);
    assert.equal(saveMsg.settings.skipIntroMode, 'precise');
    assert.deepEqual(saveMsg.settings.skipIntroDomains, ['example.com', 'sub.site.org']);
    assert.equal(modeSelect.disabled, false);
    assert.equal(hint.hidden, false);
    assert.ok(hint.classList.contains('is-warn'));
    assert.equal(
      hint.textContent,
      'Skip intro requires the FFmpeg Companion. Matching downloads will stop until it is connected.'
    );
    assert.equal(
      doc.getElementById('status-message').textContent,
      'Skip intro requires the FFmpeg Companion. Matching downloads will stop until it is connected.'
    );

    // Re-rendering with connected Companion clears offline warning
    fx.setState({
      companion: { connected: true, supportsOpenEndTrim: true }
    });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');
    assert.equal(hint.hidden, true);
  } finally {
    fx.cleanup();
  }
});

test('More disclosure mounts export panel only for non-DRM direct/HLS/DASH and refreshes snapshots', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true, supportsAudioExport: false, supportsTrim: false },
      items: [
        { id: 'd1', kind: 'direct', url: 'https://cdn.example.com/v.mp4', title: 'Direct Video', formatLabel: 'MP4', ext: 'mp4' },
        { id: 'mse1', kind: 'mse', streamId: 's1', frameId: 0, title: 'MSE Video', formatLabel: 'MSE' },
        { id: 'drm1', kind: 'hls', url: 'https://cdn.example.com/drm.m3u8', title: 'DRM Video', formatLabel: 'HLS', drmProtected: true }
      ]
    }
  });

  try {
    const { doc } = fx;
    const cards = doc.getElementById('videos-list').children;
    const directCard = cards.find((c) => c.dataset.itemKey === 'd1');
    const mseCard = cards.find((c) => c.dataset.itemKey === 'mse1');
    const drmCard = cards.find((c) => c.dataset.itemKey === 'drm1');

    assert.ok(directCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'More'));
    assert.equal(mseCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'More'), null);
    assert.equal(drmCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'More'), null);

    // Open More panel on direct card
    await directCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'More').click();
    const exportMount = directCard.queryOne((el) => el.classList.contains('export-panel-mount'));
    assert.equal(exportMount.children.length, 1);

    // Refresh companion capabilities without rebuilding entire card; panel refreshes with new snapshot
    const beforePanel = exportMount.children[0];
    fx.setState({ companion: { connected: true, supportsAudioExport: true, supportsTrim: true } });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');
    const afterPanel = exportMount.children[0];
    assert.notEqual(afterPanel, beforePanel);

    // Refreshing supportsOpenEndTrim or skipIntro settings also refreshes open clean panel
    fx.setState({
      companion: { connected: true, supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: true },
      settings: {
        ...fx.getState().settings,
        skipIntroSec: 25,
        skipIntroMode: 'fast',
        skipIntroDomains: []
      }
    });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');
    const skipPanel = exportMount.children[0];
    assert.notEqual(skipPanel, afterPanel);
    assert.ok(skipPanel.queryOne((el) => el.dataset.field === 'intro-skip'));

    // When user is actively focused inside export panel, updates must NOT reset it
    const panelInput = skipPanel.queryOne((el) => el.tagName === 'INPUT');
    assert.ok(panelInput);
    panelInput.focus();
    panelInput.value = 'My Custom Name';
    fx.setState({ companion: { connected: true, supportsAudioExport: false, supportsTrim: false, supportsOpenEndTrim: false } });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');
    assert.equal(exportMount.children[0], skipPanel);
    assert.equal(panelInput.value, 'My Custom Name');
  } finally {
    fx.cleanup();
  }
});

test('inline confirmation is sticky, scrolls into view, manages focus, and restores trigger focus', async () => {
  assert.match(popupCss, /\.confirm-banner\s*\{[^}]*position:\s*sticky;/s);
  const fx = await loadPopupFixture({
    initialState: {
      settings: {
        maxConcurrent: 2,
        maxHeight: 0,
        outputFormat: 'mp4',
        audioLanguage: '',
        subtitleMode: 'off',
        subtitleLanguage: '',
        saveAs: false,
        subfolder: '',
        autoReload: true,
        historyEnabled: true,
        filenameTemplate: '',
        organizeBy: 'none',
        minDuration: 0,
        minSizeMB: 0,
        hiddenDomains: [],
        hideAds: false
      },
      history: [
        { id: 'h1', filename: 'FreeVideoDownloader/Clip.mp4', completedAt: 2000, bytes: 2048, kind: 'direct' }
      ]
    }
  });

  try {
    const { doc } = fx;
    const confirmBanner = doc.getElementById('duplicate-confirm');
    const clearBtn = doc.getElementById('clear-history-btn');
    let scrollOpts = null;
    confirmBanner.scrollIntoView = (opts) => {
      scrollOpts = opts;
    };

    clearBtn.focus();
    const pending = clearBtn.click();
    await flushMicrotasks();

    assert.equal(confirmBanner.hidden, false);
    assert.deepEqual(scrollOpts, { block: 'nearest' });
    assert.equal(doc.activeElement, doc.getElementById('duplicate-confirm-no'));

    await doc.getElementById('duplicate-confirm-no').click();
    await pending;
    assert.equal(confirmBanner.hidden, true);
    assert.equal(doc.activeElement, clearBtn);
  } finally {
    fx.cleanup();
  }
});

test('missing GET_TAB_STATE.jobs and history still render cleanly', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      jobs: undefined,
      history: undefined,
      items: [
        { id: 'd1', kind: 'direct', url: 'https://cdn.example.com/only.mp4', title: 'Only Video', formatLabel: 'MP4', ext: 'mp4' }
      ]
    }
  });

  try {
    assert.equal(fx.doc.getElementById('jobs-section').hidden, true);
    assert.equal(fx.doc.getElementById('history-list').children.length, 0);
    assert.equal(fx.doc.getElementById('videos-list').children.length, 1);
  } finally {
    fx.cleanup();
  }
});

test('renderVideos replaces card cleanly without duplicates when controlsSig changes', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: false },
      items: [
        {
          id: 'hls-1',
          kind: 'hls',
          url: 'https://cdn.example.com/stream.m3u8',
          title: 'First Stream',
          formatLabel: 'HLS',
          drmProtected: false,
          detectedAt: 200
        },
        {
          id: 'mse-1',
          kind: 'mse',
          streamId: 'stream-mse-1',
          frameId: 0,
          title: 'Second MSE',
          formatLabel: 'MSE',
          drmProtected: false,
          detectedAt: 100
        },
        {
          id: 'dir-1',
          kind: 'direct',
          url: 'https://cdn.example.com/clip.mp4',
          title: 'Third Direct',
          formatLabel: 'MP4',
          ext: 'mp4',
          drmProtected: false,
          detectedAt: 50
        }
      ]
    },
    onMessage: async (msg, state) => {
      if (msg.type === 'CHECK_COMPANION') {
        state.companion = { connected: true, ffmpegVersion: '7.0' };
        return state.companion;
      }
      return undefined;
    }
  });

  try {
    const { doc } = fx;
    const videosList = doc.getElementById('videos-list');
    assert.deepEqual(
      videosList.children.map((c) => c.dataset.itemKey),
      ['dir-1', 'hls-1', 'mse-1']
    );

    // Flip drmProtected false -> true on existing HLS item and reorder MSE to the front via isPlaying
    fx.setState({
      items: [
        {
          id: 'hls-1',
          kind: 'hls',
          url: 'https://cdn.example.com/stream.m3u8',
          title: 'First Stream',
          formatLabel: 'HLS',
          drmProtected: true,
          detectedAt: 200
        },
        {
          id: 'dir-1',
          kind: 'direct',
          url: 'https://cdn.example.com/clip.mp4',
          title: 'Third Direct',
          formatLabel: 'MP4',
          ext: 'mp4',
          drmProtected: false,
          detectedAt: 50
        },
        {
          id: 'mse-1',
          kind: 'mse',
          streamId: 'stream-mse-1',
          frameId: 0,
          title: 'Second MSE',
          formatLabel: 'MSE',
          drmProtected: false,
          isPlaying: true,
          detectedAt: 100
        }
      ]
    });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');

    assert.equal(videosList.children.length, 3);
    assert.deepEqual(
      videosList.children.map((c) => c.dataset.itemKey),
      ['mse-1', 'dir-1', 'hls-1']
    );
    const hlsCards = videosList.children.filter((c) => c.dataset.itemKey === 'hls-1');
    assert.equal(hlsCards.length, 1);
    const hlsDownloadButtons = hlsCards[0].queryAll(
      (el) => el.tagName === 'BUTTON' && el.textContent === 'Download'
    );
    assert.equal(hlsDownloadButtons.length, 1);
    assert.equal(hlsDownloadButtons[0].disabled, true);

    // Companion Recheck toggles companion.connected false -> true (changes MSE controlsSig)
    await doc.getElementById('companion-recheck-btn').click();
    await flushMicrotasks();

    assert.equal(videosList.children.length, 3);
    assert.deepEqual(
      videosList.children.map((c) => c.dataset.itemKey),
      ['mse-1', 'dir-1', 'hls-1']
    );
    const mseCards = videosList.children.filter((c) => c.dataset.itemKey === 'mse-1');
    assert.equal(mseCards.length, 1);
    assert.equal(
      mseCards[0].queryOne((el) => el.textContent === 'Companion required'),
      null
    );
  } finally {
    fx.cleanup();
  }
});

test('new quality settings (1440p, 480p, smart, codecPreference, encodeQuality) save and warn honestly', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true, supportsOpenEndTrim: true, supportsSmartCut: false }
    }
  });

  try {
    const { doc, sentMessages } = fx;
    doc.getElementById('opt-max-height').value = '1440';
    doc.getElementById('opt-codec-preference').value = 'modern';
    doc.getElementById('opt-encode-quality').value = 'high';
    doc.getElementById('opt-skip-intro-sec').value = '15';
    doc.getElementById('opt-skip-intro-mode').value = 'smart';
    await doc.getElementById('opt-skip-intro-mode').dispatch('change');

    const saveMsg = sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').at(-1);
    assert.equal(saveMsg.settings.maxHeight, 1440);
    assert.equal(saveMsg.settings.codecPreference, 'modern');
    assert.equal(saveMsg.settings.encodeQuality, 'high');
    assert.equal(saveMsg.settings.skipIntroMode, 'smart');
    assert.equal(doc.getElementById('settings-hint').hidden, false);
    assert.match(doc.getElementById('settings-hint').textContent, /Smart cut needs the updated FFmpeg Companion/i);

    doc.getElementById('opt-max-height').value = '480';
    doc.getElementById('opt-codec-preference').value = 'compat';
    await doc.getElementById('opt-codec-preference').dispatch('change');
    const saveMsg2 = sentMessages.filter((m) => m.type === 'SAVE_SETTINGS').at(-1);
    assert.equal(saveMsg2.settings.maxHeight, 480);
    assert.equal(saveMsg2.settings.codecPreference, 'compat');
  } finally {
    fx.cleanup();
  }
});

test('intro-frame thumbnail yields to pageThumbnail and refreshes when post-intro frame arrives', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      meta: {
        pageThumbnail: 'https://cdn.example.com/poster-og.jpg'
      },
      items: [
        {
          id: 'vid-intro',
          kind: 'direct',
          url: 'https://cdn.example.com/show.mp4',
          title: 'Show',
          formatLabel: 'MP4',
          ext: 'mp4',
          frameThumbnail: 'data:image/jpeg;base64,INTRO',
          frameTimeSec: 1.2,
          isIntroFrame: true
        }
      ]
    }
  });

  try {
    const { doc } = fx;
    const card = doc.getElementById('videos-list').children[0];
    const img1 = card.queryOne((el) => el.classList.contains('media-thumb-img'));
    assert.ok(img1);
    assert.equal(img1.src, 'https://cdn.example.com/poster-og.jpg');

    // Post-intro frame replaces intro frame and moves ahead of pageThumbnail
    fx.setState({
      items: [
        {
          id: 'vid-intro',
          kind: 'direct',
          url: 'https://cdn.example.com/show.mp4',
          title: 'Show',
          formatLabel: 'MP4',
          ext: 'mp4',
          frameThumbnail: 'data:image/webp;base64,POSTINTRO',
          frameTimeSec: 8.5,
          isIntroFrame: false
        }
      ]
    });
    await fx.emitStorageChange({ tabMedia: { newValue: {} } }, 'session');

    const img2 = doc.getElementById('videos-list').children[0]
      .queryOne((el) => el.classList.contains('media-thumb-img'));
    assert.ok(img2);
    assert.equal(img2.src, 'data:image/webp;base64,POSTINTRO');
  } finally {
    fx.cleanup();
  }
});

test('inline card rename updates title in-place without closing dirty More panel and passes filenameOverride', async () => {
  const fx = await loadPopupFixture({
    initialState: {
      companion: { connected: true, supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: true, supportsSmartCut: true },
      meta: { siteName: 'ExampleTV' },
      items: [
        {
          id: 'dir-ren',
          kind: 'direct',
          url: 'https://cdn.example.com/ep1.mp4',
          title: 'Episode 1 - ExampleTV',
          formatLabel: 'MP4',
          ext: 'mp4',
          subtitleTracks: [{ id: 's1', lang: 'en', label: 'English', url: 'https://cdn.example.com/en.vtt' }]
        },
        {
          id: 'hls-ren',
          kind: 'hls',
          url: 'https://cdn.example.com/ep2.m3u8',
          title: 'Episode 2',
          formatLabel: 'HLS'
        }
      ]
    },
    onMessage: async (msg) => {
      if (msg.type === 'START_DIRECT_DOWNLOAD') return { ok: true, filename: 'out.mp4' };
      if (msg.type === 'START_HLS_DOWNLOAD') return { ok: true, filename: 'out.mp4' };
      if (msg.type === 'START_BATCH') return { ok: true, count: msg.items.length, queued: 0 };
      if (msg.type === 'INSPECT_HLS') {
        return {
          ok: true,
          parsed: {
            type: 'master',
            totalDuration: 100,
            variants: [
              {
                url: 'https://cdn.example.com/1080.m3u8',
                height: 1080,
                bandwidth: 4_000_000,
                qualityLabel: '1080p',
                detailLabel: '1080p60 HDR · HEVC · 4.0 Mbps',
                audioGroupId: 'a1'
              }
            ],
            audioTracks: [
              { groupId: 'a1', name: 'English', language: 'en', channels: 6, bandwidth: 384_000, uri: 'https://cdn.example.com/en.m3u8', isDefault: true },
              { groupId: 'a1', name: 'Spanish', language: 'es', channels: 2, uri: 'https://cdn.example.com/es.m3u8', isDefault: false }
            ],
            subtitleTracks: []
          }
        };
      }
      return undefined;
    }
  });

  try {
    const { doc, sentMessages } = fx;
    const cards = doc.getElementById('videos-list').children;
    const directCard = cards[0];
    const hlsCard = cards[1];

    // Open More panel and dirty a clip input (dispatch on exportMount to simulate bubbling in FakeElement)
    await directCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'More').click();
    const exportMount = directCard.queryOne((el) => el.classList.contains('export-panel-mount'));
    const clipStartInput = exportMount.queryOne((el) => (el.getAttribute('aria-label') || '').includes('clip start time'));
    clipStartInput.value = '10';
    await clipStartInput.dispatch('input');
    await exportMount.dispatch('input');
    const panelBefore = exportMount.children[0];

    // Click rename button -> Escape cancels
    await directCard.queryOne((el) => el.classList.contains('media-rename-btn')).click();
    let titleInput = directCard.queryOne((el) => el.classList.contains('media-title-input'));
    assert.ok(titleInput);
    titleInput.value = 'Cancelled Name';
    const escHandlers = titleInput.listeners.get('keydown') || [];
    for (const h of escHandlers) await h({ key: 'Escape', preventDefault() {} });
    assert.equal(directCard.queryOne((el) => el.classList.contains('media-title-input')), null);
    assert.notEqual(directCard.queryOne((el) => el.classList.contains('media-title')).textContent, 'Cancelled Name');

    // Click rename button -> Enter commits in-place WITHOUT tearing down dirty More panel
    await directCard.queryOne((el) => el.classList.contains('media-rename-btn')).click();
    titleInput = directCard.queryOne((el) => el.classList.contains('media-title-input'));
    titleInput.value = 'Custom Episode One';
    const enterHandlers = titleInput.listeners.get('keydown') || [];
    for (const h of enterHandlers) await h({ key: 'Enter', preventDefault() {} });

    assert.equal(directCard.queryOne((el) => el.classList.contains('media-title')).textContent, 'Custom Episode One');
    assert.equal(exportMount.children[0] === panelBefore, true, 'dirty More panel must stay intact');
    assert.equal(clipStartInput.value, '10');

    // Quick download sends filenameOverride
    await directCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Download').click();
    const directMsg = sentMessages.filter((m) => m.type === 'START_DIRECT_DOWNLOAD').at(-1);
    assert.equal(directMsg.filenameOverride, 'Custom Episode One');
    assert.equal(directMsg.title, 'Custom Episode One');

    // Batch download sends filenameOverride for renamed item only
    await doc.getElementById('select-all-btn').click();
    await doc.getElementById('batch-download-btn').click();
    const batchMsg = sentMessages.filter((m) => m.type === 'START_BATCH').at(-1);
    const batchDirect = batchMsg.items.find((i) => i.type === 'START_DIRECT_DOWNLOAD');
    const batchHls = batchMsg.items.find((i) => i.type === 'START_HLS_DOWNLOAD');
    assert.equal(batchDirect.filenameOverride, 'Custom Episode One');
    assert.equal('filenameOverride' in batchHls, false);

    // Enriched HLS variant & audio labels
    await hlsCard.queryOne((el) => el.tagName === 'BUTTON' && el.textContent === 'Qualities').click();
    await flushMicrotasks();
    const qSel = hlsCard.queryOne((el) => el.tagName === 'SELECT' && /Quality$/.test(el.getAttribute('aria-label') || ''));
    const aSel = hlsCard.queryOne((el) => el.tagName === 'SELECT' && /Audio track$/.test(el.getAttribute('aria-label') || ''));
    assert.match(qSel.children[0].textContent, /1080p60 HDR · HEVC · 4\.0 Mbps/);
    assert.equal(aSel.children[1].textContent, 'English · 5.1 · 384 kbps · Default');
    assert.equal(aSel.children[2].textContent, 'Spanish (es)');
  } finally {
    fx.cleanup();
  }
});

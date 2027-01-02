import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CONTENT_SOURCE = fs.readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');

function createHarness({
  href = 'https://site.example.com/watch/123',
  title = '',
  metas = {},
  links = {},
  jsonLd = [],
  headings = [],
  overlays = [],
  videos = [],
  canvasFactory = null,
  storage = null
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const runtimeMessages = [];
  const storageListeners = new Set();
  const timers = [];

  const location = {
    href,
    get hostname() {
      return new URL(this.href).hostname;
    },
    get pathname() {
      return new URL(this.href).pathname;
    }
  };

  function makeMetaEl(content) {
    return {
      getAttribute(name) {
        return name === 'content' ? content : null;
      }
    };
  }

  function makeLinkEl(hrefVal) {
    return {
      getAttribute(name) {
        return name === 'href' ? hrefVal : null;
      }
    };
  }

  const document = {
    title,
    documentElement: {},
    body: { innerText: '' },
    readyState: 'complete',
    createElement(tag) {
      if (tag === 'canvas' && canvasFactory) {
        return canvasFactory();
      }
      return {
        width: 0,
        height: 0,
        getContext() { return null; },
        toDataURL() { return ''; }
      };
    },
    querySelector(sel) {
      if (Object.prototype.hasOwnProperty.call(metas, sel)) {
        return makeMetaEl(metas[sel]);
      }
      if (Object.prototype.hasOwnProperty.call(links, sel)) {
        return makeLinkEl(links[sel]);
      }
      for (const ov of overlays) {
        if (ov.selector === sel) return ov.el;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'script[type="application/ld+json"]') {
        return jsonLd.map((entry) => ({
          textContent: typeof entry === 'string' ? entry : JSON.stringify(entry)
        }));
      }
      if (sel === 'video') return videos;
      if (sel === 'ytd-watch-metadata h1') {
        return headings.filter((h) => h.selector === 'ytd-watch-metadata h1').map((h) => h.el);
      }
      if (sel === '#title h1') {
        return headings.filter((h) => h.selector === '#title h1').map((h) => h.el);
      }
      if (sel === 'h1') {
        return headings.map((h) => h.el);
      }
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
  };

  const sandbox = {
    window: null,
    document,
    location,
    URL,
    AbortController,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        id: 'test-ext',
        sendMessage(msg) {
          runtimeMessages.push(msg);
          return Promise.resolve({ ok: true });
        },
        onMessage: { addListener() {}, removeListener() {} }
      },
      ...(storage
        ? {
            storage: {
              local: {
                get(key, cb) {
                  const res = storage.data ? { [key]: storage.data[key] } : {};
                  if (typeof cb === 'function') {
                    cb(res);
                    return undefined;
                  }
                  return Promise.resolve(res);
                }
              },
              onChanged: {
                addListener(fn) { storageListeners.add(fn); },
                removeListener(fn) { storageListeners.delete(fn); }
              }
            }
          }
        : {})
    },
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    postMessage() {},
    Node: { ELEMENT_NODE: 1 }
  };
  sandbox.window = {
    get innerWidth() { return sandbox.innerWidth; },
    get innerHeight() { return sandbox.innerHeight; },
    addEventListener: sandbox.addEventListener,
    removeEventListener: sandbox.removeEventListener,
    postMessage: sandbox.postMessage
  };
  sandbox.window.top = sandbox.window;

  vm.runInNewContext(CONTENT_SOURCE, sandbox, { filename: 'content/content.js' });
  sandbox.__freeVideoDownloaderScan = sandbox.window.__freeVideoDownloaderScan;
  sandbox.__freeVideoDownloaderCleanup = sandbox.window.__freeVideoDownloaderCleanup;

  return {
    sandbox,
    document,
    location,
    runtimeMessages,
    storageListeners,
    docListeners,
    winListeners,
    flushTimers() {
      const pending = timers.splice(0);
      for (const fn of pending) fn();
    },
    emitDoc(type, event) {
      for (const fn of docListeners.get(type) || []) {
        fn(event);
      }
    },
    emitWindow(type, event) {
      for (const fn of winListeners.get(type) || []) {
        fn(event);
      }
    },
    emitStorageChange(changes, area = 'local') {
      for (const fn of Array.from(storageListeners)) {
        fn(changes, area);
      }
    }
  };
}

function makeFakeVideo(overrides = {}) {
  return {
    tagName: 'VIDEO',
    videoWidth: 1280,
    videoHeight: 720,
    duration: 60,
    currentTime: 0,
    paused: false,
    ended: false,
    readyState: 4,
    poster: '',
    currentSrc: 'https://cdn.example.com/clip.mp4',
    src: '',
    shadowRoot: null,
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 360 }; },
    getAttribute() { return null; },
    closest() { return null; },
    querySelectorAll() { return []; },
    ...overrides
  };
}

function makeCanvas({
  pixelFill = null,
  toDataURL = (mime) => (mime === 'image/webp' ? 'data:image/webp;base64,WEBP' : 'data:image/jpeg;base64,JPEG')
} = {}) {
  return () => {
    const canvas = {
      width: 0,
      height: 0,
      getContext() {
        return {
          drawImage() {},
          ...(pixelFill
            ? {
                getImageData(_x, _y, w, h) {
                  return { data: pixelFill(w, h) };
                }
              }
            : {})
        };
      },
      toDataURL
    };
    return canvas;
  };
}

function solidRgba(r, g, b, a = 255) {
  return (w, h) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = a;
    }
    return data;
  };
}

function variedRgba() {
  return (w, h) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const val = (x + y) % 2 === 0 ? 30 : 220;
        data[idx] = val;
        data[idx + 1] = val;
        data[idx + 2] = val;
        data[idx + 3] = 255;
      }
    }
    return data;
  };
}

test('getPageThumbnail prioritizes JSON-LD VideoObject.thumbnailUrl (string, array, object) and itemprop before og:image', () => {
  const fromArray = createHarness({
    jsonLd: [{ '@type': 'VideoObject', thumbnailUrl: ['javascript:alert(1)', 'https://cdn.example.com/ld-array.jpg'] }],
    metas: {
      'meta[itemprop="thumbnailUrl"]': 'https://cdn.example.com/itemprop.jpg',
      'meta[property="og:image"]': 'https://cdn.example.com/og.jpg'
    }
  });
  assert.equal(fromArray.sandbox.__freeVideoDownloaderScan().pageThumbnail, 'https://cdn.example.com/ld-array.jpg');

  const fromObject = createHarness({
    jsonLd: [{ '@graph': [{ '@type': 'VideoObject', thumbnailUrl: { url: 'https://cdn.example.com/ld-obj.jpg' } }] }],
    metas: { 'meta[property="og:image"]': 'https://cdn.example.com/og.jpg' }
  });
  assert.equal(fromObject.sandbox.__freeVideoDownloaderScan().pageThumbnail, 'https://cdn.example.com/ld-obj.jpg');

  const fromItemprop = createHarness({
    metas: {
      'meta[itemprop="thumbnailUrl"]': 'https://cdn.example.com/itemprop.jpg',
      'meta[property="og:image"]': 'https://cdn.example.com/og.jpg'
    }
  });
  assert.equal(fromItemprop.sandbox.__freeVideoDownloaderScan().pageThumbnail, 'https://cdn.example.com/itemprop.jpg');
});

test('captureVideoFrame prefers WebP 0.78, falls back to 0.6 and JPEG, and rejects black/white/flat frames', () => {
  const calls = [];
  const webpOk = createHarness({
    videos: [makeFakeVideo({ currentTime: 10 })],
    canvasFactory: makeCanvas({
      pixelFill: variedRgba(),
      toDataURL(mime, q) {
        calls.push([mime, q]);
        return mime === 'image/webp' ? 'data:image/webp;base64,OK' : 'data:image/jpeg;base64,JPG';
      }
    })
  });
  const scanWebp = webpOk.sandbox.__freeVideoDownloaderScan();
  assert.equal(scanWebp.videos[0].frameThumbnail, 'data:image/webp;base64,OK');
  assert.deepEqual(calls[0], ['image/webp', 0.78]);

  const fallbackCalls = [];
  const fallbackJpeg = createHarness({
    videos: [makeFakeVideo({ currentTime: 10 })],
    canvasFactory: makeCanvas({
      pixelFill: variedRgba(),
      toDataURL(mime, q) {
        fallbackCalls.push([mime, q]);
        if (mime === 'image/webp' && q === 0.78) return `data:image/webp;base64,${'A'.repeat(40001)}`;
        if (mime === 'image/webp' && q === 0.6) return 'data:image/png;base64,NOTWEBP';
        return 'data:image/jpeg;base64,FALLBACK';
      }
    })
  });
  assert.equal(fallbackJpeg.sandbox.__freeVideoDownloaderScan().videos[0].frameThumbnail, 'data:image/jpeg;base64,FALLBACK');
  assert.deepEqual(fallbackCalls, [
    ['image/webp', 0.78],
    ['image/webp', 0.6],
    ['image/jpeg', 0.7]
  ]);

  // Reject near-black, near-white, and flat uniform grey
  for (const [label, rgba] of [
    ['black', solidRgba(4, 4, 4)],
    ['white', solidRgba(250, 250, 250)],
    ['flat-grey', solidRgba(128, 128, 128)]
  ]) {
    const h = createHarness({
      videos: [makeFakeVideo({ currentTime: 10 })],
      canvasFactory: makeCanvas({ pixelFill: rgba })
    });
    assert.equal(h.sandbox.__freeVideoDownloaderScan().videos[0].frameThumbnail, null, `Expected ${label} rejected`);
  }

  // Canvas without getImageData still succeeds
  const noGetImageData = createHarness({
    videos: [makeFakeVideo({ currentTime: 10 })],
    canvasFactory: makeCanvas({ pixelFill: null })
  });
  assert.equal(noGetImageData.sandbox.__freeVideoDownloaderScan().videos[0].frameThumbnail, 'data:image/webp;base64,WEBP');
});

test('intro framing tracks skipIntroSec from storage, triggers timeupdate refresh once, and cleans up listener', () => {
  const video = makeFakeVideo({ duration: 60, currentTime: 3.24 });
  const h = createHarness({
    videos: [video],
    canvasFactory: makeCanvas({ pixelFill: variedRgba() }),
    storage: { data: { userSettings: { skipIntroSec: 12 } } }
  });

  // Initial scan at 3.24s < 12s -> isIntroFrame = true
  const introScan = h.sandbox.__freeVideoDownloaderScan();
  assert.equal(introScan.videos[0].frameTimeSec, 3.2);
  assert.equal(introScan.videos[0].isIntroFrame, true);
  assert.equal(introScan.activeMeta.frameTimeSec, 3.2);
  assert.equal(introScan.activeMeta.isIntroFrame, true);

  // Clear initial idle notify timer
  h.flushTimers();
  const baselineMessages = h.runtimeMessages.length;

  // Before threshold: no refresh
  video.currentTime = 11.5;
  h.emitDoc('timeupdate', { target: video });
  h.flushTimers();
  assert.equal(h.runtimeMessages.length, baselineMessages);

  // Crossing threshold: fires ONCE
  video.currentTime = 12.1;
  h.emitDoc('timeupdate', { target: video });
  h.flushTimers();
  assert.equal(h.runtimeMessages.length, baselineMessages + 1);
  assert.equal(h.runtimeMessages[baselineMessages].payload.videos[0].isIntroFrame, false);
  assert.equal(h.runtimeMessages[baselineMessages].payload.videos[0].frameTimeSec, 12.1);

  // Subsequent timeupdate does NOT re-trigger for the same <video>
  video.currentTime = 20;
  h.emitDoc('timeupdate', { target: video });
  h.flushTimers();
  assert.equal(h.runtimeMessages.length, baselineMessages + 1);

  // Storage onChanged updates skipIntroSec dynamically
  h.emitStorageChange({ userSettings: { newValue: { skipIntroSec: 25 } } }, 'local');
  const afterUpdate = h.sandbox.__freeVideoDownloaderScan();
  assert.equal(afterUpdate.videos[0].isIntroFrame, true);

  // cleanup() removes storage listener
  assert.equal(h.storageListeners.size, 1);
  h.sandbox.__freeVideoDownloaderCleanup();
  assert.equal(h.storageListeners.size, 0);
});

test('getSafePageTitle skips chrome h1s, scores activeVideo container, uses overlays, and handles SPA overlap', () => {
  const activeHeading = {
    textContent: 'Active Player Clip Title',
    style: {},
    getAttribute() { return null; },
    hasAttribute() { return false; },
    closest() { return null; }
  };
  const headerHeading = {
    textContent: 'Site Header Logo',
    style: {},
    getAttribute() { return null; },
    hasAttribute() { return false; },
    closest(sel) { return sel.includes('header') ? {} : null; }
  };
  const otherHeading = {
    textContent: 'Sidebar Related Story',
    style: {},
    getAttribute() { return null; },
    hasAttribute() { return false; },
    closest() { return null; }
  };
  const videoContainer = {
    contains(node) { return node === activeHeading; }
  };
  const video = makeFakeVideo({
    closest() { return videoContainer; }
  });

  const h = createHarness({
    title: 'Active Player Clip Title - ExampleSite',
    metas: { 'meta[property="og:site_name"]': 'ExampleSite' },
    headings: [
      { selector: 'h1', el: headerHeading },
      { selector: 'h1', el: otherHeading },
      { selector: 'h1', el: activeHeading }
    ],
    videos: [video]
  });

  const scan = h.sandbox.__freeVideoDownloaderScan();
  assert.equal(scan.pageTitle, 'Active Player Clip Title');
  assert.equal(scan.siteName, 'ExampleSite');

  // Verify siteName propagated in PAGE_MANIFEST_SNIFFED & PAGE_MSE_UPDATED
  h.emitWindow('message', {
    source: h.sandbox.window,
    data: {
      __fvd: true,
      type: 'FVD_MANIFEST_SNIFFED',
      payload: { url: 'https://cdn.example.com/master.m3u8', kind: 'hls', mimeType: 'application/vnd.apple.mpegurl' }
    }
  });
  h.emitWindow('message', {
    source: h.sandbox.window,
    data: {
      __fvd: true,
      type: 'FVD_MSE_STREAM',
      payload: { streamId: 'mse-1' }
    }
  });
  const sniffMsg = h.runtimeMessages.find((m) => m.type === 'PAGE_MANIFEST_SNIFFED');
  const mseMsg = h.runtimeMessages.find((m) => m.type === 'PAGE_MSE_UPDATED');
  assert.equal(sniffMsg.payload.siteName, 'ExampleSite');
  assert.equal(mseMsg.payload.siteName, 'ExampleSite');

  // Nested JSON-LD mainEntity.video.name + SPA navigation overlap check
  const spaHarness = createHarness({
    href: 'https://site.example.com/video/1',
    title: 'Video',
    jsonLd: [{ '@type': 'WebPage', mainEntity: { video: { name: 'Rocket Launch Full Broadcast' } } }],
    metas: { 'meta[property="og:site_name"]': 'SpaceNet' }
  });
  assert.equal(spaHarness.sandbox.__freeVideoDownloaderScan().pageTitle, 'Rocket Launch Full Broadcast');

  // Navigate via SPA: overlapping doc title keeps JSON-LD; unrelated doc title rejects stale JSON-LD
  spaHarness.location.href = 'https://site.example.com/video/2';
  spaHarness.document.title = 'Rocket Launch Highlights - SpaceNet';
  assert.equal(spaHarness.sandbox.__freeVideoDownloaderScan().pageTitle, 'Rocket Launch Full Broadcast');

  spaHarness.document.title = 'Cooking Pasta Tonight - SpaceNet';
  assert.equal(spaHarness.sandbox.__freeVideoDownloaderScan().pageTitle, 'Cooking Pasta Tonight - SpaceNet');

  // Player overlay title selector fallback
  const overlayHarness = createHarness({
    title: 'Watch',
    overlays: [
      {
        selector: '.jw-title-primary',
        el: { textContent: 'JW Overlay Documentary', style: {}, getAttribute() { return null; } }
      }
    ]
  });
  assert.equal(overlayHarness.sandbox.__freeVideoDownloaderScan().pageTitle, 'JW Overlay Documentary');
});

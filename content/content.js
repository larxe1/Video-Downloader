(() => {
  const RUNTIME_ID = chrome.runtime?.id || 'local';
  if (window.__freeVideoDownloaderRuntimeId === RUNTIME_ID) return;

  if (typeof window.__freeVideoDownloaderCleanup === 'function') {
    try {
      window.__freeVideoDownloaderCleanup();
    } catch {
      // Previous context may already be invalidated after extension reload
    }
  }
  window.__freeVideoDownloaderRuntimeId = RUNTIME_ID;

  const listenerController = new AbortController();
  const MAX_FRAME_DATA_URL_LENGTH = 40000;
  const MAX_FRAME_WIDTH = 160;
  const MAX_SNIFFED_MANIFESTS = 50;
  const EXPORT_TIMEOUT_MS = 30000;

  let hasActiveDrm = false;
  let drmKeySystem = null;
  const sniffedManifests = [];
  const sniffedManifestSet = new Set();
  const mseStreams = new Map();
  const pendingExports = new Map();
  let exportCounter = 0;
  let mutationObserver = null;

  function getSafePageTitle() {
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
    const raw = (ogTitle && ogTitle.trim()) || document.title || '';
    if (raw) return raw;
    try {
      if (window.top && window.top !== window && window.top.document?.title) {
        return window.top.document.title;
      }
    } catch {
      // Cross-origin top frame: ignore safely
    }
    return location.hostname;
  }

  function getPageThumbnail() {
    const candidates = [
      ['meta[property="og:image:secure_url"]', 'content'],
      ['meta[property="og:image"]', 'content'],
      ['meta[name="twitter:image"]', 'content'],
      ['meta[name="twitter:image:src"]', 'content'],
      ['link[rel="image_src"]', 'href']
    ];

    for (const [selector, attr] of candidates) {
      const raw = document.querySelector(selector)?.getAttribute(attr)?.trim();
      if (!raw) continue;
      try {
        const parsed = new URL(raw, location.href);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return parsed.href;
        }
      } catch {
        // Ignore invalid thumbnail URLs
      }
    }

    return null;
  }

  function captureVideoFrame(video) {
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return null;
    }

    try {
      const scale = Math.min(1, MAX_FRAME_WIDTH / video.videoWidth);
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      ctx.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
      if (!dataUrl || dataUrl.length > MAX_FRAME_DATA_URL_LENGTH) {
        return null;
      }
      return dataUrl;
    } catch {
      // Cross-origin tainted canvas or unsupported codec: ignore silently
      return null;
    }
  }

  /**
   * Traverse document and all open Shadow DOM trees iteratively to collect `<video>` elements.
   * @param {Document|ShadowRoot|Element} root
   * @returns {HTMLVideoElement[]}
   */
  function collectVideosRecursive(root) {
    const found = [];
    const seenVideos = new Set();
    const stack = [root];

    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || typeof current.querySelectorAll !== 'function') continue;

      for (const video of current.querySelectorAll('video')) {
        if (!seenVideos.has(video)) {
          seenVideos.add(video);
          found.push(video);
        }
      }

      for (const el of current.querySelectorAll('*')) {
        if (el.shadowRoot) {
          stack.push(el.shadowRoot);
        }
      }
    }

    return found;
  }

  function scanVideos() {
    const videos = [];
    const seen = new Set();
    let hasBlobVideo = false;
    let activeMeta = null;

    const videoElements = collectVideosRecursive(document);
    for (const video of videoElements) {
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
      const isPlaying = !video.paused && !video.ended && video.readyState > 2;
      const poster = video.poster || null;
      const frameThumbnail = captureVideoFrame(video);

      if (!activeMeta && (width > 0 || isPlaying)) {
        activeMeta = { width, height, duration, isPlaying, poster, frameThumbnail };
      }

      const candidateSrcs = [];
      if (video.currentSrc) candidateSrcs.push(video.currentSrc);
      if (video.src && video.src !== video.currentSrc) candidateSrcs.push(video.src);

      for (const source of video.querySelectorAll('source')) {
        if (source.src) candidateSrcs.push(source.src);
      }

      for (const src of candidateSrcs) {
        if (src.startsWith('blob:') || src.startsWith('mediasource:')) {
          hasBlobVideo = true;
          continue;
        }
        if (!src.startsWith('http://') && !src.startsWith('https://')) {
          continue;
        }
        if (seen.has(src)) continue;
        seen.add(src);

        videos.push({
          url: src,
          width,
          height,
          duration,
          isPlaying,
          poster,
          frameThumbnail
        });
      }
    }

    return {
      pageTitle: getSafePageTitle(),
      pageThumbnail: getPageThumbnail(),
      pageUrl: location.href,
      hasBlobVideo,
      hasActiveDrm,
      drmKeySystem,
      sniffedManifests: sniffedManifests.slice(),
      mseStreams: Array.from(mseStreams.values()),
      activeMeta,
      videos
    };
  }

  window.__freeVideoDownloaderScan = scanVideos;

  function safeSendRuntimeMessage(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Extension context may be reloading; ignore safely
        });
      }
      return p;
    } catch {
      cleanup();
      return Promise.resolve(null);
    }
  }

  let notifyTimer = null;
  function notifyBackground() {
    if (notifyTimer) clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => {
      const result = scanVideos();
      if (
        result.videos.length > 0 ||
        result.hasBlobVideo ||
        result.hasActiveDrm ||
        result.sniffedManifests.length > 0 ||
        result.mseStreams.length > 0 ||
        result.activeMeta
      ) {
        safeSendRuntimeMessage({
          type: 'CONTENT_VIDEOS_FOUND',
          payload: result
        });
      }
    }, 250);
  }

  function handlePageHookMessage(event) {
    if (event.source !== window || !event.data || event.data.__fvd !== true) return;
    const data = event.data;

    if (data.type === 'FVD_MANIFEST_SNIFFED' && data.payload?.url) {
      const { url, kind, mimeType } = data.payload;
      if (!sniffedManifestSet.has(url)) {
        if (sniffedManifests.length >= MAX_SNIFFED_MANIFESTS) {
          const evicted = sniffedManifests.shift();
          if (evicted) sniffedManifestSet.delete(evicted.url);
        }
        sniffedManifestSet.add(url);
        sniffedManifests.push({ url, kind, mimeType });
      }
      safeSendRuntimeMessage({
        type: 'PAGE_MANIFEST_SNIFFED',
        payload: {
          url,
          kind,
          mimeType,
          pageTitle: getSafePageTitle(),
          referer: location.href
        }
      });
      return;
    }

    if (data.type === 'FVD_DRM_STATE' && data.payload) {
      hasActiveDrm = Boolean(data.payload.hasActiveDrm);
      drmKeySystem = data.payload.keySystem || null;
      if (hasActiveDrm) {
        mseStreams.clear();
      }
      safeSendRuntimeMessage({
        type: 'PAGE_DRM_DETECTED',
        payload: {
          hasActiveDrm,
          keySystem: drmKeySystem
        }
      });
      return;
    }

    if (data.type === 'FVD_MSE_STREAM' && data.payload?.streamId) {
      if (hasActiveDrm) return;
      const stream = data.payload;
      mseStreams.set(stream.streamId, stream);
      safeSendRuntimeMessage({
        type: 'PAGE_MSE_UPDATED',
        payload: {
          stream,
          pageTitle: getSafePageTitle()
        }
      });
      return;
    }

    if (data.type === 'FVD_MSE_EXPORT_CHUNK' && data.reqId) {
      const pending = pendingExports.get(data.reqId);
      if (pending) {
        pending.onChunk(data);
      }
    }
  }

  function exportMseStream(jobId, streamId) {
    return new Promise((resolve) => {
      if (!jobId || !streamId) {
        resolve({ ok: false, error: 'Missing jobId or streamId' });
        return;
      }

      exportCounter += 1;
      const reqId = `exp_${exportCounter}_${Date.now().toString(36)}`;
      let settled = false;
      let chain = Promise.resolve();
      let timeoutId = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timeoutId) clearTimeout(timeoutId);
        pendingExports.delete(reqId);
        resolve(result);
      };

      const resetTimeout = () => {
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
          finish({ ok: false, error: 'Timed out waiting for MSE stream export' });
        }, EXPORT_TIMEOUT_MS);
      };

      resetTimeout();

      pendingExports.set(reqId, {
        onChunk: (msg) => {
          resetTimeout();
          chain = chain.then(async () => {
            if (settled) return;

            if (msg.error) {
              finish({ ok: false, error: msg.error });
              return;
            }

            if (msg.dataBase64) {
              const resp = await chrome.runtime.sendMessage({
                type: 'COMPANION_CHUNK',
                jobId,
                track: msg.track || 'video',
                partIndex: 0,
                seq: msg.seq,
                dataBase64: msg.dataBase64
              });
              if (resp && resp.ok === false) {
                finish({ ok: false, error: resp.error || 'Companion rejected MSE chunk' });
                return;
              }
              resetTimeout();
            }

            if (msg.done) {
              finish({ ok: true });
            } else {
              resetTimeout();
            }
          }).catch((err) => {
            finish({ ok: false, error: err?.message || 'Failed forwarding MSE chunk' });
          });
        }
      });

      window.postMessage({
        __fvd_req: true,
        reqId,
        type: 'FVD_EXPORT_MSE',
        streamId
      }, '*');
    });
  }

  function handleMessage(message, _sender, sendResponse) {
    if (message?.type === 'SCAN_PAGE_VIDEOS') {
      sendResponse(scanVideos());
      return false;
    }

    if (message?.type === 'EXPORT_MSE_STREAM') {
      const { jobId, streamId } = message.payload || message;
      exportMseStream(jobId, streamId)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'MSE export error' }));
      return true;
    }

    return false;
  }

  function hasVideoMutation(mutations) {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        const t = m.target;
        if (t && (t.tagName === 'VIDEO' || t.tagName === 'SOURCE')) return true;
        continue;
      }
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'VIDEO' || node.tagName === 'SOURCE') return true;
        if (node.shadowRoot || (typeof node.querySelector === 'function' && node.querySelector('video, source'))) {
          return true;
        }
      }
    }
    return false;
  }

  function cleanup() {
    listenerController.abort();
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    if (mutationObserver) {
      try {
        mutationObserver.disconnect();
      } catch {
        // Ignore
      }
      mutationObserver = null;
    }
    pendingExports.clear();
    try {
      chrome.runtime.onMessage.removeListener(handleMessage);
    } catch {
      // Ignore invalidated runtime errors
    }
  }

  window.__freeVideoDownloaderCleanup = cleanup;

  const listenerOptions = { capture: true, signal: listenerController.signal };
  document.addEventListener('play', notifyBackground, listenerOptions);
  document.addEventListener('loadedmetadata', notifyBackground, listenerOptions);
  document.addEventListener('loadeddata', notifyBackground, listenerOptions);
  document.addEventListener('seeked', notifyBackground, listenerOptions);
  window.addEventListener('message', handlePageHookMessage, { signal: listenerController.signal });

  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    mutationObserver = new MutationObserver((mutations) => {
      if (hasVideoMutation(mutations)) {
        notifyBackground();
      }
    });
    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src']
    });
  }

  chrome.runtime.onMessage.addListener(handleMessage);

  // Initial lightweight scan on idle
  notifyBackground();
})();

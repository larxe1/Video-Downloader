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

  const initialPageUrl = location.href;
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
  let titleObserver = null;

  const GENERIC_CONTENT_TITLES = new Set([
    'home', 'explore', 'search', 'notifications', 'messages', 'bookmarks',
    'profile', 'for you', 'following', 'x', 'twitter', 'redgifs', 'watch',
    'video', 'videos', 'playlist', 'master', 'index', 'manifest', 'chunklist',
    'stream', 'media', 'untitled', 'audio', 'clip', 'video player',
    'embedded video', 'play', 'youtube', 'reddit', 'tiktok', 'vimeo',
    'twitch', 'streamable', 'dailymotion', 'gifs', 'browse', 'trending',
    'latest', 'top', 'niches'
  ]);

  function normalizeText(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  }

  function isGenericContentTitle(raw) {
    let text = normalizeText(raw);
    if (!text) return true;
    while (/^(?:\(\d+\+?\)|\[\d+\+?\]|[•·])\s*/.test(text)) {
      text = text.replace(/^(?:\(\d+\+?\)|\[\d+\+?\]|[•·])\s*/, '');
    }
    let prev;
    do {
      prev = text;
      text = text
        .replace(/\s+\/\s*(?:X|Twitter)$/i, '')
        .replace(/\s+[|\-\u2013\u2014]\s*(?:YouTube|RedGIFs|Vimeo|Reddit|TikTok|Twitch|Streamable|Dailymotion|X|Twitter)$/i, '')
        .trim();
    } while (text !== prev);
    if (!text) return true;
    const lower = text.toLowerCase();
    if (GENERIC_CONTENT_TITLES.has(lower)) return true;
    if (/^[\d\s_-]+$/.test(text)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) return true;
    if (/^[0-9a-f]{8,}$/i.test(text)) return true;
    if (/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,12}\/?$/i.test(lower)) return true;
    return false;
  }

  function humanizeSlug(rawSlug) {
    let decoded = String(rawSlug || '');
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep raw slug
    }
    let stem = decoded.replace(/\.[a-z0-9]{2,5}$/i, '');
    let prev;
    do {
      prev = stem;
      stem = stem.replace(/-(?:mobile|silent|sd|hd|poster|thumb|preview)$/i, '');
    } while (stem !== prev);
    return stem
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/[_.-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getJsonLdVideoTitle() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    const findName = (node) => {
      if (!node || typeof node !== 'object') return '';
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findName(item);
          if (found) return found;
        }
        return '';
      }
      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      if (types.some((t) => typeof t === 'string' && t.toLowerCase() === 'videoobject')) {
        const name = normalizeText(node.name);
        if (name && !isGenericContentTitle(name)) return name;
      }
      if (node['@graph']) {
        return findName(node['@graph']);
      }
      return '';
    };

    for (const script of scripts) {
      try {
        const parsed = JSON.parse(script.textContent || '');
        const found = findName(parsed);
        if (found) return found;
      } catch {
        // Ignore malformed JSON-LD blocks
      }
    }
    return '';
  }

  function extractTitleForVideo(video) {
    if (!video || typeof video.closest !== 'function') return '';
    const host = location.hostname || '';

    // Twitter / X
    if (/(^|\.)(x\.com|twitter\.com)$/i.test(host)) {
      const article = video.closest('article[data-testid="tweet"], article');
      if (article) {
        const tweetTextEl = article.querySelector('[data-testid="tweetText"]');
        const rawTweetText = tweetTextEl ? (tweetTextEl.innerText || tweetTextEl.textContent || '') : '';
        const tweetText = normalizeText(rawTweetText.replace(/https?:\/\/t\.co\/\S+/gi, ' '));

        const userNameEl = article.querySelector('[data-testid="User-Name"]');
        let handle = '';
        if (userNameEl) {
          const userText = userNameEl.innerText || userNameEl.textContent || '';
          const handleMatch = userText.match(/@[A-Za-z0-9_]{1,30}/);
          if (handleMatch) {
            handle = handleMatch[0];
          } else {
            const firstLine = normalizeText(userText.split(/\r?\n/)[0] || '');
            if (firstLine && !isGenericContentTitle(firstLine)) {
              handle = firstLine;
            }
          }
        }

        if (handle && tweetText) return `${handle} - ${tweetText}`;
        if (tweetText) return tweetText;
        if (handle) return handle;
      }
    }

    // RedGifs
    if (/(^|\.)redgifs\.com$/i.test(host)) {
      const container = video.closest(
        '[class*="GifPreview"], [class*="Player"], [class*="feed"], article, section'
      );
      let description = '';
      let creator = '';
      const tags = [];
      let slug = '';

      if (container) {
        const descEl = container.querySelector(
          '[class*="description"], [class*="caption"], [class*="title"], h1, h2'
        );
        const rawDesc = normalizeText(descEl?.innerText || descEl?.textContent || '');
        if (rawDesc && !isGenericContentTitle(rawDesc)) {
          description = rawDesc;
        }

        const creatorLink = container.querySelector('a[href*="/users/"]');
        if (creatorLink) {
          const linkText = normalizeText(creatorLink.textContent || '');
          const hrefMatch = (creatorLink.getAttribute('href') || '').match(/\/users\/([^/?#]+)/i);
          const candidateCreator = linkText || (hrefMatch ? hrefMatch[1] : '');
          if (candidateCreator && !isGenericContentTitle(candidateCreator)) {
            creator = candidateCreator;
          }
        }

        const seenTags = new Set();
        for (const tagLink of container.querySelectorAll('a[href*="/gifs/"]')) {
          if (tags.length >= 3) break;
          const tagText = normalizeText(tagLink.textContent || '');
          const key = tagText.toLowerCase();
          if (!tagText || seenTags.has(key) || isGenericContentTitle(tagText)) continue;
          seenTags.add(key);
          tags.push(tagText);
        }

        const watchLink = container.querySelector('a[href*="/watch/"]');
        const watchMatch = (watchLink?.getAttribute('href') || '').match(/\/watch\/([^/?#]+)/i);
        if (watchMatch) slug = watchMatch[1];
      }

      if (!slug) {
        const pathMatch = (location.pathname || '').match(/\/watch\/([^/?#]+)/i);
        if (pathMatch) slug = pathMatch[1];
      }

      if (creator && description) return `${creator} - ${description}`;
      if (description) return description;
      if (creator && tags.length > 0) return `${creator} - ${tags.join(', ')}`;
      if (slug) {
        const readable = humanizeSlug(slug);
        if (readable && !isGenericContentTitle(readable)) return readable;
      }
      if (creator) return creator;
      if (tags.length > 0) return tags.join(', ');
    }

    // Reddit
    if (/(^|\.)reddit\.com$/i.test(host)) {
      const post = video.closest('shreddit-post');
      if (post) {
        const attrTitle = normalizeText(post.getAttribute('post-title') || '');
        if (attrTitle && !isGenericContentTitle(attrTitle)) return attrTitle;
        const slotEl = post.querySelector('[slot="title"], h1');
        const slotTitle = normalizeText(slotEl?.textContent || '');
        if (slotTitle && !isGenericContentTitle(slotTitle)) return slotTitle;
      }
    }

    // Generic HTML5 / Any site
    for (const attr of ['title', 'aria-label', 'data-title', 'data-video-title']) {
      const val = normalizeText(video.getAttribute(attr) || '');
      if (val && !isGenericContentTitle(val)) return val;
    }

    const enclosing = video.closest('article, figure, [role="article"]');
    if (enclosing) {
      const heading = enclosing.querySelector('h1, h2, figcaption, [itemprop="name"]');
      const headingText = normalizeText(heading?.innerText || heading?.textContent || '');
      if (headingText && !isGenericContentTitle(headingText)) return headingText;
    }

    return '';
  }

  function getSafePageTitle() {
    const spaNavigated = location.href !== initialPageUrl;

    // 1. Live DOM heading (skip generic site header h1s)
    for (const selector of ['ytd-watch-metadata h1', '#title h1', 'h1']) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        const text = normalizeText(node?.innerText || node?.textContent || '');
        if (text && !isGenericContentTitle(text)) {
          return text;
        }
      }
    }

    // 2. JSON-LD VideoObject.name (only before SPA navigation so stale metadata never wins)
    if (!spaNavigated) {
      const ldTitle = getJsonLdVideoTitle();
      if (ldTitle) return ldTitle;
    }

    // 3. Live document.title
    const docTitle = normalizeText(document.title || '');
    if (docTitle && !isGenericContentTitle(docTitle)) {
      return docTitle;
    }

    // 4. og:title / twitter:title ONLY before SPA navigation
    if (!spaNavigated) {
      for (const selector of ['meta[property="og:title"]', 'meta[name="twitter:title"]']) {
        const metaTitle = normalizeText(document.querySelector(selector)?.getAttribute('content') || '');
        if (metaTitle && !isGenericContentTitle(metaTitle)) {
          return metaTitle;
        }
      }
    }

    // 5. Cross-frame top document title
    try {
      if (window.top && window.top !== window && window.top.document?.title) {
        const topTitle = normalizeText(window.top.document.title);
        if (topTitle && !isGenericContentTitle(topTitle)) {
          return topTitle;
        }
      }
    } catch {
      // Cross-origin top frame: ignore safely
    }

    return docTitle || '';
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

  function getVisibleArea(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return 0;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    if (rect.width <= 0 || rect.height <= 0 || vw <= 0 || vh <= 0) return 0;
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(vw, rect.right);
    const bottom = Math.min(vh, rect.bottom);
    const w = Math.max(0, right - left);
    const h = Math.max(0, bottom - top);
    return w * h;
  }

  function pickActiveVideo(videoElements) {
    if (!Array.isArray(videoElements) || videoElements.length === 0) return null;

    let bestPlaying = null;
    let bestPlayingArea = -1;
    let bestVisible = null;
    let bestVisibleArea = 0;
    let firstWithWidth = null;

    for (const video of videoElements) {
      const isPlaying = !video.paused && !video.ended && video.readyState > 2;
      const area = getVisibleArea(video);
      if (isPlaying && area > bestPlayingArea) {
        bestPlaying = video;
        bestPlayingArea = area;
      }
      if (area > bestVisibleArea) {
        bestVisible = video;
        bestVisibleArea = area;
      }
      if (!firstWithWidth && (video.videoWidth || 0) > 0) {
        firstWithWidth = video;
      }
    }

    return bestPlaying || bestVisible || firstWithWidth || null;
  }

  function getQuickActiveTitle() {
    const activeVideo = pickActiveVideo(collectVideosRecursive(document));
    return activeVideo ? extractTitleForVideo(activeVideo) : '';
  }

  const MAX_DOM_SUBTITLE_TRACKS = 64;
  const MAX_DOM_SUBTITLE_URL_LENGTH = 4096;

  function extractSubtitleTracks(video) {
    const tracks = [];
    const seen = new Set();
    if (!video || typeof video.querySelectorAll !== 'function') return tracks;

    const trackElements = video.querySelectorAll('track');
    for (const track of trackElements) {
      if (tracks.length >= MAX_DOM_SUBTITLE_TRACKS) break;
      const rawKind = track.getAttribute('kind') || track.kind || 'subtitles';
      const kind = normalizeText(rawKind).toLowerCase() || 'subtitles';
      if (kind !== 'subtitles' && kind !== 'captions') continue;

      const rawSrc = (track.getAttribute('src') || track.src || '').trim();
      if (!rawSrc || /[\u0000-\u001f]/.test(rawSrc)) continue;

      let resolvedUrl = '';
      try {
        const parsed = new URL(rawSrc, location.href);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        if (parsed.username || parsed.password) continue;
        if (/[\u0000-\u001f]/.test(parsed.href) || parsed.href.length > MAX_DOM_SUBTITLE_URL_LENGTH) {
          continue;
        }
        resolvedUrl = parsed.href;
      } catch {
        continue;
      }

      if (seen.has(resolvedUrl)) continue;
      seen.add(resolvedUrl);

      const lang = normalizeText(track.getAttribute('srclang') || track.srclang || '');
      const label =
        normalizeText(track.getAttribute('label') || track.label || '') ||
        lang ||
        (kind === 'captions' ? 'Captions' : 'Subtitles');
      const isDefault = track.hasAttribute('default') || Boolean(track.default);
      const idSlug = (lang || kind).toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'sub';

      tracks.push({
        id: `dom_sub_${tracks.length}_${idSlug}`,
        lang,
        label,
        url: resolvedUrl,
        kind,
        ...(isDefault ? { isDefault: true } : {})
      });
    }

    return tracks;
  }

  function scanVideos() {
    const videos = [];
    const seen = new Set();
    let hasBlobVideo = false;
    let activeMeta = null;

    const videoElements = collectVideosRecursive(document);
    const activeVideo = pickActiveVideo(videoElements);

    for (const video of videoElements) {
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
      const isPlaying = !video.paused && !video.ended && video.readyState > 2;
      const poster = video.poster || null;
      const frameThumbnail = captureVideoFrame(video);
      const videoTitle = extractTitleForVideo(video);
      const subtitleTracks = extractSubtitleTracks(video);

      if (video === activeVideo) {
        activeMeta = {
          width,
          height,
          duration,
          isPlaying,
          poster,
          frameThumbnail,
          ...(videoTitle ? { title: videoTitle } : {}),
          ...(subtitleTracks.length > 0 ? { subtitleTracks } : {})
        };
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
          frameThumbnail,
          ...(videoTitle ? { title: videoTitle } : {}),
          subtitleTracks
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
          activeTitle: getQuickActiveTitle(),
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
          pageTitle: getSafePageTitle(),
          activeTitle: getQuickActiveTitle()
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
        if (t && (t.tagName === 'VIDEO' || t.tagName === 'SOURCE' || t.tagName === 'TRACK')) return true;
        continue;
      }
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'VIDEO' || node.tagName === 'SOURCE' || node.tagName === 'TRACK') return true;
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
    if (titleObserver) {
      try {
        titleObserver.disconnect();
      } catch {
        // Ignore
      }
      titleObserver = null;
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
  document.addEventListener('playing', notifyBackground, listenerOptions);
  document.addEventListener('loadedmetadata', notifyBackground, listenerOptions);
  document.addEventListener('loadeddata', notifyBackground, listenerOptions);
  document.addEventListener('seeked', notifyBackground, listenerOptions);
  window.addEventListener('popstate', notifyBackground, { signal: listenerController.signal });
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

    if (document.head) {
      let lastObservedTitle = document.title;
      titleObserver = new MutationObserver(() => {
        if (document.title !== lastObservedTitle) {
          lastObservedTitle = document.title;
          notifyBackground();
        }
      });
      titleObserver.observe(document.head, {
        childList: true,
        characterData: true,
        subtree: true
      });
    }
  }

  chrome.runtime.onMessage.addListener(handleMessage);

  // Initial lightweight scan on idle
  notifyBackground();
})();

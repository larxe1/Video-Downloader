(() => {
  try {
    if (window.__fvdPageHookInstalled) return;
    window.__fvdPageHookInstalled = true;

    const MAX_SNIFF_BYTES = 4096;
    const MAX_SNIFF_CONTENT_LENGTH = 8 * 1024 * 1024;
    const MAX_SNIFFED_URLS = 200;
    const MAX_MSE_BYTES_PER_STREAM = 50 * 1024 * 1024;
    const MAX_EXPORT_CHUNK_RAW_BYTES = 192 * 1024; // 192 KB raw == 262,144 bytes base64
    const MSE_NOTIFY_THROTTLE_MS = 500;

    const sniffedUrls = new Set();
    let hasActiveDrm = false;
    let activeDrmKeySystem = null;
    let lastRequestedKeySystem = null;
    const drmMediaElements = new Set();

    let streamCounter = 0;
    const mediaSourceToStream = new WeakMap();
    const sourceBufferToInfo = new WeakMap();
    const activeStreams = new Map(); // streamId -> streamState

    function postToContent(type, payload) {
      try {
        window.postMessage({ __fvd: true, type, payload }, '*');
      } catch {
        // Ignore postMessage failures on restricted contexts
      }
    }

    function postRawMessage(msg) {
      try {
        window.postMessage(msg, '*');
      } catch {
        // Ignore postMessage failures
      }
    }

    function resolveAbsoluteUrl(rawUrl) {
      try {
        return new URL(String(rawUrl || ''), location.href).href;
      } catch {
        return '';
      }
    }

    function sniffManifestText(url, text, contentType) {
      try {
        if (!url || !text) return;
        const absUrl = resolveAbsoluteUrl(url);
        if (!absUrl || (!absUrl.startsWith('http://') && !absUrl.startsWith('https://'))) return;
        if (sniffedUrls.has(absUrl)) return;

        const trimmed = text.replace(/^\uFEFF/, '').trimStart();
        let kind = null;
        if (trimmed.startsWith('#EXTM3U')) {
          kind = 'hls';
        } else if (trimmed.startsWith('<MPD') || (trimmed.startsWith('<?xml') && trimmed.includes('<MPD'))) {
          kind = 'dash';
        }
        if (!kind) return;

        if (sniffedUrls.size >= MAX_SNIFFED_URLS) {
          const first = sniffedUrls.values().next().value;
          if (first) sniffedUrls.delete(first);
        }
        sniffedUrls.add(absUrl);

        const mime = String(contentType || '').split(';')[0].trim().toLowerCase() ||
          (kind === 'hls' ? 'application/vnd.apple.mpegurl' : 'application/dash+xml');

        postToContent('FVD_MANIFEST_SNIFFED', {
          url: absUrl,
          kind,
          mimeType: mime
        });
      } catch {
        // Never break host page
      }
    }

    function shouldInspectFetchResponse(url, contentType, contentLength) {
      if (contentLength > MAX_SNIFF_CONTENT_LENGTH) return false;
      const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
      if (
        mime.startsWith('image/') ||
        mime.startsWith('font/') ||
        mime.startsWith('text/html') ||
        mime === 'text/css' ||
        mime === 'application/javascript' ||
        mime === 'text/javascript' ||
        mime === 'application/json' ||
        mime === 'video/mp2t'
      ) {
        return false;
      }

      if (
        mime.includes('mpegurl') ||
        mime === 'application/dash+xml' ||
        mime === 'application/xml' ||
        mime === 'text/xml' ||
        mime === 'text/plain' ||
        mime === '' ||
        mime === 'application/octet-stream' ||
        mime === 'binary/octet-stream'
      ) {
        return true;
      }

      const lowerUrl = String(url || '').toLowerCase();
      return lowerUrl.includes('.m3u8') || lowerUrl.includes('.mpd') || lowerUrl.includes('manifest') || lowerUrl.includes('playlist');
    }

    // --- 1. Hook window.fetch (ALWAYS clone, bounded prefix read) ---
    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch;
      window.fetch = function (...args) {
        const fetchPromise = origFetch.apply(this, args);
        try {
          if (fetchPromise && typeof fetchPromise.then === 'function') {
            fetchPromise.then((response) => {
              try {
                if (!response || typeof response.clone !== 'function') return;
                if (response.type === 'opaque') return;

                const reqArg = args[0];
                const reqUrl = typeof reqArg === 'string'
                  ? reqArg
                  : (reqArg && typeof reqArg.url === 'string' ? reqArg.url : '');
                const finalUrl = response.url || reqUrl;
                const contentType = response.headers?.get('content-type') || '';
                const contentLength = Number(response.headers?.get('content-length') || 0);

                if (!shouldInspectFetchResponse(finalUrl, contentType, contentLength)) return;

                const cloned = response.clone();
                if (cloned.body && typeof cloned.body.getReader === 'function') {
                  const reader = cloned.body.getReader();
                  const chunks = [];
                  let total = 0;

                  const pump = () => reader.read().then(({ done, value }) => {
                    try {
                      if (value && value.byteLength > 0) {
                        const remaining = MAX_SNIFF_BYTES - total;
                        if (remaining > 0) {
                          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
                          total += Math.min(value.byteLength, remaining);
                        }
                      }
                      if (done || total >= MAX_SNIFF_BYTES) {
                        reader.cancel().catch(() => {});
                        if (total > 0) {
                          const merged = new Uint8Array(total);
                          let offset = 0;
                          for (const c of chunks) {
                            merged.set(c, offset);
                            offset += c.byteLength;
                          }
                          const prefix = new TextDecoder('utf-8', { fatal: false }).decode(merged);
                          sniffManifestText(finalUrl, prefix, contentType);
                        }
                        return;
                      }
                      return pump();
                    } catch {
                      reader.cancel().catch(() => {});
                    }
                  }).catch(() => {});

                  pump();
                } else if (typeof cloned.text === 'function' && contentLength > 0 && contentLength <= 512 * 1024) {
                  cloned.text().then((txt) => {
                    sniffManifestText(finalUrl, txt.slice(0, MAX_SNIFF_BYTES), contentType);
                  }).catch(() => {});
                }
              } catch {
                // Ignore clone/sniff failures
              }
            }, () => {
              // Ignore rejected fetch
            });
          }
        } catch {
          // Ignore hook error
        }
        return fetchPromise;
      };
    }

    // --- 2. Hook XMLHttpRequest.prototype.open & send ---
    if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
      const origXhrOpen = XMLHttpRequest.prototype.open;
      const origXhrSend = XMLHttpRequest.prototype.send;

      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        try {
          this.__fvdUrl = typeof url === 'string' ? url : String(url || '');
        } catch {
          // Ignore
        }
        return origXhrOpen.call(this, method, url, ...rest);
      };

      XMLHttpRequest.prototype.send = function (...args) {
        try {
          this.addEventListener('load', function () {
            try {
              if (this.responseType !== '' && this.responseType !== 'text') return;
              const text = this.responseText;
              if (!text || text.length > MAX_SNIFF_CONTENT_LENGTH) return;
              const url = this.responseURL || this.__fvdUrl || '';
              const contentType = this.getResponseHeader?.('content-type') || '';
              sniffManifestText(url, text.slice(0, MAX_SNIFF_BYTES), contentType);
            } catch {
              // Ignore
            }
          }, { once: true });
        } catch {
          // Ignore
        }
        return origXhrSend.apply(this, args);
      };
    }

    // --- 3. Accurate EME DRM Detection ---
    function dropAllMseBuffers() {
      for (const stream of activeStreams.values()) {
        stream.disabled = true;
        stream.startedAtZero = false;
        stream.videoChunks = [];
        stream.audioChunks = [];
        stream.totalBytes = 0;
        if (stream.notifyTimer) {
          clearTimeout(stream.notifyTimer);
          stream.notifyTimer = null;
        }
      }
    }

    function markDrmActive(el, keySystem) {
      if (el) drmMediaElements.add(el);
      const resolvedKeySystem = keySystem || lastRequestedKeySystem || null;
      if (!hasActiveDrm || (resolvedKeySystem && resolvedKeySystem !== activeDrmKeySystem)) {
        hasActiveDrm = true;
        activeDrmKeySystem = resolvedKeySystem;
        dropAllMseBuffers();
        postToContent('FVD_DRM_STATE', {
          hasActiveDrm: true,
          ...(resolvedKeySystem ? { keySystem: resolvedKeySystem } : {})
        });
      }
    }

    function refreshDrmStateAfterElementReset(el) {
      try {
        if (el) drmMediaElements.delete(el);
        for (const tracked of Array.from(drmMediaElements)) {
          if (!tracked || (!tracked.isConnected && !tracked.mediaKeys)) {
            drmMediaElements.delete(tracked);
          }
        }
        if (drmMediaElements.size === 0 && hasActiveDrm) {
          hasActiveDrm = false;
          activeDrmKeySystem = null;
          postToContent('FVD_DRM_STATE', { hasActiveDrm: false });
        }
      } catch {
        // Ignore
      }
    }

    // Capture keySystem label from requestMediaKeySystemAccess WITHOUT marking DRM active
    if (typeof navigator !== 'undefined' && navigator.requestMediaKeySystemAccess) {
      const origRequestAccess = navigator.requestMediaKeySystemAccess.bind(navigator);
      navigator.requestMediaKeySystemAccess = function (keySystem, supportedConfigurations) {
        try {
          if (typeof keySystem === 'string' && keySystem) {
            lastRequestedKeySystem = keySystem;
          }
        } catch {
          // Ignore
        }
        return origRequestAccess(keySystem, supportedConfigurations);
      };
    }

    if (typeof MediaKeySystemAccess !== 'undefined' && MediaKeySystemAccess.prototype?.createMediaKeys) {
      const origCreateMediaKeys = MediaKeySystemAccess.prototype.createMediaKeys;
      MediaKeySystemAccess.prototype.createMediaKeys = function () {
        const ks = this.keySystem;
        return origCreateMediaKeys.apply(this, arguments).then((mediaKeys) => {
          try {
            if (mediaKeys && ks) {
              Object.defineProperty(mediaKeys, '__fvdKeySystem', {
                value: ks,
                configurable: true
              });
            }
          } catch {
            // Ignore
          }
          return mediaKeys;
        });
      };
    }

    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype?.setMediaKeys) {
      const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
      HTMLMediaElement.prototype.setMediaKeys = function (mediaKeys) {
        try {
          if (mediaKeys) {
            const ks = mediaKeys.__fvdKeySystem || lastRequestedKeySystem;
            markDrmActive(this, ks);
          } else {
            refreshDrmStateAfterElementReset(this);
          }
        } catch {
          // Ignore
        }
        return origSetMediaKeys.apply(this, arguments);
      };
    }

    document.addEventListener('encrypted', (event) => {
      try {
        markDrmActive(event.target, lastRequestedKeySystem);
      } catch {
        // Ignore
      }
    }, true);

    document.addEventListener('loadstart', (event) => {
      try {
        const target = event.target;
        if (target && typeof HTMLMediaElement !== 'undefined' && target instanceof HTMLMediaElement) {
          if (!target.mediaKeys && drmMediaElements.has(target)) {
            refreshDrmStateAfterElementReset(target);
          }
        }
      } catch {
        // Ignore
      }
    }, true);

    // --- 4. Bounded Non-DRM MediaSource / SourceBuffer Capture ---
    function getOrCreateStream(mediaSource) {
      let stream = mediaSourceToStream.get(mediaSource);
      if (!stream) {
        streamCounter += 1;
        stream = {
          streamId: `mse_${streamCounter}_${Date.now().toString(36)}`,
          hasVideo: false,
          hasAudio: false,
          videoMime: '',
          audioMime: '',
          videoChunks: [],
          audioChunks: [],
          totalBytes: 0,
          startedAtZero: !hasActiveDrm,
          disabled: hasActiveDrm,
          lastNotifiedAt: 0,
          notifyTimer: null
        };
        mediaSourceToStream.set(mediaSource, stream);
        activeStreams.set(stream.streamId, stream);
      }
      return stream;
    }

    function emitStreamUpdate(stream) {
      stream.lastNotifiedAt = Date.now();
      stream.notifyTimer = null;
      if (stream.disabled || hasActiveDrm) return;
      if (!stream.hasVideo && !stream.hasAudio) return;
      postToContent('FVD_MSE_STREAM', {
        streamId: stream.streamId,
        hasVideo: stream.hasVideo,
        hasAudio: stream.hasAudio,
        videoMime: stream.videoMime,
        audioMime: stream.audioMime,
        totalBytes: stream.totalBytes,
        startedAtZero: stream.startedAtZero
      });
    }

    function scheduleStreamUpdate(stream) {
      if (stream.disabled || hasActiveDrm) return;
      const elapsed = Date.now() - stream.lastNotifiedAt;
      if (elapsed >= MSE_NOTIFY_THROTTLE_MS) {
        if (stream.notifyTimer) {
          clearTimeout(stream.notifyTimer);
          stream.notifyTimer = null;
        }
        emitStreamUpdate(stream);
        return;
      }
      if (!stream.notifyTimer) {
        stream.notifyTimer = setTimeout(() => {
          try {
            emitStreamUpdate(stream);
          } catch {
            // Ignore
          }
        }, MSE_NOTIFY_THROTTLE_MS - elapsed);
      }
    }

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const origCreateObjectUrl = URL.createObjectURL;
      URL.createObjectURL = function (obj) {
        const result = origCreateObjectUrl.apply(this, arguments);
        try {
          if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource) {
            getOrCreateStream(obj);
          }
        } catch {
          // Ignore
        }
        return result;
      };
    }

    if (typeof MediaSource !== 'undefined' && MediaSource.prototype?.addSourceBuffer) {
      const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
      MediaSource.prototype.addSourceBuffer = function (mimeType) {
        const sb = origAddSourceBuffer.call(this, mimeType);
        try {
          const stream = getOrCreateStream(this);
          const lower = String(mimeType || '').toLowerCase();
          let track = 'video';
          if (lower.startsWith('audio/')) {
            track = 'audio';
            stream.hasAudio = true;
            if (!stream.audioMime) stream.audioMime = String(mimeType || '');
          } else {
            track = 'video';
            stream.hasVideo = true;
            if (!stream.videoMime) stream.videoMime = String(mimeType || '');
          }
          sourceBufferToInfo.set(sb, { stream, track });
          scheduleStreamUpdate(stream);
        } catch {
          // Never interfere with host playback
        }
        return sb;
      };
    }

    if (typeof SourceBuffer !== 'undefined' && SourceBuffer.prototype?.appendBuffer) {
      const origAppendBuffer = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function (data) {
        const result = origAppendBuffer.apply(this, arguments);
        try {
          const info = sourceBufferToInfo.get(this);
          if (!info) return result;
          const { stream, track } = info;
          if (stream.disabled || hasActiveDrm) {
            if (hasActiveDrm && !stream.disabled) {
              dropAllMseBuffers();
            }
            return result;
          }

          let bytes = null;
          if (data instanceof ArrayBuffer) {
            bytes = new Uint8Array(data.slice(0));
          } else if (ArrayBuffer.isView(data)) {
            bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
          }
          if (!bytes || bytes.byteLength === 0) return result;

          if (stream.totalBytes + bytes.byteLength > MAX_MSE_BYTES_PER_STREAM) {
            // Drop buffering cleanly when 50 MB cap is exceeded
            stream.disabled = true;
            stream.startedAtZero = false;
            stream.videoChunks = [];
            stream.audioChunks = [];
            stream.totalBytes = 0;
            if (stream.notifyTimer) {
              clearTimeout(stream.notifyTimer);
              stream.notifyTimer = null;
            }
            return result;
          }

          if (track === 'audio') {
            stream.audioChunks.push(bytes);
          } else {
            stream.videoChunks.push(bytes);
          }
          stream.totalBytes += bytes.byteLength;
          scheduleStreamUpdate(stream);
        } catch {
          // Never break host page
        }
        return result;
      };
    }

    // --- 5. Export MSE Chunks to content.js ---
    function uint8ToBase64(u8) {
      const CHUNK = 0x8000;
      let binary = '';
      for (let i = 0; i < u8.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
      }
      return btoa(binary);
    }

    function sliceTrackChunks(chunks, maxBytes) {
      const pieces = [];
      let total = 0;
      for (const c of chunks) total += c.byteLength;
      if (total === 0) return pieces;

      // Concatenate into bounded slices <= maxBytes without allocating more than existing buffer
      let pending = [];
      let pendingBytes = 0;
      const flush = () => {
        if (pendingBytes === 0) return;
        const merged = new Uint8Array(pendingBytes);
        let offset = 0;
        for (const p of pending) {
          merged.set(p, offset);
          offset += p.byteLength;
        }
        pieces.push(merged);
        pending = [];
        pendingBytes = 0;
      };

      for (const chunk of chunks) {
        let pos = 0;
        while (pos < chunk.byteLength) {
          const take = Math.min(maxBytes - pendingBytes, chunk.byteLength - pos);
          pending.push(chunk.subarray(pos, pos + take));
          pendingBytes += take;
          pos += take;
          if (pendingBytes >= maxBytes) {
            flush();
          }
        }
      }
      flush();
      return pieces;
    }

    window.addEventListener('message', (event) => {
      try {
        if (event.source !== window || !event.data || event.data.__fvd_req !== true) return;
        if (event.data.type !== 'FVD_EXPORT_MSE') return;

        const { reqId, streamId } = event.data;
        const stream = activeStreams.get(streamId);

        if (
          !stream ||
          stream.disabled ||
          hasActiveDrm ||
          (stream.videoChunks.length === 0 && stream.audioChunks.length === 0)
        ) {
          postRawMessage({
            __fvd: true,
            type: 'FVD_MSE_EXPORT_CHUNK',
            reqId,
            track: 'video',
            seq: 0,
            dataBase64: '',
            done: true,
            error: hasActiveDrm
              ? 'DRM-protected stream cannot be exported'
              : 'MSE stream buffer is unavailable or exceeded the 50 MB capture limit'
          });
          return;
        }

        const outChunks = [];
        for (const piece of sliceTrackChunks(stream.videoChunks, MAX_EXPORT_CHUNK_RAW_BYTES)) {
          outChunks.push({ track: 'video', bytes: piece });
        }
        for (const piece of sliceTrackChunks(stream.audioChunks, MAX_EXPORT_CHUNK_RAW_BYTES)) {
          outChunks.push({ track: 'audio', bytes: piece });
        }

        if (outChunks.length === 0) {
          postRawMessage({
            __fvd: true,
            type: 'FVD_MSE_EXPORT_CHUNK',
            reqId,
            track: 'video',
            seq: 0,
            dataBase64: '',
            done: true,
            error: 'No buffered MSE data available'
          });
          return;
        }

        for (let i = 0; i < outChunks.length; i++) {
          const item = outChunks[i];
          postRawMessage({
            __fvd: true,
            type: 'FVD_MSE_EXPORT_CHUNK',
            reqId,
            track: item.track,
            seq: i,
            dataBase64: uint8ToBase64(item.bytes),
            done: i === outChunks.length - 1
          });
        }
      } catch (err) {
        try {
          if (event?.data?.reqId) {
            postRawMessage({
              __fvd: true,
              type: 'FVD_MSE_EXPORT_CHUNK',
              reqId: event.data.reqId,
              track: 'video',
              seq: 0,
              dataBase64: '',
              done: true,
              error: err?.message || 'MSE export failed'
            });
          }
        } catch {
          // Ignore
        }
      }
    });
  } catch {
    // Top-level safety net so host webpage is never impacted
  }
})();

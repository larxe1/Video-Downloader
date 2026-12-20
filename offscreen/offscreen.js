import { parseM3u8 } from '../background/media-utils.js';
import { parseMpd } from '../background/dash-utils.js';
import { transmuxTsToMp4 } from './ts-to-mp4.js';
import { defragmentFmp4ToMp4, isNonFragmentedMp4 } from './fmp4-to-mp4.js';

const activeJobs = new Map();
const activeBlobUrls = new Map();

const MAX_COMPANION_CHUNK_BYTES = 384 * 1024; // 384 KB raw (~512 KB base64, well below 1 MB native msg limit)
const FETCH_CONCURRENCY = 4;
const MAX_BUFFERED_SEGMENTS = 8;

/**
 * Parse an HLS IV string (0x...) or build a 16-byte big-endian IV from segment sequence.
 * @param {string|null} ivHex
 * @param {number} sequence
 * @returns {Uint8Array}
 */
function buildAesIv(ivHex, sequence) {
  const iv = new Uint8Array(16);
  if (ivHex && /^0x[0-9a-f]+$/i.test(ivHex)) {
    const clean = ivHex.slice(2).padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) {
      iv[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return iv;
  }
  const view = new DataView(iv.buffer);
  view.setUint32(12, sequence >>> 0, false);
  return iv;
}

/**
 * Encode a Uint8Array (<= 384 KB) to base64 safely without stack overflow.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function uint8ToBase64(bytes) {
  const SLICE = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += SLICE) {
    const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
    parts.push(String.fromCharCode.apply(null, sub));
  }
  return btoa(parts.join(''));
}

/**
 * Split a baseFilename (possibly containing subfolder/file.ext) into clean companion filename + subfolder.
 * @param {string} baseFilename
 * @param {string} [explicitSubfolder]
 * @returns {{ filename: string, subfolder: string }}
 */
function resolveCompanionTarget(baseFilename, explicitSubfolder = '') {
  const normalized = String(baseFilename || 'video.mp4').replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const derivedFolder = slashIdx >= 0 ? normalized.slice(0, slashIdx) : '';
  const rawLeaf = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const stripped = rawLeaf.replace(/\.(mp4|ts|m4s|m4a|webm|mpd)$/i, '').trim() || 'video';
  const filename = `${stripped}.mp4`;
  const subfolder = (typeof explicitSubfolder === 'string' && explicitSubfolder.trim())
    ? explicitSubfolder.trim()
    : derivedFolder;
  return { filename, subfolder };
}

/**
 * Ensure final filename for browser downloads always ends with the desired extension.
 * @param {string} baseFilename
 * @param {string} ext
 * @returns {string}
 */
function withExtension(baseFilename, ext = 'mp4') {
  const cleanExt = String(ext || 'mp4').replace(/^\./, '').toLowerCase() || 'mp4';
  const stripped = String(baseFilename || 'video').replace(/\.(mp4|ts|m4s|m4a|webm|mpd)$/i, '');
  return `${stripped}.${cleanExt}`;
}

/**
 * Fetch an ArrayBuffer with abort support, cookies, and optional HTTP byte-range support.
 * @param {string} url
 * @param {AbortSignal} signal
 * @param {{ offset: number, length: number } | null} [byteRange]
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchBuffer(url, signal, byteRange = null) {
  const headers = {};
  if (byteRange && Number.isFinite(byteRange.offset) && Number.isFinite(byteRange.length) && byteRange.length > 0) {
    const end = byteRange.offset + byteRange.length - 1;
    headers.Range = `bytes=${byteRange.offset}-${end}`;
  }

  const res = await fetch(url, { credentials: 'include', headers, signal });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} while downloading segment`);
  }
  const buf = await res.arrayBuffer();

  // If the origin ignored the Range header and returned the full 200 resource, slice the requested byte range
  if (
    byteRange &&
    res.status === 200 &&
    Number.isFinite(byteRange.offset) &&
    Number.isFinite(byteRange.length) &&
    buf.byteLength > byteRange.length &&
    byteRange.offset + byteRange.length <= buf.byteLength
  ) {
    return buf.slice(byteRange.offset, byteRange.offset + byteRange.length);
  }

  return buf;
}

/**
 * Fetch and parse an M3U8 playlist, automatically resolving master playlists to the best variant
 * while also returning any associated separate audio URI from the master playlist.
 *
 * @param {string} url
 * @param {AbortSignal} signal
 * @returns {Promise<{ playlist: object, masterAudioUri: string|null }>}
 */
async function resolveMediaPlaylist(url, signal) {
  const res = await fetch(url, { credentials: 'include', signal });
  if (!res.ok) {
    throw new Error(`Could not load stream playlist (HTTP ${res.status})`);
  }
  const text = await res.text();
  const parsed = parseM3u8(text, res.url || url);

  if (parsed.type === 'master') {
    if (!parsed.variants.length) {
      throw new Error('No playable video streams found in playlist.');
    }
    const best = parsed.variants[0];
    const masterAudioUri = best.audioUri || null;
    const subRes = await fetch(best.url, { credentials: 'include', signal });
    if (!subRes.ok) {
      throw new Error(`Could not load quality stream (HTTP ${subRes.status})`);
    }
    const subText = await subRes.text();
    const subParsed = parseM3u8(subText, subRes.url || best.url);
    if (subParsed.type !== 'media') {
      throw new Error('Nested playlist did not contain video segments.');
    }
    return { playlist: subParsed, masterAudioUri };
  }

  return { playlist: parsed, masterAudioUri: null };
}

/**
 * Build a stable cache key for an init segment descriptor.
 * @param {{ uri: string, byteRange?: { offset: number, length: number } | null } | null} initSeg
 * @returns {string}
 */
function initSegmentKey(initSeg) {
  if (!initSeg || !initSeg.uri) return '';
  if (initSeg.byteRange) {
    return `${initSeg.uri}|${initSeg.byteRange.offset}:${initSeg.byteRange.length}`;
  }
  return initSeg.uri;
}

/**
 * Send a buffer to the Native Companion via Service Worker in <= 384 KB chunks, awaiting acks for backpressure.
 */
async function streamBufferToCompanion({ jobId, track, partIndex, buffer, seqState, signal }) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_COMPANION_CHUNK_BYTES) {
    if (signal.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }
    const slice = bytes.subarray(offset, Math.min(offset + MAX_COMPANION_CHUNK_BYTES, bytes.byteLength));
    const seq = seqState.next++;
    const res = await chrome.runtime.sendMessage({
      type: 'COMPANION_CHUNK',
      jobId,
      track,
      partIndex,
      seq,
      dataBase64: uint8ToBase64(slice)
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Native Companion rejected media chunk.');
    }
  }
}

/**
 * Download and decrypt an HLS playlist's segments with concurrency + ordered consumption.
 * Calls `onSegmentReady({ index, partIndex, initSegment, data })` in strict segment index order.
 */
async function downloadPlaylistOrdered({
  playlist,
  signal,
  initCache,
  keyCache,
  onSegmentFetched,
  onSegmentReady
}) {
  const segments = playlist.segments;
  const total = segments.length;
  if (total === 0) return;

  const getAesCryptoKey = async (keyUri) => {
    if (keyCache.has(keyUri)) return keyCache.get(keyUri);
    const promise = (async () => {
      const rawKey = await fetchBuffer(keyUri, signal);
      return crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
    })();
    keyCache.set(keyUri, promise);
    return promise;
  };

  const getInitBuffer = async (initDesc) => {
    const key = initSegmentKey(initDesc);
    if (!key) return null;
    if (initCache.has(key)) return initCache.get(key);
    const promise = fetchBuffer(initDesc.uri, signal, initDesc.byteRange || null);
    initCache.set(key, promise);
    return promise;
  };

  const readyBuffer = new Map();
  let nextFetchIdx = 0;
  let nextConsumeIdx = 0;
  let workerError = null;
  let notifyConsumer = null;
  let notifyWorkers = null;

  const wakeConsumer = () => {
    if (notifyConsumer) {
      const fn = notifyConsumer;
      notifyConsumer = null;
      fn();
    }
  };

  const wakeWorkers = () => {
    if (notifyWorkers) {
      const fn = notifyWorkers;
      notifyWorkers = null;
      fn();
    }
  };

  const worker = async () => {
    while (!signal.aborted && !workerError) {
      // Backpressure: pause fetching if sliding window is full
      while (readyBuffer.size >= MAX_BUFFERED_SEGMENTS && !signal.aborted && !workerError) {
        await new Promise((resolve) => {
          notifyWorkers = resolve;
          setTimeout(resolve, 40);
        });
      }
      if (signal.aborted || workerError) return;

      const idx = nextFetchIdx++;
      if (idx >= total) return;

      const seg = segments[idx];
      try {
        let data = await fetchBuffer(seg.uri, signal, seg.byteRange || null);

        if (seg.key && seg.key.method === 'AES-128') {
          const cryptoKey = await getAesCryptoKey(seg.key.uri);
          const iv = buildAesIv(seg.key.iv, seg.sequence);
          data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
        }

        const initDesc = seg.initSegment || (playlist.initSegmentUri ? { uri: playlist.initSegmentUri, byteRange: null } : null);
        const initBuffer = initDesc ? await getInitBuffer(initDesc) : null;

        readyBuffer.set(idx, {
          index: idx,
          partIndex: Number.isInteger(seg.partIndex) ? seg.partIndex : 0,
          initKey: initSegmentKey(initDesc),
          initBuffer,
          data
        });

        onSegmentFetched(data.byteLength);
        wakeConsumer();
      } catch (err) {
        workerError = err;
        wakeConsumer();
        wakeWorkers();
        return;
      }
    }
  };

  const consumer = async () => {
    while (nextConsumeIdx < total) {
      if (signal.aborted) {
        throw new DOMException('Cancelled', 'AbortError');
      }
      if (workerError) {
        throw workerError;
      }
      if (!readyBuffer.has(nextConsumeIdx)) {
        await new Promise((resolve) => {
          notifyConsumer = resolve;
          setTimeout(resolve, 40);
        });
        continue;
      }

      const item = readyBuffer.get(nextConsumeIdx);
      readyBuffer.delete(nextConsumeIdx);
      nextConsumeIdx++;
      wakeWorkers();

      await onSegmentReady(item);
    }
  };

  const workersPromise = Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, total) }, () => worker())
  );

  await Promise.all([workersPromise, consumer()]);
  if (workerError) throw workerError;
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
}

/**
 * Download a DASH track's init segment + media segments in order.
 */
async function downloadDashTrackOrdered({
  track,
  signal,
  onSegmentFetched,
  onSegmentReady
}) {
  if (track.initSegment && track.initSegment.uri) {
    const initBuf = await fetchBuffer(track.initSegment.uri, signal, track.initSegment.byteRange || null);
    onSegmentFetched(initBuf.byteLength, false);
    await onSegmentReady({ isInit: true, data: initBuf });
  }

  const segments = track.segments || [];
  const total = segments.length;
  if (total === 0) return;

  const readyBuffer = new Map();
  let nextFetchIdx = 0;
  let nextConsumeIdx = 0;
  let workerError = null;
  let notifyConsumer = null;
  let notifyWorkers = null;

  const wakeConsumer = () => {
    if (notifyConsumer) {
      const fn = notifyConsumer;
      notifyConsumer = null;
      fn();
    }
  };

  const wakeWorkers = () => {
    if (notifyWorkers) {
      const fn = notifyWorkers;
      notifyWorkers = null;
      fn();
    }
  };

  const worker = async () => {
    while (!signal.aborted && !workerError) {
      while (readyBuffer.size >= MAX_BUFFERED_SEGMENTS && !signal.aborted && !workerError) {
        await new Promise((resolve) => {
          notifyWorkers = resolve;
          setTimeout(resolve, 40);
        });
      }
      if (signal.aborted || workerError) return;

      const idx = nextFetchIdx++;
      if (idx >= total) return;

      const seg = segments[idx];
      try {
        const data = await fetchBuffer(seg.uri, signal, seg.byteRange || null);
        readyBuffer.set(idx, { isInit: false, index: idx, data });
        onSegmentFetched(data.byteLength, true);
        wakeConsumer();
      } catch (err) {
        workerError = err;
        wakeConsumer();
        wakeWorkers();
        return;
      }
    }
  };

  const consumer = async () => {
    while (nextConsumeIdx < total) {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (workerError) throw workerError;
      if (!readyBuffer.has(nextConsumeIdx)) {
        await new Promise((resolve) => {
          notifyConsumer = resolve;
          setTimeout(resolve, 40);
        });
        continue;
      }

      const item = readyBuffer.get(nextConsumeIdx);
      readyBuffer.delete(nextConsumeIdx);
      nextConsumeIdx++;
      wakeWorkers();

      await onSegmentReady(item);
    }
  };

  const workersPromise = Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, total) }, () => worker())
  );

  await Promise.all([workersPromise, consumer()]);
  if (workerError) throw workerError;
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
}

async function runHlsDownload({
  jobId,
  url,
  audioUrl = null,
  baseFilename,
  useNativeCompanion = false,
  subfolder = ''
}) {
  const controller = new AbortController();
  activeJobs.set(jobId, controller);

  const sendProgress = (patch) => {
    chrome.runtime.sendMessage({
      type: 'HLS_PROGRESS',
      jobId,
      ...patch
    }).catch(() => {});
  };

  try {
    sendProgress({ status: 'preparing', progress: 0 });

    const { playlist: videoPlaylist, masterAudioUri } = await resolveMediaPlaylist(url, controller.signal);
    const effectiveAudioUrl = audioUrl || masterAudioUri || null;

    let audioPlaylist = null;
    if (effectiveAudioUrl && effectiveAudioUrl !== url) {
      const resolvedAudio = await resolveMediaPlaylist(effectiveAudioUrl, controller.signal);
      audioPlaylist = resolvedAudio.playlist;
    }

    if (videoPlaylist.drmProtected || audioPlaylist?.drmProtected) {
      throw new Error('This video uses DRM encryption and cannot be downloaded.');
    }

    if (!videoPlaylist.segments.length) {
      throw new Error('No video segments were found in this stream.');
    }

    const hasSeparateAudio = Boolean(audioPlaylist && audioPlaylist.segments.length > 0);
    if (!useNativeCompanion && hasSeparateAudio) {
      const canPureJsMux =
        (videoPlaylist.container === 'ts' && (audioPlaylist.container === 'ts' || audioPlaylist.container === 'aac')) ||
        (videoPlaylist.container === 'mp4' && audioPlaylist.container === 'mp4');
      if (!canPureJsMux) {
        throw new Error(
          'This video has a separate audio track in an unsupported container mix. Install or reconnect the FFmpeg Companion from the popup banner to download it with audio.'
        );
      }
    }

    const totalSegments = videoPlaylist.segments.length + (hasSeparateAudio ? audioPlaylist.segments.length : 0);

    let completedSegments = 0;
    let bytesDownloaded = 0;
    let lastReportTime = 0;

    const reportDownloadProgress = (addedBytes) => {
      completedSegments++;
      bytesDownloaded += addedBytes;
      const now = Date.now();
      if (now - lastReportTime >= 220 || completedSegments === totalSegments) {
        lastReportTime = now;
        sendProgress({
          status: 'downloading',
          totalSegments,
          completedSegments,
          bytesDownloaded,
          progress: Math.min(99, Math.round((completedSegments / totalSegments) * 100)),
          isLive: videoPlaylist.isLive
        });
      }
    };

    sendProgress({
      status: 'downloading',
      totalSegments,
      completedSegments: 0,
      bytesDownloaded: 0,
      progress: 0,
      isLive: videoPlaylist.isLive
    });

    const initCache = new Map();
    const keyCache = new Map();

    if (useNativeCompanion) {
      const target = resolveCompanionTarget(baseFilename, subfolder);
      const videoContainer = videoPlaylist.container === 'mp4' ? 'mp4' : 'ts';
      const audioContainer = hasSeparateAudio
        ? (audioPlaylist.container === 'mp4' ? 'mp4' : (audioPlaylist.container === 'aac' ? 'aac' : 'ts'))
        : undefined;

      const startRes = await chrome.runtime.sendMessage({
        type: 'COMPANION_START_JOB',
        jobId,
        filename: target.filename,
        subfolder: target.subfolder,
        videoContainer,
        hasAudio: hasSeparateAudio,
        audioContainer
      });
      if (!startRes?.ok) {
        throw new Error(startRes?.error || 'Could not start Native FFmpeg Companion job.');
      }

      const seqState = { next: 0 };

      // Stream video segments in order, writing each part's initSegment once at part start
      const writtenVideoPartInit = new Set();
      await downloadPlaylistOrdered({
        playlist: videoPlaylist,
        signal: controller.signal,
        initCache,
        keyCache,
        onSegmentFetched: reportDownloadProgress,
        onSegmentReady: async ({ partIndex, initKey, initBuffer, data }) => {
          if (initBuffer && !writtenVideoPartInit.has(`${partIndex}|${initKey}`)) {
            writtenVideoPartInit.add(`${partIndex}|${initKey}`);
            bytesDownloaded += initBuffer.byteLength;
            await streamBufferToCompanion({
              jobId,
              track: 'video',
              partIndex,
              buffer: initBuffer,
              seqState,
              signal: controller.signal
            });
          }
          await streamBufferToCompanion({
            jobId,
            track: 'video',
            partIndex,
            buffer: data,
            seqState,
            signal: controller.signal
          });
        }
      });

      // Stream separate audio playlist if present
      if (hasSeparateAudio) {
        const writtenAudioPartInit = new Set();
        await downloadPlaylistOrdered({
          playlist: audioPlaylist,
          signal: controller.signal,
          initCache,
          keyCache,
          onSegmentFetched: reportDownloadProgress,
          onSegmentReady: async ({ partIndex, initKey, initBuffer, data }) => {
            if (initBuffer && !writtenAudioPartInit.has(`${partIndex}|${initKey}`)) {
              writtenAudioPartInit.add(`${partIndex}|${initKey}`);
              bytesDownloaded += initBuffer.byteLength;
              await streamBufferToCompanion({
                jobId,
                track: 'audio',
                partIndex,
                buffer: initBuffer,
                seqState,
                signal: controller.signal
              });
            }
            await streamBufferToCompanion({
              jobId,
              track: 'audio',
              partIndex,
              buffer: data,
              seqState,
              signal: controller.signal
            });
          }
        });
      }

      sendProgress({
        status: 'remuxing',
        totalSegments,
        completedSegments,
        bytesDownloaded,
        progress: 100,
        note: 'Remuxing into faststart MP4 with FFmpeg...'
      });

      const finishRes = await chrome.runtime.sendMessage({
        type: 'COMPANION_FINISH_JOB',
        jobId
      });
      if (!finishRes?.ok) {
        throw new Error(finishRes?.error || 'Native FFmpeg Companion failed to finish remuxing.');
      }

      // Service Worker handles completion directly from COMPANION_FINISH_JOB; do NOT send HLS_READY.
      return;
    }

    // --- Pure-JS Fallback Path (no Native Companion) ---
    const videoPartsMap = new Map(); // partIndex -> { chunks: Uint8Array[], initWrittenKeys: Set }
    await downloadPlaylistOrdered({
      playlist: videoPlaylist,
      signal: controller.signal,
      initCache,
      keyCache,
      onSegmentFetched: reportDownloadProgress,
      onSegmentReady: async ({ partIndex, initKey, initBuffer, data }) => {
        let part = videoPartsMap.get(partIndex);
        if (!part) {
          part = { chunks: [], initWrittenKeys: new Set() };
          videoPartsMap.set(partIndex, part);
        }
        if (initBuffer && !part.initWrittenKeys.has(initKey)) {
          part.initWrittenKeys.add(initKey);
          part.chunks.push(new Uint8Array(initBuffer));
        }
        part.chunks.push(new Uint8Array(data));
      }
    });

    const audioPartsMap = new Map();
    let fallbackNote;
    if (hasSeparateAudio) {
      const canPureJsAudioMux =
        (videoPlaylist.container === 'ts' && (audioPlaylist.container === 'ts' || audioPlaylist.container === 'aac')) ||
        (videoPlaylist.container === 'mp4' && audioPlaylist.container === 'mp4');
      if (canPureJsAudioMux) {
        await downloadPlaylistOrdered({
          playlist: audioPlaylist,
          signal: controller.signal,
          initCache,
          keyCache,
          onSegmentFetched: reportDownloadProgress,
          onSegmentReady: async ({ partIndex, initKey, initBuffer, data }) => {
            let part = audioPartsMap.get(partIndex);
            if (!part) {
              part = { chunks: [], initWrittenKeys: new Set() };
              audioPartsMap.set(partIndex, part);
            }
            if (initBuffer && !part.initWrittenKeys.has(initKey)) {
              part.initWrittenKeys.add(initKey);
              part.chunks.push(new Uint8Array(initBuffer));
            }
            part.chunks.push(new Uint8Array(data));
          }
        });
      } else {
        fallbackNote = 'Separate audio track requires Native FFmpeg Companion; saved video track only.';
      }
    }

    sendProgress({
      status: 'assembling',
      totalSegments,
      completedSegments,
      bytesDownloaded,
      progress: 100,
      note: videoPlaylist.container === 'ts'
        ? 'Transmuxing MPEG-TS to faststart MP4...'
        : (videoPlaylist.container === 'mp4'
            ? 'Converting fragmented MP4 to faststart MP4...'
            : 'Assembling MP4...')
    });

    const sortedVideoParts = Array.from(videoPartsMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, p]) => ({ chunks: p.chunks }));

    const sortedAudioParts = Array.from(audioPartsMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, p]) => ({ chunks: p.chunks }));

    let blob;
    const finalFilename = withExtension(baseFilename, 'mp4');

    if (videoPlaylist.container === 'ts') {
      let mp4Bytes;
      try {
        mp4Bytes = transmuxTsToMp4({
          parts: sortedVideoParts,
          audioParts: sortedAudioParts.length > 0 ? sortedAudioParts : undefined
        });
      } catch (err) {
        throw new Error(
          `${err?.message || 'Pure-JS MPEG-TS transmuxing failed.'} Install the Native FFmpeg Companion for full codec support.`
        );
      }
      blob = new Blob([mp4Bytes], { type: 'video/mp4' });
    } else if (videoPlaylist.container === 'mp4') {
      let mp4Bytes = null;
      try {
        mp4Bytes = defragmentFmp4ToMp4({
          parts: sortedVideoParts,
          audioParts: sortedAudioParts.length > 0 ? sortedAudioParts : undefined
        });
      } catch (err) {
        const firstChunk = sortedVideoParts[0]?.chunks?.[0];
        if (sortedAudioParts.length === 0 && firstChunk && isNonFragmentedMp4(firstChunk)) {
          const allBuffers = [];
          for (const part of sortedVideoParts) {
            for (const chunk of part.chunks) {
              allBuffers.push(chunk);
            }
          }
          blob = new Blob(allBuffers, { type: 'video/mp4' });
        } else {
          throw new Error(
            `${err?.message || 'Pure-JS fragmented MP4 conversion failed.'} Install or reconnect the Native FFmpeg Companion from the popup banner for full stream support.`
          );
        }
      }
      if (mp4Bytes) {
        blob = new Blob([mp4Bytes], { type: 'video/mp4' });
      }
    } else {
      const allBuffers = [];
      for (const part of sortedVideoParts) {
        for (const chunk of part.chunks) {
          allBuffers.push(chunk);
        }
      }
      blob = new Blob(allBuffers, { type: 'video/mp4' });
    }

    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.set(jobId, blobUrl);

    chrome.runtime.sendMessage({
      type: 'HLS_READY',
      jobId,
      blobUrl,
      filename: finalFilename,
      byteLength: blob.size,
      note: fallbackNote
    }).catch(() => {});
  } catch (err) {
    if (err?.name === 'AbortError') {
      chrome.runtime.sendMessage({
        type: 'HLS_CANCELLED',
        jobId
      }).catch(() => {});
    } else {
      chrome.runtime.sendMessage({
        type: 'HLS_ERROR',
        jobId,
        error: err?.message || 'Failed to download video stream.'
      }).catch(() => {});
    }
  } finally {
    activeJobs.delete(jobId);
  }
}

async function runDashDownload({
  jobId,
  url,
  videoTrackId,
  audioTrackId,
  baseFilename,
  useNativeCompanion = false,
  subfolder = ''
}) {
  const controller = new AbortController();
  activeJobs.set(jobId, controller);

  const sendProgress = (patch) => {
    chrome.runtime.sendMessage({
      type: 'HLS_PROGRESS',
      jobId,
      ...patch
    }).catch(() => {});
  };

  try {
    sendProgress({ status: 'preparing', progress: 0 });

    const res = await fetch(url, { credentials: 'include', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Could not load DASH manifest (HTTP ${res.status})`);
    }
    const xmlText = await res.text();
    const parsed = parseMpd(xmlText, res.url || url);

    if (parsed.drmProtected) {
      const schemes = parsed.drmSchemes?.length ? ` (${parsed.drmSchemes.join(', ')})` : '';
      throw new Error(`This DASH stream is DRM-protected${schemes} and cannot be downloaded.`);
    }

    const videoTrack = videoTrackId
      ? parsed.videoTracks.find((t) => t.id === videoTrackId) || parsed.videoTracks[0]
      : parsed.videoTracks[0];

    if (!videoTrack || !videoTrack.segments.length) {
      throw new Error('No playable video tracks were found in this DASH manifest.');
    }

    const audioTrack = parsed.audioTracks.length > 0
      ? (audioTrackId
          ? parsed.audioTracks.find((t) => t.id === audioTrackId) || parsed.audioTracks[0]
          : parsed.audioTracks[0])
      : null;

    const hasSeparateAudio = Boolean(audioTrack && audioTrack.segments.length > 0);

    if (!useNativeCompanion && hasSeparateAudio) {
      const canPureJsDashMux =
        videoTrack.container === 'mp4' && audioTrack.container === 'mp4';
      if (!canPureJsDashMux) {
        throw new Error(
          'Native FFmpeg Companion is required to mux split DASH video and audio tracks into MP4. Run install-companion.bat to enable DASH downloads.'
        );
      }
    }

    const totalSegments = videoTrack.segments.length + (hasSeparateAudio ? audioTrack.segments.length : 0);
    let completedSegments = 0;
    let bytesDownloaded = 0;
    let lastReportTime = 0;

    const onSegmentFetched = (addedBytes, countSegment = true) => {
      if (countSegment) completedSegments++;
      bytesDownloaded += addedBytes;
      const now = Date.now();
      if (now - lastReportTime >= 220 || completedSegments === totalSegments) {
        lastReportTime = now;
        sendProgress({
          status: 'downloading',
          totalSegments,
          completedSegments,
          bytesDownloaded,
          progress: Math.min(99, Math.round((completedSegments / Math.max(1, totalSegments)) * 100)),
          isLive: parsed.isLive
        });
      }
    };

    sendProgress({
      status: 'downloading',
      totalSegments,
      completedSegments: 0,
      bytesDownloaded: 0,
      progress: 0,
      isLive: parsed.isLive
    });

    if (useNativeCompanion) {
      const target = resolveCompanionTarget(baseFilename, subfolder);
      const videoContainer = videoTrack.container === 'webm' ? 'webm' : 'mp4';
      const audioContainer = hasSeparateAudio
        ? (audioTrack.container === 'webm' ? 'webm' : 'm4a')
        : undefined;

      const startRes = await chrome.runtime.sendMessage({
        type: 'COMPANION_START_JOB',
        jobId,
        filename: target.filename,
        subfolder: target.subfolder,
        videoContainer,
        hasAudio: hasSeparateAudio,
        audioContainer
      });
      if (!startRes?.ok) {
        throw new Error(startRes?.error || 'Could not start Native FFmpeg Companion job.');
      }

      const seqState = { next: 0 };

      await downloadDashTrackOrdered({
        track: videoTrack,
        signal: controller.signal,
        onSegmentFetched,
        onSegmentReady: async ({ data }) => {
          await streamBufferToCompanion({
            jobId,
            track: 'video',
            partIndex: 0,
            buffer: data,
            seqState,
            signal: controller.signal
          });
        }
      });

      if (hasSeparateAudio) {
        await downloadDashTrackOrdered({
          track: audioTrack,
          signal: controller.signal,
          onSegmentFetched,
          onSegmentReady: async ({ data }) => {
            await streamBufferToCompanion({
              jobId,
              track: 'audio',
              partIndex: 0,
              buffer: data,
              seqState,
              signal: controller.signal
            });
          }
        });
      }

      sendProgress({
        status: 'remuxing',
        totalSegments,
        completedSegments,
        bytesDownloaded,
        progress: 100,
        note: 'Muxing DASH tracks into faststart MP4 with FFmpeg...'
      });

      const finishRes = await chrome.runtime.sendMessage({
        type: 'COMPANION_FINISH_JOB',
        jobId
      });
      if (!finishRes?.ok) {
        throw new Error(finishRes?.error || 'Native FFmpeg Companion failed to finish DASH muxing.');
      }

      return;
    }

    // Pure-JS DASH fallback (single-track or fMP4 video + fMP4 audio)
    const buffers = [];
    await downloadDashTrackOrdered({
      track: videoTrack,
      signal: controller.signal,
      onSegmentFetched,
      onSegmentReady: async ({ data }) => {
        buffers.push(new Uint8Array(data));
      }
    });

    const audioBuffers = [];
    if (hasSeparateAudio) {
      await downloadDashTrackOrdered({
        track: audioTrack,
        signal: controller.signal,
        onSegmentFetched,
        onSegmentReady: async ({ data }) => {
          audioBuffers.push(new Uint8Array(data));
        }
      });
    }

    sendProgress({
      status: 'assembling',
      totalSegments,
      completedSegments,
      bytesDownloaded,
      progress: 100,
      note: videoTrack.container === 'mp4' ? 'Converting fragmented MP4 to faststart MP4...' : undefined
    });

    const ext = videoTrack.container === 'webm' ? 'webm' : 'mp4';
    const mime = ext === 'webm' ? 'video/webm' : 'video/mp4';

    let blob;
    if (videoTrack.container === 'mp4') {
      let mp4Bytes = null;
      try {
        mp4Bytes = defragmentFmp4ToMp4({
          parts: [{ chunks: buffers }],
          audioParts: hasSeparateAudio ? [{ chunks: audioBuffers }] : undefined
        });
      } catch (err) {
        const firstChunk = buffers[0];
        if (!hasSeparateAudio && firstChunk && isNonFragmentedMp4(firstChunk)) {
          blob = new Blob(buffers, { type: mime });
        } else {
          throw new Error(
            `${err?.message || 'Pure-JS DASH fMP4 conversion failed.'} Install or reconnect the Native FFmpeg Companion from the popup banner for full DASH support.`
          );
        }
      }
      if (mp4Bytes) {
        blob = new Blob([mp4Bytes], { type: mime });
      }
    } else {
      blob = new Blob(buffers, { type: mime });
    }

    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.set(jobId, blobUrl);

    chrome.runtime.sendMessage({
      type: 'HLS_READY',
      jobId,
      blobUrl,
      filename: withExtension(baseFilename, ext),
      byteLength: blob.size
    }).catch(() => {});
  } catch (err) {
    if (err?.name === 'AbortError') {
      chrome.runtime.sendMessage({
        type: 'HLS_CANCELLED',
        jobId
      }).catch(() => {});
    } else {
      chrome.runtime.sendMessage({
        type: 'HLS_ERROR',
        jobId,
        error: err?.message || 'Failed to download DASH stream.'
      }).catch(() => {});
    }
  } finally {
    activeJobs.delete(jobId);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'OFFSCREEN_DOWNLOAD_HLS') {
    runHlsDownload(message);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OFFSCREEN_DOWNLOAD_DASH') {
    runDashDownload(message);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OFFSCREEN_CANCEL_HLS') {
    const controller = activeJobs.get(message.jobId);
    if (controller) {
      controller.abort();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OFFSCREEN_REVOKE_BLOB') {
    if (message.blobUrl) {
      URL.revokeObjectURL(message.blobUrl);
    }
    if (message.jobId) {
      activeBlobUrls.delete(message.jobId);
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

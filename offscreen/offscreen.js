import { parseM3u8 } from '../background/media-utils.js';
import { parseMpd } from '../background/dash-utils.js';
import { transmuxTsToMp4 } from './ts-to-mp4.js';
import { defragmentFmp4ToMp4, isNonFragmentedMp4 } from './fmp4-to-mp4.js';
import {
  createAbortError,
  createJobRegistry,
  downloadOrderedSegments,
  fetchWithRetry,
  isAbortError,
  normalizeOutputFormat,
  resolveCompanionTarget,
  validateDirectHttpUrl,
  validateDirectMediaResponse,
  validateExportOptions,
  withExtension
} from './transfer.js';

const jobRegistry = createJobRegistry();
const activeBlobUrls = new Map();
const activeSubtitleBlobUrls = new Map();

const MAX_COMPANION_CHUNK_BYTES = 384 * 1024; // 384 KB raw (~512 KB base64, well below 1 MB native msg limit)
const MAX_SUBTITLE_BLOB_BYTES = 8 * 1024 * 1024; // 8 MiB UTF-8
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
 * Fetch an ArrayBuffer with bounded retry, abort/pause support, cookies, and optional HTTP byte-range support.
 * @param {string} url
 * @param {AbortSignal} signal
 * @param {{ offset: number, length: number } | null} [byteRange]
 * @param {object | null} [pauseGate]
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchBuffer(url, signal, byteRange = null, pauseGate = null) {
  const headers = {};
  if (byteRange && Number.isFinite(byteRange.offset) && Number.isFinite(byteRange.length) && byteRange.length > 0) {
    const end = byteRange.offset + byteRange.length - 1;
    headers.Range = `bytes=${byteRange.offset}-${end}`;
  }

  const { res, data: buf } = await fetchWithRetry(url, {
    init: { credentials: 'include', headers },
    signal,
    pauseGate,
    readBody: (response) => response.arrayBuffer(),
    makeHttpError: (status) => `HTTP ${status} while downloading segment`
  });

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
 * @param {object | null} [pauseGate]
 * @returns {Promise<{ playlist: object, masterAudioUri: string|null }>}
 */
async function resolveMediaPlaylist(url, signal, pauseGate = null) {
  const { res, data: text } = await fetchWithRetry(url, {
    init: { credentials: 'include' },
    signal,
    pauseGate,
    readBody: (response) => response.text(),
    makeHttpError: (status) => `Could not load stream playlist (HTTP ${status})`
  });
  const parsed = parseM3u8(text, res.url || url);

  if (parsed.type === 'master') {
    if (!parsed.variants.length) {
      throw new Error('No playable video streams found in playlist.');
    }
    const best = parsed.variants[0];
    const masterAudioUri = best.audioUri || null;
    const { res: subRes, data: subText } = await fetchWithRetry(best.url, {
      init: { credentials: 'include' },
      signal,
      pauseGate,
      readBody: (response) => response.text(),
      makeHttpError: (status) => `Could not load quality stream (HTTP ${status})`
    });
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
async function streamBufferToCompanion({
  jobId,
  track,
  partIndex,
  buffer,
  seqState,
  signal,
  pauseGate = null,
  onChunkSent = null
}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_COMPANION_CHUNK_BYTES) {
    if (pauseGate) {
      await pauseGate.waitIfPaused(signal);
    }
    if (signal.aborted) {
      throw createAbortError();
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
      if (signal.aborted) {
        throw createAbortError();
      }
      throw new Error(res?.error || 'Native Companion rejected media chunk.');
    }
    if (onChunkSent) {
      onChunkSent(slice.byteLength);
    }
  }
}

function buildCompanionNote(normalizedFormat, parsedExport, verb = 'Remuxing') {
  if (parsedExport.audioFormat) {
    const fmt = parsedExport.audioFormat.toUpperCase();
    return parsedExport.trim
      ? `Trimming and extracting ${fmt} audio with FFmpeg...`
      : `Extracting ${fmt} audio with FFmpeg...`;
  }
  const targetLabel = normalizedFormat === 'mkv' ? 'MKV' : 'faststart MP4';
  if (parsedExport.trim) {
    return `Trimming and saving ${targetLabel} with FFmpeg...`;
  }
  return `${verb} into ${targetLabel} with FFmpeg...`;
}

/**
 * Download and decrypt an HLS playlist's segments with concurrency + ordered consumption.
 * Calls `onSegmentReady({ index, partIndex, initKey, initBuffer, data })` in strict segment index order.
 */
async function downloadPlaylistOrdered({
  playlist,
  signal,
  pauseGate = null,
  initCache,
  keyCache,
  onSegmentFetched,
  onSegmentReady
}) {
  const segments = playlist.segments;
  if (segments.length === 0) return;

  const getAesCryptoKey = async (keyUri, segSignal) => {
    if (keyCache.has(keyUri)) return keyCache.get(keyUri);
    const promise = (async () => {
      const rawKey = await fetchBuffer(keyUri, segSignal, null, pauseGate);
      return crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
    })();
    promise.catch(() => {
      if (keyCache.get(keyUri) === promise) keyCache.delete(keyUri);
    });
    keyCache.set(keyUri, promise);
    return promise;
  };

  const getInitBuffer = async (initDesc, segSignal) => {
    const key = initSegmentKey(initDesc);
    if (!key) return null;
    if (initCache.has(key)) return initCache.get(key);
    const promise = fetchBuffer(initDesc.uri, segSignal, initDesc.byteRange || null, pauseGate);
    promise.catch(() => {
      if (initCache.get(key) === promise) initCache.delete(key);
    });
    initCache.set(key, promise);
    return promise;
  };

  await downloadOrderedSegments({
    items: segments,
    signal,
    pauseGate,
    concurrency: FETCH_CONCURRENCY,
    maxBuffered: MAX_BUFFERED_SEGMENTS,
    fetchItem: async (seg, idx, segSignal) => {
      let data = await fetchBuffer(seg.uri, segSignal, seg.byteRange || null, pauseGate);

      if (seg.key && seg.key.method === 'AES-128') {
        const cryptoKey = await getAesCryptoKey(seg.key.uri, segSignal);
        const iv = buildAesIv(seg.key.iv, seg.sequence);
        data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
      }

      const initDesc = seg.initSegment || (playlist.initSegmentUri ? { uri: playlist.initSegmentUri, byteRange: null } : null);
      const initBuffer = initDesc ? await getInitBuffer(initDesc, segSignal) : null;

      return {
        index: idx,
        partIndex: Number.isInteger(seg.partIndex) ? seg.partIndex : 0,
        initKey: initSegmentKey(initDesc),
        initBuffer,
        data
      };
    },
    onItemFetched: (item) => onSegmentFetched(item.data.byteLength),
    onItemReady: onSegmentReady
  });
}

/**
 * Download a DASH track's init segment + media segments in order.
 */
async function downloadDashTrackOrdered({
  track,
  signal,
  pauseGate = null,
  onSegmentFetched,
  onSegmentReady
}) {
  if (track.initSegment && track.initSegment.uri) {
    const initBuf = await fetchBuffer(track.initSegment.uri, signal, track.initSegment.byteRange || null, pauseGate);
    onSegmentFetched(initBuf.byteLength, false);
    if (pauseGate) {
      await pauseGate.waitIfPaused(signal);
    }
    if (signal.aborted) {
      throw createAbortError();
    }
    await onSegmentReady({ isInit: true, data: initBuf });
  }

  const segments = track.segments || [];
  if (segments.length === 0) return;

  await downloadOrderedSegments({
    items: segments,
    signal,
    pauseGate,
    concurrency: FETCH_CONCURRENCY,
    maxBuffered: MAX_BUFFERED_SEGMENTS,
    fetchItem: async (seg, idx, segSignal) => {
      const data = await fetchBuffer(seg.uri, segSignal, seg.byteRange || null, pauseGate);
      return { isInit: false, index: idx, data };
    },
    onItemFetched: (item) => onSegmentFetched(item.data.byteLength, true),
    onItemReady: onSegmentReady
  });
}

async function runHlsDownload({
  jobId,
  url,
  audioUrl = null,
  baseFilename,
  useNativeCompanion = false,
  subfolder = '',
  outputFormat = 'mp4',
  subtitle = null,
  exportOptions = null
}, job) {
  const { signal } = job;

  const sendProgress = (patch) => {
    chrome.runtime.sendMessage({
      type: 'HLS_PROGRESS',
      jobId,
      ...patch
    }).catch(() => {});
  };

  try {
    const normalizedFormat = normalizeOutputFormat(outputFormat);
    const parsedExport = validateExportOptions(exportOptions);
    if (!useNativeCompanion && normalizedFormat === 'mkv') {
      throw new Error('MKV output requires the Native FFmpeg Companion.');
    }
    if (!useNativeCompanion && parsedExport.hasProcessing) {
      throw new Error('Requested export processing requires the Native FFmpeg Companion.');
    }

    sendProgress({ status: 'preparing', progress: 0 });

    const { playlist: videoPlaylist, masterAudioUri } = await resolveMediaPlaylist(url, signal, job);
    const effectiveAudioUrl = audioUrl || masterAudioUri || null;

    let audioPlaylist = null;
    if (effectiveAudioUrl && effectiveAudioUrl !== url) {
      const resolvedAudio = await resolveMediaPlaylist(effectiveAudioUrl, signal, job);
      audioPlaylist = resolvedAudio.playlist;
    }

    if (videoPlaylist.drmProtected || audioPlaylist?.drmProtected) {
      throw new Error('This video uses DRM encryption and cannot be downloaded.');
    }

    const hasSeparateAudio = Boolean(audioPlaylist && audioPlaylist.segments.length > 0);
    const sendAudioOnlyTrack = Boolean(useNativeCompanion && parsedExport.audioFormat && hasSeparateAudio);

    if (!sendAudioOnlyTrack && !videoPlaylist.segments.length) {
      throw new Error('No video segments were found in this stream.');
    }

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

    await job.waitIfPaused(signal);
    job.setPhase('downloading');

    const totalSegments = sendAudioOnlyTrack
      ? audioPlaylist.segments.length
      : (videoPlaylist.segments.length + (hasSeparateAudio ? audioPlaylist.segments.length : 0));
    const isLive = sendAudioOnlyTrack ? audioPlaylist.isLive : videoPlaylist.isLive;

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
          isLive
        });
      }
    };

    sendProgress({
      status: 'downloading',
      totalSegments,
      completedSegments: 0,
      bytesDownloaded: 0,
      progress: 0,
      isLive
    });

    const initCache = new Map();
    const keyCache = new Map();

    if (useNativeCompanion) {
      const target = resolveCompanionTarget(baseFilename, subfolder, normalizedFormat, exportOptions);
      const videoContainer = videoPlaylist.container === 'mp4' ? 'mp4' : 'ts';
      const audioContainer = hasSeparateAudio
        ? (audioPlaylist.container === 'mp4' ? 'mp4' : (audioPlaylist.container === 'aac' ? 'aac' : 'ts'))
        : undefined;

      const startRes = await chrome.runtime.sendMessage({
        type: 'COMPANION_START_JOB',
        jobId,
        filename: target.filename,
        subfolder: target.subfolder,
        outputFormat: normalizedFormat,
        subtitle: subtitle ?? null,
        exportOptions: exportOptions ?? null,
        videoContainer,
        hasAudio: hasSeparateAudio,
        audioContainer
      });
      if (!startRes?.ok) {
        throw new Error(startRes?.error || 'Could not start Native FFmpeg Companion job.');
      }

      const seqState = { next: 0 };

      // Stream video segments unless audio-only extraction uses a separate selected audio track
      if (!sendAudioOnlyTrack) {
        const writtenVideoPartInit = new Set();
        await downloadPlaylistOrdered({
          playlist: videoPlaylist,
          signal,
          pauseGate: job,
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
                signal,
                pauseGate: job
              });
            }
            await streamBufferToCompanion({
              jobId,
              track: 'video',
              partIndex,
              buffer: data,
              seqState,
              signal,
              pauseGate: job
            });
          }
        });
      }

      // Stream separate audio playlist if present
      if (hasSeparateAudio) {
        const writtenAudioPartInit = new Set();
        await downloadPlaylistOrdered({
          playlist: audioPlaylist,
          signal,
          pauseGate: job,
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
                signal,
                pauseGate: job
              });
            }
            await streamBufferToCompanion({
              jobId,
              track: 'audio',
              partIndex,
              buffer: data,
              seqState,
              signal,
              pauseGate: job
            });
          }
        });
      }

      await job.enterFinalizing();

      sendProgress({
        status: 'remuxing',
        totalSegments,
        completedSegments,
        bytesDownloaded,
        progress: 100,
        note: buildCompanionNote(normalizedFormat, parsedExport, 'Remuxing')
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
      signal,
      pauseGate: job,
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
          signal,
          pauseGate: job,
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

    await job.enterFinalizing();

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

    let readyRes;
    try {
      readyRes = await chrome.runtime.sendMessage({
        type: 'HLS_READY',
        jobId,
        blobUrl,
        filename: finalFilename,
        byteLength: blob.size,
        note: fallbackNote
      });
    } catch (err) {
      URL.revokeObjectURL(blobUrl);
      if (activeBlobUrls.get(jobId) === blobUrl) {
        activeBlobUrls.delete(jobId);
      }
      throw new Error(err?.message || 'Failed to hand off download to browser.');
    }
    if (!readyRes?.ok) {
      URL.revokeObjectURL(blobUrl);
      if (activeBlobUrls.get(jobId) === blobUrl) {
        activeBlobUrls.delete(jobId);
      }
      throw new Error(readyRes?.error || 'Failed to hand off download to browser.');
    }
  } catch (err) {
    if (isAbortError(err, signal)) {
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
    jobRegistry.finish(jobId, job);
  }
}

async function runDashDownload({
  jobId,
  url,
  videoTrackId,
  audioTrackId,
  baseFilename,
  useNativeCompanion = false,
  subfolder = '',
  outputFormat = 'mp4',
  subtitle = null,
  exportOptions = null
}, job) {
  const { signal } = job;

  const sendProgress = (patch) => {
    chrome.runtime.sendMessage({
      type: 'HLS_PROGRESS',
      jobId,
      ...patch
    }).catch(() => {});
  };

  try {
    const normalizedFormat = normalizeOutputFormat(outputFormat);
    const parsedExport = validateExportOptions(exportOptions);
    if (!useNativeCompanion && normalizedFormat === 'mkv') {
      throw new Error('MKV output requires the Native FFmpeg Companion.');
    }
    if (!useNativeCompanion && parsedExport.hasProcessing) {
      throw new Error('Requested export processing requires the Native FFmpeg Companion.');
    }

    sendProgress({ status: 'preparing', progress: 0 });

    const { res, data: xmlText } = await fetchWithRetry(url, {
      init: { credentials: 'include' },
      signal,
      pauseGate: job,
      readBody: (response) => response.text(),
      makeHttpError: (status) => `Could not load DASH manifest (HTTP ${status})`
    });
    const parsed = parseMpd(xmlText, res.url || url);

    if (parsed.drmProtected) {
      const schemes = parsed.drmSchemes?.length ? ` (${parsed.drmSchemes.join(', ')})` : '';
      throw new Error(`This DASH stream is DRM-protected${schemes} and cannot be downloaded.`);
    }

    const hasRequestedVideoId = typeof videoTrackId === 'string'
      ? videoTrackId.trim().length > 0
      : (videoTrackId !== undefined && videoTrackId !== null && videoTrackId !== '');
    const videoTrack = hasRequestedVideoId
      ? parsed.videoTracks.find((t) => t.id === videoTrackId) || null
      : parsed.videoTracks[0];

    if (hasRequestedVideoId && !videoTrack) {
      throw new Error(`Requested DASH video track "${videoTrackId}" is no longer available in this manifest.`);
    }

    const hasRequestedAudioId = typeof audioTrackId === 'string'
      ? audioTrackId.trim().length > 0
      : (audioTrackId !== undefined && audioTrackId !== null && audioTrackId !== '');
    let audioTrack = null;
    if (hasRequestedAudioId) {
      audioTrack = parsed.audioTracks.find((t) => t.id === audioTrackId) || null;
      if (!audioTrack) {
        throw new Error(`Requested DASH audio track "${audioTrackId}" is no longer available in this manifest.`);
      }
    } else if (parsed.audioTracks.length > 0) {
      audioTrack = parsed.audioTracks[0];
    }

    const hasSeparateAudio = Boolean(audioTrack && audioTrack.segments.length > 0);
    const sendAudioOnlyTrack = Boolean(useNativeCompanion && parsedExport.audioFormat && hasSeparateAudio);

    if (!sendAudioOnlyTrack && (!videoTrack || !videoTrack.segments.length)) {
      throw new Error('No playable video tracks were found in this DASH manifest.');
    }

    if (!useNativeCompanion && hasSeparateAudio) {
      const canPureJsDashMux =
        videoTrack.container === 'mp4' && audioTrack.container === 'mp4';
      if (!canPureJsDashMux) {
        throw new Error(
          'Native FFmpeg Companion is required to mux split DASH video and audio tracks into MP4. Run install-companion.bat to enable DASH downloads.'
        );
      }
    }

    await job.waitIfPaused(signal);
    job.setPhase('downloading');

    const totalSegments = sendAudioOnlyTrack
      ? audioTrack.segments.length
      : (videoTrack.segments.length + (hasSeparateAudio ? audioTrack.segments.length : 0));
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
      const target = resolveCompanionTarget(baseFilename, subfolder, normalizedFormat, exportOptions);
      const videoContainer = videoTrack?.container === 'webm' ? 'webm' : 'mp4';
      const audioContainer = hasSeparateAudio
        ? (audioTrack.container === 'webm' ? 'webm' : 'm4a')
        : undefined;

      const startRes = await chrome.runtime.sendMessage({
        type: 'COMPANION_START_JOB',
        jobId,
        filename: target.filename,
        subfolder: target.subfolder,
        outputFormat: normalizedFormat,
        subtitle: subtitle ?? null,
        exportOptions: exportOptions ?? null,
        videoContainer,
        hasAudio: hasSeparateAudio,
        audioContainer
      });
      if (!startRes?.ok) {
        throw new Error(startRes?.error || 'Could not start Native FFmpeg Companion job.');
      }

      const seqState = { next: 0 };

      if (!sendAudioOnlyTrack) {
        await downloadDashTrackOrdered({
          track: videoTrack,
          signal,
          pauseGate: job,
          onSegmentFetched,
          onSegmentReady: async ({ data }) => {
            await streamBufferToCompanion({
              jobId,
              track: 'video',
              partIndex: 0,
              buffer: data,
              seqState,
              signal,
              pauseGate: job
            });
          }
        });
      }

      if (hasSeparateAudio) {
        await downloadDashTrackOrdered({
          track: audioTrack,
          signal,
          pauseGate: job,
          onSegmentFetched,
          onSegmentReady: async ({ data }) => {
            await streamBufferToCompanion({
              jobId,
              track: 'audio',
              partIndex: 0,
              buffer: data,
              seqState,
              signal,
              pauseGate: job
            });
          }
        });
      }

      await job.enterFinalizing();

      sendProgress({
        status: 'remuxing',
        totalSegments,
        completedSegments,
        bytesDownloaded,
        progress: 100,
        note: buildCompanionNote(normalizedFormat, parsedExport, 'Muxing DASH tracks')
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
      signal,
      pauseGate: job,
      onSegmentFetched,
      onSegmentReady: async ({ data }) => {
        buffers.push(new Uint8Array(data));
      }
    });

    const audioBuffers = [];
    if (hasSeparateAudio) {
      await downloadDashTrackOrdered({
        track: audioTrack,
        signal,
        pauseGate: job,
        onSegmentFetched,
        onSegmentReady: async ({ data }) => {
          audioBuffers.push(new Uint8Array(data));
        }
      });
    }

    await job.enterFinalizing();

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

    let readyRes;
    try {
      readyRes = await chrome.runtime.sendMessage({
        type: 'HLS_READY',
        jobId,
        blobUrl,
        filename: withExtension(baseFilename, ext),
        byteLength: blob.size
      });
    } catch (err) {
      URL.revokeObjectURL(blobUrl);
      if (activeBlobUrls.get(jobId) === blobUrl) {
        activeBlobUrls.delete(jobId);
      }
      throw new Error(err?.message || 'Failed to hand off download to browser.');
    }
    if (!readyRes?.ok) {
      URL.revokeObjectURL(blobUrl);
      if (activeBlobUrls.get(jobId) === blobUrl) {
        activeBlobUrls.delete(jobId);
      }
      throw new Error(readyRes?.error || 'Failed to hand off download to browser.');
    }
  } catch (err) {
    if (isAbortError(err, signal)) {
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
    jobRegistry.finish(jobId, job);
  }
}

async function runDirectDownload({
  jobId,
  url,
  baseFilename,
  useNativeCompanion = false,
  subfolder = '',
  outputFormat = 'mp4',
  subtitle = null,
  exportOptions = null
}, job) {
  const { signal } = job;

  const sendProgress = (patch) => {
    chrome.runtime.sendMessage({
      type: 'HLS_PROGRESS',
      jobId,
      ...patch
    }).catch(() => {});
  };

  let pendingResponseBody = null;

  try {
    const normalizedFormat = normalizeOutputFormat(outputFormat);
    const parsedExport = validateExportOptions(exportOptions);
    if (!useNativeCompanion) {
      throw new Error('Direct media processing requires the Native FFmpeg Companion.');
    }
    validateDirectHttpUrl(url);

    sendProgress({
      status: 'preparing',
      bytesDownloaded: 0,
      totalBytes: null,
      progress: 0
    });

    const { res } = await fetchWithRetry(url, {
      init: {
        method: 'GET',
        credentials: 'omit',
        redirect: 'follow'
      },
      signal,
      pauseGate: job,
      readBody: async (response) => response,
      makeHttpError: (status) => `Could not download media file (HTTP ${status})`
    });
    pendingResponseBody = res.body || null;

    const { expectedTotalBytes, hasContentEncoding } = validateDirectMediaResponse(res, url);
    if (!res.body || typeof res.body.getReader !== 'function') {
      throw new Error('Direct media response is not readable as a stream.');
    }

    await job.waitIfPaused(signal);
    job.setPhase('downloading');

    const target = resolveCompanionTarget(baseFilename, subfolder, normalizedFormat, exportOptions);

    let bytesDownloaded = 0;
    let lastReportTime = 0;
    let lastReportedBytes = -1;

    const reportDirectProgress = (force = false) => {
      const now = Date.now();
      const complete = expectedTotalBytes !== null && bytesDownloaded >= expectedTotalBytes;
      if (force || complete || now - lastReportTime >= 220) {
        if (force && bytesDownloaded === lastReportedBytes) return;
        lastReportTime = now;
        lastReportedBytes = bytesDownloaded;
        const progress = expectedTotalBytes !== null && expectedTotalBytes > 0
          ? Math.min(99, Math.round((bytesDownloaded / expectedTotalBytes) * 100))
          : 0;
        sendProgress({
          status: 'downloading',
          bytesDownloaded,
          totalBytes: expectedTotalBytes,
          progress
        });
      }
    };

    reportDirectProgress(true);

    const startRes = await chrome.runtime.sendMessage({
      type: 'COMPANION_START_JOB',
      jobId,
      filename: target.filename,
      subfolder: target.subfolder,
      outputFormat: normalizedFormat,
      subtitle: subtitle ?? null,
      exportOptions: exportOptions ?? null,
      videoContainer: 'direct',
      hasAudio: false
    });
    if (!startRes?.ok) {
      throw new Error(startRes?.error || 'Could not start Native FFmpeg Companion job.');
    }

    const seqState = { next: 0 };
    const reader = res.body.getReader();
    pendingResponseBody = null;
    const onAbortReader = () => {
      reader.cancel(createAbortError()).catch(() => {});
    };
    signal.addEventListener('abort', onAbortReader, { once: true });
    try {
      while (true) {
        await job.waitIfPaused(signal);
        if (signal.aborted) {
          throw createAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        if (expectedTotalBytes !== null && !hasContentEncoding && (bytesDownloaded + value.byteLength) > expectedTotalBytes) {
          throw new Error(`Incomplete or inconsistent media response: received more than ${expectedTotalBytes} bytes.`);
        }

        await streamBufferToCompanion({
          jobId,
          track: 'video',
          partIndex: 0,
          buffer: value,
          seqState,
          signal,
          pauseGate: job,
          onChunkSent: (sentBytes) => {
            bytesDownloaded += sentBytes;
            reportDirectProgress(false);
          }
        });
      }
    } finally {
      signal.removeEventListener('abort', onAbortReader);
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors
      }
    }

    if (signal.aborted) {
      throw createAbortError();
    }
    if (bytesDownloaded === 0) {
      throw new Error('Incomplete or empty media response (0 bytes received).');
    }
    if (expectedTotalBytes !== null && !hasContentEncoding && bytesDownloaded !== expectedTotalBytes) {
      throw new Error(`Incomplete media response: received ${bytesDownloaded} of ${expectedTotalBytes} bytes.`);
    }

    reportDirectProgress(true);

    await job.enterFinalizing();

    sendProgress({
      status: 'remuxing',
      bytesDownloaded,
      totalBytes: expectedTotalBytes ?? bytesDownloaded,
      progress: 100,
      note: buildCompanionNote(normalizedFormat, parsedExport, 'Remuxing')
    });

    const finishRes = await chrome.runtime.sendMessage({
      type: 'COMPANION_FINISH_JOB',
      jobId
    });
    if (!finishRes?.ok) {
      throw new Error(finishRes?.error || 'Native FFmpeg Companion failed to finish processing media.');
    }
  } catch (err) {
    if (isAbortError(err, signal)) {
      chrome.runtime.sendMessage({
        type: 'HLS_CANCELLED',
        jobId
      }).catch(() => {});
    } else {
      chrome.runtime.sendMessage({
        type: 'HLS_ERROR',
        jobId,
        error: err?.message || 'Failed to download direct media file.'
      }).catch(() => {});
    }
  } finally {
    if (pendingResponseBody) {
      await pendingResponseBody.cancel().catch(() => {});
    }
    jobRegistry.finish(jobId, job);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'OFFSCREEN_DOWNLOAD_HLS') {
    const reg = jobRegistry.start(message.jobId);
    if (!reg.ok) {
      sendResponse(reg);
      return false;
    }
    runHlsDownload(message, reg.job);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OFFSCREEN_DOWNLOAD_DASH') {
    const reg = jobRegistry.start(message.jobId);
    if (!reg.ok) {
      sendResponse(reg);
      return false;
    }
    runDashDownload(message, reg.job);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OFFSCREEN_DOWNLOAD_DIRECT') {
    const reg = jobRegistry.start(message.jobId);
    if (!reg.ok) {
      sendResponse(reg);
      return false;
    }
    runDirectDownload(message, reg.job);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OFFSCREEN_PAUSE') {
    sendResponse(jobRegistry.pause(message.jobId));
    return false;
  }

  if (message?.type === 'OFFSCREEN_RESUME') {
    sendResponse(jobRegistry.resume(message.jobId));
    return false;
  }

  if (message?.type === 'OFFSCREEN_QUERY') {
    sendResponse(jobRegistry.query(message.jobId));
    return false;
  }

  if (message?.type === 'OFFSCREEN_CANCEL_HLS') {
    sendResponse(jobRegistry.cancel(message.jobId));
    return false;
  }

  if (message?.type === 'OFFSCREEN_SUBTITLE_BLOB') {
    const jobId = message.jobId;
    const text = message.text;
    if (typeof jobId !== 'string' || !jobId.trim()) {
      sendResponse({ ok: false, error: 'Invalid jobId.' });
      return false;
    }
    if (typeof text !== 'string' || !text.trim()) {
      sendResponse({ ok: false, error: 'Subtitle text must be a non-empty string.' });
      return false;
    }
    if (activeSubtitleBlobUrls.has(jobId) || activeBlobUrls.has(jobId)) {
      sendResponse({ ok: false, error: 'A blob with this jobId is already active.' });
      return false;
    }
    if (text.length > MAX_SUBTITLE_BLOB_BYTES) {
      sendResponse({ ok: false, error: 'Subtitle text exceeds 8 MiB limit.' });
      return false;
    }
    const blob = new Blob([text], { type: 'application/x-subrip;charset=utf-8' });
    if (blob.size > MAX_SUBTITLE_BLOB_BYTES) {
      sendResponse({ ok: false, error: 'Subtitle text exceeds 8 MiB limit.' });
      return false;
    }
    const blobUrl = URL.createObjectURL(blob);
    activeSubtitleBlobUrls.set(jobId, blobUrl);
    sendResponse({ ok: true, blobUrl });
    return false;
  }

  if (message?.type === 'OFFSCREEN_REVOKE_BLOB') {
    if (message.blobUrl) {
      URL.revokeObjectURL(message.blobUrl);
    }
    if (message.jobId) {
      if (!message.blobUrl || activeBlobUrls.get(message.jobId) === message.blobUrl) {
        activeBlobUrls.delete(message.jobId);
      }
      if (!message.blobUrl) {
        const subUrl = activeSubtitleBlobUrls.get(message.jobId);
        if (subUrl) {
          URL.revokeObjectURL(subUrl);
          activeSubtitleBlobUrls.delete(message.jobId);
        }
      } else if (activeSubtitleBlobUrls.get(message.jobId) === message.blobUrl) {
        activeSubtitleBlobUrls.delete(message.jobId);
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

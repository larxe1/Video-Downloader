#!/usr/bin/env node
/**
 * Free Video Downloader — Native Messaging FFmpeg Companion Host
 * Protocol: Chrome/Edge Native Messaging (4-byte LE uint32 length-prefixed UTF-8 JSON over stdio).
 * NEVER write non-protocol output to stdout.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const HOST_NAME = 'com.freevideodownloader.companion';
export const HOST_VERSION = '1.0.0';
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const VALID_JOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f]/;
const DRIVE_LETTER_RE = /[a-zA-Z]:/;
const INVALID_WIN_FILENAME_CHARS_RE = /[<>:"|?*]/;
const INVALID_WIN_FILENAME_CHARS_GLOBAL_RE = /[<>:"|?*]/g;

const MP4_COMPATIBLE_VIDEO_CODECS = new Set(['h264', 'hevc', 'av1', 'mp4v', 'mpeg4']);
const MP4_COMPATIBLE_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac']);
const VALID_VIDEO_CONTAINERS = new Set(['ts', 'mp4', 'webm']);
const VALID_AUDIO_CONTAINERS = new Set(['ts', 'mp4', 'm4a', 'webm', 'aac']);

/**
 * Encode an object into Chrome Native Messaging 4-byte LE uint32 length-prefixed JSON bytes.
 * @param {object} obj
 * @returns {Buffer}
 */
export function encodeNativeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/**
 * Attach a framed Native Messaging reader to a readable stream.
 * @param {NodeJS.ReadableStream} stream
 * @param {(msg: any) => void} onMessage
 * @param {(err: Error) => void} onError
 */
export function attachNativeReader(stream, onMessage, onError) {
  let buffer = Buffer.alloc(0);

  stream.on('data', (chunk) => {
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
      const msgLen = buffer.readUInt32LE(0);
      if (msgLen === 0 || msgLen > MAX_MESSAGE_BYTES) {
        onError(new Error(`Invalid native message length: ${msgLen}`));
        buffer = Buffer.alloc(0);
        return;
      }
      if (buffer.length < 4 + msgLen) {
        break;
      }
      const payloadBuf = buffer.subarray(4, 4 + msgLen);
      buffer = buffer.subarray(4 + msgLen);

      let parsed;
      try {
        parsed = JSON.parse(payloadBuf.toString('utf8'));
      } catch (err) {
        onError(new Error(`Invalid JSON message: ${err.message}`));
        continue;
      }
      onMessage(parsed);
    }
  });

  stream.on('error', (err) => {
    onError(err);
  });
}

/**
 * Locate an executable in ./bin/ relative to host.mjs first, then PATH.
 * @param {string} baseName
 * @param {string} [hostDir]
 * @returns {string|null}
 */
export function findBinary(baseName, hostDir = HOST_DIR) {
  const isWin = process.platform === 'win32';
  const names = isWin ? [`${baseName}.exe`, baseName] : [baseName];

  const localBinDir = path.join(hostDir, 'bin');
  for (const name of names) {
    const candidate = path.join(localBinDir, name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return path.resolve(candidate);
      }
    } catch {
      // Ignore permission errors
    }
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return path.resolve(candidate);
        }
      } catch {
        // Ignore permission errors
      }
    }
  }

  return null;
}

const ffmpegVersionCache = new Map();
let cachedDownloadsDir = null;

/**
 * Query ffmpeg -version for display in the extension popup.
 * @param {string|null} ffmpegPath
 * @returns {Promise<string|null>}
 */
export async function getFfmpegVersion(ffmpegPath) {
  if (!ffmpegPath) return null;
  if (ffmpegVersionCache.has(ffmpegPath)) {
    return ffmpegVersionCache.get(ffmpegPath);
  }
  try {
    const { stdout } = await execFileAsync(ffmpegPath, ['-version'], {
      timeout: 2000,
      windowsHide: true,
      maxBuffer: 512 * 1024
    });
    const firstLine = String(stdout || '').split(/\r?\n/)[0]?.trim() || null;
    if (firstLine) {
      ffmpegVersionCache.set(ffmpegPath, firstLine);
    }
    return firstLine;
  } catch {
    return null;
  }
}

/**
 * Resolve the user's Downloads directory reliably on Windows (Registry User Shell Folders -> USERPROFILE\Downloads).
 * Supports FVD_DOWNLOADS_DIR env override for automated testing.
 * @returns {Promise<string>}
 */
export async function resolveDownloadsDir() {
  if (process.env.FVD_DOWNLOADS_DIR && process.env.FVD_DOWNLOADS_DIR.trim()) {
    return path.resolve(process.env.FVD_DOWNLOADS_DIR.trim());
  }

  if (cachedDownloadsDir) {
    return cachedDownloadsDir;
  }

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'reg.exe',
        [
          'query',
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
          '/v',
          '{374DE290-123F-4565-9164-39C4925E467B}'
        ],
        { timeout: 2500, windowsHide: true }
      );
      const match = String(stdout || '').match(/REG_(?:EXPAND_)?SZ\s+(.+?)\r?$/m);
      if (match && match[1]) {
        const expanded = match[1].trim().replace(/%([^%]+)%/g, (_, name) => {
          return process.env[name] || process.env[name.toUpperCase()] || `%${name}%`;
        });
        if (path.isAbsolute(expanded) && !expanded.includes('%')) {
          cachedDownloadsDir = path.resolve(expanded);
          return cachedDownloadsDir;
        }
      }
    } catch {
      // Fall back to USERPROFILE\Downloads
    }
  }

  const home = process.env.USERPROFILE || os.homedir();
  cachedDownloadsDir = path.resolve(path.join(home, 'Downloads'));
  return cachedDownloadsDir;
}

/**
 * Check whether candidatePath is strictly inside rootDir (or equal to rootDir when allowEqual is true).
 * @param {string} rootDir
 * @param {string} candidatePath
 * @param {boolean} [allowEqual]
 * @returns {boolean}
 */
export function isPathInsideDir(rootDir, candidatePath, allowEqual = false) {
  const root = path.resolve(rootDir);
  const candidate = path.resolve(candidatePath);
  const rel = path.relative(root, candidate);
  if (rel === '') return allowEqual;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Strictly validate and sanitize filename + subfolder against path traversal, drive letters,
 * UNC paths, null bytes, and Windows reserved device names.
 * Throws an Error on any forbidden/traversal pattern.
 *
 * @param {string} rawFilename
 * @param {string|null|undefined} rawSubfolder
 * @param {string} downloadsDir
 * @param {string} [outputFormat='mp4']
 * @returns {{ targetDir: string, filename: string, targetPath: string }}
 */
export function validateAndResolveOutput(rawFilename, rawSubfolder, downloadsDir, outputFormat = 'mp4') {
  if (typeof rawFilename !== 'string' || !rawFilename.trim()) {
    throw new Error('Invalid filename: must be a non-empty string.');
  }

  if (CONTROL_CHARS_RE.test(rawFilename)) {
    throw new Error('Invalid filename: control characters or null bytes are not allowed.');
  }

  const trimmedFile = rawFilename.trim();

  if (
    trimmedFile === '.' ||
    trimmedFile === '..' ||
    trimmedFile.includes('..') ||
    trimmedFile.includes('/') ||
    trimmedFile.includes('\\') ||
    DRIVE_LETTER_RE.test(trimmedFile) ||
    trimmedFile.startsWith('\\\\') ||
    trimmedFile.startsWith('//')
  ) {
    throw new Error('Invalid filename: path traversal, separators, drive letters, or UNC paths are forbidden.');
  }

  // Reject Windows reserved names before any sanitization alters them
  const rawStem = trimmedFile.replace(/\.[^.]+$/, '').trim();
  if (WINDOWS_RESERVED_RE.test(trimmedFile) || WINDOWS_RESERVED_RE.test(rawStem)) {
    throw new Error(`Invalid filename: "${trimmedFile}" is a reserved Windows device name.`);
  }

  const cleanExt = String(outputFormat || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';

  let base = trimmedFile
    .replace(INVALID_WIN_FILENAME_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip existing extension if matching common media extensions
  base = base.replace(/\.(mp4|ts|m4s|m4a|webm|mkv|mov)$/i, '').trim();
  base = base.replace(/^[.\s]+|[.\s]+$/g, '');

  if (!base) {
    throw new Error('Invalid filename: empty after sanitization.');
  }
  if (base.length > 160) {
    base = base.slice(0, 160).replace(/[.\s]+$/, '').trim();
  }
  if (!base || WINDOWS_RESERVED_RE.test(base)) {
    throw new Error('Invalid filename: reserved or empty name.');
  }

  const cleanFilename = `${base}.${cleanExt}`;

  // Validate subfolder strictly
  const cleanSubSegments = [];
  if (rawSubfolder !== undefined && rawSubfolder !== null && rawSubfolder !== '') {
    if (typeof rawSubfolder !== 'string') {
      throw new Error('Invalid subfolder: must be a string.');
    }
    if (CONTROL_CHARS_RE.test(rawSubfolder)) {
      throw new Error('Invalid subfolder: control characters or null bytes are not allowed.');
    }
    const trimmedSub = rawSubfolder.trim();
    if (trimmedSub) {
      if (
        trimmedSub.startsWith('/') ||
        trimmedSub.startsWith('\\') ||
        DRIVE_LETTER_RE.test(trimmedSub) ||
        trimmedSub.includes('..')
      ) {
        throw new Error('Invalid subfolder: absolute paths, drive letters, UNC paths, and ".." are forbidden.');
      }

      const rawSegments = trimmedSub.split(/[/\\]/);
      for (const seg of rawSegments) {
        const s = seg.trim();
        if (!s) {
          // Reject internal empty segments like "a//b" while allowing harmless trailing slash
          if (seg !== rawSegments[rawSegments.length - 1]) {
            throw new Error('Invalid subfolder: empty path segment.');
          }
          continue;
        }
        if (s === '.' || s === '..') {
          throw new Error('Invalid subfolder: dot segments are forbidden.');
        }
        if (DRIVE_LETTER_RE.test(s) || INVALID_WIN_FILENAME_CHARS_RE.test(s)) {
          throw new Error(`Invalid subfolder segment: "${s}".`);
        }
        if (WINDOWS_RESERVED_RE.test(s)) {
          throw new Error(`Invalid subfolder: "${s}" is a reserved Windows device name.`);
        }
        const cleanedSeg = s.replace(/^[.\s]+|[.\s]+$/g, '');
        if (!cleanedSeg || WINDOWS_RESERVED_RE.test(cleanedSeg)) {
          throw new Error(`Invalid subfolder segment: "${s}".`);
        }
        cleanSubSegments.push(cleanedSeg);
      }
    }
  }

  const downloadsRoot = path.resolve(downloadsDir);
  const targetDir = cleanSubSegments.length > 0
    ? path.resolve(downloadsRoot, ...cleanSubSegments)
    : downloadsRoot;
  const targetPath = path.resolve(targetDir, cleanFilename);

  if (!isPathInsideDir(downloadsRoot, targetDir, true) || !isPathInsideDir(downloadsRoot, targetPath, false)) {
    throw new Error('Path traversal detected: target path escapes Downloads directory.');
  }

  return {
    targetDir,
    filename: cleanFilename,
    targetPath
  };
}

/**
 * Find a non-colliding output path in targetDir, using "name (1).mp4", "name (2).mp4", etc.
 * @param {string} targetDir
 * @param {string} filename
 * @returns {{ finalPath: string, finalFilename: string, partPath: string }}
 */
export function resolveCollisionPath(targetDir, filename) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;

  let candidateName = filename;
  let candidatePath = path.join(targetDir, candidateName);
  let counter = 1;

  while (fs.existsSync(candidatePath) || fs.existsSync(`${candidatePath}.part`)) {
    candidateName = `${stem} (${counter})${ext}`;
    candidatePath = path.join(targetDir, candidateName);
    counter++;
    if (counter > 9999) {
      throw new Error('Too many filename collisions in target directory.');
    }
  }

  return {
    finalPath: candidatePath,
    finalFilename: candidateName,
    partPath: `${candidatePath}.part`
  };
}

/**
 * Build FFmpeg CLI arguments for faststart MP4 remuxing based on ffprobe results and container types.
 *
 * @param {{
 *   videoInput: { path: string, isConcatList?: boolean, container: string, probe: { streams: any[] } },
 *   audioInput?: { path: string, isConcatList?: boolean, container: string, probe: { streams: any[] } } | null,
 *   outputPath: string,
 *   forceVideoTranscode?: boolean
 * }} opts
 * @returns {{ args: string[], warnings: string[], videoCopyUsed: boolean }}
 */
export function buildFfmpegArgs({ videoInput, audioInput = null, outputPath, forceVideoTranscode = false }) {
  const warnings = [];
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];

  const appendInput = (inp) => {
    const fflags = (inp.container === 'ts' || inp.container === 'aac')
      ? '+genpts+discardcorrupt'
      : '+discardcorrupt';
    args.push('-fflags', fflags);
    if (inp.isConcatList) {
      args.push('-f', 'concat', '-safe', '0');
    }
    args.push('-i', inp.path);
  };

  appendInput(videoInput);
  if (audioInput) {
    appendInput(audioInput);
  }

  const videoStreams = videoInput.probe?.streams || [];
  const videoStream = videoStreams.find((s) => s.codec_type === 'video') || null;
  const muxedAudioStream = videoStreams.find((s) => s.codec_type === 'audio') || null;
  const separateAudioStream = audioInput
    ? (audioInput.probe?.streams || []).find((s) => s.codec_type === 'audio') || null
    : null;

  const activeAudioStream = audioInput ? separateAudioStream : muxedAudioStream;
  const activeAudioContainer = audioInput ? audioInput.container : videoInput.container;

  // Stream mapping
  if (videoStream) {
    args.push('-map', '0:v:0');
  }
  if (audioInput && separateAudioStream) {
    args.push('-map', '1:a:0');
  } else if (!audioInput && muxedAudioStream) {
    args.push('-map', '0:a:0');
  }

  // Video codec handling
  let videoCopyUsed = false;
  if (videoStream) {
    const vCodec = String(videoStream.codec_name || '').toLowerCase();
    if (!forceVideoTranscode && MP4_COMPATIBLE_VIDEO_CODECS.has(vCodec)) {
      args.push('-c:v', 'copy');
      videoCopyUsed = true;
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
      if (forceVideoTranscode) {
        warnings.push(`Re-encoded video (${vCodec || 'unknown'}) to H.264 after stream copy failed.`);
      } else {
        warnings.push(`Transcoded non-MP4 video codec (${vCodec || 'unknown'}) to H.264.`);
      }
    }
  }

  // Audio codec handling
  if (activeAudioStream) {
    const aCodec = String(activeAudioStream.codec_name || '').toLowerCase();
    if (MP4_COMPATIBLE_AUDIO_CODECS.has(aCodec)) {
      args.push('-c:a', 'copy');
      // CRITICAL: Apply aac_adtstoasc ONLY when input container is 'ts' or 'aac' AND ffprobe confirms audio is 'aac'
      if ((activeAudioContainer === 'ts' || activeAudioContainer === 'aac') && aCodec === 'aac') {
        args.push('-bsf:a', 'aac_adtstoasc');
      }
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k');
      warnings.push(`Transcoded non-MP4 audio codec (${aCodec || 'unknown'}) to AAC.`);
    }
  } else {
    if (audioInput && !separateAudioStream) {
      warnings.push('Separate audio track contained no recognizable audio stream; saved video track only.');
    }
    args.push('-an');
  }

  if (audioInput && videoStream && separateAudioStream) {
    args.push('-shortest');
  }

  args.push(
    '-avoid_negative_ts', 'make_zero',
    '-movflags', '+faststart',
    '-f', 'mp4',
    outputPath
  );

  return { args, warnings, videoCopyUsed };
}

/**
 * Write a complete buffer to a FileHandle, handling any short writes.
 * @param {import('node:fs/promises').FileHandle} fh
 * @param {Buffer} buf
 */
async function writeAllToHandle(fh, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) {
      throw new Error('Failed to write bytes to temporary chunk file.');
    }
    offset += bytesWritten;
  }
}

/**
 * Create a companion host session (testable in-process or attached to stdio).
 * @param {{ send: (msg: object) => void, hostDir?: string }} opts
 */
export function createCompanionSession({ send, hostDir = HOST_DIR }) {
  const jobs = new Map();

  const spawnTracked = (job, binPath, args) => {
    return new Promise((resolve, reject) => {
      if (job.cancelled) {
        reject(new Error('Job cancelled'));
        return;
      }

      const child = spawn(binPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      job.childProcess = child;

      const stdoutChunks = [];
      const stderrChunks = [];

      child.stdout.on('data', (d) => stdoutChunks.push(d));
      child.stderr.on('data', (d) => stderrChunks.push(d));

      child.on('error', (err) => {
        if (job.childProcess === child) job.childProcess = null;
        reject(err);
      });

      child.on('close', (code, signal) => {
        if (job.childProcess === child) job.childProcess = null;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (job.cancelled) {
          reject(new Error('Job cancelled'));
          return;
        }
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          const detail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ');
          reject(new Error(`Process exited with code ${code ?? signal}${detail ? `: ${detail}` : ''}`));
        }
      });
    });
  };

  const probeFile = async (job, ffprobePath, filePath) => {
    const { stdout } = await spawnTracked(job, ffprobePath, [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,width,height,sample_rate,channels,duration:format=duration,start_time',
      '-of', 'json',
      filePath
    ]);
    try {
      const parsed = JSON.parse(stdout || '{}');
      return {
        streams: Array.isArray(parsed.streams) ? parsed.streams : [],
        format: parsed.format && typeof parsed.format === 'object' ? parsed.format : {}
      };
    } catch {
      return { streams: [], format: {} };
    }
  };

  const closeJobHandles = async (job) => {
    const closers = [];
    for (const part of job.parts.values()) {
      if (part.fh) {
        const fh = part.fh;
        part.fh = null;
        closers.push(fh.close().catch(() => {}));
      }
    }
    await Promise.all(closers);
  };

  const cleanupJobFiles = async (job) => {
    await closeJobHandles(job);
    if (job.partOutputPath) {
      await fsp.rm(job.partOutputPath, { force: true }).catch(() => {});
      job.partOutputPath = null;
    }
    if (job.tempDir) {
      await fsp.rm(job.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  /**
   * Prepare a track's input (single part or multi-part concat via concat demuxer or concat filter).
   */
  const prepareTrackInput = async (job, track, sortedParts, container, ffmpegPath, ffprobePath, warnings) => {
    if (sortedParts.length === 1) {
      const p = sortedParts[0];
      const probe = await probeFile(job, ffprobePath, p.filePath);
      return { path: p.filePath, isConcatList: false, container, probe };
    }

    // Probe each part to verify codec/parameter compatibility
    const probes = [];
    for (const part of sortedParts) {
      probes.push(await probeFile(job, ffprobePath, part.filePath));
    }

    const firstVideo = probes[0].streams.find((s) => s.codec_type === 'video') || null;
    const firstAudio = probes[0].streams.find((s) => s.codec_type === 'audio') || null;

    const paramsMatch = probes.every((pr) => {
      const v = pr.streams.find((s) => s.codec_type === 'video') || null;
      const a = pr.streams.find((s) => s.codec_type === 'audio') || null;
      if (Boolean(v) !== Boolean(firstVideo)) return false;
      if (Boolean(a) !== Boolean(firstAudio)) return false;
      if (v && firstVideo) {
        if (v.codec_name !== firstVideo.codec_name || v.width !== firstVideo.width || v.height !== firstVideo.height) {
          return false;
        }
      }
      if (a && firstAudio) {
        if (a.codec_name !== firstAudio.codec_name || a.sample_rate !== firstAudio.sample_rate) {
          return false;
        }
      }
      return true;
    });

    if (paramsMatch) {
      const listPath = path.join(job.tempDir, `concat_${track}.txt`);
      const listLines = sortedParts.map((p) => {
        const safePath = p.filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
        return `file '${safePath}'`;
      });
      await fsp.writeFile(listPath, `${listLines.join('\n')}\n`, 'utf8');
      return { path: listPath, isConcatList: true, container, probe: probes[0] };
    }

    // Parameters differ across discontinuity boundaries — concatenate via ffmpeg concat filter into an intermediate MP4
    warnings.push(`Normalized ${sortedParts.length} ${track} discontinuity parts with differing stream parameters.`);
    const mergedPath = path.join(job.tempDir, `merged_${track}.mp4`);
    const filterArgs = ['-hide_banner', '-loglevel', 'error', '-y'];
    const concatFflags = (container === 'ts' || container === 'aac')
      ? '+genpts+discardcorrupt'
      : '+discardcorrupt';
    for (const p of sortedParts) {
      filterArgs.push('-fflags', concatFflags, '-i', p.filePath);
    }

    const hasV = Boolean(firstVideo);
    const hasA = Boolean(firstAudio);
    const targetW = firstVideo?.width || 1280;
    const targetH = firstVideo?.height || 720;

    const filterParts = [];
    const concatInputs = [];
    for (let i = 0; i < sortedParts.length; i++) {
      if (hasV) {
        filterParts.push(
          `[${i}:v:0]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,setsar=1[v${i}]`
        );
        concatInputs.push(`[v${i}]`);
      }
      if (hasA) {
        filterParts.push(`[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
        concatInputs.push(`[a${i}]`);
      }
    }

    const vFlag = hasV ? 1 : 0;
    const aFlag = hasA ? 1 : 0;
    const outLabels = `${hasV ? '[vout]' : ''}${hasA ? '[aout]' : ''}`;
    filterParts.push(`${concatInputs.join('')}concat=n=${sortedParts.length}:v=${vFlag}:a=${aFlag}${outLabels}`);

    filterArgs.push('-filter_complex', filterParts.join(';'));
    if (hasV) {
      filterArgs.push('-map', '[vout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
    }
    if (hasA) {
      filterArgs.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k');
    }
    filterArgs.push('-avoid_negative_ts', 'make_zero', '-f', 'mp4', mergedPath);

    await spawnTracked(job, ffmpegPath, filterArgs);
    const mergedProbe = await probeFile(job, ffprobePath, mergedPath);
    return { path: mergedPath, isConcatList: false, container: 'mp4', probe: mergedProbe };
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') {
      send({ ok: false, type: 'error', error: 'Invalid message payload.' });
      return;
    }

    const jobId = typeof msg.jobId === 'string' ? msg.jobId : undefined;

    try {
      switch (msg.type) {
        case 'ping': {
          const ffmpegPath = findBinary('ffmpeg', hostDir);
          const ffprobePath = findBinary('ffprobe', hostDir);
          const [ffmpegVersion, downloadsDir] = await Promise.all([
            getFfmpegVersion(ffmpegPath),
            resolveDownloadsDir()
          ]);
          send({
            ok: true,
            type: 'pong',
            version: HOST_VERSION,
            ffmpegPath,
            ffprobePath,
            ffmpegVersion,
            downloadsDir
          });
          return;
        }

        case 'start_job': {
          if (!jobId || !VALID_JOB_ID_RE.test(jobId)) {
            send({ ok: false, type: 'error', jobId, error: 'Invalid jobId.' });
            return;
          }
          if (jobs.has(jobId)) {
            send({ ok: false, type: 'error', jobId, error: `Job "${jobId}" already exists.` });
            return;
          }

          const downloadsDir = await resolveDownloadsDir();
          const { targetDir, filename } = validateAndResolveOutput(
            msg.filename,
            msg.subfolder,
            downloadsDir,
            msg.outputFormat || 'mp4'
          );

          const videoContainer = String(msg.videoContainer || 'ts').toLowerCase();
          if (!VALID_VIDEO_CONTAINERS.has(videoContainer)) {
            throw new Error(`Unsupported videoContainer: "${videoContainer}".`);
          }

          const hasAudio = Boolean(msg.hasAudio);
          const audioContainer = String(msg.audioContainer || 'mp4').toLowerCase();
          if (hasAudio && !VALID_AUDIO_CONTAINERS.has(audioContainer)) {
            throw new Error(`Unsupported audioContainer: "${audioContainer}".`);
          }

          const tempDir = path.join(os.tmpdir(), 'fvd-companion', jobId);
          await fsp.mkdir(tempDir, { recursive: true });

          jobs.set(jobId, {
            jobId,
            tempDir,
            targetDir,
            requestedFilename: filename,
            videoContainer,
            hasAudio,
            audioContainer,
            parts: new Map(),
            writeChain: Promise.resolve(),
            cancelled: false,
            childProcess: null,
            partOutputPath: null
          });

          send({ ok: true, type: 'job_started', jobId });
          return;
        }

        case 'write_chunk': {
          const job = jobId ? jobs.get(jobId) : null;
          if (!job || job.cancelled) {
            send({ ok: false, type: 'error', jobId, error: 'Unknown or cancelled job.' });
            return;
          }

          const track = msg.track;
          if (track !== 'video' && track !== 'audio') {
            send({ ok: false, type: 'error', jobId, error: 'Invalid track: expected "video" or "audio".' });
            return;
          }

          const partIndex = Number.isInteger(msg.partIndex) && msg.partIndex >= 0 ? msg.partIndex : 0;
          const seq = Number.isInteger(msg.seq) ? msg.seq : 0;
          if (typeof msg.dataBase64 !== 'string') {
            send({ ok: false, type: 'error', jobId, error: 'Invalid dataBase64 payload.' });
            return;
          }

          job.writeChain = job.writeChain.then(async () => {
            if (job.cancelled) return;
            const buf = Buffer.from(msg.dataBase64, 'base64');
            const partKey = `${track}_${partIndex}`;
            let part = job.parts.get(partKey);
            if (!part) {
              const ext = track === 'video' ? job.videoContainer : job.audioContainer;
              const filePath = path.join(job.tempDir, `part_${track}_${partIndex}.${ext}`);
              const fh = await fsp.open(filePath, 'a');
              part = { track, partIndex, filePath, fh, bytes: 0 };
              job.parts.set(partKey, part);
            }
            if (buf.length > 0) {
              await writeAllToHandle(part.fh, buf);
              part.bytes += buf.length;
            }
            if (!job.cancelled) {
              send({ ok: true, type: 'chunk_ack', jobId, seq });
            }
          }).catch((err) => {
            if (!job.cancelled) {
              send({ ok: false, type: 'error', jobId, error: err?.message || 'Chunk write failed.' });
            }
          });
          return job.writeChain;
        }

        case 'finish_job': {
          const job = jobId ? jobs.get(jobId) : null;
          if (!job) {
            send({ ok: false, type: 'error', jobId, error: 'Unknown job.' });
            return;
          }

          await job.writeChain;
          if (job.cancelled) return;

          await closeJobHandles(job);

          const ffmpegPath = findBinary('ffmpeg', hostDir);
          const ffprobePath = findBinary('ffprobe', hostDir);
          if (!ffmpegPath || !ffprobePath) {
            await cleanupJobFiles(job);
            jobs.delete(jobId);
            send({
              ok: false,
              type: 'error',
              jobId,
              error: 'FFmpeg or FFprobe was not found. Run install-companion.bat to install FFmpeg.'
            });
            return;
          }

          const videoParts = Array.from(job.parts.values())
            .filter((p) => p.track === 'video' && p.bytes > 0)
            .sort((a, b) => a.partIndex - b.partIndex);

          const audioParts = Array.from(job.parts.values())
            .filter((p) => p.track === 'audio' && p.bytes > 0)
            .sort((a, b) => a.partIndex - b.partIndex);

          if (videoParts.length === 0) {
            await cleanupJobFiles(job);
            jobs.delete(jobId);
            send({ ok: false, type: 'error', jobId, error: 'No video data was received for this job.' });
            return;
          }

          send({
            ok: true,
            type: 'job_progress',
            jobId,
            stage: 'remuxing',
            message: 'Inspecting streams and remuxing into faststart MP4...'
          });

          const warnings = [];
          const videoInput = await prepareTrackInput(
            job,
            'video',
            videoParts,
            job.videoContainer,
            ffmpegPath,
            ffprobePath,
            warnings
          );

          let audioInput = null;
          if (audioParts.length > 0) {
            audioInput = await prepareTrackInput(
              job,
              'audio',
              audioParts,
              job.audioContainer,
              ffmpegPath,
              ffprobePath,
              warnings
            );
          }

          if (job.cancelled) return;

          await fsp.mkdir(job.targetDir, { recursive: true });
          let target = resolveCollisionPath(job.targetDir, job.requestedFilename);
          job.partOutputPath = target.partPath;

          const firstAttempt = buildFfmpegArgs({
            videoInput,
            audioInput,
            outputPath: target.partPath,
            forceVideoTranscode: false
          });
          warnings.push(...firstAttempt.warnings);

          let retried = false;
          let usedVideoCopy = firstAttempt.videoCopyUsed;

          const runTranscodeRetry = async (reasonWarning) => {
            retried = true;
            usedVideoCopy = false;
            await fsp.rm(target.partPath, { force: true }).catch(() => {});
            if (reasonWarning) {
              warnings.push(reasonWarning);
            }
            const retryAttempt = buildFfmpegArgs({
              videoInput,
              audioInput,
              outputPath: target.partPath,
              forceVideoTranscode: true
            });
            warnings.push(...retryAttempt.warnings);
            await spawnTracked(job, ffmpegPath, retryAttempt.args);
          };

          try {
            await spawnTracked(job, ffmpegPath, firstAttempt.args);
          } catch (err) {
            if (job.cancelled) return;
            if (!usedVideoCopy) {
              throw err;
            }
            // Retry with H.264 video transcode when stream copy fails
            await runTranscodeRetry(null);
          }

          if (job.cancelled) return;

          let stat = await fsp.stat(target.partPath);
          if (!stat || stat.size <= 0) {
            throw new Error('FFmpeg produced an empty output file.');
          }

          if (!retried && usedVideoCopy) {
            const outProbe = await probeFile(job, ffprobePath, target.partPath);
            if (job.cancelled) return;
            const fmtDur = Number(outProbe.format?.duration);
            const vidStream = outProbe.streams.find((s) => s.codec_type === 'video');
            const vidDur = Number(vidStream?.duration);
            const dur = Number.isFinite(fmtDur) && fmtDur > 0
              ? fmtDur
              : (Number.isFinite(vidDur) && vidDur > 0 ? vidDur : 0);
            const inputHadVideo = (videoInput.probe?.streams || []).some((s) => s.codec_type === 'video');

            if (!(dur > 0) || (inputHadVideo && !vidStream)) {
              const reason = !(dur > 0)
                ? 'invalid or zero duration'
                : 'missing video stream';
              await runTranscodeRetry(
                `Stream-copied output failed verification (${reason}); retrying with H.264 re-encode.`
              );
              if (job.cancelled) return;
              stat = await fsp.stat(target.partPath);
              if (!stat || stat.size <= 0) {
                throw new Error('FFmpeg produced an empty output file.');
              }
            }
          }

          // Re-check collision immediately before atomic rename
          if (fs.existsSync(target.finalPath)) {
            const refreshed = resolveCollisionPath(job.targetDir, job.requestedFilename);
            target = { ...target, finalPath: refreshed.finalPath, finalFilename: refreshed.finalFilename };
          }

          await fsp.rename(target.partPath, target.finalPath);
          job.partOutputPath = null;

          await cleanupJobFiles(job);
          jobs.delete(jobId);

          send({
            ok: true,
            type: 'job_done',
            jobId,
            outputPath: target.finalPath,
            filename: target.finalFilename,
            byteLength: stat.size,
            remuxEngine: 'ffmpeg',
            warnings
          });
          return;
        }

        case 'cancel_job': {
          const job = jobId ? jobs.get(jobId) : null;
          if (job) {
            job.cancelled = true;
            if (job.childProcess) {
              try {
                job.childProcess.kill('SIGKILL');
              } catch {
                try {
                  job.childProcess.kill();
                } catch {
                  // Ignore
                }
              }
            }
            await job.writeChain.catch(() => {});
            // Give Windows a brief moment to release handles of killed child process
            await new Promise((r) => setTimeout(r, 80));
            await cleanupJobFiles(job);
            jobs.delete(jobId);
          }
          send({ ok: true, type: 'job_cancelled', jobId });
          return;
        }

        default: {
          send({ ok: false, type: 'error', jobId, error: `Unknown message type: "${msg.type}".` });
        }
      }
    } catch (err) {
      const job = jobId ? jobs.get(jobId) : null;
      if (job && !job.cancelled && msg.type === 'finish_job') {
        await cleanupJobFiles(job).catch(() => {});
        jobs.delete(jobId);
      }
      if (!job?.cancelled) {
        send({ ok: false, type: 'error', jobId, error: err?.message || 'Unexpected host error.' });
      }
    }
  };

  const cleanupAllJobs = async () => {
    const remaining = Array.from(jobs.values());
    if (remaining.length === 0) return;

    let killedAny = false;
    for (const job of remaining) {
      job.cancelled = true;
      if (job.childProcess) {
        killedAny = true;
        try {
          job.childProcess.kill('SIGKILL');
        } catch {
          try {
            job.childProcess.kill();
          } catch {
            // Ignore
          }
        }
      }
    }

    await Promise.allSettled(remaining.map((job) => job.writeChain));
    if (killedAny) {
      await new Promise((r) => setTimeout(r, 80));
    }
    await Promise.allSettled(remaining.map((job) => cleanupJobFiles(job)));
    jobs.clear();
  };

  return {
    handleMessage,
    cleanupAllJobs,
    getJobs: () => jobs
  };
}

/**
 * Start the stdio Native Messaging host loop.
 */
function startStdioHost() {
  let writeChain = Promise.resolve();

  const send = (obj) => {
    const frame = encodeNativeMessage(obj);
    writeChain = writeChain.then(() => new Promise((resolve) => {
      if (process.stdout.destroyed || !process.stdout.writable) {
        resolve();
        return;
      }
      const ok = process.stdout.write(frame);
      if (ok) {
        resolve();
      } else {
        process.stdout.once('drain', resolve);
      }
    })).catch(() => {});
  };

  const session = createCompanionSession({ send });
  const inFlight = new Set();

  attachNativeReader(
    process.stdin,
    (msg) => {
      const p = session.handleMessage(msg).catch((err) => {
        send({ ok: false, type: 'error', jobId: msg?.jobId, error: err?.message || 'Internal error.' });
      });
      inFlight.add(p);
      p.finally(() => inFlight.delete(p));
    },
    (err) => {
      send({ ok: false, type: 'error', error: err?.message || 'Protocol error.' });
    }
  );

  process.stdin.on('end', () => {
    const drainAndExit = async () => {
      while (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      await session.cleanupAllJobs();
      await writeChain;
      process.exit(0);
    };
    drainAndExit().catch(() => process.exit(1));
  });

  const handleTermination = () => {
    session.cleanupAllJobs().finally(() => process.exit(0));
  };
  process.on('SIGTERM', handleTermination);
  process.on('SIGINT', handleTermination);

  process.stdin.resume();
}

const isMain = Boolean(
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()
);

if (isMain) {
  startStdioHost();
}

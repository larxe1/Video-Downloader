import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  encodeNativeMessage,
  findBinary,
  validateAndResolveOutput,
  resolveCollisionPath,
  buildFfmpegArgs
} from '../native-host/host.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, '..');
const HOST_MJS = path.join(REPO_DIR, 'native-host', 'host.mjs');

/**
 * Helper to spawn native-host/host.mjs with a custom FVD_DOWNLOADS_DIR and exchange 4-byte LE framed messages.
 */
function spawnHost(downloadsDir) {
  const child = spawn(process.execPath, [HOST_MJS], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FVD_DOWNLOADS_DIR: downloadsDir },
    windowsHide: true
  });

  let stdoutBuf = Buffer.alloc(0);
  const messageQueue = [];
  const waiters = [];
  const stderrChunks = [];

  child.stderr.on('data', (d) => stderrChunks.push(d));

  child.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    while (stdoutBuf.length >= 4) {
      const len = stdoutBuf.readUInt32LE(0);
      if (stdoutBuf.length < 4 + len) break;
      const body = stdoutBuf.subarray(4, 4 + len).toString('utf8');
      stdoutBuf = stdoutBuf.subarray(4 + len);
      const parsed = JSON.parse(body);
      if (waiters.length > 0) {
        waiters.shift().resolve(parsed);
      } else {
        messageQueue.push(parsed);
      }
    }
  });

  const send = (obj) => {
    child.stdin.write(encodeNativeMessage(obj));
  };

  const nextMessage = (timeoutMs = 10000) => {
    if (messageQueue.length > 0) {
      return Promise.resolve(messageQueue.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for host message. Stderr: ${Buffer.concat(stderrChunks).toString('utf8')}`));
      }, timeoutMs);
      waiters.push({
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });
  };

  const close = async () => {
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('close', resolve);
      setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 3000);
    });
  };

  return { child, send, nextMessage, close };
}

test('4-byte LE native framing round-trips ping/pong over live stdio host process', async () => {
  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-test-dl-'));
  const host = spawnHost(tmpDownloads);
  try {
    // Write the framed ping message in 2 split chunks to verify partial-read buffering
    const framed = encodeNativeMessage({ type: 'ping' });
    host.child.stdin.write(framed.subarray(0, 3));
    await new Promise((r) => setTimeout(r, 20));
    host.child.stdin.write(framed.subarray(3));

    const pong = await host.nextMessage();
    assert.equal(pong.ok, true);
    assert.equal(pong.type, 'pong');
    assert.equal(typeof pong.version, 'string');
    assert.equal(typeof pong.supportsSmartCut, 'boolean');
    assert.equal(path.resolve(pong.downloadsDir), path.resolve(tmpDownloads));
  } finally {
    await host.close();
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

test('strict path-traversal rejection blocks ../, C:\\evil, UNC, null bytes, and Windows reserved names (CON)', async () => {
  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-test-sec-'));
  try {
    const badFilenames = [
      '../escape.mp4',
      '..\\escape.mp4',
      'C:\\evil\\video.mp4',
      'D:video.mp4',
      '\\\\server\\share\\video.mp4',
      'CON',
      'CON.mp4',
      'nul.mp4',
      'COM1.mp4',
      'LPT9',
      'bad\0name.mp4',
      'sub/video.mp4'
    ];
    for (const bad of badFilenames) {
      assert.throws(
        () => validateAndResolveOutput(bad, '', tmpDownloads),
        `Expected filename "${bad}" to be rejected`
      );
    }

    const badSubfolders = [
      '../outside',
      'ok/../../outside',
      'C:\\Windows',
      '\\\\server\\share',
      '/etc/passwd',
      'CON',
      'ok/AUX',
      'bad\0dir',
      'a?b',
      'c?d',
      'e<f',
      'g|h'
    ];
    for (const badSub of badSubfolders) {
      assert.throws(
        () => validateAndResolveOutput('clip.mp4', badSub, tmpDownloads),
        `Expected subfolder "${badSub}" to be rejected`
      );
    }

    // Valid paths succeed and stay strictly inside tmpDownloads
    const good = validateAndResolveOutput('My Video (1080p).mp4', 'Videos/Clips', tmpDownloads);
    assert.equal(good.filename, 'My Video (1080p).mp4');
    assert.equal(good.targetDir, path.join(tmpDownloads, 'Videos', 'Clips'));

    // Also verify rejection over live stdio protocol
    const host = spawnHost(tmpDownloads);
    try {
      for (const bad of ['../evil.mp4', 'C:\\evil', 'CON']) {
        host.send({
          type: 'start_job',
          jobId: `sec_${Math.random().toString(36).slice(2, 8)}`,
          filename: bad,
          subfolder: '',
          outputFormat: 'mp4',
          videoContainer: 'ts',
          hasAudio: false
        });
        const resp = await host.nextMessage();
        assert.equal(resp.ok, false, `Live host must reject "${bad}"`);
        assert.equal(resp.type, 'error');
      }
    } finally {
      await host.close();
    }
  } finally {
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

test('resolveCollisionPath increments collision numbering cleanly', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-test-col-'));
  try {
    const first = resolveCollisionPath(dir, 'sample.mp4');
    assert.equal(first.finalFilename, 'sample.mp4');

    await fsp.writeFile(first.finalPath, 'x');
    const second = resolveCollisionPath(dir, 'sample.mp4');
    assert.equal(second.finalFilename, 'sample (1).mp4');

    await fsp.writeFile(second.finalPath, 'x');
    const third = resolveCollisionPath(dir, 'sample.mp4');
    assert.equal(third.finalFilename, 'sample (2).mp4');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('buildFfmpegArgs applies aac_adtstoasc ONLY for AAC in TS and transcodes non-MP4 audio', () => {
  // 1. TS with H.264 + AAC -> MUST include -bsf:a aac_adtstoasc and faststart
  const tsAac = buildFfmpegArgs({
    videoInput: {
      path: 'in.ts',
      container: 'ts',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }, { codec_type: 'audio', codec_name: 'aac' }] }
    },
    outputPath: 'out.mp4.part'
  });
  assert.ok(tsAac.args.includes('aac_adtstoasc'), 'TS+AAC must use aac_adtstoasc');
  assert.ok(tsAac.args.includes('+faststart'));
  assert.ok(tsAac.args.includes('+genpts+discardcorrupt'));
  assert.ok(tsAac.args.includes('make_zero'));

  // 2. TS without audio -> MUST NOT include aac_adtstoasc
  const tsVideoOnly = buildFfmpegArgs({
    videoInput: {
      path: 'in.ts',
      container: 'ts',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }] }
    },
    outputPath: 'out.mp4.part'
  });
  assert.ok(!tsVideoOnly.args.includes('aac_adtstoasc'), 'Audio-less TS must omit aac_adtstoasc');

  // 3. TS with MP3 audio -> MUST NOT include aac_adtstoasc
  const tsMp3 = buildFfmpegArgs({
    videoInput: {
      path: 'in.ts',
      container: 'ts',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }, { codec_type: 'audio', codec_name: 'mp3' }] }
    },
    outputPath: 'out.mp4.part'
  });
  assert.ok(!tsMp3.args.includes('aac_adtstoasc'), 'TS+MP3 must omit aac_adtstoasc');

  // 4. fMP4 with AAC audio -> MUST NOT include aac_adtstoasc or +genpts
  const mp4Aac = buildFfmpegArgs({
    videoInput: {
      path: 'in.mp4',
      container: 'mp4',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }, { codec_type: 'audio', codec_name: 'aac' }] }
    },
    outputPath: 'out.mp4.part'
  });
  assert.ok(!mp4Aac.args.includes('aac_adtstoasc'), 'MP4+AAC must omit aac_adtstoasc');
  assert.ok(mp4Aac.args.includes('+discardcorrupt'), 'MP4 must use +discardcorrupt');
  assert.ok(!mp4Aac.args.includes('+genpts+discardcorrupt'), 'MP4 must NOT use +genpts');

  // 5. WebM with H.264/AV1 video + Opus separate audio -> transcode audio to AAC 192k while keeping video copy
  const opusSeparate = buildFfmpegArgs({
    videoInput: {
      path: 'v.mp4',
      container: 'mp4',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }] }
    },
    audioInput: {
      path: 'a.webm',
      container: 'webm',
      probe: { streams: [{ codec_type: 'audio', codec_name: 'opus' }] }
    },
    outputPath: 'out.mp4.part'
  });
  const cvIdx = opusSeparate.args.indexOf('-c:v');
  const caIdx = opusSeparate.args.indexOf('-c:a');
  assert.equal(opusSeparate.args[cvIdx + 1], 'copy');
  assert.equal(opusSeparate.args[caIdx + 1], 'aac');
  assert.ok(!opusSeparate.args.includes('aac_adtstoasc'));
  assert.ok(!opusSeparate.args.includes('+genpts+discardcorrupt'), 'MP4/WebM must NOT use +genpts');
  assert.equal(
    opusSeparate.args.filter((a) => a === '+discardcorrupt').length,
    2,
    'Both MP4 and WebM inputs must use +discardcorrupt'
  );

  // 6. Separate raw ADTS AAC audio container -> applies aac_adtstoasc and +genpts+discardcorrupt for AAC input only
  const rawAacSeparate = buildFfmpegArgs({
    videoInput: {
      path: 'v.mp4',
      container: 'mp4',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }] }
    },
    audioInput: {
      path: 'a.aac',
      container: 'aac',
      probe: { streams: [{ codec_type: 'audio', codec_name: 'aac' }] }
    },
    outputPath: 'out.mp4.part'
  });
  assert.ok(rawAacSeparate.args.includes('aac_adtstoasc'), 'Raw AAC audio container must apply aac_adtstoasc');
  assert.equal(
    rawAacSeparate.args.filter((a) => a === '+discardcorrupt').length,
    1,
    'MP4 video input must use +discardcorrupt'
  );
  assert.equal(
    rawAacSeparate.args.filter((a) => a === '+genpts+discardcorrupt').length,
    1,
    'Raw AAC audio input must use +genpts+discardcorrupt'
  );

  // 7. Separate audioInput whose probe has no audio stream -> emits warning and -an
  const emptyAudioSeparate = buildFfmpegArgs({
    videoInput: {
      path: 'v.mp4',
      container: 'mp4',
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }] }
    },
    audioInput: {
      path: 'a.mp4',
      container: 'mp4',
      probe: { streams: [] }
    },
    outputPath: 'out.mp4.part'
  });
  assert.ok(emptyAudioSeparate.args.includes('-an'));
  assert.ok(emptyAudioSeparate.warnings.some((w) => /no recognizable audio stream/i.test(w)));

  // 8. HDR/10-bit transcode preserves 10-bit HEVC in MKV and warns cleanly when converting to 8-bit H.264 for MP4
  const hdrVideoStream = {
    codec_type: 'video',
    codec_name: 'vp9',
    pix_fmt: 'yuv420p10le',
    color_transfer: 'smpte2084',
    color_primaries: 'bt2020',
    color_space: 'bt2020nc'
  };
  const hdrMkv = buildFfmpegArgs({
    videoInput: { path: 'hdr.webm', container: 'webm', probe: { streams: [hdrVideoStream] } },
    outputFormat: 'mkv',
    outputPath: 'out.mkv.part',
    forceVideoTranscode: true,
    encodeQuality: 'high'
  });
  assert.equal(hdrMkv.args[hdrMkv.args.indexOf('-c:v') + 1], 'libx265');
  assert.equal(hdrMkv.args[hdrMkv.args.indexOf('-preset') + 1], 'medium');
  assert.equal(hdrMkv.args[hdrMkv.args.indexOf('-crf') + 1], '18');
  assert.equal(hdrMkv.args[hdrMkv.args.indexOf('-pix_fmt') + 1], 'yuv420p10le');
  assert.equal(hdrMkv.args[hdrMkv.args.indexOf('-color_trc') + 1], 'smpte2084');
  assert.equal(hdrMkv.args[hdrMkv.args.indexOf('-color_primaries') + 1], 'bt2020');

  const hdrMp4 = buildFfmpegArgs({
    videoInput: {
      path: 'hdr.webm',
      container: 'webm',
      probe: { streams: [hdrVideoStream, { codec_type: 'audio', codec_name: 'opus' }] }
    },
    outputFormat: 'mp4',
    outputPath: 'out.mp4.part',
    encodeQuality: 'high'
  });
  assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-c:v') + 1], 'libx264');
  assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-preset') + 1], 'medium');
  assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-crf') + 1], '16');
  assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-pix_fmt') + 1], 'yuv420p');
  assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-b:a') + 1], '256k');
  assert.ok(hdrMp4.warnings.some((w) => /Converted 10-bit\/HDR source to 8-bit H\.264 for MP4 compatibility/i.test(w)));
});

test('cancel_job cleans up job temp directory and returns job_cancelled', async () => {
  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-test-cancel-'));
  const jobId = `cancel_test_${Date.now()}`;
  const expectedTempDir = path.join(os.tmpdir(), 'fvd-companion', jobId);
  const host = spawnHost(tmpDownloads);

  try {
    host.send({
      type: 'start_job',
      jobId,
      filename: 'cancelled_clip.mp4',
      subfolder: '',
      outputFormat: 'mp4',
      videoContainer: 'ts',
      hasAudio: false
    });
    const started = await host.nextMessage();
    assert.equal(started.ok, true);
    assert.equal(started.type, 'job_started');
    assert.equal(fs.existsSync(expectedTempDir), true);

    host.send({
      type: 'write_chunk',
      jobId,
      track: 'video',
      partIndex: 0,
      seq: 0,
      dataBase64: Buffer.from('synthetic-payload-bytes').toString('base64')
    });
    const ack = await host.nextMessage();
    assert.equal(ack.ok, true);
    assert.equal(ack.type, 'chunk_ack');
    assert.equal(ack.seq, 0);

    host.send({ type: 'cancel_job', jobId });
    const cancelled = await host.nextMessage();
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.type, 'job_cancelled');
    assert.equal(cancelled.jobId, jobId);

    assert.equal(fs.existsSync(expectedTempDir), false, 'Temp job dir must be deleted on cancel_job');
  } finally {
    await host.close();
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

test('stdin disconnect cleans up remaining active job temp directories via cleanupAllJobs', async () => {
  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-test-disc-'));
  const jobId = `disconnect_test_${Date.now()}`;
  const expectedTempDir = path.join(os.tmpdir(), 'fvd-companion', jobId);
  const host = spawnHost(tmpDownloads);

  try {
    host.send({
      type: 'start_job',
      jobId,
      filename: 'abandoned_clip.mp4',
      subfolder: '',
      outputFormat: 'mp4',
      videoContainer: 'ts',
      hasAudio: false
    });
    const started = await host.nextMessage();
    assert.equal(started.ok, true);
    assert.equal(started.type, 'job_started');
    assert.equal(fs.existsSync(expectedTempDir), true);

    host.send({
      type: 'write_chunk',
      jobId,
      track: 'video',
      partIndex: 0,
      seq: 0,
      dataBase64: Buffer.from('abandoned-bytes').toString('base64')
    });
    const ack = await host.nextMessage();
    assert.equal(ack.ok, true);
    assert.equal(ack.type, 'chunk_ack');

    // Close stdin without finish_job or cancel_job
    await host.close();
    assert.equal(fs.existsSync(expectedTempDir), false, 'Temp job dir must be cleaned up when stdin closes');
  } finally {
    await fsp.rm(expectedTempDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

// Conditional end-to-end FFmpeg remux test (runs automatically when ffmpeg + ffprobe are installed)
const FFMPEG_PATH = findBinary('ffmpeg');
const FFPROBE_PATH = findBinary('ffprobe');

test(
  'end-to-end FFmpeg Companion remuxes multi-part TS discontinuity + separate audio into faststart MP4',
  { skip: !FFMPEG_PATH || !FFPROBE_PATH ? 'ffmpeg/ffprobe not installed in native-host/bin or PATH' : false },
  async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-e2e-'));
    const tmpDownloads = path.join(tmpDir, 'downloads');
    await fsp.mkdir(tmpDownloads, { recursive: true });

    const part0Ts = path.join(tmpDir, 'part0.ts');
    const part1Ts = path.join(tmpDir, 'part1.ts');
    const audioTs = path.join(tmpDir, 'audio.ts');

    // Generate two synthetic H.264 MPEG-TS video parts (simulating discontinuity) + separate AAC TS audio
    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', part0Ts
    ], { windowsHide: true });

    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', part1Ts
    ], { windowsHide: true });

    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'aac', '-b:a', '128k', '-f', 'mpegts', audioTs
    ], { windowsHide: true });

    const host = spawnHost(tmpDownloads);
    const jobId = `e2e_${Date.now()}`;

    try {
      host.send({
        type: 'start_job',
        jobId,
        filename: 'e2e_clip.mp4',
        subfolder: 'E2E',
        outputFormat: 'mp4',
        videoContainer: 'ts',
        hasAudio: true,
        audioContainer: 'ts'
      });
      assert.equal((await host.nextMessage()).type, 'job_started');

      let seq = 0;
      const streamFile = async (filePath, track, partIndex) => {
        const buf = await fsp.readFile(filePath);
        const CHUNK = 128 * 1024;
        for (let off = 0; off < buf.length; off += CHUNK) {
          const slice = buf.subarray(off, Math.min(off + CHUNK, buf.length));
          const mySeq = seq++;
          host.send({
            type: 'write_chunk',
            jobId,
            track,
            partIndex,
            seq: mySeq,
            dataBase64: slice.toString('base64')
          });
          const ack = await host.nextMessage();
          assert.equal(ack.ok, true);
          assert.equal(ack.type, 'chunk_ack');
          assert.equal(ack.seq, mySeq);
        }
      };

      await streamFile(part0Ts, 'video', 0);
      await streamFile(part1Ts, 'video', 1);
      await streamFile(audioTs, 'audio', 0);

      host.send({ type: 'finish_job', jobId });

      const progressMsg = await host.nextMessage(30000);
      assert.equal(progressMsg.ok, true);
      assert.equal(progressMsg.type, 'job_progress');
      assert.equal(progressMsg.stage, 'remuxing');

      const doneMsg = await host.nextMessage(30000);
      assert.equal(doneMsg.ok, true);
      assert.equal(doneMsg.type, 'job_done');
      assert.equal(doneMsg.remuxEngine, 'ffmpeg');
      assert.equal(doneMsg.filename, 'e2e_clip.mp4');
      assert.ok(doneMsg.byteLength > 1000);
      assert.equal(fs.existsSync(doneMsg.outputPath), true);

      // Verify faststart: scan top-level MP4 boxes to ensure moov appears before mdat
      const outBytes = await fsp.readFile(doneMsg.outputPath);
      const boxes = [];
      let pos = 0;
      while (pos + 8 <= outBytes.length) {
        const size = outBytes.readUInt32BE(pos);
        const type = outBytes.subarray(pos + 4, pos + 8).toString('ascii');
        if (size < 8) break;
        boxes.push({ type, offset: pos });
        pos += size;
      }
      const moovBox = boxes.find((b) => b.type === 'moov');
      const mdatBox = boxes.find((b) => b.type === 'mdat');
      assert.ok(moovBox && mdatBox, 'Output MP4 must contain moov and mdat');
      assert.ok(moovBox.offset < mdatBox.offset, 'moov must appear before mdat (faststart)');

      // Verify H.264 + AAC streams via ffprobe
      const { stdout } = await execFileAsync(FFPROBE_PATH, [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name',
        '-of', 'json',
        doneMsg.outputPath
      ], { windowsHide: true });
      const probe = JSON.parse(stdout);
      assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
      assert.ok(probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
    } finally {
      await host.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }
);

function parseTopLevelBoxes(buf) {
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= buf.length) {
    let size = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (size === 1) {
      if (pos + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
    } else if (size === 0) {
      size = buf.length - pos;
    }
    if (size < 8) break;
    boxes.push({ type, offset: pos, size });
    pos += size;
  }
  return boxes;
}

test(
  'end-to-end FFmpeg Companion muxes Twitter-style fMP4 video + separate fMP4 audio into faststart MP4 with audio',
  { skip: !FFMPEG_PATH || !FFPROBE_PATH ? 'ffmpeg/ffprobe not installed in native-host/bin or PATH' : false },
  async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-fmp4-e2e-'));
    const tmpDownloads = path.join(tmpDir, 'downloads');
    await fsp.mkdir(tmpDownloads, { recursive: true });

    const videoFmp4 = path.join(tmpDir, 'video_only.mp4');
    const audioFmp4 = path.join(tmpDir, 'audio_only.mp4');

    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', videoFmp4
    ], { windowsHide: true });

    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', audioFmp4
    ], { windowsHide: true });

    const host = spawnHost(tmpDownloads);
    const jobId = `fmp4_e2e_${Date.now()}`;

    try {
      host.send({
        type: 'start_job',
        jobId,
        filename: 'twitter_fmp4_clip.mp4',
        subfolder: 'E2E',
        outputFormat: 'mp4',
        videoContainer: 'mp4',
        hasAudio: true,
        audioContainer: 'mp4'
      });
      assert.equal((await host.nextMessage()).type, 'job_started');

      let seq = 0;
      const streamFile = async (filePath, track) => {
        const buf = await fsp.readFile(filePath);
        const CHUNK = 128 * 1024;
        for (let off = 0; off < buf.length; off += CHUNK) {
          const slice = buf.subarray(off, Math.min(off + CHUNK, buf.length));
          const mySeq = seq++;
          host.send({
            type: 'write_chunk',
            jobId,
            track,
            partIndex: 0,
            seq: mySeq,
            dataBase64: slice.toString('base64')
          });
          const ack = await host.nextMessage();
          assert.equal(ack.ok, true);
          assert.equal(ack.type, 'chunk_ack');
        }
      };

      await streamFile(videoFmp4, 'video');
      await streamFile(audioFmp4, 'audio');

      host.send({ type: 'finish_job', jobId });

      const progressMsg = await host.nextMessage(30000);
      assert.equal(progressMsg.type, 'job_progress');

      const doneMsg = await host.nextMessage(30000);
      assert.equal(doneMsg.ok, true);
      assert.equal(doneMsg.type, 'job_done');
      assert.equal(doneMsg.filename, 'twitter_fmp4_clip.mp4');
      assert.equal(fs.existsSync(doneMsg.outputPath), true);

      const outBytes = await fsp.readFile(doneMsg.outputPath);
      const boxes = parseTopLevelBoxes(outBytes);
      const moovBox = boxes.find((b) => b.type === 'moov');
      const mdatBox = boxes.find((b) => b.type === 'mdat');
      assert.ok(moovBox && mdatBox, 'Output MP4 must contain moov and mdat');
      assert.ok(moovBox.offset < mdatBox.offset, 'moov must appear before mdat (faststart)');
      assert.equal(boxes.filter((b) => b.type === 'moof').length, 0, 'Output MP4 must contain zero moof boxes');

      const { stdout } = await execFileAsync(FFPROBE_PATH, [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name:format=duration,start_time',
        '-of', 'json',
        doneMsg.outputPath
      ], { windowsHide: true });
      const probe = JSON.parse(stdout);
      assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
      assert.ok(probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));

      const dur = Number(probe.format?.duration);
      const startTime = Number(probe.format?.start_time || 0);
      assert.ok(dur > 1.5 && dur < 2.6, `Expected duration ~2.0s, got ${dur}`);
      assert.ok(Math.abs(startTime) < 0.25, `Expected start_time near 0, got ${startTime}`);
    } finally {
      await host.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'end-to-end FFmpeg Companion preserves duration and start_time for B-frame + non-zero timestamp fMP4',
  { skip: !FFMPEG_PATH || !FFPROBE_PATH ? 'ffmpeg/ffprobe not installed in native-host/bin or PATH' : false },
  async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-fmp4-bframe-e2e-'));
    const tmpDownloads = path.join(tmpDir, 'downloads');
    await fsp.mkdir(tmpDownloads, { recursive: true });

    const videoFmp4 = path.join(tmpDir, 'video_bframe.mp4');
    const audioFmp4 = path.join(tmpDir, 'audio_offset.mp4');

    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-bf', '2',
      '-output_ts_offset', '12',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', videoFmp4
    ], { windowsHide: true });

    await execFileAsync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'aac', '-b:a', '128k',
      '-output_ts_offset', '12',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', audioFmp4
    ], { windowsHide: true });

    const host = spawnHost(tmpDownloads);
    const jobId = `fmp4_bframe_e2e_${Date.now()}`;

    try {
      host.send({
        type: 'start_job',
        jobId,
        filename: 'bframe_offset_clip.mp4',
        subfolder: 'E2E',
        outputFormat: 'mp4',
        videoContainer: 'mp4',
        hasAudio: true,
        audioContainer: 'mp4'
      });
      assert.equal((await host.nextMessage()).type, 'job_started');

      let seq = 0;
      const streamFile = async (filePath, track) => {
        const buf = await fsp.readFile(filePath);
        const CHUNK = 128 * 1024;
        for (let off = 0; off < buf.length; off += CHUNK) {
          const slice = buf.subarray(off, Math.min(off + CHUNK, buf.length));
          const mySeq = seq++;
          host.send({
            type: 'write_chunk',
            jobId,
            track,
            partIndex: 0,
            seq: mySeq,
            dataBase64: slice.toString('base64')
          });
          const ack = await host.nextMessage();
          assert.equal(ack.ok, true);
          assert.equal(ack.type, 'chunk_ack');
        }
      };

      await streamFile(videoFmp4, 'video');
      await streamFile(audioFmp4, 'audio');

      host.send({ type: 'finish_job', jobId });

      const progressMsg = await host.nextMessage(30000);
      assert.equal(progressMsg.type, 'job_progress');

      const doneMsg = await host.nextMessage(30000);
      assert.equal(doneMsg.ok, true);
      assert.equal(doneMsg.type, 'job_done');
      assert.equal(doneMsg.filename, 'bframe_offset_clip.mp4');
      assert.equal(fs.existsSync(doneMsg.outputPath), true);

      const outBytes = await fsp.readFile(doneMsg.outputPath);
      const boxes = parseTopLevelBoxes(outBytes);
      const moovBox = boxes.find((b) => b.type === 'moov');
      const mdatBox = boxes.find((b) => b.type === 'mdat');
      assert.ok(moovBox && mdatBox, 'Output MP4 must contain moov and mdat');
      assert.ok(moovBox.offset < mdatBox.offset, 'moov must appear before mdat (faststart)');
      assert.equal(boxes.filter((b) => b.type === 'moof').length, 0, 'Output MP4 must contain zero moof boxes');

      const { stdout } = await execFileAsync(FFPROBE_PATH, [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name:format=duration,start_time',
        '-of', 'json',
        doneMsg.outputPath
      ], { windowsHide: true });
      const probe = JSON.parse(stdout);
      assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
      assert.ok(probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));

      const dur = Number(probe.format?.duration);
      const startTime = Number(probe.format?.start_time || 0);
      assert.ok(dur > 1.5 && dur < 2.6, `Expected duration ~2.0s, got ${dur}`);
      assert.ok(Math.abs(startTime) < 0.25, `Expected start_time near 0, got ${startTime}`);
    } finally {
      await host.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }
);

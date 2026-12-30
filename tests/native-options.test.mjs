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
  MAX_SUBTITLE_BYTES,
  encodeNativeMessage,
  findBinary,
  normalizeOutputFormat,
  normalizeSubtitleLang,
  validateSubtitlePayload,
  validateAndResolveOutput,
  buildFfmpegArgs,
  createCompanionSession
} from '../native-host/host.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, '..');
const HOST_MJS = path.join(REPO_DIR, 'native-host', 'host.mjs');
const FFMPEG_PATH = findBinary('ffmpeg');
const FFPROBE_PATH = findBinary('ffprobe');

const SAMPLE_SRT = [
  '1',
  '00:00:00,000 --> 00:00:00,800',
  'Hello from subtitle track',
  ''
].join('\r\n');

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

  const nextMessage = (timeoutMs = 15000) => {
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

  const waitForDone = async () => {
    for (;;) {
      const msg = await nextMessage();
      if (msg.type === 'job_done' || msg.type === 'error') {
        return msg;
      }
    }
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

  return { child, send, nextMessage, waitForDone, close };
}

async function probeMedia(filePath) {
  const { stdout } = await execFileAsync(
    FFPROBE_PATH,
    [
      '-v', 'error',
      '-show_entries', 'format=format_name,duration:stream=index,codec_type,codec_name,duration:stream_tags=language',
      '-of', 'json',
      filePath
    ],
    { windowsHide: true }
  );
  return JSON.parse(stdout);
}

async function sendFileChunks(host, jobId, track, filePath) {
  const buf = await fsp.readFile(filePath);
  const chunkSize = 64 * 1024;
  let seq = 0;
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
    host.send({
      type: 'write_chunk',
      jobId,
      track,
      partIndex: 0,
      seq,
      dataBase64: slice.toString('base64')
    });
    const ack = await host.nextMessage();
    assert.equal(ack.ok, true);
    assert.equal(ack.type, 'chunk_ack');
    seq++;
  }
}

test('ping/pong advertises supportsMkv and supportsSubtitles capabilities', async () => {
  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-opt-ping-'));
  const host = spawnHost(tmpDownloads);
  try {
    host.send({ type: 'ping' });
    const pong = await host.nextMessage();
    assert.equal(pong.ok, true);
    assert.equal(pong.type, 'pong');
    assert.equal(pong.supportsMkv, true);
    assert.equal(pong.supportsSubtitles, true);
    assert.equal(typeof pong.version, 'string');
    assert.equal(path.resolve(pong.downloadsDir), path.resolve(tmpDownloads));
  } finally {
    await host.close();
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

test('normalizeOutputFormat and validateAndResolveOutput allow only mp4 and mkv', async () => {
  assert.equal(normalizeOutputFormat(undefined), 'mp4');
  assert.equal(normalizeOutputFormat(null), 'mp4');
  assert.equal(normalizeOutputFormat(''), 'mp4');
  assert.equal(normalizeOutputFormat('MP4'), 'mp4');
  assert.equal(normalizeOutputFormat(' mkv '), 'mkv');

  for (const bad of ['avi', 'mov', 'webm', 'mp4.exe', '../mkv', 'mp4\0', 123, {}]) {
    assert.throws(() => normalizeOutputFormat(bad), `Expected outputFormat ${String(bad)} to be rejected`);
  }

  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-opt-fmt-'));
  try {
    const mkv = validateAndResolveOutput('lecture.mp4', 'Course', tmpDownloads, 'mkv');
    assert.equal(mkv.filename, 'lecture.mkv');
    assert.equal(mkv.targetDir, path.join(tmpDownloads, 'Course'));

    const mp4Default = validateAndResolveOutput('lecture.mkv', '', tmpDownloads);
    assert.equal(mp4Default.filename, 'lecture.mp4');

    assert.throws(() => validateAndResolveOutput('lecture.mp4', '', tmpDownloads, 'avi'));
    assert.throws(() => validateAndResolveOutput('lecture.mp4', '', tmpDownloads, 'exe'));
  } finally {
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

test('normalizeSubtitleLang maps tags safely to 3-letter ISO-639-2 codes', () => {
  assert.equal(normalizeSubtitleLang(undefined), 'und');
  assert.equal(normalizeSubtitleLang(''), 'und');
  assert.equal(normalizeSubtitleLang('en'), 'eng');
  assert.equal(normalizeSubtitleLang('en-US'), 'eng');
  assert.equal(normalizeSubtitleLang('JA_jp'), 'jpn');
  assert.equal(normalizeSubtitleLang('zh-Hans'), 'zho');
  assert.equal(normalizeSubtitleLang('pt-BR'), 'por');
  assert.equal(normalizeSubtitleLang('fil'), 'fil');
  assert.equal(normalizeSubtitleLang('tl'), 'tgl');
  assert.equal(normalizeSubtitleLang('xyz'), 'xyz');
  assert.equal(normalizeSubtitleLang('english'), 'und');
  assert.equal(normalizeSubtitleLang('xx'), 'und');

  assert.throws(() => normalizeSubtitleLang(42));
  assert.throws(() => normalizeSubtitleLang('en\0evil'));
  assert.throws(() => normalizeSubtitleLang('a'.repeat(33)));
});

test('validateSubtitlePayload enforces shape, null bytes, 400KB UTF-8 cap, and SRT structure', () => {
  assert.equal(validateSubtitlePayload(null), null);
  assert.equal(validateSubtitlePayload(undefined), null);

  const valid = validateSubtitlePayload({ text: `\uFEFF${SAMPLE_SRT}`, lang: 'en-US' });
  assert.equal(valid.validSrt, true);
  assert.equal(valid.lang, 'eng');
  assert.ok(!valid.text.includes('\uFEFF'));
  assert.ok(!valid.text.includes('\r'));

  // Exact 400KB UTF-8 payload succeeds
  const prefix = '1\n00:00:00,000 --> 00:00:01,000\n';
  const exactBuf = prefix + 'a'.repeat(MAX_SUBTITLE_BYTES - Buffer.byteLength(prefix, 'utf8'));
  assert.equal(Buffer.byteLength(exactBuf, 'utf8'), MAX_SUBTITLE_BYTES);
  assert.equal(validateSubtitlePayload({ text: exactBuf, lang: 'en' }).validSrt, true);

  // 400KB + 1 byte fails (multi-byte UTF-8 check)
  const overUtf8 = prefix + 'é'.repeat(Math.ceil((MAX_SUBTITLE_BYTES - Buffer.byteLength(prefix, 'utf8') + 1) / 2));
  assert.ok(Buffer.byteLength(overUtf8, 'utf8') > MAX_SUBTITLE_BYTES);
  assert.throws(() => validateSubtitlePayload({ text: overUtf8, lang: 'en' }), /400KB/i);

  // Reject invalid types and null bytes
  for (const bad of ['string', 123, [], { lang: 'en' }, { text: 123, lang: 'en' }, { text: '1\n00:00:00,000 --> 00:00:01,000\n\0bad', lang: 'en' }]) {
    assert.throws(() => validateSubtitlePayload(bad));
  }

  // Empty and non-SRT payloads downgrade to validSrt: false without leaking user text
  const empty = validateSubtitlePayload({ text: '   \r\n  ', lang: 'en' });
  assert.equal(empty.validSrt, false);
  assert.match(empty.warning, /empty/i);

  const canary = 'SECRET_USER_SUBTITLE_CANARY_9876';
  const garbage = validateSubtitlePayload({ text: `WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n${canary}`, lang: 'en' });
  assert.equal(garbage.validSrt, false);
  assert.match(garbage.warning, /valid SRT/i);
  assert.ok(!garbage.warning.includes(canary));
});

test('buildFfmpegArgs configures mov_text for MP4, srt for MKV, safe whitelist, and codec copy', () => {
  const videoInput = {
    path: 'video.ts',
    container: 'ts',
    probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }] }
  };
  const audioInput = {
    path: 'audio.ts',
    container: 'ts',
    probe: { streams: [{ codec_type: 'audio', codec_name: 'aac' }] }
  };
  const subtitleInput = { path: 'subtitle.srt', lang: 'en-US' };

  // MP4 + subtitle
  const mp4 = buildFfmpegArgs({
    videoInput,
    audioInput,
    subtitleInput,
    outputFormat: 'mp4',
    outputPath: 'out.mp4.part'
  });
  assert.ok(mp4.args.includes('-f') && mp4.args.includes('srt'));
  const wlIdx = mp4.args.indexOf('-protocol_whitelist');
  assert.ok(wlIdx >= 0 && mp4.args[wlIdx + 1] === 'file');
  const mapSubIdx = mp4.args.indexOf('2:s:0');
  assert.ok(mapSubIdx > 0 && mp4.args[mapSubIdx - 1] === '-map');
  const csIdx = mp4.args.indexOf('-c:s');
  assert.ok(csIdx >= 0 && mp4.args[csIdx + 1] === 'mov_text');
  assert.ok(mp4.args.includes('language=eng'));
  assert.ok(mp4.args.includes('-disposition:s:0'));
  assert.ok(!mp4.args.includes('-shortest'), 'Must omit -shortest when subtitle is attached');
  assert.ok(mp4.args.includes('+faststart'));
  assert.ok(mp4.args.includes('mp4'));

  // MKV + VP9/Opus + subtitle keeps original video/audio without transcoding
  const mkv = buildFfmpegArgs({
    videoInput: {
      path: 'v.webm',
      container: 'webm',
      probe: { streams: [{ codec_type: 'video', codec_name: 'vp9' }] }
    },
    audioInput: {
      path: 'a.webm',
      container: 'webm',
      probe: { streams: [{ codec_type: 'audio', codec_name: 'opus' }] }
    },
    subtitleInput: { path: 'subtitle.srt', lang: 'ja' },
    outputFormat: 'mkv',
    outputPath: 'out.mkv.part'
  });
  assert.equal(mkv.videoCopyUsed, true);
  assert.equal(mkv.warnings.length, 0);
  assert.equal(mkv.args[mkv.args.indexOf('-c:v') + 1], 'copy');
  assert.equal(mkv.args[mkv.args.indexOf('-c:a') + 1], 'copy');
  assert.equal(mkv.args[mkv.args.indexOf('-c:s') + 1], 'srt');
  assert.ok(mkv.args.includes('language=jpn'));
  assert.ok(!mkv.args.includes('-shortest'));
  assert.ok(!mkv.args.includes('+faststart'));
  assert.ok(mkv.args.includes('matroska'));

  // Reject unsafe subtitle path
  assert.throws(() => buildFfmpegArgs({
    videoInput,
    subtitleInput: { path: 'bad\0sub.srt', lang: 'en' },
    outputPath: 'out.mp4.part'
  }));
});

test('live start_job rejects bad format/oversize subtitle and cancel cleans up subtitle temp file', async () => {
  const tmpDownloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-opt-sec-'));
  const host = spawnHost(tmpDownloads);
  const cancelJobId = `sub_cancel_${Date.now()}`;
  const expectedTempDir = path.join(os.tmpdir(), 'fvd-companion', cancelJobId);
  try {
    host.send({
      type: 'start_job',
      jobId: `bad_fmt_${Date.now()}`,
      filename: 'clip.mp4',
      outputFormat: 'avi',
      videoContainer: 'ts',
      hasAudio: false
    });
    const badFmtResp = await host.nextMessage();
    assert.equal(badFmtResp.ok, false);
    assert.equal(badFmtResp.type, 'error');

    const secret = 'PRIVATE_SUB_LEAK_TOKEN_54321';
    const oversized = `1\n00:00:00,000 --> 00:00:01,000\n${secret}${'x'.repeat(MAX_SUBTITLE_BYTES)}`;
    host.send({
      type: 'start_job',
      jobId: `big_sub_${Date.now()}`,
      filename: 'clip.mp4',
      outputFormat: 'mp4',
      subtitle: { text: oversized, lang: 'en' },
      videoContainer: 'ts',
      hasAudio: false
    });
    const bigSubResp = await host.nextMessage();
    assert.equal(bigSubResp.ok, false);
    assert.equal(bigSubResp.type, 'error');
    assert.ok(!String(bigSubResp.error).includes(secret), 'Error must not leak subtitle content');

    host.send({
      type: 'start_job',
      jobId: cancelJobId,
      filename: 'clip.mkv',
      outputFormat: 'mkv',
      subtitle: { text: SAMPLE_SRT, lang: 'en' },
      videoContainer: 'ts',
      hasAudio: false
    });
    const started = await host.nextMessage();
    assert.equal(started.ok, true);
    assert.equal(fs.existsSync(path.join(expectedTempDir, 'subtitle.srt')), true);

    host.send({ type: 'cancel_job', jobId: cancelJobId });
    const cancelled = await host.nextMessage();
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.type, 'job_cancelled');
    assert.equal(fs.existsSync(expectedTempDir), false);
  } finally {
    await host.close();
    await fsp.rm(expectedTempDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpDownloads, { recursive: true, force: true });
  }
});

test(
  'end-to-end MP4 embeds switchable mov_text subtitle without truncating video duration',
  { skip: !FFMPEG_PATH || !FFPROBE_PATH ? 'ffmpeg/ffprobe not installed' : false },
  async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-opt-mp4-'));
    const tmpDownloads = path.join(tmpDir, 'downloads');
    await fsp.mkdir(tmpDownloads, { recursive: true });
    const videoTs = path.join(tmpDir, 'video.ts');
    const audioTs = path.join(tmpDir, 'audio.ts');

    await execFileAsync(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15:duration=2.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', videoTs
    ], { windowsHide: true });
    await execFileAsync(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5',
      '-c:a', 'aac', '-b:a', '96k', '-f', 'mpegts', audioTs
    ], { windowsHide: true });

    const host = spawnHost(tmpDownloads);
    const jobId = `opt_mp4_${Date.now()}`;
    try {
      const srtWithUrlText = '1\n00:00:00,000 --> 00:00:00,800\nRef https://127.0.0.1:9/no-fetch\n';
      host.send({
        type: 'start_job',
        jobId,
        filename: 'captioned.mp4',
        outputFormat: 'mp4',
        subtitle: { text: srtWithUrlText, lang: 'en-US' },
        videoContainer: 'ts',
        hasAudio: true,
        audioContainer: 'ts'
      });
      assert.equal((await host.nextMessage()).type, 'job_started');
      await sendFileChunks(host, jobId, 'video', videoTs);
      await sendFileChunks(host, jobId, 'audio', audioTs);
      host.send({ type: 'finish_job', jobId });

      const done = await host.waitForDone();
      assert.equal(done.ok, true, JSON.stringify(done));
      assert.equal(done.type, 'job_done');
      assert.equal(done.outputFormat, 'mp4');
      assert.equal(done.subtitleEmbedded, true);
      assert.ok(done.filename.endsWith('.mp4'));
      assert.equal(done.warnings.length, 0);

      const probe = await probeMedia(done.outputPath);
      const vid = probe.streams.find((s) => s.codec_type === 'video');
      const aud = probe.streams.find((s) => s.codec_type === 'audio');
      const sub = probe.streams.find((s) => s.codec_type === 'subtitle');
      assert.equal(vid?.codec_name, 'h264');
      assert.equal(aud?.codec_name, 'aac');
      assert.equal(sub?.codec_name, 'mov_text');
      assert.equal(sub?.tags?.language, 'eng');
      assert.ok(Number(vid?.duration) >= 2.2, `Expected full video duration >=2.2s, got ${vid?.duration}`);
      assert.equal(fs.existsSync(path.join(os.tmpdir(), 'fvd-companion', jobId)), false);
    } finally {
      await host.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'end-to-end MKV embeds switchable srt subtitle and preserves original VP9/Opus codecs',
  { skip: !FFMPEG_PATH || !FFPROBE_PATH ? 'ffmpeg/ffprobe not installed' : false },
  async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-opt-mkv-'));
    const tmpDownloads = path.join(tmpDir, 'downloads');
    await fsp.mkdir(tmpDownloads, { recursive: true });
    const videoWebm = path.join(tmpDir, 'video.webm');
    const audioWebm = path.join(tmpDir, 'audio.webm');

    await execFileAsync(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=2',
      '-c:v', 'libvpx-vp9', '-b:v', '200k', '-f', 'webm', videoWebm
    ], { windowsHide: true });
    await execFileAsync(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'libopus', '-b:a', '64k', '-f', 'webm', audioWebm
    ], { windowsHide: true });

    const host = spawnHost(tmpDownloads);
    const jobId = `opt_mkv_${Date.now()}`;
    try {
      host.send({
        type: 'start_job',
        jobId,
        filename: 'vp9_clip.mp4',
        outputFormat: 'mkv',
        subtitle: { text: SAMPLE_SRT, lang: 'ja' },
        videoContainer: 'webm',
        hasAudio: true,
        audioContainer: 'webm'
      });
      assert.equal((await host.nextMessage()).type, 'job_started');
      await sendFileChunks(host, jobId, 'video', videoWebm);
      await sendFileChunks(host, jobId, 'audio', audioWebm);
      host.send({ type: 'finish_job', jobId });

      const done = await host.waitForDone();
      assert.equal(done.ok, true, JSON.stringify(done));
      assert.equal(done.type, 'job_done');
      assert.equal(done.outputFormat, 'mkv');
      assert.equal(done.subtitleEmbedded, true);
      assert.ok(done.filename.endsWith('.mkv'));
      assert.equal(done.warnings.length, 0);

      const probe = await probeMedia(done.outputPath);
      assert.match(probe.format?.format_name || '', /matroska/i);
      const vid = probe.streams.find((s) => s.codec_type === 'video');
      const aud = probe.streams.find((s) => s.codec_type === 'audio');
      const sub = probe.streams.find((s) => s.codec_type === 'subtitle');
      assert.equal(vid?.codec_name, 'vp9');
      assert.equal(aud?.codec_name, 'opus');
      assert.equal(sub?.codec_name, 'subrip');
      assert.equal(sub?.tags?.language, 'jpn');
      assert.ok(Number(probe.format?.duration) >= 1.8, `Expected duration >=1.8s, got ${probe.format?.duration}`);
      assert.equal(fs.existsSync(path.join(os.tmpdir(), 'fvd-companion', jobId)), false);
    } finally {
      await host.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'invalid SRT and FFmpeg subtitle failure both preserve video, retry without captions, and report warnings',
  { skip: !FFMPEG_PATH || !FFPROBE_PATH ? 'ffmpeg/ffprobe not installed' : false },
  async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-opt-fail-'));
    const tmpDownloads = path.join(tmpDir, 'downloads');
    await fsp.mkdir(tmpDownloads, { recursive: true });
    const videoTs = path.join(tmpDir, 'video.ts');
    const prevDownloadsEnv = process.env.FVD_DOWNLOADS_DIR;
    process.env.FVD_DOWNLOADS_DIR = tmpDownloads;

    await execFileAsync(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=1.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', videoTs
    ], { windowsHide: true });

    const videoB64 = (await fsp.readFile(videoTs)).toString('base64');

    try {
      // Case 1: Invalid SRT text with secret canary -> skips embedding, preserves MKV, never leaks canary
      const messages1 = [];
      const session1 = createCompanionSession({ send: (m) => messages1.push(m) });
      const canary = 'TOP_SECRET_CAPTION_TEXT_XYZ';
      const jobId1 = `bad_srt_${Date.now()}`;
      await session1.handleMessage({
        type: 'start_job',
        jobId: jobId1,
        filename: 'keep_video.mkv',
        outputFormat: 'mkv',
        subtitle: { text: `garbage ${canary}`, lang: 'en' },
        videoContainer: 'ts',
        hasAudio: false
      });
      await session1.handleMessage({
        type: 'write_chunk',
        jobId: jobId1,
        track: 'video',
        partIndex: 0,
        seq: 0,
        dataBase64: videoB64
      });
      await session1.handleMessage({ type: 'finish_job', jobId: jobId1 });

      const done1 = messages1.find((m) => m.type === 'job_done');
      assert.ok(done1 && done1.ok, JSON.stringify(messages1));
      assert.equal(done1.outputFormat, 'mkv');
      assert.equal(done1.subtitleEmbedded, false);
      assert.ok(done1.warnings.some((w) => /subtitle/i.test(w)));
      assert.ok(!JSON.stringify(messages1).includes(canary));
      const probe1 = await probeMedia(done1.outputPath);
      assert.equal(probe1.streams.some((s) => s.codec_type === 'video'), true);
      assert.equal(probe1.streams.some((s) => s.codec_type === 'subtitle'), false);

      // Case 2: Valid SRT passes start_job, then disappears before finish_job so FFmpeg genuinely fails subtitle mux
      const messages2 = [];
      const session2 = createCompanionSession({ send: (m) => messages2.push(m) });
      const jobId2 = `ffmpeg_sub_fail_${Date.now()}`;
      await session2.handleMessage({
        type: 'start_job',
        jobId: jobId2,
        filename: 'retry_video.mp4',
        outputFormat: 'mp4',
        subtitle: { text: SAMPLE_SRT, lang: 'en' },
        videoContainer: 'ts',
        hasAudio: false
      });
      await session2.handleMessage({
        type: 'write_chunk',
        jobId: jobId2,
        track: 'video',
        partIndex: 0,
        seq: 0,
        dataBase64: videoB64
      });
      // Force FFmpeg subtitle input failure at mux time
      await fsp.rm(path.join(os.tmpdir(), 'fvd-companion', jobId2, 'subtitle.srt'), { force: true });
      await session2.handleMessage({ type: 'finish_job', jobId: jobId2 });

      const done2 = messages2.find((m) => m.type === 'job_done');
      assert.ok(done2 && done2.ok, JSON.stringify(messages2));
      assert.equal(done2.outputFormat, 'mp4');
      assert.equal(done2.subtitleEmbedded, false);
      assert.ok(done2.warnings.some((w) => /Subtitle embedding failed/i.test(w)));
      assert.ok(!done2.warnings.some((w) => /Re-encoded video/i.test(w)), 'Should retry without captions before transcoding');
      const probe2 = await probeMedia(done2.outputPath);
      assert.equal(probe2.streams.find((s) => s.codec_type === 'video')?.codec_name, 'h264');
      assert.equal(probe2.streams.some((s) => s.codec_type === 'subtitle'), false);
      assert.equal(fs.existsSync(path.join(os.tmpdir(), 'fvd-companion', jobId2)), false);
    } finally {
      if (prevDownloadsEnv === undefined) {
        delete process.env.FVD_DOWNLOADS_DIR;
      } else {
        process.env.FVD_DOWNLOADS_DIR = prevDownloadsEnv;
      }
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }
);

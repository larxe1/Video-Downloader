import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createCompanionSession, findBinary } from '../native-host/host.mjs';
import { exportPlan, readExport, checkResult, isHdrOr10Bit, buildVideoEncodeArgs } from '../native-host/export.mjs';

test('audio copy recovery, direct ADTS handling, and accurate audio cuts from muxed inputs', () => {
  const source = {container:'direct',path:'fixture.direct',probe:{
    streams:[{codec_type:'video'},{codec_type:'audio',codec_name:'aac'}],
    format:{format_name:'mpegts',duration:60}
  }};
  const build = (trim,forceVideoTranscode=false) => exportPlan({
    videoInput:source,output:'result.part',options:{audioFormat:'m4a',trim},format:'mp4',forceVideoTranscode
  });
  const original = build(null);
  assert.equal(original.audioCopyUsed,true);
  assert.ok(original.args.includes('aac_adtstoasc'));
  const fallback = build(null,true);
  assert.equal(fallback.audioCopyUsed,false);
  assert.ok(fallback.args.includes('aac'));
  assert.ok(!fallback.args.includes('copy'));
  const clip = build({start:1.6,end:2.8,mode:'fast'});
  assert.equal(clip.audioCopyUsed,false);
  assert.ok(clip.args.indexOf('-ss') > clip.args.indexOf('-i'));
  assert.ok(clip.args.includes('-vn'));
});

const execFileAsync = promisify(execFile);
const FFMPEG_PATH = findBinary('ffmpeg');
const FFPROBE_PATH = findBinary('ffprobe');
const HAS_MEDIA_TOOLS = Boolean(FFMPEG_PATH && FFPROBE_PATH);

const CHUNK_SIZE = 128 * 1024;
const CMD_TIMEOUT_MS = 30000;
const JOB_TIMEOUT_MS = 45000;

let jobCounter = 0;
function nextJobId(prefix = 'exp') {
  jobCounter += 1;
  return `${prefix}_${Date.now()}_${jobCounter}`;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createHarness() {
  const messages = [];
  const session = createCompanionSession({ send: (msg) => messages.push(msg) });

  const send = async (msg, timeoutMs = JOB_TIMEOUT_MS) => {
    const startLen = messages.length;
    await withTimeout(session.handleMessage(msg), timeoutMs, `${msg?.type || 'message'}`);
    return messages.slice(startLen);
  };

  const cleanup = async () => {
    await withTimeout(session.cleanupAllJobs(), 10000, 'cleanupAllJobs').catch(() => {});
  };

  return { session, messages, send, cleanup };
}

function jobTempDir(jobId) {
  return path.join(os.tmpdir(), 'fvd-companion', jobId);
}

async function listPartFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await listPartFiles(full));
    } else if (entry.name.endsWith('.part')) {
      results.push(full);
    }
  }
  return results;
}

async function assertCleanJobState(harness, jobId, downloadsDir) {
  assert.equal(harness.session.getJobs().size, 0, `Expected no lingering jobs after ${jobId}`);
  assert.equal(fs.existsSync(jobTempDir(jobId)), false, `Expected temp dir deleted for ${jobId}`);
  const parts = await listPartFiles(downloadsDir);
  assert.deepEqual(parts, [], `Expected no lingering .part files in ${downloadsDir}`);
}

async function streamFile(harness, jobId, filePath, track, partIndex = 0, startSeq = 0) {
  const buf = await fsp.readFile(filePath);
  let seq = startSeq;
  for (let off = 0; off < buf.length; off += CHUNK_SIZE) {
    const slice = buf.subarray(off, Math.min(off + CHUNK_SIZE, buf.length));
    const mySeq = seq++;
    const replies = await harness.send({
      type: 'write_chunk',
      jobId,
      track,
      partIndex,
      seq: mySeq,
      dataBase64: slice.toString('base64')
    });
    const ack = replies.find((m) => m.type === 'chunk_ack');
    assert.ok(ack && ack.ok === true, `Expected chunk_ack for seq ${mySeq}, got ${JSON.stringify(replies)}`);
    assert.equal(ack.seq, mySeq);
  }
  return seq;
}

async function runFfmpeg(args) {
  await execFileAsync(FFMPEG_PATH, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    timeout: CMD_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  });
}

async function probeMedia(filePath) {
  const { stdout } = await execFileAsync(
    FFPROBE_PATH,
    [
      '-v', 'error',
      '-show_entries', 'format=format_name,duration,start_time:stream=index,codec_type,codec_name,duration,sample_rate,channels',
      '-of', 'json',
      filePath
    ],
    {
      timeout: CMD_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    }
  );
  return JSON.parse(stdout);
}

function getDuration(probe) {
  const fmtDur = Number(probe?.format?.duration);
  if (Number.isFinite(fmtDur) && fmtDur > 0) return fmtDur;
  const streamDurs = (probe?.streams || [])
    .map((s) => Number(s.duration))
    .filter((d) => Number.isFinite(d) && d > 0);
  return streamDurs.length > 0 ? Math.max(...streamDurs) : 0;
}

function assertOutputInsideDir(outputPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(outputPath));
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `Output escapes downloads dir: ${outputPath}`);
}

describe('native-host export (M4A/MP3 + fast/precise trim)', () => {
  let prevDownloadsDir;
  let tmpRoot;
  let tmpDownloads;
  let fixturesDir;
  let fixtures = {};

  before(async () => {
    prevDownloadsDir = process.env.FVD_DOWNLOADS_DIR;
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvd-native-export-'));
    tmpDownloads = path.join(tmpRoot, 'downloads');
    fixturesDir = path.join(tmpRoot, 'fixtures');
    await fsp.mkdir(tmpDownloads, { recursive: true });
    await fsp.mkdir(fixturesDir, { recursive: true });
    process.env.FVD_DOWNLOADS_DIR = tmpDownloads;

    fixtures.notMedia = path.join(fixturesDir, 'not_media.bin');
    await fsp.writeFile(fixtures.notMedia, Buffer.alloc(512, 0x42));

    if (HAS_MEDIA_TOOLS) {
      fixtures.muxed6sMp4 = path.join(fixturesDir, 'muxed_6s.mp4');
      fixtures.muxed3sMp4 = path.join(fixturesDir, 'muxed_3s.mp4');
      fixtures.videoOnly3sMp4 = path.join(fixturesDir, 'video_only_3s.mp4');
      fixtures.audioOnly6sM4a = path.join(fixturesDir, 'audio_only_6s.m4a');
      fixtures.audioOnly6sWebm = path.join(fixturesDir, 'audio_only_6s.webm');
      fixtures.muxed6sTs = path.join(fixturesDir, 'muxed_6s.ts');

      await Promise.all([
        runFfmpeg([
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=6',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=6',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
          '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
          '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
          '-movflags', '+faststart',
          fixtures.muxed6sMp4
        ]),
        runFfmpeg([
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=3',
          '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=44100:duration=3',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
          '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
          '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
          fixtures.muxed3sMp4
        ]),
        runFfmpeg([
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=3',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
          '-an',
          fixtures.videoOnly3sMp4
        ]),
        runFfmpeg([
          '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=6',
          '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
          fixtures.audioOnly6sM4a
        ]),
        runFfmpeg([
          '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=6',
          '-c:a', 'libopus', '-b:a', '96k', '-ac', '2',
          fixtures.audioOnly6sWebm
        ]),
        runFfmpeg([
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=6',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
          '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
          '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
          '-f', 'mpegts',
          fixtures.muxed6sTs
        ])
      ]);
    }
  });

  after(async () => {
    if (prevDownloadsDir === undefined) {
      delete process.env.FVD_DOWNLOADS_DIR;
    } else {
      process.env.FVD_DOWNLOADS_DIR = prevDownloadsDir;
    }
    if (tmpRoot) {
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('ping/pong advertises supportsAudioExport and supportsTrim', async () => {
    const harness = createHarness();
    try {
      const [pong] = await harness.send({ type: 'ping' });
      assert.equal(pong.ok, true);
      assert.equal(pong.type, 'pong');
      assert.equal(pong.supportsAudioExport, HAS_MEDIA_TOOLS);
      assert.equal(pong.supportsTrim, HAS_MEDIA_TOOLS);
      assert.equal(pong.supportsOpenEndTrim, HAS_MEDIA_TOOLS);
      assert.equal(pong.supportsSmartCut, HAS_MEDIA_TOOLS);
      assert.equal(path.resolve(pong.downloadsDir), path.resolve(tmpDownloads));
    } finally {
      await harness.cleanup();
    }
  });

  test(
    'exports M4A and MP3 audio-only from muxed MP4 track:video and overrides mkv video ext',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      const cases = [
        {
          label: 'm4a-from-mp4',
          filename: 'song.mp4',
          outputFormat: 'mp4',
          audioFormat: 'm4a',
          expectedExt: '.m4a',
          expectedCodec: 'aac'
        },
        {
          label: 'mp3-from-mp4',
          filename: 'track.mp4',
          outputFormat: 'mp4',
          audioFormat: 'mp3',
          expectedExt: '.mp3',
          expectedCodec: 'mp3'
        },
        {
          label: 'm4a-overrides-mkv',
          filename: 'podcast.mkv',
          outputFormat: 'mkv',
          audioFormat: 'm4a',
          expectedExt: '.m4a',
          expectedCodec: 'aac'
        }
      ];

      for (const tc of cases) {
        const harness = createHarness();
        const jobId = nextJobId(tc.label);
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: tc.filename,
            subfolder: 'AudioExports',
            outputFormat: tc.outputFormat,
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: tc.audioFormat, trim: null }
          });
          assert.equal(started.ok, true, tc.label);
          assert.equal(started.type, 'job_started', tc.label);

          await streamFile(harness, jobId, fixtures.muxed6sMp4, 'video', 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `${tc.label}: ${JSON.stringify(replies)}`);
          assert.equal(done.remuxEngine, 'ffmpeg');
          assert.equal(done.outputFormat, tc.audioFormat);
          assert.equal(path.extname(done.filename).toLowerCase(), tc.expectedExt);
          assert.ok(done.byteLength > 1000);
          assert.equal(fs.existsSync(done.outputPath), true);
          assertOutputInsideDir(done.outputPath, tmpDownloads);

          const probe = await probeMedia(done.outputPath);
          const videoStreams = probe.streams.filter((s) => s.codec_type === 'video');
          const audioStreams = probe.streams.filter((s) => s.codec_type === 'audio');
          assert.equal(videoStreams.length, 0, `${tc.label}: output must contain no video stream`);
          assert.equal(audioStreams.length, 1, `${tc.label}: output must contain one audio stream`);
          assert.equal(audioStreams[0].codec_name, tc.expectedCodec);

          const dur = getDuration(probe);
          assert.ok(dur > 5.4 && dur < 6.6, `${tc.label}: expected ~6s duration, got ${dur}`);

          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test(
    'exports M4A and MP3 from separate audio-only chunks (track:audio, no video chunks)',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      const cases = [
        {
          label: 'm4a-sep-m4a',
          fixture: fixtures.audioOnly6sM4a,
          videoContainer: 'direct',
          audioContainer: 'm4a',
          audioFormat: 'm4a',
          expectedCodec: 'aac'
        },
        {
          label: 'mp3-sep-m4a',
          fixture: fixtures.audioOnly6sM4a,
          videoContainer: 'direct',
          audioContainer: 'm4a',
          audioFormat: 'mp3',
          expectedCodec: 'mp3'
        },
        {
          label: 'm4a-sep-opus-webm',
          fixture: fixtures.audioOnly6sWebm,
          videoContainer: 'webm',
          audioContainer: 'webm',
          audioFormat: 'm4a',
          expectedCodec: 'aac'
        },
        {
          label: 'mp3-sep-opus-webm',
          fixture: fixtures.audioOnly6sWebm,
          videoContainer: 'webm',
          audioContainer: 'webm',
          audioFormat: 'mp3',
          expectedCodec: 'mp3'
        }
      ];

      for (const tc of cases) {
        const harness = createHarness();
        const jobId = nextJobId(tc.label);
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: `${tc.label}.mp4`,
            subfolder: 'AudioOnly',
            outputFormat: 'mp4',
            videoContainer: tc.videoContainer,
            hasAudio: true,
            audioContainer: tc.audioContainer,
            exportOptions: { audioFormat: tc.audioFormat, trim: null }
          });
          assert.equal(started.ok, true, tc.label);
          assert.equal(started.type, 'job_started', tc.label);

          await streamFile(harness, jobId, tc.fixture, 'audio', 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `${tc.label}: ${JSON.stringify(replies)}`);
          assert.equal(done.outputFormat, tc.audioFormat);
          assert.equal(path.extname(done.filename).toLowerCase(), `.${tc.audioFormat}`);
          assertOutputInsideDir(done.outputPath, tmpDownloads);

          const probe = await probeMedia(done.outputPath);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'video').length, 0);
          const audioStreams = probe.streams.filter((s) => s.codec_type === 'audio');
          assert.equal(audioStreams.length, 1);
          assert.equal(audioStreams[0].codec_name, tc.expectedCodec);

          const dur = getDuration(probe);
          assert.ok(dur > 5.4 && dur < 6.6, `${tc.label}: expected ~6s duration, got ${dur}`);

          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test(
    'exports trimmed audio (M4A fast, MP3 precise, and separate audio-only M4A precise)',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      const cases = [
        {
          label: 'm4a-fast-trim',
          fixture: fixtures.muxed6sMp4,
          track: 'video',
          videoContainer: 'mp4',
          hasAudio: false,
          audioContainer: 'mp4',
          audioFormat: 'm4a',
          trim: { start: 1.5, end: 4.5, mode: 'fast' },
          expectedCodec: 'aac',
          minDur: 2.0,
          maxDur: 4.5
        },
        {
          label: 'mp3-precise-trim',
          fixture: fixtures.muxed6sMp4,
          track: 'video',
          videoContainer: 'mp4',
          hasAudio: false,
          audioContainer: 'mp4',
          audioFormat: 'mp3',
          trim: { start: 1.25, end: 3.75, mode: 'precise' },
          expectedCodec: 'mp3',
          minDur: 2.15,
          maxDur: 2.85
        },
        {
          label: 'm4a-sep-precise-trim',
          fixture: fixtures.audioOnly6sM4a,
          track: 'audio',
          videoContainer: 'direct',
          hasAudio: true,
          audioContainer: 'm4a',
          audioFormat: 'm4a',
          trim: { start: 1.0, end: 3.5, mode: 'precise' },
          expectedCodec: 'aac',
          minDur: 2.15,
          maxDur: 2.85
        }
      ];

      for (const tc of cases) {
        const harness = createHarness();
        const jobId = nextJobId(tc.label);
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: `${tc.label}.mp4`,
            subfolder: 'TrimmedAudio',
            outputFormat: 'mp4',
            videoContainer: tc.videoContainer,
            hasAudio: tc.hasAudio,
            audioContainer: tc.audioContainer,
            exportOptions: { audioFormat: tc.audioFormat, trim: tc.trim }
          });
          assert.equal(started.ok, true, tc.label);

          await streamFile(harness, jobId, tc.fixture, tc.track, 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `${tc.label}: ${JSON.stringify(replies)}`);
          assert.equal(path.extname(done.filename).toLowerCase(), `.${tc.audioFormat}`);
          assertOutputInsideDir(done.outputPath, tmpDownloads);

          const probe = await probeMedia(done.outputPath);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'video').length, 0);
          const audioStreams = probe.streams.filter((s) => s.codec_type === 'audio');
          assert.equal(audioStreams.length, 1);
          assert.equal(audioStreams[0].codec_name, tc.expectedCodec);

          const dur = getDuration(probe);
          assert.ok(
            dur >= tc.minDur && dur <= tc.maxDur,
            `${tc.label}: expected duration in [${tc.minDur}, ${tc.maxDur}], got ${dur}`
          );

          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test(
    'trims video with fast mode (direct MP4 & TS) and precise mode (MP4 & MKV)',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      const cases = [
        {
          label: 'mp4-direct-fast',
          fixture: fixtures.muxed6sMp4,
          videoContainer: 'direct',
          outputFormat: 'mp4',
          expectedExt: '.mp4',
          trim: { start: 1.5, end: 4.5, mode: 'fast' },
          minDur: 1.8,
          maxDur: 5.2,
          checkFormat: /mp4|mov/i
        },
        {
          label: 'mp4-precise',
          fixture: fixtures.muxed6sMp4,
          videoContainer: 'mp4',
          outputFormat: 'mp4',
          expectedExt: '.mp4',
          trim: { start: 1.3, end: 3.8, mode: 'precise' },
          minDur: 2.15,
          maxDur: 2.85,
          checkFormat: /mp4|mov/i
        },
        {
          label: 'ts-to-mp4-fast',
          fixture: fixtures.muxed6sTs,
          videoContainer: 'ts',
          outputFormat: 'mp4',
          expectedExt: '.mp4',
          trim: { start: 1.5, end: 4.5, mode: 'fast' },
          minDur: 1.8,
          maxDur: 5.2,
          checkFormat: /mp4|mov/i
        },
        {
          label: 'ts-to-mkv-precise',
          fixture: fixtures.muxed6sTs,
          videoContainer: 'ts',
          outputFormat: 'mkv',
          expectedExt: '.mkv',
          trim: { start: 1.2, end: 3.7, mode: 'precise' },
          minDur: 2.1,
          maxDur: 2.9,
          checkFormat: /matroska/i
        }
      ];

      for (const tc of cases) {
        const harness = createHarness();
        const jobId = nextJobId(tc.label);
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: `${tc.label}.mp4`,
            subfolder: 'TrimmedVideo',
            outputFormat: tc.outputFormat,
            videoContainer: tc.videoContainer,
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: tc.trim }
          });
          assert.equal(started.ok, true, tc.label);

          await streamFile(harness, jobId, tc.fixture, 'video', 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `${tc.label}: ${JSON.stringify(replies)}`);
          assert.equal(done.remuxEngine, 'ffmpeg');
          assert.equal(done.outputFormat, tc.outputFormat);
          assert.equal(path.extname(done.filename).toLowerCase(), tc.expectedExt);
          assertOutputInsideDir(done.outputPath, tmpDownloads);

          const probe = await probeMedia(done.outputPath);
          assert.match(String(probe.format?.format_name || ''), tc.checkFormat);
          assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
          assert.ok(probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));

          const dur = getDuration(probe);
          assert.ok(
            dur >= tc.minDur && dur <= tc.maxDur,
            `${tc.label}: expected duration in [${tc.minDur}, ${tc.maxDur}], got ${dur}`
          );

          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test(
    'handles silent video + separate audio export and video-only precise trim',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      // 1. Separate track:video (no audio) + track:audio (M4A) -> MP3 export uses separate audio
      {
        const harness = createHarness();
        const jobId = nextJobId('sep_av_mp3');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'dash_stream.mp4',
            subfolder: 'Mixed',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: true,
            audioContainer: 'm4a',
            exportOptions: { audioFormat: 'mp3', trim: { start: 0.5, end: 2.5, mode: 'precise' } }
          });
          assert.equal(started.ok, true);

          const nextSeq = await streamFile(harness, jobId, fixtures.videoOnly3sMp4, 'video', 0, 0);
          await streamFile(harness, jobId, fixtures.audioOnly6sM4a, 'audio', 0, nextSeq);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `sep_av_mp3: ${JSON.stringify(replies)}`);
          assert.equal(path.extname(done.filename).toLowerCase(), '.mp3');
          const probe = await probeMedia(done.outputPath);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'video').length, 0);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'audio' && s.codec_name === 'mp3').length, 1);
          const dur = getDuration(probe);
          assert.ok(dur >= 1.65 && dur <= 2.35, `Expected ~2s duration, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 2. Video-only MP4 (-an) with precise trim succeeds without audio stream
      {
        const harness = createHarness();
        const jobId = nextJobId('vonly_trim');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'silent_clip.mp4',
            subfolder: 'Mixed',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 0.5, end: 2.0, mode: 'precise' } }
          });
          assert.equal(started.ok, true);

          await streamFile(harness, jobId, fixtures.videoOnly3sMp4, 'video', 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `vonly_trim: ${JSON.stringify(replies)}`);
          const probe = await probeMedia(done.outputPath);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'video' && s.codec_name === 'h264').length, 1);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'audio').length, 0);
          const dur = getDuration(probe);
          assert.ok(dur >= 1.15 && dur <= 1.85, `Expected ~1.5s duration, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test(
    'fails cleanly when audio is missing or no chunks were sent for audio export',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      for (const audioFormat of ['mp3', 'm4a']) {
        const harness = createHarness();
        const jobId = nextJobId(`no_audio_${audioFormat}`);
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: `silent_${audioFormat}.mp4`,
            subfolder: 'Errors',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat, trim: null }
          });
          assert.equal(started.ok, true);

          await streamFile(harness, jobId, fixtures.videoOnly3sMp4, 'video', 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const err = replies.find((m) => m.type === 'error');
          assert.ok(err && err.ok === false, `Expected error for missing audio (${audioFormat}), got ${JSON.stringify(replies)}`);
          assert.equal(replies.some((m) => m.type === 'job_done'), false);

          const expectedOut = path.join(tmpDownloads, 'Errors', `silent_${audioFormat}.${audioFormat}`);
          assert.equal(fs.existsSync(expectedOut), false, 'Failed audio export must not leave output file');
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // Audio-only export with zero video and zero audio chunks
      const harness = createHarness();
      const jobId = nextJobId('empty_audio_job');
      try {
        const [started] = await harness.send({
          type: 'start_job',
          jobId,
          filename: 'empty.mp3',
          subfolder: 'Errors',
          outputFormat: 'mp4',
          videoContainer: 'direct',
          hasAudio: true,
          audioContainer: 'm4a',
          exportOptions: { audioFormat: 'mp3', trim: null }
        });
        assert.equal(started.ok, true);

        const replies = await harness.send({ type: 'finish_job', jobId });
        const err = replies.find((m) => m.type === 'error');
        assert.ok(err && err.ok === false, `Expected error for empty job, got ${JSON.stringify(replies)}`);
        await assertCleanJobState(harness, jobId, tmpDownloads);
      } finally {
        await harness.cleanup();
      }
    }
  );

  test(
    'fails cleanly when trim start is beyond media duration',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      for (const mode of ['fast', 'precise']) {
        const harness = createHarness();
        const jobId = nextJobId(`oor_${mode}`);
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: `oor_${mode}.mp4`,
            subfolder: 'Errors',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 10, end: 12, mode } }
          });
          assert.equal(started.ok, true);

          await streamFile(harness, jobId, fixtures.muxed3sMp4, 'video', 0);

          const replies = await harness.send({ type: 'finish_job', jobId });
          const err = replies.find((m) => m.type === 'error');
          assert.ok(err && err.ok === false, `Expected error for out-of-range ${mode} trim, got ${JSON.stringify(replies)}`);
          assert.equal(replies.some((m) => m.type === 'job_done'), false);

          const expectedOut = path.join(tmpDownloads, 'Errors', `oor_${mode}.mp4`);
          assert.equal(fs.existsSync(expectedOut), false);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test(
    'rejects unsupported direct media payload and cleans up temp files',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      const harness = createHarness();
      const jobId = nextJobId('bad_direct');
      try {
        const [started] = await harness.send({
          type: 'start_job',
          jobId,
          filename: 'bad_direct.mp4',
          subfolder: 'Errors',
          outputFormat: 'mp4',
          videoContainer: 'direct',
          hasAudio: false,
          exportOptions: { audioFormat: null, trim: { start: 0, end: 2, mode: 'fast' } }
        });
        assert.equal(started.ok, true);

        await streamFile(harness, jobId, fixtures.notMedia, 'video', 0);

        const replies = await harness.send({ type: 'finish_job', jobId });
        const err = replies.find((m) => m.type === 'error');
        assert.ok(err && err.ok === false, `Expected error for non-media direct input, got ${JSON.stringify(replies)}`);
        assert.equal(fs.existsSync(path.join(tmpDownloads, 'Errors', 'bad_direct.mp4')), false);
        await assertCleanJobState(harness, jobId, tmpDownloads);
      } finally {
        await harness.cleanup();
      }
    }
  );

  test('validates exportOptions, trim bounds/types, videoContainer, and subtitle conflict', async () => {
    const harness = createHarness();
    try {
      const invalidCases = [
        { label: 'direct-without-export', videoContainer: 'direct', exportOptions: undefined },
        { label: 'bad-videoContainer', videoContainer: 'avi', exportOptions: { audioFormat: null, trim: { start: 0, end: 2, mode: 'fast' } } },
        { label: 'exportOptions-string', exportOptions: 'mp3' },
        { label: 'exportOptions-array', exportOptions: [] },
        { label: 'exportOptions-number', exportOptions: 123 },
        { label: 'exportOptions-bool', exportOptions: true },
        { label: 'audioFormat-wav', exportOptions: { audioFormat: 'wav', trim: null } },
        { label: 'audioFormat-flac', exportOptions: { audioFormat: 'flac', trim: null } },
        { label: 'audioFormat-empty', exportOptions: { audioFormat: '', trim: null } },
        { label: 'audioFormat-num', exportOptions: { audioFormat: 42, trim: null } },
        { label: 'audioFormat-obj', exportOptions: { audioFormat: {}, trim: null } },
        { label: 'trim-string', exportOptions: { audioFormat: null, trim: '0-5' } },
        { label: 'trim-array', exportOptions: { audioFormat: null, trim: [0, 5] } },
        { label: 'trim-empty-obj', exportOptions: { audioFormat: null, trim: {} } },
        { label: 'trim-mode-invalid', exportOptions: { audioFormat: null, trim: { start: 0, end: 2, mode: 'accurate' } } },
        { label: 'trim-mode-empty', exportOptions: { audioFormat: null, trim: { start: 0, end: 2, mode: '' } } },
        { label: 'trim-mode-null', exportOptions: { audioFormat: null, trim: { start: 0, end: 2, mode: null } } },
        { label: 'trim-mode-num', exportOptions: { audioFormat: null, trim: { start: 0, end: 2, mode: 1 } } },
        { label: 'trim-negative-start', exportOptions: { audioFormat: null, trim: { start: -0.5, end: 2, mode: 'fast' } } },
        { label: 'trim-equal-times', exportOptions: { audioFormat: null, trim: { start: 2, end: 2, mode: 'fast' } } },
        { label: 'trim-reversed-times', exportOptions: { audioFormat: null, trim: { start: 4, end: 2, mode: 'precise' } } },
        { label: 'trim-end-over-max', exportOptions: { audioFormat: null, trim: { start: 0, end: 604801, mode: 'fast' } } },
        { label: 'trim-nan-start', exportOptions: { audioFormat: null, trim: { start: Number.NaN, end: 2, mode: 'fast' } } },
        { label: 'trim-inf-end', exportOptions: { audioFormat: null, trim: { start: 0, end: Number.POSITIVE_INFINITY, mode: 'fast' } } },
        { label: 'trim-neginf-start', exportOptions: { audioFormat: null, trim: { start: Number.NEGATIVE_INFINITY, end: 2, mode: 'fast' } } },
        { label: 'trim-string-start', exportOptions: { audioFormat: null, trim: { start: '1', end: 3, mode: 'fast' } } },
        { label: 'trim-string-end', exportOptions: { audioFormat: null, trim: { start: 1, end: '3', mode: 'fast' } } },
        { label: 'trim-null-start', exportOptions: { audioFormat: null, trim: { start: null, end: 3, mode: 'fast' } } },
        { label: 'trim-missing-end', exportOptions: { audioFormat: null, trim: { start: 0, mode: 'fast' } } },
        {
          label: 'subtitle-conflict',
          exportOptions: { audioFormat: 'mp3', trim: null },
          subtitle: { text: '1\n00:00:00,000 --> 00:00:01,000\nHi\n', lang: 'en' }
        }
      ];

      for (const tc of invalidCases) {
        const jobId = nextJobId(`invalid_${tc.label.replace(/[^a-z0-9]/gi, '_')}`);
        const msg = {
          type: 'start_job',
          jobId,
          filename: 'clip.mp4',
          subfolder: '',
          outputFormat: 'mp4',
          videoContainer: tc.videoContainer || 'mp4',
          hasAudio: false
        };
        if (tc.exportOptions !== undefined) msg.exportOptions = tc.exportOptions;
        if (tc.subtitle !== undefined) msg.subtitle = tc.subtitle;

        const replies = await harness.send(msg);
        const err = replies.find((m) => m.type === 'error');
        assert.ok(err && err.ok === false, `Expected rejection for ${tc.label}, got ${JSON.stringify(replies)}`);
        assert.equal(fs.existsSync(jobTempDir(jobId)), false, `Temp dir must not exist for rejected ${tc.label}`);
        assert.equal(harness.session.getJobs().size, 0, `Job must not be registered for rejected ${tc.label}`);
      }

      // Boundary valid range [0, 604800] must be accepted by start_job and cleaned up on cancel
      const boundaryJobId = nextJobId('boundary_ok');
      const [started] = await harness.send({
        type: 'start_job',
        jobId: boundaryJobId,
        filename: 'boundary.mp4',
        subfolder: '',
        outputFormat: 'mp4',
        videoContainer: 'direct',
        hasAudio: false,
        exportOptions: { audioFormat: null, trim: { start: 0, end: 604800, mode: 'fast' } }
      });
      assert.equal(started.ok, true);
      assert.equal(started.type, 'job_started');
      assert.equal(fs.existsSync(jobTempDir(boundaryJobId)), true);

      const [cancelled] = await harness.send({ type: 'cancel_job', jobId: boundaryJobId });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.type, 'job_cancelled');
      await assertCleanJobState(harness, boundaryJobId, tmpDownloads);
    } finally {
      await harness.cleanup();
    }
  });

  test('cancel_job and cleanupAllJobs delete temp directories after chunk writes', async () => {
    const harness = createHarness();
    const cancelJobId = nextJobId('cancel_exp');
    const abandonJobId = nextJobId('abandon_exp');
    try {
      const [s1] = await harness.send({
        type: 'start_job',
        jobId: cancelJobId,
        filename: 'cancel_me.mp4',
        subfolder: '',
        outputFormat: 'mp4',
        videoContainer: 'mp4',
        hasAudio: false,
        exportOptions: { audioFormat: 'mp3', trim: { start: 0, end: 2, mode: 'precise' } }
      });
      assert.equal(s1.ok, true);

      await harness.send({
        type: 'write_chunk',
        jobId: cancelJobId,
        track: 'video',
        partIndex: 0,
        seq: 0,
        dataBase64: Buffer.from('synthetic-chunk-bytes').toString('base64')
      });
      assert.equal(fs.existsSync(jobTempDir(cancelJobId)), true);

      const [cancelled] = await harness.send({ type: 'cancel_job', jobId: cancelJobId });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.type, 'job_cancelled');
      assert.equal(fs.existsSync(jobTempDir(cancelJobId)), false);

      const [s2] = await harness.send({
        type: 'start_job',
        jobId: abandonJobId,
        filename: 'abandon_me.mp4',
        subfolder: '',
        outputFormat: 'mp4',
        videoContainer: 'mp4',
        hasAudio: false,
        exportOptions: { audioFormat: 'm4a', trim: null }
      });
      assert.equal(s2.ok, true);

      await harness.send({
        type: 'write_chunk',
        jobId: abandonJobId,
        track: 'video',
        partIndex: 0,
        seq: 0,
        dataBase64: Buffer.from('synthetic-abandoned-bytes').toString('base64')
      });
      assert.equal(fs.existsSync(jobTempDir(abandonJobId)), true);

      await harness.cleanup();
      assert.equal(fs.existsSync(jobTempDir(abandonJobId)), false);
      assert.equal(harness.session.getJobs().size, 0);
    } finally {
      await harness.cleanup();
    }
  });

  test('readExport, exportPlan, and checkResult handle open-ended trim and autoSkipIntro fallback', () => {
    assert.deepEqual(
      readExport({ audioFormat: null, trim: { start: 10, end: null, mode: 'fast' } }),
      { audioFormat: null, trim: { start: 10, end: null, mode: 'fast' } }
    );
    assert.deepEqual(
      readExport({ audioFormat: null, trim: { start: 10, mode: 'precise', autoSkipIntro: false } }),
      { audioFormat: null, trim: { start: 10, end: null, mode: 'precise' } }
    );
    assert.equal('autoSkipIntro' in readExport({ trim: { start: 2, end: 5, mode: 'fast' } }).trim, false);
    assert.deepEqual(
      readExport({ audioFormat: 'm4a', trim: { start: 10, end: null, mode: 'fast', autoSkipIntro: true } }),
      { audioFormat: 'm4a', trim: { start: 10, end: null, mode: 'fast', autoSkipIntro: true } }
    );
    assert.throws(() => readExport({ trim: { start: 0, end: null, mode: 'fast' } }));
    assert.throws(() => readExport({ trim: { start: 604801, end: null, mode: 'fast' } }));

    const videoSrc = {
      container: 'mp4', path: 'in.mp4', isConcatList: false,
      probe: { streams: [{ codec_type: 'video', codec_name: 'h264' }, { codec_type: 'audio', codec_name: 'aac' }], format: { duration: 12.4 } }
    };
    const fastOpen = exportPlan({
      videoInput: videoSrc, output: 'out.mp4', format: 'mp4', forceVideoTranscode: false,
      options: { audioFormat: null, trim: { start: 3, end: null, mode: 'fast', autoSkipIntro: true } }
    });
    assert.equal(fastOpen.skippedTrim, false);
    assert.equal(fastOpen.inputDuration, 12.4);
    assert.ok(fastOpen.args.indexOf('-ss') < fastOpen.args.indexOf('-i'));
    assert.equal(fastOpen.args.includes('-t'), false);

    const preciseOpen = exportPlan({
      videoInput: videoSrc, output: 'out.mp4', format: 'mp4', forceVideoTranscode: false,
      options: { audioFormat: null, trim: { start: 3, end: null, mode: 'precise' } }
    });
    assert.equal(preciseOpen.skippedTrim, false);
    assert.ok(preciseOpen.args.indexOf('-ss') > preciseOpen.args.indexOf('-i'));
    assert.equal(preciseOpen.args.includes('-t'), false);

    const skipped = exportPlan({
      videoInput: videoSrc, output: 'out.mp4', format: 'mp4', forceVideoTranscode: false,
      options: { audioFormat: null, trim: { start: 15, end: null, mode: 'fast', autoSkipIntro: true } }
    });
    assert.equal(skipped.skippedTrim, true);
    assert.equal(skipped.inputDuration, 12.4);
    assert.equal(skipped.args.includes('-ss'), false);
    assert.equal(skipped.args.includes('-t'), false);
    assert.deepEqual(skipped.warnings, ['Skipped intro cut (15s) because video is only 12.4s long; saved uncut.']);

    assert.throws(() => exportPlan({
      videoInput: videoSrc, output: 'out.mp4', format: 'mp4', forceVideoTranscode: false,
      options: { audioFormat: null, trim: { start: 15, end: null, mode: 'fast' } }
    }), /outside the source duration/);

    const goodProbe = { format: { duration: 12.4 }, streams: [{ codec_type: 'video' }] };
    assert.doesNotThrow(() => checkResult(
      goodProbe,
      { audioFormat: null, trim: { start: 15, end: null, mode: 'precise', autoSkipIntro: true } },
      false,
      { inputDuration: 12.4, skippedTrim: true }
    ));
    assert.throws(() => checkResult(
      { format: { duration: 5 }, streams: [{ codec_type: 'video' }] },
      { audioFormat: null, trim: { start: 3, end: null, mode: 'precise' } },
      false,
      { inputDuration: 12.4, skippedTrim: false }
    ), /Output duration/);
    assert.doesNotThrow(() => checkResult(
      { format: { duration: 5 }, streams: [{ codec_type: 'video' }] },
      { audioFormat: null, trim: { start: 3, end: null, mode: 'precise' } },
      false,
      { inputDuration: null, skippedTrim: false }
    ));
  });

  test(
    'real FFmpeg open-ended trim cuts to end and autoSkipIntro saves short videos uncut with warning',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      // 1. Open-ended fast autoSkipIntro on 6s video (start: 2s -> ~4s)
      {
        const harness = createHarness();
        const jobId = nextJobId('open_fast');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'open_fast.mp4',
            subfolder: 'OpenEnd',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 2, end: null, mode: 'fast', autoSkipIntro: true } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed6sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, JSON.stringify(replies));
          const dur = getDuration(await probeMedia(done.outputPath));
          assert.ok(dur >= 3.2 && dur <= 5.2, `Expected ~4s open-ended fast cut, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 2. Open-ended precise cut on 6s video (start: 2.25s -> ~3.75s)
      {
        const harness = createHarness();
        const jobId = nextJobId('open_precise');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'open_precise.mp4',
            subfolder: 'OpenEnd',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 2.25, end: null, mode: 'precise', autoSkipIntro: true } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed6sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, JSON.stringify(replies));
          const dur = getDuration(await probeMedia(done.outputPath));
          assert.ok(Math.abs(dur - 3.75) < 0.4, `Expected ~3.75s open-ended precise cut, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 3. Short 3s video with autoSkipIntro 10s -> saved uncut (~3s) with exact warning
      {
        const harness = createHarness();
        const jobId = nextJobId('skip_short_vid');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'short_vid.mp4',
            subfolder: 'OpenEnd',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 10, end: null, mode: 'fast', autoSkipIntro: true } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed3sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, JSON.stringify(replies));
          const dur = getDuration(await probeMedia(done.outputPath));
          assert.ok(dur >= 2.7 && dur <= 3.3, `Expected uncut ~3s video, got ${dur}`);
          assert.ok(done.warnings.some((w) => /^Skipped intro cut \(10s\) because video is only 3(\.\d)?s long; saved uncut\.$/.test(w)),
            `Expected uncut warning, got ${JSON.stringify(done.warnings)}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 4. Short 3s video audio export with autoSkipIntro 10s -> saved uncut M4A (~3s) with warning
      {
        const harness = createHarness();
        const jobId = nextJobId('skip_short_aud');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'short_aud.mp4',
            subfolder: 'OpenEnd',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: 'm4a', trim: { start: 10, end: null, mode: 'precise', autoSkipIntro: true } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed3sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, JSON.stringify(replies));
          assert.equal(path.extname(done.filename).toLowerCase(), '.m4a');
          const probe = await probeMedia(done.outputPath);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'video').length, 0);
          assert.equal(probe.streams.filter((s) => s.codec_type === 'audio' && s.codec_name === 'aac').length, 1);
          const dur = getDuration(probe);
          assert.ok(dur >= 2.7 && dur <= 3.3, `Expected uncut ~3s M4A, got ${dur}`);
          assert.ok(done.warnings.some((w) => /^Skipped intro cut \(10s\) because video is only 3(\.\d)?s long; saved uncut\.$/.test(w)),
            `Expected uncut warning, got ${JSON.stringify(done.warnings)}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );

  test('isHdrOr10Bit, buildVideoEncodeArgs, encodeQuality high, and video-only transcode audio copy in exportPlan', () => {
    assert.equal(isHdrOr10Bit(null), false);
    assert.equal(isHdrOr10Bit({ pix_fmt: 'yuv420p', color_transfer: 'bt709' }), false);
    assert.equal(isHdrOr10Bit({ pix_fmt: 'yuv420p10le' }), true);
    assert.equal(isHdrOr10Bit({ pix_fmt: 'p010le' }), true);
    assert.equal(isHdrOr10Bit({ pix_fmt: 'yuv420p', color_transfer: 'smpte2084' }), true);
    assert.equal(isHdrOr10Bit({ pix_fmt: 'yuv420p', color_transfer: 'arib-std-b67' }), true);

    const hdrStream = {
      codec_type: 'video',
      codec_name: 'hevc',
      pix_fmt: 'yuv420p10le',
      color_transfer: 'smpte2084',
      color_primaries: 'bt2020',
      color_space: 'bt2020nc'
    };

    // Balanced SDR
    const sdrBal = buildVideoEncodeArgs({ pix_fmt: 'yuv420p' }, { format: 'mp4', encodeQuality: 'balanced' });
    assert.deepEqual(sdrBal.args, ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p']);
    assert.equal(sdrBal.audioBitrate, '192k');
    assert.deepEqual(sdrBal.warnings, []);

    // High SDR
    const sdrHigh = buildVideoEncodeArgs({ pix_fmt: 'yuv420p' }, { format: 'mp4', encodeQuality: 'high' });
    assert.deepEqual(sdrHigh.args, ['-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p']);
    assert.equal(sdrHigh.audioBitrate, '256k');

    // Balanced & High HDR in MKV -> libx265 yuv420p10le + color tags
    const hdrMkvBal = buildVideoEncodeArgs(hdrStream, { format: 'mkv', encodeQuality: 'balanced' });
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-c:v') + 1], 'libx265');
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-preset') + 1], 'fast');
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-crf') + 1], '20');
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-pix_fmt') + 1], 'yuv420p10le');
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-color_trc') + 1], 'smpte2084');
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-color_primaries') + 1], 'bt2020');
    assert.equal(hdrMkvBal.args[hdrMkvBal.args.indexOf('-colorspace') + 1], 'bt2020nc');
    assert.deepEqual(hdrMkvBal.warnings, []);

    const hdrMkvHigh = buildVideoEncodeArgs(hdrStream, { format: 'mkv', encodeQuality: 'high' });
    assert.equal(hdrMkvHigh.args[hdrMkvHigh.args.indexOf('-c:v') + 1], 'libx265');
    assert.equal(hdrMkvHigh.args[hdrMkvHigh.args.indexOf('-preset') + 1], 'medium');
    assert.equal(hdrMkvHigh.args[hdrMkvHigh.args.indexOf('-crf') + 1], '18');
    assert.equal(hdrMkvHigh.audioBitrate, '256k');

    // HDR in MP4 -> 8-bit H.264 + color tags + honest warning
    const hdrMp4 = buildVideoEncodeArgs(hdrStream, { format: 'mp4', encodeQuality: 'balanced' });
    assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-c:v') + 1], 'libx264');
    assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-pix_fmt') + 1], 'yuv420p');
    assert.equal(hdrMp4.args[hdrMp4.args.indexOf('-color_trc') + 1], 'smpte2084');
    assert.deepEqual(hdrMp4.warnings, [
      'Converted 10-bit/HDR source to 8-bit H.264 for MP4 compatibility; use MKV format to preserve 10-bit HDR.'
    ]);

    // readExport accepts smart trim mode and optional encodeQuality (omits balanced)
    assert.deepEqual(
      readExport({ audioFormat: null, trim: { start: 1.5, end: 4.5, mode: 'smart' } }),
      { audioFormat: null, trim: { start: 1.5, end: 4.5, mode: 'smart' } }
    );
    assert.deepEqual(
      readExport({ audioFormat: null, trim: { start: 1.5, end: 4.5, mode: 'smart' }, encodeQuality: 'balanced' }),
      { audioFormat: null, trim: { start: 1.5, end: 4.5, mode: 'smart' } }
    );
    assert.deepEqual(
      readExport({ audioFormat: null, trim: { start: 1.5, end: 4.5, mode: 'precise' }, encodeQuality: 'high' }),
      { audioFormat: null, trim: { start: 1.5, end: 4.5, mode: 'precise' }, encodeQuality: 'high' }
    );
    assert.throws(() => readExport({ audioFormat: 'm4a', trim: null, encodeQuality: 'max' }));

    // exportPlan with encodeQuality: 'high' uses medium/crf 16 + aac 256k
    const srcMp4 = {
      container: 'mp4',
      path: 'in.mp4',
      isConcatList: false,
      probe: {
        streams: [
          { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
          { codec_type: 'audio', codec_name: 'aac' }
        ],
        format: { duration: 10 }
      }
    };
    const highTrim = exportPlan({
      videoInput: srcMp4,
      output: 'out.mp4',
      format: 'mp4',
      forceVideoTranscode: false,
      options: { audioFormat: null, trim: { start: 1, end: 4, mode: 'precise' }, encodeQuality: 'high' }
    });
    assert.equal(highTrim.args[highTrim.args.indexOf('-preset') + 1], 'medium');
    assert.equal(highTrim.args[highTrim.args.indexOf('-crf') + 1], '16');
    assert.equal(highTrim.args[highTrim.args.indexOf('-b:a') + 1], '256k');

    // Audio copy on video-only transcode (!audioFormat && !copyVideo && !effectiveTrim), with aac_adtstoasc for TS/AAC
    const srcTs = {
      container: 'ts',
      path: 'in.ts',
      isConcatList: false,
      probe: {
        streams: [
          { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
          { codec_type: 'audio', codec_name: 'aac' }
        ],
        format: { format_name: 'mpegts', duration: 5 }
      }
    };
    const vidOnlyTranscode = exportPlan({
      videoInput: srcTs,
      output: 'out.mp4',
      format: 'mp4',
      forceVideoTranscode: true,
      options: { audioFormat: null, trim: { start: 10, end: null, mode: 'fast', autoSkipIntro: true } }
    });
    assert.equal(vidOnlyTranscode.skippedTrim, true);
    assert.equal(vidOnlyTranscode.videoCopyUsed, false);
    assert.equal(vidOnlyTranscode.audioCopyUsed, true);
    assert.equal(vidOnlyTranscode.args[vidOnlyTranscode.args.indexOf('-c:a') + 1], 'copy');
    assert.ok(vidOnlyTranscode.args.includes('aac_adtstoasc'));
  });

  test(
    'real FFmpeg Smart Cut achieves exact duration with stream-copied remainder (bounded, open-ended, TS) and falls back cleanly',
    { skip: !HAS_MEDIA_TOOLS ? 'ffmpeg/ffprobe unavailable' : false },
    async () => {
      // 1. Bounded Smart Cut on 6s H.264 MP4 (keyframes at 0,1,2,3,4,5; start=1.4, end=4.6 -> exact 3.2s)
      {
        const harness = createHarness();
        const jobId = nextJobId('smart_mp4_bounded');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'smart_bounded.mp4',
            subfolder: 'SmartCut',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 1.4, end: 4.6, mode: 'smart' } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed6sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `smart_mp4_bounded: ${JSON.stringify(replies)}`);
          assert.ok(
            done.warnings.includes('Smart cut: exact start with stream-copied remainder.'),
            `Expected smart cut success warning, got ${JSON.stringify(done.warnings)}`
          );
          const probe = await probeMedia(done.outputPath);
          assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
          assert.ok(probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
          const dur = getDuration(probe);
          assert.ok(Math.abs(dur - 3.2) < 0.35, `Expected ~3.2s smart cut, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 2. Open-ended Smart Cut on 6s H.264 MP4 (start=1.4, end=null -> ~4.6s) with encodeQuality: 'high'
      {
        const harness = createHarness();
        const jobId = nextJobId('smart_mp4_open_high');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'smart_open.mp4',
            subfolder: 'SmartCut',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 1.4, end: null, mode: 'smart', autoSkipIntro: true }, encodeQuality: 'high' }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed6sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `smart_mp4_open_high: ${JSON.stringify(replies)}`);
          assert.ok(done.warnings.includes('Smart cut: exact start with stream-copied remainder.'));
          const dur = getDuration(await probeMedia(done.outputPath));
          assert.ok(Math.abs(dur - 4.6) < 0.4, `Expected ~4.6s open smart cut, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 3. Smart Cut on MPEG-TS with non-zero start_time (muxdelay 1.4s) -> exact ~3.2s
      {
        const harness = createHarness();
        const jobId = nextJobId('smart_ts_bounded');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'smart_ts.mp4',
            subfolder: 'SmartCut',
            outputFormat: 'mp4',
            videoContainer: 'ts',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 1.4, end: 4.6, mode: 'smart' } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed6sTs, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `smart_ts_bounded: ${JSON.stringify(replies)}`);
          assert.ok(
            done.warnings.includes('Smart cut: exact start with stream-copied remainder.'),
            `Expected TS smart cut success warning, got ${JSON.stringify(done.warnings)}`
          );
          const dur = getDuration(await probeMedia(done.outputPath));
          assert.ok(Math.abs(dur - 3.2) < 0.4, `Expected ~3.2s TS smart cut, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 4. Smart Cut fallback when clip lies inside a single GOP (no interior keyframe between 1.2s and 1.8s)
      {
        const harness = createHarness();
        const jobId = nextJobId('smart_fallback_nogop');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'smart_fallback.mp4',
            subfolder: 'SmartCut',
            outputFormat: 'mp4',
            videoContainer: 'mp4',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 1.2, end: 1.8, mode: 'smart' } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, fixtures.muxed6sMp4, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `smart_fallback_nogop: ${JSON.stringify(replies)}`);
          assert.ok(
            done.warnings.includes('Smart cut fell back to precise re-encode for this source.'),
            `Expected fallback warning, got ${JSON.stringify(done.warnings)}`
          );
          const dur = getDuration(await probeMedia(done.outputPath));
          assert.ok(Math.abs(dur - 0.6) < 0.35, `Expected ~0.6s fallback cut, got ${dur}`);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      // 5. Real 10-bit HDR HEVC source: MKV precise trim preserves 10-bit yuv420p10le + PQ transfer; MP4 converts to 8-bit with honest warning
      const hdr10Mkv = path.join(fixturesDir, 'hdr10_3s.mkv');
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3',
        '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le',
        '-x265-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
        '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc',
        '-c:a', 'aac', '-b:a', '128k',
        hdr10Mkv
      ]);

      {
        const harness = createHarness();
        const jobId = nextJobId('hdr10_mkv');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'hdr_keep.mkv',
            subfolder: 'HDR',
            outputFormat: 'mkv',
            videoContainer: 'direct',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 0.5, end: 2.0, mode: 'precise' }, encodeQuality: 'high' }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, hdr10Mkv, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `hdr10_mkv: ${JSON.stringify(replies)}`);
          const { stdout } = await execFileAsync(FFPROBE_PATH, [
            '-v', 'error',
            '-show_entries', 'stream=codec_type,codec_name,pix_fmt,color_transfer,color_primaries:format=duration',
            '-of', 'json',
            done.outputPath
          ], { timeout: CMD_TIMEOUT_MS, windowsHide: true });
          const probe = JSON.parse(stdout);
          const vs = probe.streams.find((s) => s.codec_type === 'video');
          assert.equal(vs.codec_name, 'hevc');
          assert.equal(vs.pix_fmt, 'yuv420p10le');
          assert.equal(vs.color_transfer, 'smpte2084');
          assert.ok(Math.abs(Number(probe.format.duration) - 1.5) < 0.35);
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }

      {
        const harness = createHarness();
        const jobId = nextJobId('hdr10_mp4');
        try {
          const [started] = await harness.send({
            type: 'start_job',
            jobId,
            filename: 'hdr_mp4.mp4',
            subfolder: 'HDR',
            outputFormat: 'mp4',
            videoContainer: 'direct',
            hasAudio: false,
            exportOptions: { audioFormat: null, trim: { start: 0.5, end: 2.0, mode: 'precise' } }
          });
          assert.equal(started.ok, true);
          await streamFile(harness, jobId, hdr10Mkv, 'video', 0);
          const replies = await harness.send({ type: 'finish_job', jobId });
          const done = replies.find((m) => m.type === 'job_done');
          assert.ok(done && done.ok === true, `hdr10_mp4: ${JSON.stringify(replies)}`);
          assert.ok(
            done.warnings.includes('Converted 10-bit/HDR source to 8-bit H.264 for MP4 compatibility; use MKV format to preserve 10-bit HDR.'),
            `Expected HDR MP4 warning, got ${JSON.stringify(done.warnings)}`
          );
          const { stdout } = await execFileAsync(FFPROBE_PATH, [
            '-v', 'error',
            '-show_entries', 'stream=codec_type,codec_name,pix_fmt:format=duration',
            '-of', 'json',
            done.outputPath
          ], { timeout: CMD_TIMEOUT_MS, windowsHide: true });
          const probe = JSON.parse(stdout);
          const vs = probe.streams.find((s) => s.codec_type === 'video');
          assert.equal(vs.codec_name, 'h264');
          assert.equal(vs.pix_fmt, 'yuv420p');
          await assertCleanJobState(harness, jobId, tmpDownloads);
        } finally {
          await harness.cleanup();
        }
      }
    }
  );
});

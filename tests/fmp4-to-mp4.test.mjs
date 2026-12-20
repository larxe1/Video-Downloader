import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defragmentFmp4ToMp4, isNonFragmentedMp4 } from '../offscreen/fmp4-to-mp4.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FFMPEG_BIN = path.join(ROOT_DIR, 'native-host', 'bin', 'ffmpeg.exe');
const FFPROBE_BIN = path.join(ROOT_DIR, 'native-host', 'bin', 'ffprobe.exe');

// --- MP4 Box Inspector Helpers ---

function readBoxes(buf, start = 0, end = buf.length) {
  const boxes = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = view.getUint32(pos + 8, false) * 4294967296 + view.getUint32(pos + 12, false);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, offset: pos, size, dataStart: pos + headerSize, dataEnd: pos + size });
    pos += size;
  }
  return boxes;
}

function findBoxesRecursive(buf, targetType, start = 0, end = buf.length, results = []) {
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts']);
  for (const box of readBoxes(buf, start, end)) {
    if (box.type === targetType) {
      results.push(box);
    }
    if (containers.has(box.type)) {
      findBoxesRecursive(buf, targetType, box.dataStart, box.dataEnd, results);
    }
  }
  return results;
}

function runFfmpeg(args) {
  return execFileSync(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function probeMedia(filePath) {
  const raw = execFileSync(
    FFPROBE_BIN,
    [
      '-v', 'error',
      '-show_format',
      '-show_streams',
      '-of', 'json',
      filePath
    ],
    { encoding: 'utf8' }
  );
  return JSON.parse(raw);
}

function assertZeroDecodeErrors(filePath) {
  const result = execFileSync(
    FFMPEG_BIN,
    ['-v', 'error', '-i', filePath, '-f', 'null', '-'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  assert.equal(result.trim(), '', 'Expected zero ffmpeg decode errors');
}

function verifyFlatFaststartMp4({
  tmpDir,
  name,
  mp4Bytes,
  expectedDurationSec,
  durationToleranceSec = 0.25,
  expectVideo = true,
  expectAudio = false,
  expectedVideoCodec = 'h264',
  expectedAudioCodec = 'aac'
}) {
  assert.ok(mp4Bytes instanceof Uint8Array, `${name}: output must be Uint8Array`);
  assert.ok(mp4Bytes.byteLength > 200, `${name}: output too small`);

  // 1. Verify top-level faststart structure: ftyp -> moov -> mdat, zero moof
  const topBoxes = readBoxes(mp4Bytes);
  const topTypes = topBoxes.map((b) => b.type);
  assert.deepEqual(topTypes, ['ftyp', 'moov', 'mdat'], `${name}: expected [ftyp, moov, mdat], got ${JSON.stringify(topTypes)}`);
  assert.equal(findBoxesRecursive(mp4Bytes, 'moof').length, 0, `${name}: output must contain zero moof boxes`);

  const moov = topBoxes[1];
  const mdat = topBoxes[2];
  assert.ok(moov.offset < mdat.offset, `${name}: moov must precede mdat`);

  // 2. Verify non-zero mvhd duration
  const view = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
  const mvhd = findBoxesRecursive(mp4Bytes, 'mvhd', moov.dataStart, moov.dataEnd)[0];
  assert.ok(mvhd, `${name}: missing mvhd`);
  const mvhdVersion = mp4Bytes[mvhd.dataStart];
  const mvhdTimescale = mvhdVersion === 1
    ? view.getUint32(mvhd.dataStart + 20, false)
    : view.getUint32(mvhd.dataStart + 12, false);
  const mvhdDuration = mvhdVersion === 1
    ? view.getUint32(mvhd.dataStart + 24, false) * 4294967296 + view.getUint32(mvhd.dataStart + 28, false)
    : view.getUint32(mvhd.dataStart + 16, false);
  assert.ok(mvhdTimescale > 0 && mvhdDuration > 0, `${name}: mvhd duration must be non-zero`);

  // 3. Verify stss keyframe table when video present
  if (expectVideo) {
    const stssBoxes = findBoxesRecursive(mp4Bytes, 'stss', moov.dataStart, moov.dataEnd);
    assert.equal(stssBoxes.length, 1, `${name}: expected 1 stss keyframe table`);
    const keyframeCount = view.getUint32(stssBoxes[0].dataStart + 4, false);
    assert.ok(keyframeCount >= 1, `${name}: stss must contain at least 1 keyframe`);
  }

  // 4. Verify non-fragmented MP4 detector recognizes the output
  assert.equal(isNonFragmentedMp4(mp4Bytes), true, `${name}: output must pass isNonFragmentedMp4`);

  // 5. Write to disk and verify via ffprobe + full decode pass
  const outPath = path.join(tmpDir, `${name}.mp4`);
  fs.writeFileSync(outPath, mp4Bytes);

  const probe = probeMedia(outPath);
  const fmtDuration = Number(probe.format?.duration);
  assert.ok(
    Number.isFinite(fmtDuration) && fmtDuration > 0,
    `${name}: ffprobe format.duration must be positive number, got ${probe.format?.duration}`
  );
  assert.ok(
    Math.abs(fmtDuration - expectedDurationSec) <= durationToleranceSec,
    `${name}: expected duration ~${expectedDurationSec}s (±${durationToleranceSec}s), got ${fmtDuration}s`
  );

  const fmtStart = Number(probe.format?.start_time ?? 0);
  assert.ok(
    Number.isFinite(fmtStart) && Math.abs(fmtStart) <= 0.15,
    `${name}: expected start_time near 0, got ${probe.format?.start_time}`
  );

  const videoStream = probe.streams.find((s) => s.codec_type === 'video');
  const audioStream = probe.streams.find((s) => s.codec_type === 'audio');

  if (expectVideo) {
    assert.ok(videoStream, `${name}: expected video stream in ffprobe output`);
    assert.equal(videoStream.codec_name, expectedVideoCodec, `${name}: unexpected video codec`);
    const vStart = Number(videoStream.start_time ?? 0);
    assert.ok(Math.abs(vStart) <= 0.15, `${name}: video start_time must be near 0, got ${vStart}`);
  } else {
    assert.equal(videoStream, undefined, `${name}: did not expect video stream`);
  }

  if (expectAudio) {
    assert.ok(audioStream, `${name}: expected audio stream in ffprobe output`);
    assert.equal(audioStream.codec_name, expectedAudioCodec, `${name}: unexpected audio codec`);
    const aStart = Number(audioStream.start_time ?? 0);
    assert.ok(Math.abs(aStart) <= 0.15, `${name}: audio start_time must be near 0, got ${aStart}`);
  } else {
    assert.equal(audioStream, undefined, `${name}: did not expect audio stream`);
  }

  assertZeroDecodeErrors(outPath);
  return { probe, outPath };
}

test('defragmentFmp4ToMp4 converts real ffmpeg fMP4 fixtures to valid faststart MP4s', async (t) => {
  assert.ok(fs.existsSync(FFMPEG_BIN), `Bundled ffmpeg not found at ${FFMPEG_BIN}`);
  assert.ok(fs.existsSync(FFPROBE_BIN), `Bundled ffprobe not found at ${FFPROBE_BIN}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmp4-to-mp4-test-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Fixture 1: Video-only fMP4 with B-frames (-bf 2, High profile) + non-zero tfdt (-output_ts_offset 15)
  const bframeOffsetPath = path.join(tmpDir, 'fixture1-bframes-offset.mp4');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=30',
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-bf', '2', '-g', '30',
    '-output_ts_offset', '15',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    bframeOffsetPath
  ]);
  const fixture1Bytes = new Uint8Array(fs.readFileSync(bframeOffsetPath));
  assert.equal(isNonFragmentedMp4(fixture1Bytes), false, 'Raw fMP4 must not be classified as non-fragmented');

  // Fixture 1b: Video-only fMP4 with B-frames and negative_cts_offsets (trun v1 signed CTS)
  const negCtsPath = path.join(tmpDir, 'fixture1b-neg-cts.mp4');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=30',
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-bf', '2', '-g', '30',
    '-output_ts_offset', '15',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets',
    negCtsPath
  ]);
  const fixture1bBytes = new Uint8Array(fs.readFileSync(negCtsPath));

  // Fixture 2: Muxed fMP4 (H.264 + AAC)
  const muxedPath = path.join(tmpDir, 'fixture2-muxed.mp4');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=48000',
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-bf', '2', '-g', '30',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    muxedPath
  ]);
  const fixture2Bytes = new Uint8Array(fs.readFileSync(muxedPath));

  // Fixture 3: Twitter-style separate video fMP4 + separate audio fMP4
  const sepVideoPath = path.join(tmpDir, 'fixture3-video.mp4');
  const sepAudioPath = path.join(tmpDir, 'fixture3-audio.m4s');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=30',
    '-an',
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-bf', '2', '-g', '30',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    sepVideoPath
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2:sample_rate=48000',
    '-vn',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    sepAudioPath
  ]);
  const fixture3VideoBytes = new Uint8Array(fs.readFileSync(sepVideoPath));
  const fixture3AudioBytes = new Uint8Array(fs.readFileSync(sepAudioPath));

  await t.test('1. Video-only fMP4 with B-frames (-bf 2, High profile) and non-zero tfdt (15s)', () => {
    const out = defragmentFmp4ToMp4({ parts: [{ chunks: [fixture1Bytes] }] });
    const cttsBoxes = findBoxesRecursive(out, 'ctts');
    assert.equal(cttsBoxes.length, 1, 'B-frame video must include ctts box');
    verifyFlatFaststartMp4({
      tmpDir,
      name: 'out1-bframes-offset',
      mp4Bytes: out,
      expectedDurationSec: 2.0,
      expectVideo: true,
      expectAudio: false
    });
  });

  await t.test('1b. Video-only fMP4 with signed trun v1 negative CTS offsets', () => {
    const out = defragmentFmp4ToMp4([fixture1bBytes]); // also exercises flat array input
    const cttsBoxes = findBoxesRecursive(out, 'ctts');
    assert.equal(cttsBoxes.length, 1, 'B-frame video with negative CTS must include ctts box');
    assert.equal(out[cttsBoxes[0].dataStart], 1, 'Expected ctts version 1 for signed offsets');
    verifyFlatFaststartMp4({
      tmpDir,
      name: 'out1b-neg-cts',
      mp4Bytes: out,
      expectedDurationSec: 2.0,
      expectVideo: true,
      expectAudio: false
    });
  });

  await t.test('2. Muxed fMP4 (H.264 + AAC)', () => {
    const out = defragmentFmp4ToMp4({ parts: [{ chunks: [fixture2Bytes] }] });
    verifyFlatFaststartMp4({
      tmpDir,
      name: 'out2-muxed',
      mp4Bytes: out,
      expectedDurationSec: 2.0,
      expectVideo: true,
      expectAudio: true
    });
  });

  await t.test('3. Twitter-style separate video fMP4 + separate audio fMP4 (and videoParts alias)', () => {
    const out = defragmentFmp4ToMp4({
      videoParts: [{ chunks: [fixture3VideoBytes] }],
      audioParts: [{ chunks: [fixture3AudioBytes] }]
    });
    verifyFlatFaststartMp4({
      tmpDir,
      name: 'out3-separate-av',
      mp4Bytes: out,
      expectedDurationSec: 2.0,
      expectVideo: true,
      expectAudio: true
    });
  });

  await t.test('4. Multi-part discontinuity fMP4 (2 parts concatenated -> ~4s)', () => {
    const out = defragmentFmp4ToMp4({
      parts: [
        { chunks: [fixture2Bytes] },
        { chunks: [fixture2Bytes] }
      ]
    });
    verifyFlatFaststartMp4({
      tmpDir,
      name: 'out4-discontinuity',
      mp4Bytes: out,
      expectedDurationSec: 4.0,
      expectVideo: true,
      expectAudio: true
    });
  });

  await t.test('5. H.264 NALU IDR fallback detects keyframes when all sample flags are 0', () => {
    // Clone fixture1Bytes and zero out sample flags in trex, tfhd, and trun boxes
    const zeroed = new Uint8Array(fixture1Bytes);
    const view = new DataView(zeroed.buffer);
    const topBoxes = readBoxes(zeroed);
    for (const box of topBoxes) {
      if (box.type === 'moov') {
        const mvex = readBoxes(zeroed, box.dataStart, box.dataEnd).find((b) => b.type === 'mvex');
        if (mvex) {
          for (const trex of readBoxes(zeroed, mvex.dataStart, mvex.dataEnd).filter((b) => b.type === 'trex')) {
            view.setUint32(trex.dataStart + 20, 0, false);
          }
        }
      } else if (box.type === 'moof') {
        for (const traf of readBoxes(zeroed, box.dataStart, box.dataEnd).filter((b) => b.type === 'traf')) {
          for (const child of readBoxes(zeroed, traf.dataStart, traf.dataEnd)) {
            if (child.type === 'tfhd') {
              const flags = (zeroed[child.dataStart + 1] << 16) | (zeroed[child.dataStart + 2] << 8) | zeroed[child.dataStart + 3];
              let p = child.dataStart + 8;
              if (flags & 0x01) p += 8;
              if (flags & 0x02) p += 4;
              if (flags & 0x08) p += 4;
              if (flags & 0x10) p += 4;
              if (flags & 0x20) view.setUint32(p, 0, false);
            } else if (child.type === 'trun') {
              const flags = (zeroed[child.dataStart + 1] << 16) | (zeroed[child.dataStart + 2] << 8) | zeroed[child.dataStart + 3];
              let p = child.dataStart + 4;
              const count = view.getUint32(p, false); p += 4;
              if (flags & 0x01) p += 4;
              if (flags & 0x04) { view.setUint32(p, 0, false); p += 4; }
              for (let i = 0; i < count; i++) {
                if (flags & 0x100) p += 4;
                if (flags & 0x200) p += 4;
                if (flags & 0x400) { view.setUint32(p, 0, false); p += 4; }
                if (flags & 0x800) p += 4;
              }
            }
          }
        }
      }
    }

    const out = defragmentFmp4ToMp4({ parts: [{ chunks: [zeroed] }] });
    const stss = findBoxesRecursive(out, 'stss')[0];
    assert.ok(stss, 'Expected stss from H.264 NALU IDR fallback');
    const stssView = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const kfCount = stssView.getUint32(stss.dataStart + 4, false);
    // 2 seconds at 30fps with -g 30 -> 2 IDR keyframes (samples 1 and 31)
    assert.equal(kfCount, 2, `Expected 2 IDR keyframes from NALU inspection, got ${kfCount}`);
    assert.equal(stssView.getUint32(stss.dataStart + 8, false), 1);
    assert.equal(stssView.getUint32(stss.dataStart + 12, false), 31);
  });

  await t.test('6. Throws Error when no valid moov or moof/mdat are found', () => {
    assert.throws(() => defragmentFmp4ToMp4({ parts: [] }), /No fragmented MP4/i);
    assert.throws(() => defragmentFmp4ToMp4([new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])]), /moov/i);

    // Passing an already flat (non-fragmented) MP4 with moov and no moof must throw
    const flatMp4 = defragmentFmp4ToMp4({ parts: [{ chunks: [fixture1Bytes] }] });
    assert.throws(() => defragmentFmp4ToMp4({ parts: [{ chunks: [flatMp4] }] }), /moof/i);
  });
});

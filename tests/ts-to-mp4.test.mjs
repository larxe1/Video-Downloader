import test from 'node:test';
import assert from 'node:assert/strict';
import { transmuxTsToMp4 } from '../offscreen/ts-to-mp4.js';

// --- Minimal synthetic MPEG-TS generator (PAT, PMT, H.264 Annex-B PES, ADTS AAC PES) ---

// Valid Baseline Profile H.264 SPS (640x360, profile 66, level 3.0) and PPS
const SYNTH_SPS = new Uint8Array([
  0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x00, 0xa0, 0x47,
  0xfe, 0xc8
]);
const SYNTH_PPS = new Uint8Array([0x68, 0xce, 0x3c, 0x80]);

function makeAnnexBNalu(nalu) {
  const out = new Uint8Array(4 + nalu.length);
  out[0] = 0x00; out[1] = 0x00; out[2] = 0x00; out[3] = 0x01;
  out.set(nalu, 4);
  return out;
}

function concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodePtsBytes(prefixNibble, pts) {
  const p = Math.floor(pts);
  const b0 = ((prefixNibble & 0x0f) << 4) | (((Math.floor(p / 1073741824)) & 0x07) << 1) | 0x01;
  const b1 = (Math.floor(p / 4194304)) & 0xff;
  const b2 = (((Math.floor(p / 32768)) & 0x7f) << 1) | 0x01;
  const b3 = (Math.floor(p / 128)) & 0xff;
  const b4 = ((p & 0x7f) << 1) | 0x01;
  return new Uint8Array([b0, b1, b2, b3, b4]);
}

function makePes(streamId, pts, dts, payload) {
  const hasDts = dts !== null && dts !== undefined && dts !== pts;
  const headerDataLen = hasDts ? 10 : 5;
  const flags2 = hasDts ? 0xc0 : 0x80;
  const header = new Uint8Array(9 + headerDataLen);
  header[0] = 0x00;
  header[1] = 0x00;
  header[2] = 0x01;
  header[3] = streamId;
  header[4] = 0x00; // PES packet length = 0 (unbounded video/audio)
  header[5] = 0x00;
  header[6] = 0x80;
  header[7] = flags2;
  header[8] = headerDataLen;
  header.set(encodePtsBytes(hasDts ? 0x03 : 0x02, pts), 9);
  if (hasDts) {
    header.set(encodePtsBytes(0x01, dts), 14);
  }
  return concatBytes([header, payload]);
}

function makeAdtsAacFrame(rawPayloadLen = 16, sampleRateIdx = 3 /* 48000 */, channels = 2) {
  const frameLen = 7 + rawPayloadLen;
  const frame = new Uint8Array(frameLen);
  frame[0] = 0xff;
  frame[1] = 0xf1; // MPEG-4, Layer 0, no CRC
  frame[2] = ((1 /* AAC-LC = profile-1 */) << 6) | ((sampleRateIdx & 0x0f) << 2) | ((channels >> 2) & 0x01);
  frame[3] = ((channels & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  frame[4] = (frameLen >> 3) & 0xff;
  frame[5] = ((frameLen & 0x07) << 5) | 0x1f;
  frame[6] = 0xfc;
  for (let i = 7; i < frameLen; i++) {
    frame[i] = (i * 13) & 0xff;
  }
  return frame;
}

function packetizeTs(pid, data, ccState, isPsi = false) {
  const packets = [];
  let payload = data;
  if (isPsi) {
    // Prefix pointer field 0x00
    payload = concatBytes([new Uint8Array([0x00]), data]);
  }
  let offset = 0;
  let first = true;
  while (offset < payload.length) {
    const pkt = new Uint8Array(188);
    pkt.fill(0xff);
    const cc = (ccState[pid] || 0) & 0x0f;
    ccState[pid] = (cc + 1) & 0x0f;

    pkt[0] = 0x47;
    pkt[1] = (first ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;

    const remaining = payload.length - offset;
    if (isPsi) {
      pkt[3] = 0x10 | cc;
      const chunkLen = Math.min(184, remaining);
      pkt.set(payload.subarray(offset, offset + chunkLen), 4);
      offset += chunkLen;
    } else if (remaining >= 184) {
      pkt[3] = 0x10 | cc;
      pkt.set(payload.subarray(offset, offset + 184), 4);
      offset += 184;
    } else {
      // Stuff with adaptation field so PES payload is exact
      const stuffBytes = 184 - remaining;
      pkt[3] = 0x30 | cc;
      if (stuffBytes === 1) {
        pkt[4] = 0x00;
        pkt.set(payload.subarray(offset, offset + remaining), 5);
      } else {
        pkt[4] = stuffBytes - 1;
        pkt[5] = 0x00;
        pkt.set(payload.subarray(offset, offset + remaining), 4 + stuffBytes);
      }
      offset += remaining;
    }
    first = false;
    packets.push(pkt);
  }
  return concatBytes(packets);
}

function buildPatSection(pmtPid = 0x1000) {
  // table_id=0x00, section_length=13 (9 header+entry + 4 CRC)
  return new Uint8Array([
    0x00, 0xb0, 0x0d,
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe0 | ((pmtPid >> 8) & 0x1f), pmtPid & 0xff,
    0x00, 0x00, 0x00, 0x00 // placeholder CRC
  ]);
}

function buildPmtSection(streams) {
  const entries = [];
  for (const s of streams) {
    entries.push(
      s.streamType,
      0xe0 | ((s.pid >> 8) & 0x1f),
      s.pid & 0xff,
      0xf0,
      0x00
    );
  }
  const sectionLen = 9 + entries.length + 4;
  return new Uint8Array([
    0x02, 0xb0 | ((sectionLen >> 8) & 0x0f), sectionLen & 0xff,
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe0 | ((streams[0].pid >> 8) & 0x1f), streams[0].pid & 0xff,
    0xf0, 0x00,
    ...entries,
    0x00, 0x00, 0x00, 0x00
  ]);
}

function buildSyntheticTsPart({ startPts = 90000, frameCount = 4, includeAudio = true, videoStreamType = 0x1b }) {
  const cc = {};
  const chunks = [];
  const pmtPid = 0x1000;
  const videoPid = 0x0100;
  const audioPid = 0x0101;

  const pmtStreams = [{ streamType: videoStreamType, pid: videoPid }];
  if (includeAudio) {
    pmtStreams.push({ streamType: 0x0f, pid: audioPid });
  }

  chunks.push(packetizeTs(0x0000, buildPatSection(pmtPid), cc, true));
  chunks.push(packetizeTs(pmtPid, buildPmtSection(pmtStreams), cc, true));

  const frameStep = 3000; // 30 fps at 90 kHz
  for (let i = 0; i < frameCount; i++) {
    const pts = startPts + i * frameStep;
    const isIdr = i === 0;
    const sliceNalu = isIdr
      ? new Uint8Array([0x65, 0x88, 0x84, 0x21, 0xa0, i]) // IDR slice (type 5)
      : new Uint8Array([0x41, 0x9a, 0x22, 0x11, 0xbb, i]); // Non-IDR P-frame (type 1)

    const accessUnit = isIdr
      ? concatBytes([
          makeAnnexBNalu(new Uint8Array([0x09, 0xf0])), // AUD
          makeAnnexBNalu(SYNTH_SPS),
          makeAnnexBNalu(SYNTH_PPS),
          makeAnnexBNalu(sliceNalu)
        ])
      : concatBytes([makeAnnexBNalu(sliceNalu)]);

    const vPes = makePes(0xe0, pts, pts, accessUnit);
    chunks.push(packetizeTs(videoPid, vPes, cc, false));

    if (includeAudio) {
      const aacFrames = concatBytes([makeAdtsAacFrame(20), makeAdtsAacFrame(22)]);
      const aPes = makePes(0xc0, pts, null, aacFrames);
      chunks.push(packetizeTs(audioPid, aPes, cc, false));
    }
  }

  return concatBytes(chunks);
}

// --- Minimal MP4 Box Inspector for assertions ---

function readBoxes(buf, start = 0, end = buf.length) {
  const boxes = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    const size = view.getUint32(pos, false);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    if (size < 8 || pos + size > end) break;
    boxes.push({ type, offset: pos, size, dataStart: pos + 8, dataEnd: pos + size });
    pos += size;
  }
  return boxes;
}

function findBoxesRecursive(buf, targetType, start = 0, end = buf.length, results = []) {
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf']);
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

// --- Tests ---

test('transmuxTsToMp4 produces faststart MP4 with ftyp -> moov -> mdat, stss keyframes, and monotonic discontinuity timestamps', () => {
  // Part 0 starts at PTS 90000 (1.0s), 4 frames (frame 1 is IDR)
  const part0 = buildSyntheticTsPart({ startPts: 90000, frameCount: 4, includeAudio: true });
  // Part 1 simulates #EXT-X-DISCONTINUITY where PTS resets back to 0, 4 frames (frame 5 is IDR)
  const part1 = buildSyntheticTsPart({ startPts: 0, frameCount: 4, includeAudio: true });

  const mp4 = transmuxTsToMp4({
    parts: [{ chunks: [part0] }, { chunks: [part1] }]
  });

  assert.ok(mp4 instanceof Uint8Array);
  assert.ok(mp4.byteLength > 200);

  // 1. Verify faststart top-level box order: ftyp -> moov -> mdat
  const topBoxes = readBoxes(mp4);
  assert.deepEqual(
    topBoxes.map((b) => b.type),
    ['ftyp', 'moov', 'mdat'],
    'Top-level boxes must be ftyp, moov, mdat (faststart)'
  );

  const moov = topBoxes[1];
  const mdat = topBoxes[2];
  assert.ok(moov.offset < mdat.offset, 'moov must precede mdat for faststart');

  // 2. Verify two tracks (video + audio)
  const traks = findBoxesRecursive(mp4, 'trak', moov.dataStart, moov.dataEnd);
  assert.equal(traks.length, 2, 'Expected video and audio tracks');

  // 3. Verify stss keyframe table exists with 1-based IDR indices [1, 5]
  const stssBoxes = findBoxesRecursive(mp4, 'stss', moov.dataStart, moov.dataEnd);
  assert.equal(stssBoxes.length, 1, 'Video track must have an stss keyframe box');
  const stss = stssBoxes[0];
  const view = new DataView(mp4.buffer, mp4.byteOffset, mp4.byteLength);
  const stssCount = view.getUint32(stss.dataStart + 4, false);
  const keyframes = [];
  for (let i = 0; i < stssCount; i++) {
    keyframes.push(view.getUint32(stss.dataStart + 8 + i * 4, false));
  }
  assert.deepEqual(keyframes, [1, 5], 'Expected keyframes at 1-based sample indices 1 and 5');

  // 4. Verify stco chunk offsets resolve strictly inside mdat payload
  const stcoBoxes = findBoxesRecursive(mp4, 'stco', moov.dataStart, moov.dataEnd);
  assert.equal(stcoBoxes.length, 2, 'Each track must have an stco box');
  for (const stco of stcoBoxes) {
    const entryCount = view.getUint32(stco.dataStart + 4, false);
    assert.ok(entryCount >= 1);
    for (let i = 0; i < entryCount; i++) {
      const chunkOffset = view.getUint32(stco.dataStart + 8 + i * 4, false);
      assert.ok(
        chunkOffset >= mdat.dataStart && chunkOffset < mdat.dataEnd,
        `stco offset ${chunkOffset} must lie inside mdat [${mdat.dataStart}, ${mdat.dataEnd})`
      );
    }
  }

  // 5. Verify video stts has 8 total samples with strictly positive deltas (monotonic timestamps across discontinuity!)
  const videoStts = findBoxesRecursive(mp4, 'stts', traks[0].dataStart, traks[0].dataEnd)[0];
  assert.ok(videoStts, 'Video track must have stts box');
  const sttsEntryCount = view.getUint32(videoStts.dataStart + 4, false);
  let totalVideoSamples = 0;
  let runningTime = 0;
  for (let i = 0; i < sttsEntryCount; i++) {
    const count = view.getUint32(videoStts.dataStart + 8 + i * 8, false);
    const delta = view.getUint32(videoStts.dataStart + 12 + i * 8, false);
    assert.ok(delta > 0, `stts sample delta must be positive, got ${delta}`);
    totalVideoSamples += count;
    runningTime += count * delta;
  }
  assert.equal(totalVideoSamples, 8, 'Expected all 8 video frames across both discontinuity parts');
  assert.ok(runningTime >= 8 * 3000, 'Rebased total video duration should advance monotonically across discontinuity');

  // 6. Verify avcC and esds codec config boxes exist inside stsd
  const videoStsd = findBoxesRecursive(mp4, 'stsd', traks[0].dataStart, traks[0].dataEnd)[0];
  const audioStsd = findBoxesRecursive(mp4, 'stsd', traks[1].dataStart, traks[1].dataEnd)[0];
  const videoStsdAscii = Buffer.from(mp4.subarray(videoStsd.dataStart, videoStsd.dataEnd)).toString('latin1');
  const audioStsdAscii = Buffer.from(mp4.subarray(audioStsd.dataStart, audioStsd.dataEnd)).toString('latin1');
  assert.ok(videoStsdAscii.includes('avc1') && videoStsdAscii.includes('avcC'));
  assert.ok(audioStsdAscii.includes('mp4a') && audioStsdAscii.includes('esds'));

  // 7. Verify first video stco offset actually points directly to the 4-byte length-prefixed IDR NALU (0x65) inside mdat
  const videoStco = findBoxesRecursive(mp4, 'stco', traks[0].dataStart, traks[0].dataEnd)[0];
  const firstVideoOffset = view.getUint32(videoStco.dataStart + 8, false);
  const firstNaluLen = view.getUint32(firstVideoOffset, false);
  assert.equal(firstNaluLen, 6, 'First AVCC NALU length must match synthetic IDR slice (6 bytes)');
  assert.equal(mp4[firstVideoOffset + 4] & 0x1f, 5, 'First sample at stco offset must be IDR slice (NALU type 5)');
});

test('transmuxTsToMp4 accepts flat chunk array and handles video-only TS cleanly', () => {
  const videoOnlyTs = buildSyntheticTsPart({ startPts: 0, frameCount: 3, includeAudio: false });
  const mp4 = transmuxTsToMp4([videoOnlyTs.buffer]);

  const topBoxes = readBoxes(mp4);
  assert.deepEqual(topBoxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
  const traks = findBoxesRecursive(mp4, 'trak', topBoxes[1].dataStart, topBoxes[1].dataEnd);
  assert.equal(traks.length, 1, 'Video-only TS should emit 1 track');
});

test('transmuxTsToMp4 muxes separate audioParts alongside video-only parts', () => {
  const videoOnly = buildSyntheticTsPart({ startPts: 0, frameCount: 3, includeAudio: false });
  const audioSource = buildSyntheticTsPart({ startPts: 0, frameCount: 3, includeAudio: true });

  const mp4 = transmuxTsToMp4({
    parts: [{ chunks: [videoOnly] }],
    audioParts: [{ chunks: [audioSource] }]
  });

  const topBoxes = readBoxes(mp4);
  assert.deepEqual(topBoxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
  const traks = findBoxesRecursive(mp4, 'trak', topBoxes[1].dataStart, topBoxes[1].dataEnd);
  assert.equal(traks.length, 2, 'Separate audioParts must produce both video and audio tracks');
});

test('transmuxTsToMp4 throws a helpful Companion recommendation on HEVC-in-TS', () => {
  const hevcTs = buildSyntheticTsPart({ startPts: 0, frameCount: 2, includeAudio: false, videoStreamType: 0x24 });
  assert.throws(
    () => transmuxTsToMp4([hevcTs]),
    /HEVC.*Native FFmpeg Companion/i
  );
});

test('transmuxTsToMp4 muxes video-only TS parts with raw ID3-prefixed ADTS .aac audioParts', () => {
  const videoOnly = buildSyntheticTsPart({ startPts: 0, frameCount: 3, includeAudio: false });

  // Build an HLS RFC 8216 ID3v2.4 PRIV tag followed by 2 raw ADTS AAC frames
  const owner = Buffer.from('com.apple.streaming.transportStreamTimestamp\0', 'ascii');
  const framePayload = Buffer.concat([owner, Buffer.alloc(8)]);
  const frameHeader = Buffer.alloc(10);
  frameHeader.write('PRIV', 0, 'ascii');
  frameHeader.writeUInt32BE(framePayload.length, 4);
  const id3Body = Buffer.concat([frameHeader, framePayload]);
  const id3Header = Buffer.alloc(10);
  id3Header.write('ID3', 0, 'ascii');
  id3Header[3] = 4;
  id3Header[6] = (id3Body.length >> 21) & 0x7f;
  id3Header[7] = (id3Body.length >> 14) & 0x7f;
  id3Header[8] = (id3Body.length >> 7) & 0x7f;
  id3Header[9] = id3Body.length & 0x7f;

  const rawAdts = concatBytes([
    new Uint8Array(id3Header),
    new Uint8Array(id3Body),
    makeAdtsAacFrame(16, 3, 2),
    makeAdtsAacFrame(16, 3, 2)
  ]);

  const mp4 = transmuxTsToMp4({
    parts: [{ chunks: [videoOnly] }],
    audioParts: [{ chunks: [rawAdts] }]
  });

  const topBoxes = readBoxes(mp4);
  assert.deepEqual(topBoxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
  const traks = findBoxesRecursive(mp4, 'trak', topBoxes[1].dataStart, topBoxes[1].dataEnd);
  assert.equal(traks.length, 2, 'Raw ID3+ADTS audioParts must produce both video and audio tracks');
  const audioStsd = findBoxesRecursive(mp4, 'stsd', traks[1].dataStart, traks[1].dataEnd)[0];
  const audioStsdAscii = Buffer.from(mp4.subarray(audioStsd.dataStart, audioStsd.dataEnd)).toString('latin1');
  assert.ok(audioStsdAscii.includes('mp4a') && audioStsdAscii.includes('esds'));
});

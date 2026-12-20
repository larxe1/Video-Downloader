/**
 * Pure-JS lossless MPEG-TS -> Faststart ISO-BMFF MP4 transmuxer.
 *
 * Parses 188-byte MPEG-TS packets (PAT, PMT, PES), extracts H.264 Annex-B NALUs (AVCC)
 * and ADTS AAC frames (esds), rebases timestamps monotonically across #EXT-X-DISCONTINUITY
 * part boundaries, and emits a faststart MP4 with `ftyp` + `moov` BEFORE `mdat`
 * (including `stts`, `ctts`, `stss` keyframe index, `stsc`, `stsz`, `stco`/`co64`).
 */

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const VIDEO_TIMESCALE = 90000;
const PTS_WRAP = 8589934592; // 2^33
const PTS_WRAP_HALF = 4294967296; // 2^32

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350
];

function toUint8(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  throw new TypeError('Expected Uint8Array or ArrayBuffer chunk.');
}

function concatUint8(arrays) {
  if (arrays.length === 0) return new Uint8Array(0);
  if (arrays.length === 1) return arrays[0];
  let total = 0;
  for (let i = 0; i < arrays.length; i++) total += arrays[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i++) {
    out.set(arrays[i], offset);
    offset += arrays[i].byteLength;
  }
  return out;
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizePartList(partsOrChunks) {
  if (!partsOrChunks) return [];
  if (partsOrChunks instanceof Uint8Array || partsOrChunks instanceof ArrayBuffer || ArrayBuffer.isView(partsOrChunks)) {
    return [{ chunks: [toUint8(partsOrChunks)] }];
  }
  if (!Array.isArray(partsOrChunks)) {
    return [];
  }
  if (partsOrChunks.length === 0) return [];
  const first = partsOrChunks[0];
  if (first && typeof first === 'object' && Array.isArray(first.chunks)) {
    return partsOrChunks.map((p) => ({
      chunks: (p.chunks || []).map(toUint8).filter((c) => c.byteLength > 0)
    }));
  }
  return [{ chunks: partsOrChunks.map(toUint8).filter((c) => c.byteLength > 0) }];
}

function normalizeInput(segmentsOrParts) {
  if (!segmentsOrParts) {
    return { videoParts: [], audioParts: [] };
  }
  if (!Array.isArray(segmentsOrParts) && typeof segmentsOrParts === 'object' && 'parts' in segmentsOrParts) {
    return {
      videoParts: normalizePartList(segmentsOrParts.parts),
      audioParts: normalizePartList(segmentsOrParts.audioParts)
    };
  }
  return {
    videoParts: normalizePartList(segmentsOrParts),
    audioParts: []
  };
}

// --- H.264 SPS RBSP & Exp-Golomb Parser ---

function stripEmulationPrevention(nalu) {
  const out = [];
  for (let i = 0; i < nalu.length; i++) {
    if (i >= 2 && nalu[i] === 0x03 && nalu[i - 1] === 0x00 && nalu[i - 2] === 0x00) {
      continue;
    }
    out.push(nalu[i]);
  }
  return new Uint8Array(out);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.bitPos = 0;
    this.totalBits = bytes.length * 8;
  }

  readBits(n) {
    let val = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitPos >= this.totalBits) return val;
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      val = (val * 2) + ((this.bytes[byteIdx] >> bitIdx) & 1);
      this.bitPos++;
    }
    return val;
  }

  readBit() {
    return this.readBits(1);
  }

  readUE() {
    let leadingZeros = 0;
    while (this.bitPos < this.totalBits && this.readBit() === 0) {
      leadingZeros++;
      if (leadingZeros > 31) return 0;
    }
    if (leadingZeros === 0) return 0;
    return ((1 << leadingZeros) - 1) + this.readBits(leadingZeros);
  }

  readSE() {
    const ue = this.readUE();
    return (ue & 1) ? ((ue + 1) >> 1) : -(ue >> 1);
  }
}

function parseH264Sps(spsNalu) {
  const fallback = {
    width: 1280,
    height: 720,
    profileIdc: spsNalu[1] || 0x42,
    profileCompat: spsNalu[2] || 0xc0,
    levelIdc: spsNalu[3] || 0x1e
  };

  try {
    const rbsp = stripEmulationPrevention(spsNalu);
    const br = new BitReader(rbsp);
    br.readBits(8); // nal_unit_header
    const profileIdc = br.readBits(8);
    const profileCompat = br.readBits(8);
    const levelIdc = br.readBits(8);
    br.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;
    const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134]);
    if (highProfiles.has(profileIdc)) {
      chromaFormatIdc = br.readUE();
      if (chromaFormatIdc === 3) {
        separateColourPlaneFlag = br.readBit();
      }
      br.readUE(); // bit_depth_luma_minus8
      br.readUE(); // bit_depth_chroma_minus8
      br.readBit(); // qpprime_y_zero_transform_bypass_flag
      const scalingMatrixPresent = br.readBit();
      if (scalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (br.readBit()) {
            const sizeOfList = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < sizeOfList; j++) {
              if (nextScale !== 0) {
                const deltaScale = br.readSE();
                nextScale = (lastScale + deltaScale + 256) % 256;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    br.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = br.readUE();
    if (picOrderCntType === 0) {
      br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.readBit(); // delta_pic_order_always_zero_flag
      br.readSE(); // offset_for_non_ref_pic
      br.readSE(); // offset_for_top_to_bottom_field
      const numRefFramesInPicOrderCntCycle = br.readUE();
      for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
        br.readSE();
      }
    }

    br.readUE(); // max_num_ref_frames
    br.readBit(); // gaps_in_frame_num_value_allowed_flag

    const picWidthInMbsMinus1 = br.readUE();
    const picHeightInMapUnitsMinus1 = br.readUE();
    const frameMbsOnlyFlag = br.readBit();
    if (!frameMbsOnlyFlag) {
      br.readBit(); // mb_adaptive_frame_field_flag
    }
    br.readBit(); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (br.readBit()) {
      cropLeft = br.readUE();
      cropRight = br.readUE();
      cropTop = br.readUE();
      cropBottom = br.readUE();
    }

    let cropUnitX = 1;
    let cropUnitY = 2 - frameMbsOnlyFlag;
    if (separateColourPlaneFlag === 0) {
      if (chromaFormatIdc === 1) {
        cropUnitX = 2;
        cropUnitY = 2 * (2 - frameMbsOnlyFlag);
      } else if (chromaFormatIdc === 2) {
        cropUnitX = 2;
        cropUnitY = 2 - frameMbsOnlyFlag;
      }
    }

    const width = ((picWidthInMbsMinus1 + 1) * 16) - (cropLeft + cropRight) * cropUnitX;
    const height = ((2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16) - (cropTop + cropBottom) * cropUnitY;

    if (width >= 16 && width <= 16384 && height >= 16 && height <= 16384) {
      return { width, height, profileIdc, profileCompat, levelIdc };
    }
  } catch {
    // Fall back to defaults
  }

  return fallback;
}

// --- MPEG-TS Demuxer ---

function parsePts33(pes, offset) {
  return (
    ((pes[offset] & 0x0e) * 536870912) +
    ((pes[offset + 1] & 0xff) * 4194304) +
    ((pes[offset + 2] & 0xfe) * 16384) +
    ((pes[offset + 3] & 0xff) * 128) +
    ((pes[offset + 4] & 0xfe) / 2)
  );
}

function unwrapPts33(rawPts, lastRawPts, wrapOffset) {
  if (lastRawPts === null) {
    return { value: rawPts, wrapOffset: 0 };
  }
  const diff = rawPts - lastRawPts;
  let nextWrap = wrapOffset;
  if (diff < -PTS_WRAP_HALF) {
    nextWrap += PTS_WRAP;
  } else if (diff > PTS_WRAP_HALF) {
    nextWrap -= PTS_WRAP;
  }
  return { value: rawPts + nextWrap, wrapOffset: nextWrap };
}

function parsePesPacket(pesBytes) {
  if (pesBytes.length < 9) return null;
  if (pesBytes[0] !== 0x00 || pesBytes[1] !== 0x00 || pesBytes[2] !== 0x01) return null;
  const flags2 = pesBytes[7];
  const headerDataLen = pesBytes[8];
  const payloadStart = 9 + headerDataLen;
  if (payloadStart > pesBytes.length) return null;

  const ptsDtsFlags = (flags2 >> 6) & 0x03;
  let pts = null;
  let dts = null;

  if ((ptsDtsFlags === 2 || ptsDtsFlags === 3) && payloadStart >= 14) {
    pts = parsePts33(pesBytes, 9);
    dts = pts;
  }
  if (ptsDtsFlags === 3 && payloadStart >= 19) {
    dts = parsePts33(pesBytes, 14);
  }

  return {
    pts,
    dts,
    payload: pesBytes.subarray(payloadStart)
  };
}

/**
 * Split H.264 Annex-B byte stream into individual NAL units (without start codes).
 * @param {Uint8Array} data
 * @returns {Uint8Array[]}
 */
function splitAnnexBNalus(data) {
  const nalus = [];
  const len = data.length;
  let i = 0;

  const findStartCode = (pos) => {
    for (let p = pos; p <= len - 3; p++) {
      if (data[p] === 0x00 && data[p + 1] === 0x00) {
        if (data[p + 2] === 0x01) {
          return { start: p, codeLen: 3 };
        }
        if (p <= len - 4 && data[p + 2] === 0x00 && data[p + 3] === 0x01) {
          return { start: p, codeLen: 4 };
        }
      }
    }
    return null;
  };

  let cur = findStartCode(i);
  while (cur) {
    const naluStart = cur.start + cur.codeLen;
    const next = findStartCode(naluStart);
    const naluEnd = next ? next.start : len;
    if (naluEnd > naluStart) {
      nalus.push(data.subarray(naluStart, naluEnd));
    }
    cur = next;
  }

  return nalus;
}

function demuxTsPart(chunks) {
  const data = concatUint8(chunks);
  const len = data.length;

  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;
  let unsupportedVideoCodec = null;

  const pesBuffers = new Map(); // pid -> Uint8Array[]
  const videoSamples = [];
  const audioSamples = [];
  const spsList = [];
  const ppsList = [];
  let audioConfig = null;
  let leftoverAudio = new Uint8Array(0);
  let lastVideoRawDts = null;
  let videoWrapOffset = 0;
  let lastAudioRawPts = null;
  let audioWrapOffset = 0;

  const addSps = (nalu) => {
    if (!spsList.some((existing) => bytesEqual(existing, nalu))) {
      spsList.push(new Uint8Array(nalu));
    }
  };

  const addPps = (nalu) => {
    if (!ppsList.some((existing) => bytesEqual(existing, nalu))) {
      ppsList.push(new Uint8Array(nalu));
    }
  };

  const processVideoPes = (pesBytes) => {
    const pes = parsePesPacket(pesBytes);
    if (!pes || pes.payload.length === 0) return;

    const nalus = splitAnnexBNalus(pes.payload);
    if (nalus.length === 0) return;

    const kept = [];
    let isKeyframe = false;
    let hasSlice = false;

    for (const nalu of nalus) {
      if (nalu.length === 0) continue;
      const nalType = nalu[0] & 0x1f;
      if (nalType === 7) {
        addSps(nalu);
        continue;
      }
      if (nalType === 8) {
        addPps(nalu);
        continue;
      }
      if (nalType === 9) {
        // AUD — not needed in MP4 AVCC
        continue;
      }
      if (nalType === 5) {
        isKeyframe = true;
        hasSlice = true;
      } else if (nalType === 1) {
        hasSlice = true;
      }
      kept.push(nalu);
    }

    if (kept.length === 0 || (!hasSlice && kept.length === 0)) return;

    let totalLen = 0;
    for (const n of kept) totalLen += 4 + n.length;
    const avcc = new Uint8Array(totalLen);
    const view = new DataView(avcc.buffer);
    let offset = 0;
    for (const n of kept) {
      view.setUint32(offset, n.length, false);
      avcc.set(n, offset + 4);
      offset += 4 + n.length;
    }

    let dts = pes.dts ?? pes.pts ?? 0;
    let pts = pes.pts ?? dts;
    const unwrappedDts = unwrapPts33(dts, lastVideoRawDts, videoWrapOffset);
    lastVideoRawDts = dts;
    videoWrapOffset = unwrappedDts.wrapOffset;
    const ptsDelta = pts - dts;
    const finalDts = unwrappedDts.value;
    const finalPts = finalDts + (ptsDelta < -PTS_WRAP_HALF ? ptsDelta + PTS_WRAP : (ptsDelta > PTS_WRAP_HALF ? ptsDelta - PTS_WRAP : ptsDelta));

    videoSamples.push({
      data: avcc,
      dts: finalDts,
      pts: finalPts,
      isKeyframe
    });
  };

  const processAudioPes = (pesBytes) => {
    const pes = parsePesPacket(pesBytes);
    if (!pes || pes.payload.length === 0) return;

    const combined = leftoverAudio.length > 0
      ? concatUint8([leftoverAudio, pes.payload])
      : pes.payload;
    leftoverAudio = new Uint8Array(0);

    let basePts = pes.pts ?? pes.dts ?? 0;
    const unwrapped = unwrapPts33(basePts, lastAudioRawPts, audioWrapOffset);
    lastAudioRawPts = basePts;
    audioWrapOffset = unwrapped.wrapOffset;
    const pesStartPts = unwrapped.value;

    let pos = 0;
    let frameIndexInPes = 0;

    while (pos <= combined.length - 7) {
      if (combined[pos] !== 0xff || (combined[pos + 1] & 0xf0) !== 0xf0) {
        pos++;
        continue;
      }

      const protectionAbsent = combined[pos + 1] & 0x01;
      const headerLen = protectionAbsent ? 7 : 9;
      const profileMinus1 = (combined[pos + 2] >> 6) & 0x03;
      const freqIdx = (combined[pos + 2] >> 2) & 0x0f;
      const channelConfig = ((combined[pos + 2] & 0x01) << 2) | ((combined[pos + 3] >> 6) & 0x03);
      const frameLength =
        ((combined[pos + 3] & 0x03) << 11) |
        (combined[pos + 4] << 3) |
        ((combined[pos + 5] >> 5) & 0x07);

      const sampleRate = ADTS_SAMPLE_RATES[freqIdx];
      if (!sampleRate || frameLength < headerLen || frameLength > 8192) {
        pos++;
        continue;
      }

      if (pos + frameLength > combined.length) {
        leftoverAudio = new Uint8Array(combined.subarray(pos));
        break;
      }

      // If another frame follows, validate syncword to guard against false positives
      if (
        pos + frameLength + 2 <= combined.length &&
        (combined[pos + frameLength] !== 0xff || (combined[pos + frameLength + 1] & 0xf0) !== 0xf0)
      ) {
        pos++;
        continue;
      }

      const audioObjectType = profileMinus1 + 1;
      if (!audioConfig) {
        const effectiveChannels = channelConfig || 2;
        audioConfig = {
          audioObjectType,
          freqIdx,
          sampleRate,
          channelConfig: effectiveChannels,
          asc: new Uint8Array([
            ((audioObjectType << 3) | (freqIdx >> 1)) & 0xff,
            (((freqIdx & 1) << 7) | (effectiveChannels << 3)) & 0xff
          ])
        };
      }

      const rawFrame = new Uint8Array(combined.subarray(pos + headerLen, pos + frameLength));
      const framePts90k = pesStartPts + Math.round((frameIndexInPes * 1024 * VIDEO_TIMESCALE) / sampleRate);

      audioSamples.push({
        data: rawFrame,
        pts90k: framePts90k,
        dts90k: framePts90k
      });

      frameIndexInPes++;
      pos += frameLength;
    }
  };

  const flushPes = (pid) => {
    const list = pesBuffers.get(pid);
    if (!list || list.length === 0) return;
    pesBuffers.delete(pid);
    const fullPes = concatUint8(list);
    if (pid === videoPid) {
      processVideoPes(fullPes);
    } else if (pid === audioPid) {
      processAudioPes(fullPes);
    }
  };

  const parsePat = (pkt, offset, pusi) => {
    let pos = offset;
    if (pusi) {
      const pointer = pkt[pos];
      pos += 1 + pointer;
    }
    if (pos + 8 > TS_PACKET_SIZE) return;
    const tableId = pkt[pos];
    if (tableId !== 0x00) return;
    const sectionLength = ((pkt[pos + 1] & 0x0f) << 8) | pkt[pos + 2];
    const sectionEnd = Math.min(TS_PACKET_SIZE, pos + 3 + sectionLength - 4);
    for (let i = pos + 8; i + 4 <= sectionEnd; i += 4) {
      const programNum = (pkt[i] << 8) | pkt[i + 1];
      const pid = ((pkt[i + 2] & 0x1f) << 8) | pkt[i + 3];
      if (programNum !== 0) {
        pmtPid = pid;
        return;
      }
    }
  };

  const parsePmt = (pkt, offset, pusi) => {
    let pos = offset;
    if (pusi) {
      const pointer = pkt[pos];
      pos += 1 + pointer;
    }
    if (pos + 12 > TS_PACKET_SIZE) return;
    const tableId = pkt[pos];
    if (tableId !== 0x02) return;
    const sectionLength = ((pkt[pos + 1] & 0x0f) << 8) | pkt[pos + 2];
    const sectionEnd = Math.min(TS_PACKET_SIZE, pos + 3 + sectionLength - 4);
    const programInfoLen = ((pkt[pos + 10] & 0x0f) << 8) | pkt[pos + 11];
    let i = pos + 12 + programInfoLen;
    while (i + 5 <= sectionEnd) {
      const streamType = pkt[i];
      const elemPid = ((pkt[i + 1] & 0x1f) << 8) | pkt[i + 2];
      const esInfoLen = ((pkt[i + 3] & 0x0f) << 8) | pkt[i + 4];
      if (streamType === 0x1b && videoPid === -1) {
        videoPid = elemPid;
      } else if (streamType === 0x24 && videoPid === -1) {
        unsupportedVideoCodec = 'HEVC (H.265)';
      } else if (streamType === 0x0f && audioPid === -1) {
        audioPid = elemPid;
      }
      i += 5 + esInfoLen;
    }
  };

  let idx = 0;
  while (idx + TS_PACKET_SIZE <= len) {
    if (data[idx] !== TS_SYNC_BYTE) {
      // Resync to next 0x47 that also aligns at +188 if within bounds
      let found = -1;
      for (let s = idx + 1; s + TS_PACKET_SIZE <= len; s++) {
        if (data[s] === TS_SYNC_BYTE && (s + TS_PACKET_SIZE >= len || data[s + TS_PACKET_SIZE] === TS_SYNC_BYTE)) {
          found = s;
          break;
        }
      }
      if (found === -1) break;
      idx = found;
    }

    const pkt = data.subarray(idx, idx + TS_PACKET_SIZE);
    idx += TS_PACKET_SIZE;

    const pusi = (pkt[1] & 0x40) !== 0;
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
    const afc = (pkt[3] >> 4) & 0x03;

    if (!(afc & 0x01)) continue; // No payload
    let payloadOffset = 4;
    if (afc & 0x02) {
      const afLen = pkt[4];
      payloadOffset = 5 + afLen;
    }
    if (payloadOffset >= TS_PACKET_SIZE) continue;

    if (pid === 0x0000) {
      parsePat(pkt, payloadOffset, pusi);
      continue;
    }
    if (pmtPid !== -1 && pid === pmtPid) {
      parsePmt(pkt, payloadOffset, pusi);
      continue;
    }
    if (pid === videoPid || pid === audioPid) {
      if (pusi) {
        flushPes(pid);
        pesBuffers.set(pid, [pkt.subarray(payloadOffset)]);
      } else {
        const existing = pesBuffers.get(pid);
        if (existing) {
          existing.push(pkt.subarray(payloadOffset));
        }
      }
    }
  }

  if (videoPid !== -1) flushPes(videoPid);
  if (audioPid !== -1) flushPes(audioPid);

  return {
    videoSamples,
    audioSamples,
    spsList,
    ppsList,
    audioConfig,
    unsupportedVideoCodec
  };
}

/**
 * Demux raw ADTS AAC segments (optionally prefixed with HLS ID3v2 timestamp tags) into AAC frames.
 * @param {Uint8Array[]} chunks
 * @returns {{ audioSamples: Array<{ data: Uint8Array, pts90k: number, dts90k: number }>, audioConfig: object|null }}
 */
function demuxRawAdtsPart(chunks) {
  const data = concatUint8(chunks);
  const audioSamples = [];
  let audioConfig = null;
  let pos = 0;
  let totalFrames = 0;

  while (pos < data.length) {
    // Skip HLS RFC 8216 ID3v2 tags ('ID3' + 2-byte version + 1-byte flags + 4-byte synchsafe size)
    if (
      pos + 10 <= data.length &&
      data[pos] === 0x49 &&
      data[pos + 1] === 0x44 &&
      data[pos + 2] === 0x33
    ) {
      const tagSize =
        ((data[pos + 6] & 0x7f) << 21) |
        ((data[pos + 7] & 0x7f) << 14) |
        ((data[pos + 8] & 0x7f) << 7) |
        (data[pos + 9] & 0x7f);
      const hasFooter = (data[pos + 5] & 0x10) !== 0;
      const skip = 10 + tagSize + (hasFooter ? 10 : 0);
      if (skip > 10 && pos + skip <= data.length) {
        pos += skip;
        continue;
      }
    }

    if (pos > data.length - 7) break;

    if (data[pos] !== 0xff || (data[pos + 1] & 0xf0) !== 0xf0) {
      pos++;
      continue;
    }

    const protectionAbsent = data[pos + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    const profileMinus1 = (data[pos + 2] >> 6) & 0x03;
    const freqIdx = (data[pos + 2] >> 2) & 0x0f;
    const channelConfig = ((data[pos + 2] & 0x01) << 2) | ((data[pos + 3] >> 6) & 0x03);
    const frameLength =
      ((data[pos + 3] & 0x03) << 11) |
      (data[pos + 4] << 3) |
      ((data[pos + 5] >> 5) & 0x07);

    const sampleRate = ADTS_SAMPLE_RATES[freqIdx];
    if (!sampleRate || frameLength < headerLen || frameLength > 8192 || pos + frameLength > data.length) {
      pos++;
      continue;
    }

    if (
      pos + frameLength + 2 <= data.length &&
      (data[pos + frameLength] !== 0xff || (data[pos + frameLength + 1] & 0xf0) !== 0xf0) &&
      !(
        pos + frameLength + 3 <= data.length &&
        data[pos + frameLength] === 0x49 &&
        data[pos + frameLength + 1] === 0x44 &&
        data[pos + frameLength + 2] === 0x33
      )
    ) {
      pos++;
      continue;
    }

    const audioObjectType = profileMinus1 + 1;
    if (!audioConfig) {
      const effectiveChannels = channelConfig || 2;
      audioConfig = {
        audioObjectType,
        freqIdx,
        sampleRate,
        channelConfig: effectiveChannels,
        asc: new Uint8Array([
          ((audioObjectType << 3) | (freqIdx >> 1)) & 0xff,
          (((freqIdx & 1) << 7) | (effectiveChannels << 3)) & 0xff
        ])
      };
    }

    const rawFrame = new Uint8Array(data.subarray(pos + headerLen, pos + frameLength));
    const pts90k = Math.round((totalFrames * 1024 * VIDEO_TIMESCALE) / sampleRate);
    audioSamples.push({ data: rawFrame, pts90k, dts90k: pts90k });
    totalFrames++;
    pos += frameLength;
  }

  return { audioSamples, audioConfig };
}

// --- ISO-BMFF Box Writing Helpers ---

function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function makeBox(type, ...payloads) {
  let bodyLen = 0;
  for (const p of payloads) bodyLen += p.byteLength;
  const totalLen = 8 + bodyLen;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, totalLen, false);
  buf.set(asciiBytes(type), 4);
  let offset = 8;
  for (const p of payloads) {
    buf.set(p, offset);
    offset += p.byteLength;
  }
  return buf;
}

function makeFullBox(type, version, flags, ...payloads) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >> 16) & 0xff;
  header[2] = (flags >> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...payloads);
}

function buildFtyp() {
  const body = new Uint8Array(24);
  const view = new DataView(body.buffer);
  body.set(asciiBytes('isom'), 0);
  view.setUint32(4, 0x00000200, false);
  body.set(asciiBytes('isom'), 8);
  body.set(asciiBytes('iso2'), 12);
  body.set(asciiBytes('avc1'), 16);
  body.set(asciiBytes('mp41'), 20);
  return makeBox('ftyp', body);
}

function buildMvhd(timescale, duration, nextTrackId) {
  const body = new Uint8Array(96);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false); // creation_time
  view.setUint32(4, 0, false); // modification_time
  view.setUint32(8, timescale >>> 0, false);
  view.setUint32(12, Math.min(0xffffffff, Math.max(0, Math.round(duration))) >>> 0, false);
  view.setUint32(16, 0x00010000, false); // rate 1.0
  view.setUint16(20, 0x0100, false); // volume 1.0
  // matrix (unity)
  view.setUint32(32, 0x00010000, false);
  view.setUint32(48, 0x00010000, false);
  view.setUint32(64, 0x40000000, false);
  view.setUint32(92, nextTrackId >>> 0, false);
  return makeFullBox('mvhd', 0, 0, body);
}

function buildTkhd(trackId, duration, width, height, isAudio) {
  const body = new Uint8Array(80);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false); // creation_time
  view.setUint32(4, 0, false); // modification_time
  view.setUint32(8, trackId >>> 0, false);
  view.setUint32(12, 0, false); // reserved
  view.setUint32(16, Math.min(0xffffffff, Math.max(0, Math.round(duration))) >>> 0, false);
  view.setUint16(32, isAudio ? 0x0100 : 0x0000, false); // volume
  // unity matrix
  view.setUint32(36, 0x00010000, false);
  view.setUint32(52, 0x00010000, false);
  view.setUint32(68, 0x40000000, false);
  view.setUint32(72, ((width & 0xffff) << 16) >>> 0, false);
  view.setUint32(76, ((height & 0xffff) << 16) >>> 0, false);
  return makeFullBox('tkhd', 0, 0x000003, body); // track_enabled | track_in_movie
}

function buildMdhd(timescale, duration) {
  const body = new Uint8Array(20);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false);
  view.setUint32(4, 0, false);
  view.setUint32(8, timescale >>> 0, false);
  view.setUint32(12, Math.min(0xffffffff, Math.max(0, Math.round(duration))) >>> 0, false);
  view.setUint16(16, 0x55c4, false); // 'und' language
  view.setUint16(18, 0, false);
  return makeFullBox('mdhd', 0, 0, body);
}

function buildHdlr(handlerType, name) {
  const nameBytes = asciiBytes(`${name}\0`);
  const body = new Uint8Array(20 + nameBytes.length);
  body.set(asciiBytes(handlerType), 4);
  body.set(nameBytes, 20);
  return makeFullBox('hdlr', 0, 0, body);
}

function buildDinf() {
  const urlBox = makeFullBox('url ', 0, 0x000001);
  const entryCount = new Uint8Array(4);
  new DataView(entryCount.buffer).setUint32(0, 1, false);
  const dref = makeFullBox('dref', 0, 0, entryCount, urlBox);
  return makeBox('dinf', dref);
}

function buildAvcC(spsList, ppsList, spsInfo) {
  let len = 7;
  for (const sps of spsList) len += 2 + sps.length;
  for (const pps of ppsList) len += 2 + pps.length;
  const body = new Uint8Array(len);
  const view = new DataView(body.buffer);
  let pos = 0;
  body[pos++] = 1; // configurationVersion
  body[pos++] = spsInfo.profileIdc;
  body[pos++] = spsInfo.profileCompat;
  body[pos++] = spsInfo.levelIdc;
  body[pos++] = 0xff; // 4-byte NALU length size
  body[pos++] = 0xe0 | (spsList.length & 0x1f);
  for (const sps of spsList) {
    view.setUint16(pos, sps.length, false);
    pos += 2;
    body.set(sps, pos);
    pos += sps.length;
  }
  body[pos++] = ppsList.length & 0xff;
  for (const pps of ppsList) {
    view.setUint16(pos, pps.length, false);
    pos += 2;
    body.set(pps, pos);
    pos += pps.length;
  }
  return makeBox('avcC', body);
}

function buildVideoStsd(width, height, spsList, ppsList, spsInfo) {
  const avcC = buildAvcC(spsList, ppsList, spsInfo);
  const sampleEntry = new Uint8Array(78);
  const view = new DataView(sampleEntry.buffer);
  view.setUint16(6, 1, false); // data_reference_index
  view.setUint16(24, width & 0xffff, false);
  view.setUint16(26, height & 0xffff, false);
  view.setUint32(28, 0x00480000, false); // horizresolution 72 dpi
  view.setUint32(32, 0x00480000, false); // vertresolution 72 dpi
  view.setUint16(40, 1, false); // frame_count
  view.setUint16(74, 0x0018, false); // depth 24
  view.setInt16(76, -1, false); // pre_defined = -1

  const avc1 = makeBox('avc1', sampleEntry, avcC);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, 1, false);
  return makeFullBox('stsd', 0, 0, count, avc1);
}

function buildEsds(asc) {
  const decSpecificLen = 2 + asc.length;
  const decConfigPayloadLen = 13 + decSpecificLen;
  const esPayloadLen = 3 + (2 + decConfigPayloadLen) + 3;
  const body = new Uint8Array(2 + esPayloadLen);
  const view = new DataView(body.buffer);
  let pos = 0;

  // ES_Descriptor (tag 0x03)
  body[pos++] = 0x03;
  body[pos++] = esPayloadLen;
  view.setUint16(pos, 0x0002, false); pos += 2; // ES_ID
  body[pos++] = 0x00; // flags

  // DecoderConfigDescriptor (tag 0x04)
  body[pos++] = 0x04;
  body[pos++] = decConfigPayloadLen;
  body[pos++] = 0x40; // objectTypeIndication: MPEG-4 Audio
  body[pos++] = 0x15; // streamType: Audio (0x05 << 2 | 1)
  body[pos++] = 0x00; body[pos++] = 0x00; body[pos++] = 0x00; // bufferSizeDB
  view.setUint32(pos, 128000, false); pos += 4; // maxBitrate
  view.setUint32(pos, 128000, false); pos += 4; // avgBitrate

  // DecoderSpecificInfo (tag 0x05)
  body[pos++] = 0x05;
  body[pos++] = asc.length;
  body.set(asc, pos); pos += asc.length;

  // SLConfigDescriptor (tag 0x06)
  body[pos++] = 0x06;
  body[pos++] = 0x01;
  body[pos++] = 0x02;

  return makeFullBox('esds', 0, 0, body);
}

function buildAudioStsd(audioConfig) {
  const esds = buildEsds(audioConfig.asc);
  const sampleEntry = new Uint8Array(28);
  const view = new DataView(sampleEntry.buffer);
  view.setUint16(6, 1, false); // data_reference_index
  view.setUint16(16, audioConfig.channelConfig || 2, false); // channelcount
  view.setUint16(18, 16, false); // samplesize
  view.setUint32(24, ((audioConfig.sampleRate & 0xffff) << 16) >>> 0, false); // samplerate 16.16

  const mp4a = makeBox('mp4a', sampleEntry, esds);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, 1, false);
  return makeFullBox('stsd', 0, 0, count, mp4a);
}

function buildStts(durations) {
  const runs = [];
  for (const d of durations) {
    const val = Math.max(1, Math.round(d)) >>> 0;
    if (runs.length > 0 && runs[runs.length - 1].delta === val) {
      runs[runs.length - 1].count++;
    } else {
      runs.push({ count: 1, delta: val });
    }
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length, false);
  let pos = 4;
  for (const r of runs) {
    view.setUint32(pos, r.count, false);
    view.setUint32(pos + 4, r.delta, false);
    pos += 8;
  }
  return makeFullBox('stts', 0, 0, body);
}

function buildCtts(offsets) {
  const runs = [];
  for (const o of offsets) {
    const val = Math.max(0, Math.round(o)) >>> 0;
    if (runs.length > 0 && runs[runs.length - 1].offset === val) {
      runs[runs.length - 1].count++;
    } else {
      runs.push({ count: 1, offset: val });
    }
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length, false);
  let pos = 4;
  for (const r of runs) {
    view.setUint32(pos, r.count, false);
    view.setUint32(pos + 4, r.offset, false);
    pos += 8;
  }
  return makeFullBox('ctts', 0, 0, body);
}

function buildStss(keyframeIndices) {
  const body = new Uint8Array(4 + keyframeIndices.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, keyframeIndices.length, false);
  for (let i = 0; i < keyframeIndices.length; i++) {
    view.setUint32(4 + i * 4, keyframeIndices[i] >>> 0, false);
  }
  return makeFullBox('stss', 0, 0, body);
}

function buildStsc(chunks) {
  const entries = [];
  let prevCount = -1;
  for (let i = 0; i < chunks.length; i++) {
    const sampleCount = chunks[i].sampleCount;
    if (sampleCount !== prevCount) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: sampleCount, sdi: 1 });
      prevCount = sampleCount;
    }
  }
  const body = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(body.buffer);
  view.setUint32(0, entries.length, false);
  let pos = 4;
  for (const e of entries) {
    view.setUint32(pos, e.firstChunk, false);
    view.setUint32(pos + 4, e.samplesPerChunk, false);
    view.setUint32(pos + 8, e.sdi, false);
    pos += 12;
  }
  return makeFullBox('stsc', 0, 0, body);
}

function buildStsz(samples) {
  const body = new Uint8Array(8 + samples.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false); // variable sample size
  view.setUint32(4, samples.length, false);
  for (let i = 0; i < samples.length; i++) {
    view.setUint32(8 + i * 4, samples[i].data.byteLength >>> 0, false);
  }
  return makeFullBox('stsz', 0, 0, body);
}

function buildChunkOffsetBox(chunks, mdatPayloadStart, useCo64) {
  if (useCo64) {
    const body = new Uint8Array(4 + chunks.length * 8);
    const view = new DataView(body.buffer);
    view.setUint32(0, chunks.length, false);
    let pos = 4;
    for (const c of chunks) {
      const absOffset = mdatPayloadStart + c.relativeOffset;
      const hi = Math.floor(absOffset / 4294967296);
      const lo = absOffset >>> 0;
      view.setUint32(pos, hi >>> 0, false);
      view.setUint32(pos + 4, lo, false);
      pos += 8;
    }
    return makeFullBox('co64', 0, 0, body);
  }

  const body = new Uint8Array(4 + chunks.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, chunks.length, false);
  for (let i = 0; i < chunks.length; i++) {
    view.setUint32(4 + i * 4, (mdatPayloadStart + chunks[i].relativeOffset) >>> 0, false);
  }
  return makeFullBox('stco', 0, 0, body);
}

/**
 * Group samples into interleaved ~1-second chunks for smooth seeking & streaming playback.
 */
function buildInterleavedMdatLayout(videoSamples, audioSamples, audioSampleRate) {
  const BUCKET_TICKS = VIDEO_TIMESCALE; // 1 second
  const mdatPieces = [];
  const videoChunks = [];
  const audioChunks = [];

  let vIdx = 0;
  let aIdx = 0;
  let relativeOffset = 0;
  let bucketEnd = BUCKET_TICKS;

  const pushTrackChunk = (samples, startIdx, endIdx, targetChunks) => {
    if (endIdx <= startIdx) return;
    targetChunks.push({
      relativeOffset,
      sampleCount: endIdx - startIdx
    });
    for (let i = startIdx; i < endIdx; i++) {
      const bytes = samples[i].data;
      mdatPieces.push(bytes);
      relativeOffset += bytes.byteLength;
    }
  };

  while (vIdx < videoSamples.length || aIdx < audioSamples.length) {
    const vStart = vIdx;
    while (vIdx < videoSamples.length && videoSamples[vIdx].dts < bucketEnd) {
      vIdx++;
    }
    pushTrackChunk(videoSamples, vStart, vIdx, videoChunks);

    const aStart = aIdx;
    const audioBucketTicks = audioSampleRate ? Math.round((bucketEnd / VIDEO_TIMESCALE) * audioSampleRate) : bucketEnd;
    while (aIdx < audioSamples.length && audioSamples[aIdx].dtsSample < audioBucketTicks) {
      aIdx++;
    }
    pushTrackChunk(audioSamples, aStart, aIdx, audioChunks);

    if (vIdx === vStart && aIdx === aStart) {
      const nextV = vIdx < videoSamples.length ? videoSamples[vIdx].dts : Infinity;
      const nextA = (aIdx < audioSamples.length && audioSampleRate)
        ? Math.ceil((audioSamples[aIdx].dtsSample / audioSampleRate) * VIDEO_TIMESCALE)
        : Infinity;
      const nextTime = Math.min(nextV, nextA);
      bucketEnd = Number.isFinite(nextTime) ? nextTime + BUCKET_TICKS : bucketEnd + BUCKET_TICKS;
    } else {
      bucketEnd += BUCKET_TICKS;
    }
  }

  return { mdatPieces, totalMdatPayload: relativeOffset, videoChunks, audioChunks };
}

/**
 * Transmux MPEG-TS segments/parts into a faststart ISO-BMFF MP4 (`ftyp` + `moov` + `mdat`).
 *
 * @param {
 *   | { parts: Array<{ chunks: Array<Uint8Array|ArrayBuffer> }>, audioParts?: Array<{ chunks: Array<Uint8Array|ArrayBuffer> }> }
 *   | Array<Uint8Array|ArrayBuffer>
 *   | Array<{ chunks: Array<Uint8Array|ArrayBuffer> }>
 * } segmentsOrParts
 * @returns {Uint8Array}
 */
export function transmuxTsToMp4(segmentsOrParts) {
  const { videoParts, audioParts } = normalizeInput(segmentsOrParts);

  if (videoParts.length === 0) {
    throw new Error('No MPEG-TS segments provided for transmuxing.');
  }

  const allVideoSamples = [];
  const allAudioSamples = [];
  const spsList = [];
  const ppsList = [];
  let audioConfig = null;

  let timelineOffset90k = 0;

  const mergeSpsPps = (partSps, partPps) => {
    for (const s of partSps) {
      if (!spsList.some((e) => bytesEqual(e, s))) spsList.push(s);
    }
    for (const p of partPps) {
      if (!ppsList.some((e) => bytesEqual(e, p))) ppsList.push(p);
    }
  };

  for (let pIdx = 0; pIdx < videoParts.length; pIdx++) {
    const vPart = videoParts[pIdx];
    if (!vPart || vPart.chunks.length === 0) continue;

    const demuxed = demuxTsPart(vPart.chunks);
    if (demuxed.unsupportedVideoCodec && demuxed.videoSamples.length === 0) {
      throw new Error(
        `This stream uses ${demuxed.unsupportedVideoCodec} video in MPEG-TS. Install the Native FFmpeg Companion to remux it into MP4.`
      );
    }

    mergeSpsPps(demuxed.spsList, demuxed.ppsList);

    let partAudioSamples = demuxed.audioSamples;
    let partAudioConfig = demuxed.audioConfig;

    // If separate audio TS or raw ADTS AAC parts were provided, demux the matching part
    if (audioParts[pIdx] && audioParts[pIdx].chunks.length > 0) {
      let demuxedAudio = demuxTsPart(audioParts[pIdx].chunks);
      if (demuxedAudio.audioSamples.length === 0) {
        demuxedAudio = demuxRawAdtsPart(audioParts[pIdx].chunks);
      }
      if (demuxedAudio.audioSamples.length > 0) {
        partAudioSamples = demuxedAudio.audioSamples;
        partAudioConfig = demuxedAudio.audioConfig;
      }
    }

    if (!audioConfig && partAudioConfig) {
      audioConfig = partAudioConfig;
    }

    const vSamples = demuxed.videoSamples;
    const aSamples = partAudioSamples;

    if (vSamples.length === 0 && aSamples.length === 0) continue;

    // Rebase this discontinuity part so timestamps start cleanly at timelineOffset90k
    let partBaseDts = Infinity;
    if (vSamples.length > 0) {
      for (const s of vSamples) {
        if (s.dts < partBaseDts) partBaseDts = s.dts;
      }
    }
    if (aSamples.length > 0) {
      for (const s of aSamples) {
        if (s.dts90k < partBaseDts) partBaseDts = s.dts90k;
      }
    }
    if (!Number.isFinite(partBaseDts)) partBaseDts = 0;

    let maxPartEnd90k = timelineOffset90k;

    // Estimate average video frame duration inside this part
    let avgVideoDelta = 3000; // 30 fps fallback (90000 / 30)
    if (vSamples.length >= 2) {
      const span = vSamples[vSamples.length - 1].dts - vSamples[0].dts;
      if (span > 0) {
        avgVideoDelta = Math.max(1, Math.round(span / (vSamples.length - 1)));
      }
    }

    for (const s of vSamples) {
      let dts = (s.dts - partBaseDts) + timelineOffset90k;
      const cts = s.pts - s.dts;
      if (allVideoSamples.length > 0) {
        const prevDts = allVideoSamples[allVideoSamples.length - 1].dts;
        if (dts <= prevDts) {
          dts = prevDts + avgVideoDelta;
        }
      }
      const pts = dts + cts;
      allVideoSamples.push({
        data: s.data,
        dts,
        pts,
        cts,
        isKeyframe: s.isKeyframe
      });
      if (dts + avgVideoDelta > maxPartEnd90k) {
        maxPartEnd90k = dts + avgVideoDelta;
      }
    }

    const sampleRate = (partAudioConfig || audioConfig)?.sampleRate || 48000;
    const aacFrameTicks90k = Math.round((1024 * VIDEO_TIMESCALE) / sampleRate);

    for (const s of aSamples) {
      let pts90k = (s.pts90k - partBaseDts) + timelineOffset90k;
      if (allAudioSamples.length > 0) {
        const prevPts = allAudioSamples[allAudioSamples.length - 1].pts90k;
        if (pts90k <= prevPts) {
          pts90k = prevPts + aacFrameTicks90k;
        }
      }
      allAudioSamples.push({
        data: s.data,
        pts90k
      });
      if (pts90k + aacFrameTicks90k > maxPartEnd90k) {
        maxPartEnd90k = pts90k + aacFrameTicks90k;
      }
    }

    timelineOffset90k = maxPartEnd90k;
  }

  // Handle any extra audioParts beyond videoParts.length
  for (let pIdx = videoParts.length; pIdx < audioParts.length; pIdx++) {
    const aPart = audioParts[pIdx];
    if (!aPart || aPart.chunks.length === 0) continue;
    let demuxedAudio = demuxTsPart(aPart.chunks);
    if (demuxedAudio.audioSamples.length === 0) {
      demuxedAudio = demuxRawAdtsPart(aPart.chunks);
    }
    if (!audioConfig && demuxedAudio.audioConfig) audioConfig = demuxedAudio.audioConfig;
    const sampleRate = (demuxedAudio.audioConfig || audioConfig)?.sampleRate || 48000;
    const aacFrameTicks90k = Math.round((1024 * VIDEO_TIMESCALE) / sampleRate);
    for (const s of demuxedAudio.audioSamples) {
      const prevPts = allAudioSamples.length > 0 ? allAudioSamples[allAudioSamples.length - 1].pts90k : -aacFrameTicks90k;
      allAudioSamples.push({ data: s.data, pts90k: prevPts + aacFrameTicks90k });
    }
  }

  if (allVideoSamples.length === 0) {
    throw new Error('Could not find H.264 video frames in MPEG-TS stream. Install the Native FFmpeg Companion for full codec support.');
  }

  if (spsList.length === 0 || ppsList.length === 0) {
    throw new Error('MPEG-TS stream is missing H.264 SPS/PPS headers required for MP4 output.');
  }

  const spsInfo = parseH264Sps(spsList[0]);

  // Normalize video durations & composition offsets
  const videoDurations = new Array(allVideoSamples.length);
  let lastGoodDelta = 3000;
  for (let i = 0; i < allVideoSamples.length - 1; i++) {
    const delta = allVideoSamples[i + 1].dts - allVideoSamples[i].dts;
    if (delta > 0 && delta < VIDEO_TIMESCALE * 5) {
      videoDurations[i] = delta;
      lastGoodDelta = delta;
    } else {
      videoDurations[i] = lastGoodDelta;
    }
  }
  videoDurations[allVideoSamples.length - 1] = lastGoodDelta;

  let videoDuration90k = 0;
  for (const d of videoDurations) videoDuration90k += d;

  // Ensure all CTS >= 0 for universal version-0 ctts compatibility
  let minCts = 0;
  let hasNonZeroCts = false;
  for (const s of allVideoSamples) {
    if (s.cts !== 0) hasNonZeroCts = true;
    if (s.cts < minCts) minCts = s.cts;
  }
  const videoCtsOffsets = hasNonZeroCts ? allVideoSamples.map((s) => s.cts - minCts) : null;

  // Keyframe indices (1-based for MP4 stss)
  const keyframeIndices = [];
  for (let i = 0; i < allVideoSamples.length; i++) {
    if (allVideoSamples[i].isKeyframe) {
      keyframeIndices.push(i + 1);
    }
  }
  if (keyframeIndices.length === 0) {
    keyframeIndices.push(1);
  }

  // Normalize audio timeline in audio sample-rate units
  const hasAudio = allAudioSamples.length > 0 && Boolean(audioConfig);
  const audioSampleRate = hasAudio ? audioConfig.sampleRate : 0;
  const audioDurations = [];
  let audioDurationSamples = 0;
  if (hasAudio) {
    for (let i = 0; i < allAudioSamples.length; i++) {
      allAudioSamples[i].dtsSample = i * 1024;
      audioDurations.push(1024);
      audioDurationSamples += 1024;
    }
  }

  const audioDuration90k = hasAudio
    ? Math.round((audioDurationSamples * VIDEO_TIMESCALE) / audioSampleRate)
    : 0;
  const movieDuration90k = Math.max(videoDuration90k, audioDuration90k);

  // Build interleaved mdat layout
  const { mdatPieces, totalMdatPayload, videoChunks, audioChunks } = buildInterleavedMdatLayout(
    allVideoSamples,
    hasAudio ? allAudioSamples : [],
    audioSampleRate
  );

  const ftyp = buildFtyp();
  const useExtendedMdat = (8 + totalMdatPayload) > 0xffffffff;
  const mdatHeaderSize = useExtendedMdat ? 16 : 8;
  const useCo64 = (totalMdatPayload + 16 * 1024 * 1024) > 0xffffffff;

  const buildMoov = (mdatPayloadStart) => {
    const mvhd = buildMvhd(VIDEO_TIMESCALE, movieDuration90k, hasAudio ? 3 : 2);

    // Video track
    const vStblChildren = [
      buildVideoStsd(spsInfo.width, spsInfo.height, spsList, ppsList, spsInfo),
      buildStts(videoDurations)
    ];
    if (videoCtsOffsets) {
      vStblChildren.push(buildCtts(videoCtsOffsets));
    }
    vStblChildren.push(
      buildStss(keyframeIndices),
      buildStsc(videoChunks),
      buildStsz(allVideoSamples),
      buildChunkOffsetBox(videoChunks, mdatPayloadStart, useCo64)
    );

    const vVmhd = makeFullBox('vmhd', 0, 0x000001, new Uint8Array(8));
    const vMinf = makeBox('minf', vVmhd, buildDinf(), makeBox('stbl', ...vStblChildren));
    const vMdia = makeBox(
      'mdia',
      buildMdhd(VIDEO_TIMESCALE, videoDuration90k),
      buildHdlr('vide', 'VideoHandler'),
      vMinf
    );
    const videoTrak = makeBox(
      'trak',
      buildTkhd(1, videoDuration90k, spsInfo.width, spsInfo.height, false),
      vMdia
    );

    const moovChildren = [mvhd, videoTrak];

    if (hasAudio) {
      const aStbl = makeBox(
        'stbl',
        buildAudioStsd(audioConfig),
        buildStts(audioDurations),
        buildStsc(audioChunks),
        buildStsz(allAudioSamples),
        buildChunkOffsetBox(audioChunks, mdatPayloadStart, useCo64)
      );
      const aSmhd = makeFullBox('smhd', 0, 0, new Uint8Array(4));
      const aMinf = makeBox('minf', aSmhd, buildDinf(), aStbl);
      const aMdia = makeBox(
        'mdia',
        buildMdhd(audioSampleRate, audioDurationSamples),
        buildHdlr('soun', 'SoundHandler'),
        aMinf
      );
      const audioTrak = makeBox(
        'trak',
        buildTkhd(2, audioDuration90k, 0, 0, true),
        aMdia
      );
      moovChildren.push(audioTrak);
    }

    return makeBox('moov', ...moovChildren);
  };

  // Pass 1: Measure exact moov size for faststart placement (ftyp -> moov -> mdat)
  const moovPass1 = buildMoov(0);
  const mdatPayloadStart = ftyp.byteLength + moovPass1.byteLength + mdatHeaderSize;

  // Pass 2: Build final moov with exact chunk offsets pointing into mdat
  const moov = buildMoov(mdatPayloadStart);

  // Build mdat header
  const mdatHeader = new Uint8Array(mdatHeaderSize);
  const mdatView = new DataView(mdatHeader.buffer);
  if (useExtendedMdat) {
    const totalMdatSize = 16 + totalMdatPayload;
    mdatView.setUint32(0, 1, false);
    mdatHeader.set(asciiBytes('mdat'), 4);
    mdatView.setUint32(8, Math.floor(totalMdatSize / 4294967296) >>> 0, false);
    mdatView.setUint32(12, totalMdatSize >>> 0, false);
  } else {
    mdatView.setUint32(0, (8 + totalMdatPayload) >>> 0, false);
    mdatHeader.set(asciiBytes('mdat'), 4);
  }

  return concatUint8([ftyp, moov, mdatHeader, ...mdatPieces]);
}

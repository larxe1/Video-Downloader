/**
 * Pure-JS lossless fragmented MP4 (fMP4) -> Faststart flat ISO-BMFF MP4 defragmenter.
 *
 * Parses ISO-BMFF init (`moov` / `trak` / `mvex` / `trex`) and media fragments
 * (`moof` / `traf` / `tfhd` / `tfdt` / `trun` + `mdat`), rebases timestamps
 * monotonically across discontinuity boundaries, preserves codec sample descriptions
 * (`stsd`) verbatim (H.264, HEVC, AV1, VP9, AAC, Opus, etc.), and emits a clean
 * flat faststart MP4 (`ftyp` -> `moov` -> `mdat`) with zero `moof` boxes, exact
 * durations, `stts`, optional `ctts` (v0/v1), `stss` keyframe index, `stsc`, `stsz`,
 * `stco`/`co64`, and ~1-second interleaved `mdat`.
 */

const MOVIE_TIMESCALE = 1000;
const UINT32_MAX = 0xffffffff;
const TWO_POW_32 = 4294967296;

const UNITY_MATRIX = new Uint8Array([
  0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00
]);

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

function normalizePartList(partsOrChunks) {
  if (!partsOrChunks) return [];
  if (
    partsOrChunks instanceof Uint8Array ||
    partsOrChunks instanceof ArrayBuffer ||
    ArrayBuffer.isView(partsOrChunks)
  ) {
    const u8 = toUint8(partsOrChunks);
    return u8.byteLength > 0 ? [{ chunks: [u8] }] : [];
  }
  if (!Array.isArray(partsOrChunks) || partsOrChunks.length === 0) {
    return [];
  }
  const first = partsOrChunks[0];
  if (first && typeof first === 'object' && Array.isArray(first.chunks)) {
    return partsOrChunks
      .map((p) => ({
        chunks: (p.chunks || []).map(toUint8).filter((c) => c.byteLength > 0)
      }))
      .filter((p) => p.chunks.length > 0);
  }
  const chunks = partsOrChunks.map(toUint8).filter((c) => c.byteLength > 0);
  return chunks.length > 0 ? [{ chunks }] : [];
}

function normalizeInput(input) {
  if (!input) {
    return { videoParts: [], audioParts: [] };
  }
  if (
    !Array.isArray(input) &&
    typeof input === 'object' &&
    !(input instanceof Uint8Array) &&
    !(input instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(input) &&
    ('parts' in input || 'videoParts' in input || 'audioParts' in input)
  ) {
    const rawVideo = 'parts' in input ? input.parts : input.videoParts;
    return {
      videoParts: normalizePartList(rawVideo),
      audioParts: normalizePartList(input.audioParts)
    };
  }
  return {
    videoParts: normalizePartList(input),
    audioParts: []
  };
}

// --- ISO-BMFF Box Reader ---

function readFourCC(buf, offset) {
  return String.fromCharCode(
    buf[offset],
    buf[offset + 1],
    buf[offset + 2],
    buf[offset + 3]
  );
}

function readUint64(view, offset) {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * TWO_POW_32 + lo;
}

/**
 * Parse contiguous ISO-BMFF boxes within [start, end).
 * Supports 32-bit size, 64-bit largesize (size === 1), and to-EOF (size === 0).
 */
function readBoxes(buf, start = 0, end = buf.byteLength) {
  const boxes = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    const size32 = view.getUint32(pos, false);
    const type = readFourCC(buf, pos + 4);
    let headerSize = 8;
    let size = size32;

    if (size32 === 1) {
      if (pos + 16 > end) break;
      size = readUint64(view, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }

    if (!Number.isFinite(size) || size < headerSize || pos + size > end) {
      break;
    }

    boxes.push({
      type,
      offset: pos,
      size,
      headerSize,
      dataStart: pos + headerSize,
      dataEnd: pos + size
    });
    pos += size;
  }

  return boxes;
}

function findChildBox(buf, parentBox, targetType) {
  const children = readBoxes(buf, parentBox.dataStart, parentBox.dataEnd);
  for (let i = 0; i < children.length; i++) {
    if (children[i].type === targetType) return children[i];
  }
  return null;
}

/**
 * Check whether a buffer is already a non-fragmented (progressive) MP4:
 * contains `moov` with at least one non-zero `stsz` sample count and NO `moof` boxes.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {boolean}
 */
export function isNonFragmentedMp4(input) {
  if (!input) return false;
  let buf;
  try {
    buf = toUint8(input);
  } catch {
    return false;
  }
  if (buf.byteLength < 16) return false;

  const topBoxes = readBoxes(buf, 0, buf.byteLength);
  let moovBox = null;
  for (const box of topBoxes) {
    if (box.type === 'moof') return false;
    if (box.type === 'moov' && !moovBox) moovBox = box;
  }
  if (!moovBox) return false;

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const traks = readBoxes(buf, moovBox.dataStart, moovBox.dataEnd).filter((b) => b.type === 'trak');
  for (const trak of traks) {
    const mdia = findChildBox(buf, trak, 'mdia');
    if (!mdia) continue;
    const minf = findChildBox(buf, mdia, 'minf');
    if (!minf) continue;
    const stbl = findChildBox(buf, minf, 'stbl');
    if (!stbl) continue;
    const stsz = findChildBox(buf, stbl, 'stsz');
    if (!stsz || stsz.dataStart + 12 > stsz.dataEnd) continue;
    const sampleCount = view.getUint32(stsz.dataStart + 8, false);
    if (sampleCount > 0) return true;
  }
  return false;
}

// --- MOOV / Init Segment Parser ---

function parseStsdMetadata(buf, stsdBox, handlerType) {
  const meta = {
    codecFourCC: '',
    width: 0,
    height: 0,
    sampleRate: 0,
    naluLengthSize: 4
  };

  if (stsdBox.dataStart + 8 > stsdBox.dataEnd) return meta;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const entryCount = view.getUint32(stsdBox.dataStart + 4, false);
  if (entryCount < 1) return meta;

  const entries = readBoxes(buf, stsdBox.dataStart + 8, stsdBox.dataEnd);
  if (entries.length === 0) return meta;

  const entry = entries[0];
  meta.codecFourCC = entry.type;

  if (handlerType === 'vide' && entry.dataStart + 78 <= entry.dataEnd) {
    meta.width = view.getUint16(entry.dataStart + 24, false);
    meta.height = view.getUint16(entry.dataStart + 26, false);

    if (entry.type === 'avc1' || entry.type === 'avc3') {
      const subBoxes = readBoxes(buf, entry.dataStart + 78, entry.dataEnd);
      for (const sub of subBoxes) {
        if (sub.type === 'avcC' && sub.dataStart + 5 <= sub.dataEnd) {
          meta.naluLengthSize = (buf[sub.dataStart + 4] & 0x03) + 1;
          break;
        }
      }
    } else if (entry.type === 'hvc1' || entry.type === 'hev1') {
      const subBoxes = readBoxes(buf, entry.dataStart + 78, entry.dataEnd);
      for (const sub of subBoxes) {
        if (sub.type === 'hvcC' && sub.dataStart + 22 <= sub.dataEnd) {
          meta.naluLengthSize = (buf[sub.dataStart + 21] & 0x03) + 1;
          break;
        }
      }
    }
  } else if (handlerType === 'soun' && entry.dataStart + 28 <= entry.dataEnd) {
    meta.sampleRate = view.getUint32(entry.dataStart + 24, false) >>> 16;
  }

  return meta;
}

function parseMoov(buf, moovBox) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const trexByTrackId = new Map();
  const tracksById = new Map();

  const children = readBoxes(buf, moovBox.dataStart, moovBox.dataEnd);

  // 1. Parse mvex -> trex defaults
  for (const child of children) {
    if (child.type !== 'mvex') continue;
    const mvexChildren = readBoxes(buf, child.dataStart, child.dataEnd);
    for (const box of mvexChildren) {
      if (box.type !== 'trex' || box.dataStart + 24 > box.dataEnd) continue;
      const trackId = view.getUint32(box.dataStart + 4, false);
      trexByTrackId.set(trackId, {
        defaultSampleDescriptionIndex: view.getUint32(box.dataStart + 8, false),
        defaultSampleDuration: view.getUint32(box.dataStart + 12, false),
        defaultSampleSize: view.getUint32(box.dataStart + 16, false),
        defaultSampleFlags: view.getUint32(box.dataStart + 20, false)
      });
    }
  }

  // 2. Parse each trak
  for (const child of children) {
    if (child.type !== 'trak') continue;
    const tkhd = findChildBox(buf, child, 'tkhd');
    const mdia = findChildBox(buf, child, 'mdia');
    if (!tkhd || !mdia) continue;

    // Parse tkhd (v0 & v1)
    if (tkhd.dataStart + 4 > tkhd.dataEnd) continue;
    const tkhdVersion = buf[tkhd.dataStart];
    let trackId = 0;
    let widthFixed = 0;
    let heightFixed = 0;
    let matrix = UNITY_MATRIX;

    if (tkhdVersion === 1) {
      if (tkhd.dataStart + 96 > tkhd.dataEnd) continue;
      trackId = view.getUint32(tkhd.dataStart + 20, false);
      matrix = buf.slice(tkhd.dataStart + 52, tkhd.dataStart + 88);
      widthFixed = view.getUint32(tkhd.dataStart + 88, false);
      heightFixed = view.getUint32(tkhd.dataStart + 92, false);
    } else {
      if (tkhd.dataStart + 84 > tkhd.dataEnd) continue;
      trackId = view.getUint32(tkhd.dataStart + 12, false);
      matrix = buf.slice(tkhd.dataStart + 40, tkhd.dataStart + 76);
      widthFixed = view.getUint32(tkhd.dataStart + 76, false);
      heightFixed = view.getUint32(tkhd.dataStart + 80, false);
    }

    // Parse mdia -> mdhd, hdlr, minf -> stbl -> stsd
    const mdhd = findChildBox(buf, mdia, 'mdhd');
    const hdlr = findChildBox(buf, mdia, 'hdlr');
    const minf = findChildBox(buf, mdia, 'minf');
    if (!mdhd || !hdlr || !minf) continue;

    if (mdhd.dataStart + 4 > mdhd.dataEnd) continue;
    const mdhdVersion = buf[mdhd.dataStart];
    let timescale = 0;
    let language = 0x55c4; // 'und'
    if (mdhdVersion === 1) {
      if (mdhd.dataStart + 34 > mdhd.dataEnd) continue;
      timescale = view.getUint32(mdhd.dataStart + 20, false);
      language = view.getUint16(mdhd.dataStart + 32, false);
    } else {
      if (mdhd.dataStart + 22 > mdhd.dataEnd) continue;
      timescale = view.getUint32(mdhd.dataStart + 12, false);
      language = view.getUint16(mdhd.dataStart + 20, false);
    }

    if (hdlr.dataStart + 12 > hdlr.dataEnd) continue;
    const handlerType = readFourCC(buf, hdlr.dataStart + 8);
    if (handlerType !== 'vide' && handlerType !== 'soun') continue;

    const stbl = findChildBox(buf, minf, 'stbl');
    if (!stbl) continue;
    const stsd = findChildBox(buf, stbl, 'stsd');
    if (!stsd) continue;

    const stsdBytes = buf.slice(stsd.offset, stsd.dataEnd);
    const stsdMeta = parseStsdMetadata(buf, stsd, handlerType);

    if (widthFixed === 0 && stsdMeta.width > 0) {
      widthFixed = ((stsdMeta.width & 0xffff) << 16) >>> 0;
    }
    if (heightFixed === 0 && stsdMeta.height > 0) {
      heightFixed = ((stsdMeta.height & 0xffff) << 16) >>> 0;
    }
    if (timescale === 0) {
      timescale = handlerType === 'soun' ? (stsdMeta.sampleRate || 48000) : 90000;
    }

    tracksById.set(trackId, {
      trackId,
      handlerType,
      timescale,
      language,
      widthFixed,
      heightFixed,
      width: widthFixed >>> 16,
      height: heightFixed >>> 16,
      matrix,
      stsdBytes,
      codecFourCC: stsdMeta.codecFourCC,
      naluLengthSize: stsdMeta.naluLengthSize
    });
  }

  return { trexByTrackId, tracksById };
}

// --- MOOF / Media Fragment Parser ---

function parseTfhd(buf, tfhdBox) {
  if (tfhdBox.dataStart + 8 > tfhdBox.dataEnd) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const flags =
    (buf[tfhdBox.dataStart + 1] << 16) |
    (buf[tfhdBox.dataStart + 2] << 8) |
    buf[tfhdBox.dataStart + 3];
  let pos = tfhdBox.dataStart + 4;

  const trackId = view.getUint32(pos, false);
  pos += 4;

  let hasBaseDataOffset = false;
  let baseDataOffset = 0;
  let sampleDescriptionIndex = null;
  let defaultSampleDuration = null;
  let defaultSampleSize = null;
  let defaultSampleFlags = null;

  if (flags & 0x000001) {
    if (pos + 8 > tfhdBox.dataEnd) return null;
    hasBaseDataOffset = true;
    baseDataOffset = readUint64(view, pos);
    pos += 8;
  }
  if (flags & 0x000002) {
    if (pos + 4 > tfhdBox.dataEnd) return null;
    sampleDescriptionIndex = view.getUint32(pos, false);
    pos += 4;
  }
  if (flags & 0x000008) {
    if (pos + 4 > tfhdBox.dataEnd) return null;
    defaultSampleDuration = view.getUint32(pos, false);
    pos += 4;
  }
  if (flags & 0x000010) {
    if (pos + 4 > tfhdBox.dataEnd) return null;
    defaultSampleSize = view.getUint32(pos, false);
    pos += 4;
  }
  if (flags & 0x000020) {
    if (pos + 4 > tfhdBox.dataEnd) return null;
    defaultSampleFlags = view.getUint32(pos, false);
    pos += 4;
  }

  const durationIsEmpty = (flags & 0x010000) !== 0;
  const defaultBaseIsMoof = (flags & 0x020000) !== 0;

  return {
    trackId,
    hasBaseDataOffset,
    baseDataOffset,
    sampleDescriptionIndex,
    defaultSampleDuration,
    defaultSampleSize,
    defaultSampleFlags,
    durationIsEmpty,
    defaultBaseIsMoof
  };
}

function parseTfdt(buf, tfdtBox) {
  if (tfdtBox.dataStart + 8 > tfdtBox.dataEnd) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[tfdtBox.dataStart];
  if (version === 1) {
    if (tfdtBox.dataStart + 12 > tfdtBox.dataEnd) return null;
    return readUint64(view, tfdtBox.dataStart + 4);
  }
  return view.getUint32(tfdtBox.dataStart + 4, false);
}

function parseTrun(buf, trunBox, tfhd, trex) {
  if (trunBox.dataStart + 8 > trunBox.dataEnd) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[trunBox.dataStart];
  const flags =
    (buf[trunBox.dataStart + 1] << 16) |
    (buf[trunBox.dataStart + 2] << 8) |
    buf[trunBox.dataStart + 3];
  let pos = trunBox.dataStart + 4;

  const sampleCount = view.getUint32(pos, false);
  pos += 4;

  const hasDataOffset = (flags & 0x000001) !== 0;
  const hasFirstSampleFlags = (flags & 0x000004) !== 0;
  const hasDuration = (flags & 0x000100) !== 0;
  const hasSize = (flags & 0x000200) !== 0;
  const hasFlags = (flags & 0x000400) !== 0;
  const hasCts = (flags & 0x000800) !== 0;

  let dataOffset = 0;
  if (hasDataOffset) {
    if (pos + 4 > trunBox.dataEnd) return null;
    dataOffset = view.getInt32(pos, false);
    pos += 4;
  }

  let firstSampleFlags = 0;
  if (hasFirstSampleFlags) {
    if (pos + 4 > trunBox.dataEnd) return null;
    firstSampleFlags = view.getUint32(pos, false);
    pos += 4;
  }

  const fallbackDuration =
    tfhd.defaultSampleDuration !== null
      ? tfhd.defaultSampleDuration
      : (trex ? trex.defaultSampleDuration : 0);
  const fallbackSize =
    tfhd.defaultSampleSize !== null
      ? tfhd.defaultSampleSize
      : (trex ? trex.defaultSampleSize : 0);
  const fallbackFlags =
    tfhd.defaultSampleFlags !== null
      ? tfhd.defaultSampleFlags
      : (trex ? trex.defaultSampleFlags : 0);
  const sdi =
    tfhd.sampleDescriptionIndex !== null
      ? tfhd.sampleDescriptionIndex
      : (trex && trex.defaultSampleDescriptionIndex ? trex.defaultSampleDescriptionIndex : 1);

  const perSampleBytes =
    (hasDuration ? 4 : 0) +
    (hasSize ? 4 : 0) +
    (hasFlags ? 4 : 0) +
    (hasCts ? 4 : 0);

  if (pos + sampleCount * perSampleBytes > trunBox.dataEnd) {
    return null;
  }

  const samples = new Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    let duration = fallbackDuration;
    if (hasDuration) {
      duration = view.getUint32(pos, false);
      pos += 4;
    }

    let size = fallbackSize;
    if (hasSize) {
      size = view.getUint32(pos, false);
      pos += 4;
    }

    let sampleFlags = fallbackFlags;
    if (hasFlags) {
      sampleFlags = view.getUint32(pos, false);
      pos += 4;
    } else if (i === 0 && hasFirstSampleFlags) {
      sampleFlags = firstSampleFlags;
    }

    let cts = 0;
    if (hasCts) {
      cts = version === 0 ? view.getUint32(pos, false) : view.getInt32(pos, false);
      pos += 4;
    }

    samples[i] = { duration, size, flags: sampleFlags, cts, sdi };
  }

  return {
    hasDataOffset,
    dataOffset,
    samples
  };
}

/**
 * Find the byte offset of the chunk containing `offset`, for resolving
 * per-segment relative `base_data_offset` when standalone segments were concatenated.
 */
function findChunkOrigin(chunkStarts, offset) {
  let lo = 0;
  let hi = chunkStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (chunkStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi >= 0 ? chunkStarts[hi] : 0;
}

/**
 * Inspect length-prefixed H.264 (or HEVC) NALUs for IDR keyframe slices.
 */
function hasIdrNalu(sampleBytes, codecFourCC, naluLengthSize = 4) {
  const lenSize = naluLengthSize >= 1 && naluLengthSize <= 4 ? naluLengthSize : 4;
  let pos = 0;
  const end = sampleBytes.byteLength;

  while (pos + lenSize < end) {
    let naluLen = 0;
    for (let i = 0; i < lenSize; i++) {
      naluLen = naluLen * 256 + sampleBytes[pos + i];
    }
    pos += lenSize;
    if (naluLen <= 0 || pos + naluLen > end) break;

    const header = sampleBytes[pos];
    if (codecFourCC === 'avc1' || codecFourCC === 'avc3') {
      const naluType = header & 0x1f;
      if (naluType === 5) return true;
    } else if (codecFourCC === 'hvc1' || codecFourCC === 'hev1') {
      const naluType = (header >>> 1) & 0x3f;
      if (naluType >= 16 && naluType <= 21) return true;
    }
    pos += naluLen;
  }
  return false;
}

/**
 * Parse a single fMP4 part (concatenated chunks) into extracted video & audio fragments.
 * Accepts optional `inheritedMoov` from a previous part in case a discontinuity part
 * omits a repeated `moov` init box.
 */
function parseFmp4Part(chunks, inheritedMoov = null) {
  const chunkStarts = [];
  let running = 0;
  for (let i = 0; i < chunks.length; i++) {
    chunkStarts.push(running);
    running += chunks[i].byteLength;
  }

  const buf = concatUint8(chunks);
  const topBoxes = readBoxes(buf, 0, buf.byteLength);

  let currentMoov = inheritedMoov;
  let sawMoov = Boolean(inheritedMoov);
  let sawMoof = false;

  let videoTrackMeta = null;
  let audioTrackMeta = null;
  const videoFragments = [];
  const audioFragments = [];

  const selectTrackMeta = (moovInfo) => {
    for (const track of moovInfo.tracksById.values()) {
      if (track.handlerType === 'vide' && !videoTrackMeta) {
        videoTrackMeta = track;
      } else if (track.handlerType === 'soun' && !audioTrackMeta) {
        audioTrackMeta = track;
      }
    }
  };

  if (currentMoov) {
    selectTrackMeta(currentMoov);
  }

  for (let boxIdx = 0; boxIdx < topBoxes.length; boxIdx++) {
    const box = topBoxes[boxIdx];

    if (box.type === 'moov') {
      const parsedMoov = parseMoov(buf, box);
      if (parsedMoov.tracksById.size > 0) {
        currentMoov = parsedMoov;
        sawMoov = true;
        selectTrackMeta(parsedMoov);
      }
      continue;
    }

    if (box.type !== 'moof') {
      // Skip ftyp, styp, sidx, mdat, free, skip, meta, etc. cleanly
      continue;
    }

    if (!currentMoov) {
      continue;
    }

    sawMoof = true;

    // Locate the mdat immediately associated with this moof (before next moof/moov)
    let associatedMdat = null;
    for (let j = boxIdx + 1; j < topBoxes.length; j++) {
      const next = topBoxes[j];
      if (next.type === 'mdat') {
        associatedMdat = next;
        break;
      }
      if (next.type === 'moof' || next.type === 'moov') {
        break;
      }
    }

    const moofChildren = readBoxes(buf, box.dataStart, box.dataEnd);
    const trafBoxes = moofChildren.filter((c) => c.type === 'traf');
    let prevTrafEndOffset = associatedMdat ? associatedMdat.dataStart : box.dataEnd;
    const chunkOrigin = findChunkOrigin(chunkStarts, box.offset);

    for (let trafIdx = 0; trafIdx < trafBoxes.length; trafIdx++) {
      const traf = trafBoxes[trafIdx];
      const trafChildren = readBoxes(buf, traf.dataStart, traf.dataEnd);

      const tfhdBox = trafChildren.find((c) => c.type === 'tfhd');
      if (!tfhdBox) continue;
      const tfhd = parseTfhd(buf, tfhdBox);
      if (!tfhd) continue;

      const trackMeta = currentMoov.tracksById.get(tfhd.trackId);
      if (!trackMeta) continue;
      const trex = currentMoov.trexByTrackId.get(tfhd.trackId) || null;

      const tfdtBox = trafChildren.find((c) => c.type === 'tfdt');
      const tfdt = tfdtBox ? parseTfdt(buf, tfdtBox) : null;

      const trunBoxes = trafChildren.filter((c) => c.type === 'trun');
      if (trunBoxes.length === 0) continue;

      const parsedTruns = [];
      for (const trunBox of trunBoxes) {
        const parsed = parseTrun(buf, trunBox, tfhd, trex);
        if (parsed && parsed.samples.length > 0) {
          parsedTruns.push(parsed);
        }
      }
      if (parsedTruns.length === 0) continue;

      // Resolve base data offset per ISO/IEC 14496-12
      let baseOffset;
      if (tfhd.hasBaseDataOffset) {
        baseOffset = tfhd.baseDataOffset;
        if (associatedMdat) {
          const firstTrunOffset = parsedTruns[0].hasDataOffset ? parsedTruns[0].dataOffset : 0;
          const directPos = baseOffset + firstTrunOffset;
          const inAssociated =
            directPos >= associatedMdat.dataStart && directPos <= associatedMdat.dataEnd;
          if (!inAssociated && chunkOrigin > 0) {
            const shiftedPos = chunkOrigin + baseOffset + firstTrunOffset;
            if (shiftedPos >= associatedMdat.dataStart && shiftedPos <= associatedMdat.dataEnd) {
              baseOffset = chunkOrigin + baseOffset;
            }
          }
        }
      } else if (tfhd.defaultBaseIsMoof || trafIdx === 0) {
        baseOffset = box.offset;
      } else {
        baseOffset = prevTrafEndOffset;
      }

      const fragSamples = [];
      let cursor = baseOffset;

      for (let tIdx = 0; tIdx < parsedTruns.length; tIdx++) {
        const trun = parsedTruns[tIdx];
        if (trun.hasDataOffset) {
          cursor = baseOffset + trun.dataOffset;
        } else if (tIdx === 0) {
          if (!tfhd.hasBaseDataOffset && trafIdx === 0 && associatedMdat && cursor < associatedMdat.dataStart) {
            cursor = associatedMdat.dataStart;
          }
        }

        for (let sIdx = 0; sIdx < trun.samples.length; sIdx++) {
          const s = trun.samples[sIdx];
          const sampleStart = cursor;
          const sampleEnd = sampleStart + s.size;

          if (sampleStart < 0 || s.size < 0 || sampleEnd > buf.byteLength) {
            throw new Error(
              `Fragmented MP4 sample out of bounds (offset=${sampleStart}, size=${s.size}, buffer=${buf.byteLength}).`
            );
          }

          fragSamples.push({
            data: buf.subarray(sampleStart, sampleEnd),
            duration: s.duration,
            cts: s.cts,
            flags: s.flags,
            sdi: s.sdi
          });

          cursor = sampleEnd;
        }
      }

      prevTrafEndOffset = cursor;

      if (fragSamples.length > 0) {
        const fragment = { tfdt, samples: fragSamples, timescale: trackMeta.timescale };
        if (trackMeta.handlerType === 'vide') {
          if (!videoTrackMeta) videoTrackMeta = trackMeta;
          videoFragments.push(fragment);
        } else if (trackMeta.handlerType === 'soun') {
          if (!audioTrackMeta) audioTrackMeta = trackMeta;
          audioFragments.push(fragment);
        }
      }
    }
  }

  return {
    sawMoov,
    sawMoof,
    lastMoov: currentMoov,
    videoTrackMeta,
    audioTrackMeta,
    videoFragments,
    audioFragments
  };
}

/**
 * Flatten a part's extracted fragments for a single track, resolving any missing
 * per-sample durations from adjacent `tfdt` deltas or sensible codec defaults.
 */
function flattenTrackFragments(fragments, fallbackDuration) {
  const out = [];
  let lastGoodDuration = fallbackDuration;

  for (let fIdx = 0; fIdx < fragments.length; fIdx++) {
    const frag = fragments[fIdx];
    const samples = frag.samples;
    if (samples.length === 0) continue;

    // Check if fragment samples lack explicit durations and derive from next tfdt if possible
    let derivedDuration = 0;
    if (samples.some((s) => s.duration <= 0)) {
      if (
        frag.tfdt !== null &&
        fIdx + 1 < fragments.length &&
        fragments[fIdx + 1].tfdt !== null &&
        fragments[fIdx + 1].tfdt > frag.tfdt
      ) {
        const span = fragments[fIdx + 1].tfdt - frag.tfdt;
        derivedDuration = Math.max(1, Math.round(span / samples.length));
      } else {
        derivedDuration = lastGoodDuration;
      }
    }

    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      let dur = s.duration;
      if (dur > 0) {
        lastGoodDuration = dur;
      } else {
        dur = derivedDuration || lastGoodDuration;
      }
      out.push({
        data: s.data,
        duration: dur,
        cts: s.cts,
        flags: s.flags,
        sdi: s.sdi || 1
      });
    }
  }

  return out;
}

/**
 * Determine 1-based video keyframe sample indices for MP4 `stss`.
 */
function detectVideoKeyframes(samples, trackMeta) {
  let anyNonZeroFlags = false;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].flags !== 0) {
      anyNonZeroFlags = true;
      break;
    }
  }

  const keyframes = [];

  if (anyNonZeroFlags) {
    for (let i = 0; i < samples.length; i++) {
      const flags = samples[i].flags;
      const isNonSync = (flags & 0x00010000) !== 0;
      const dependsOn = (flags >>> 24) & 0x03;
      if (dependsOn === 2 || (!isNonSync && dependsOn !== 1)) {
        keyframes.push(i + 1);
      }
    }
  }

  const codec = trackMeta?.codecFourCC || '';
  const canInspectNalus =
    codec === 'avc1' || codec === 'avc3' || codec === 'hvc1' || codec === 'hev1';

  // If all flags were 0 (or suspiciously every sample was flagged sync on a multi-frame H.264/HEVC stream),
  // inspect length-prefixed NALUs for IDR slices.
  if (
    (!anyNonZeroFlags || (keyframes.length === samples.length && samples.length > 1)) &&
    canInspectNalus
  ) {
    const naluKeyframes = [];
    const naluLenSize = trackMeta?.naluLengthSize || 4;
    for (let i = 0; i < samples.length; i++) {
      if (hasIdrNalu(samples[i].data, codec, naluLenSize)) {
        naluKeyframes.push(i + 1);
      }
    }
    if (naluKeyframes.length > 0) {
      return naluKeyframes;
    }
  }

  if (keyframes.length === 0 && samples.length > 0) {
    keyframes.push(1);
  }

  return keyframes;
}

// --- ISO-BMFF Box Writers ---

function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function writeUint64(view, offset, value) {
  const v = Math.max(0, Math.round(value));
  const hi = Math.floor(v / TWO_POW_32);
  const lo = v >>> 0;
  view.setUint32(offset, hi >>> 0, false);
  view.setUint32(offset + 4, lo, false);
}

function makeBox(type, ...payloads) {
  let bodyLen = 0;
  for (const p of payloads) bodyLen += p.byteLength;
  const totalLen = 8 + bodyLen;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, totalLen >>> 0, false);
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
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...payloads);
}

function buildFtyp(videoCodecFourCC) {
  const compat = ['isom', 'iso2'];
  if (videoCodecFourCC && videoCodecFourCC.length === 4 && /^[a-zA-Z0-9_-]{4}$/.test(videoCodecFourCC)) {
    if (!compat.includes(videoCodecFourCC)) compat.push(videoCodecFourCC);
  } else {
    compat.push('avc1');
  }
  compat.push('mp41');

  const body = new Uint8Array(8 + compat.length * 4);
  const view = new DataView(body.buffer);
  body.set(asciiBytes('isom'), 0);
  view.setUint32(4, 0x00000200, false);
  for (let i = 0; i < compat.length; i++) {
    body.set(asciiBytes(compat[i]), 8 + i * 4);
  }
  return makeBox('ftyp', body);
}

function buildMvhd(timescale, duration, nextTrackId) {
  const useV1 = duration > UINT32_MAX;
  if (useV1) {
    const body = new Uint8Array(108);
    const view = new DataView(body.buffer);
    view.setUint32(16, timescale >>> 0, false);
    writeUint64(view, 20, duration);
    view.setUint32(28, 0x00010000, false); // rate 1.0
    view.setUint16(32, 0x0100, false); // volume 1.0
    body.set(UNITY_MATRIX, 44);
    view.setUint32(104, nextTrackId >>> 0, false);
    return makeFullBox('mvhd', 1, 0, body);
  }

  const body = new Uint8Array(96);
  const view = new DataView(body.buffer);
  view.setUint32(8, timescale >>> 0, false);
  view.setUint32(12, Math.max(0, Math.round(duration)) >>> 0, false);
  view.setUint32(16, 0x00010000, false); // rate 1.0
  view.setUint16(20, 0x0100, false); // volume 1.0
  body.set(UNITY_MATRIX, 32);
  view.setUint32(92, nextTrackId >>> 0, false);
  return makeFullBox('mvhd', 0, 0, body);
}

function buildTkhd(trackId, duration, widthFixed, heightFixed, isAudio, matrix) {
  const mat = matrix && matrix.byteLength === 36 ? matrix : UNITY_MATRIX;
  const useV1 = duration > UINT32_MAX;

  if (useV1) {
    const body = new Uint8Array(92);
    const view = new DataView(body.buffer);
    view.setUint32(16, trackId >>> 0, false);
    writeUint64(view, 24, duration);
    view.setUint16(44, isAudio ? 0x0100 : 0x0000, false);
    body.set(mat, 48);
    view.setUint32(84, isAudio ? 0 : (widthFixed >>> 0), false);
    view.setUint32(88, isAudio ? 0 : (heightFixed >>> 0), false);
    return makeFullBox('tkhd', 1, 0x000003, body);
  }

  const body = new Uint8Array(80);
  const view = new DataView(body.buffer);
  view.setUint32(8, trackId >>> 0, false);
  view.setUint32(16, Math.max(0, Math.round(duration)) >>> 0, false);
  view.setUint16(32, isAudio ? 0x0100 : 0x0000, false);
  body.set(mat, 36);
  view.setUint32(72, isAudio ? 0 : (widthFixed >>> 0), false);
  view.setUint32(76, isAudio ? 0 : (heightFixed >>> 0), false);
  return makeFullBox('tkhd', 0, 0x000003, body);
}

function buildEdts(segmentDurationMovie, mediaTimeTicks) {
  const useV1 = segmentDurationMovie > UINT32_MAX || mediaTimeTicks > 0x7fffffff || mediaTimeTicks < -0x80000000;
  if (useV1) {
    const body = new Uint8Array(4 + 20);
    const view = new DataView(body.buffer);
    view.setUint32(0, 1, false);
    writeUint64(view, 4, segmentDurationMovie);
    writeUint64(view, 12, mediaTimeTicks);
    view.setInt16(20, 1, false); // media_rate_integer = 1
    view.setInt16(22, 0, false); // media_rate_fraction = 0
    return makeBox('edts', makeFullBox('elst', 1, 0, body));
  }

  const body = new Uint8Array(4 + 12);
  const view = new DataView(body.buffer);
  view.setUint32(0, 1, false);
  view.setUint32(4, Math.max(0, Math.round(segmentDurationMovie)) >>> 0, false);
  view.setInt32(8, Math.round(mediaTimeTicks) | 0, false);
  view.setInt16(12, 1, false); // media_rate_integer = 1
  view.setInt16(14, 0, false); // media_rate_fraction = 0
  return makeBox('edts', makeFullBox('elst', 0, 0, body));
}

function buildMdhd(timescale, duration, language = 0x55c4) {
  const useV1 = duration > UINT32_MAX;
  if (useV1) {
    const body = new Uint8Array(32);
    const view = new DataView(body.buffer);
    view.setUint32(16, timescale >>> 0, false);
    writeUint64(view, 20, duration);
    view.setUint16(28, language & 0xffff, false);
    return makeFullBox('mdhd', 1, 0, body);
  }

  const body = new Uint8Array(20);
  const view = new DataView(body.buffer);
  view.setUint32(8, timescale >>> 0, false);
  view.setUint32(12, Math.max(0, Math.round(duration)) >>> 0, false);
  view.setUint16(16, language & 0xffff, false);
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

function buildStts(samples) {
  const runs = [];
  for (let i = 0; i < samples.length; i++) {
    const val = Math.max(1, Math.round(samples[i].duration)) >>> 0;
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
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(pos, runs[i].count, false);
    view.setUint32(pos + 4, runs[i].delta, false);
    pos += 8;
  }
  return makeFullBox('stts', 0, 0, body);
}

function buildCtts(offsets, signed) {
  const runs = [];
  for (let i = 0; i < offsets.length; i++) {
    const val = Math.round(offsets[i]);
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
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(pos, runs[i].count, false);
    if (signed) {
      view.setInt32(pos + 4, runs[i].offset | 0, false);
    } else {
      view.setUint32(pos + 4, Math.max(0, runs[i].offset) >>> 0, false);
    }
    pos += 8;
  }
  return makeFullBox('ctts', signed ? 1 : 0, 0, body);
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
  let prevSdi = -1;
  for (let i = 0; i < chunks.length; i++) {
    const sampleCount = chunks[i].sampleCount;
    const sdi = chunks[i].sdi || 1;
    if (sampleCount !== prevCount || sdi !== prevSdi) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: sampleCount, sdi });
      prevCount = sampleCount;
      prevSdi = sdi;
    }
  }
  const body = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(body.buffer);
  view.setUint32(0, entries.length, false);
  let pos = 4;
  for (let i = 0; i < entries.length; i++) {
    view.setUint32(pos, entries[i].firstChunk, false);
    view.setUint32(pos + 4, entries[i].samplesPerChunk, false);
    view.setUint32(pos + 8, entries[i].sdi, false);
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
    for (let i = 0; i < chunks.length; i++) {
      writeUint64(view, pos, mdatPayloadStart + chunks[i].relativeOffset);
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
 * Group track samples into ~1-second interleaved chunks in `mdat` for smooth seeking.
 */
function buildInterleavedMdatLayout(videoSamples, videoTimescale, audioSamples, audioTimescale) {
  const mdatPieces = [];
  const videoChunks = [];
  const audioChunks = [];

  let vIdx = 0;
  let aIdx = 0;
  let relativeOffset = 0;
  let bucketEndSec = 1.0;

  const pushTrackRange = (samples, startIdx, endIdx, targetChunks) => {
    if (endIdx <= startIdx) return;
    // Split chunk if sample_description_index changes mid-bucket
    let runStart = startIdx;
    while (runStart < endIdx) {
      const sdi = samples[runStart].sdi || 1;
      let runEnd = runStart + 1;
      while (runEnd < endIdx && (samples[runEnd].sdi || 1) === sdi) {
        runEnd++;
      }
      targetChunks.push({
        relativeOffset,
        sampleCount: runEnd - runStart,
        sdi
      });
      for (let i = runStart; i < runEnd; i++) {
        const bytes = samples[i].data;
        mdatPieces.push(bytes);
        relativeOffset += bytes.byteLength;
      }
      runStart = runEnd;
    }
  };

  while (vIdx < videoSamples.length || aIdx < audioSamples.length) {
    const vStart = vIdx;
    const vCutoff = bucketEndSec * videoTimescale;
    while (vIdx < videoSamples.length && videoSamples[vIdx].dts < vCutoff) {
      vIdx++;
    }
    pushTrackRange(videoSamples, vStart, vIdx, videoChunks);

    const aStart = aIdx;
    const aCutoff = bucketEndSec * audioTimescale;
    while (aIdx < audioSamples.length && audioSamples[aIdx].dts < aCutoff) {
      aIdx++;
    }
    pushTrackRange(audioSamples, aStart, aIdx, audioChunks);

    if (vIdx === vStart && aIdx === aStart) {
      const nextVSec = vIdx < videoSamples.length ? videoSamples[vIdx].dts / videoTimescale : Infinity;
      const nextASec = aIdx < audioSamples.length ? audioSamples[aIdx].dts / audioTimescale : Infinity;
      const nextSec = Math.min(nextVSec, nextASec);
      bucketEndSec = Number.isFinite(nextSec) ? nextSec + 1.0 : bucketEndSec + 1.0;
    } else {
      bucketEndSec += 1.0;
    }
  }

  return { mdatPieces, totalMdatPayload: relativeOffset, videoChunks, audioChunks };
}

/**
 * Prepare normalized timeline, CTS table, and optional edit list offset for a track.
 */
function finalizeTrackTimeline(samples) {
  let dts = 0;
  let hasNonZeroCts = false;
  let hasNegativeCts = false;
  let minPts = Infinity;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    s.dts = dts;
    const pts = dts + s.cts;
    if (s.cts !== 0) hasNonZeroCts = true;
    if (s.cts < 0) hasNegativeCts = true;
    if (pts < minPts) minPts = pts;
    dts += s.duration;
  }

  if (!Number.isFinite(minPts)) minPts = 0;

  let ctsOffsets = null;
  let ctsSigned = false;
  let editMediaTime = 0;

  if (hasNonZeroCts) {
    if (minPts < 0) {
      // Shift CTS so minimum presentation time is 0
      ctsOffsets = new Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        const shifted = samples[i].cts - minPts;
        ctsOffsets[i] = shifted;
        if (shifted < 0) ctsSigned = true;
      }
      editMediaTime = 0;
    } else {
      ctsOffsets = new Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        ctsOffsets[i] = samples[i].cts;
      }
      ctsSigned = hasNegativeCts;
      // If initial PTS is positive (typical trun v0 with B-frames), add an edit list
      // entry so start_time aligns to 0 without altering ctts v0 compatibility.
      editMediaTime = minPts > 0 ? minPts : 0;
    }
  }

  return {
    totalDurationTicks: dts,
    ctsOffsets,
    ctsSigned,
    editMediaTime
  };
}

/**
 * Convert fragmented MP4 (fMP4) stream(s) into a flat faststart ISO-BMFF MP4
 * (`ftyp` -> `moov` -> `mdat`) with zero `moof` boxes, exact non-zero durations,
 * keyframe index (`stss`), and ~1-second interleaved `mdat`.
 *
 * @param {
 *   | { parts: Array<{ chunks: Array<Uint8Array|ArrayBuffer> }>, audioParts?: Array<{ chunks: Array<Uint8Array|ArrayBuffer> }> }
 *   | { videoParts: Array<{ chunks: Array<Uint8Array|ArrayBuffer> }>, audioParts?: Array<{ chunks: Array<Uint8Array|ArrayBuffer> }> }
 *   | Array<Uint8Array|ArrayBuffer>
 *   | Array<{ chunks: Array<Uint8Array|ArrayBuffer> }>
 * } input
 * @returns {Uint8Array}
 */
export function defragmentFmp4ToMp4(input) {
  const { videoParts, audioParts } = normalizeInput(input);

  if (videoParts.length === 0 && audioParts.length === 0) {
    throw new Error('No fragmented MP4 segments provided for conversion.');
  }

  let sawAnyMoov = false;
  let sawAnyMoof = false;

  let videoTrackMeta = null;
  let audioTrackMeta = null;
  const allVideoSamples = [];
  const allAudioSamples = [];

  const hasSeparateAudioParts = audioParts.length > 0;

  // 1. Parse primary (video or muxed) parts in order
  let inheritedPrimaryMoov = null;
  for (let pIdx = 0; pIdx < videoParts.length; pIdx++) {
    const part = videoParts[pIdx];
    if (!part || part.chunks.length === 0) continue;

    const parsed = parseFmp4Part(part.chunks, inheritedPrimaryMoov);
    if (parsed.sawMoov) sawAnyMoov = true;
    if (parsed.sawMoof) sawAnyMoof = true;
    if (parsed.lastMoov) inheritedPrimaryMoov = parsed.lastMoov;

    if (!videoTrackMeta && parsed.videoTrackMeta) {
      videoTrackMeta = parsed.videoTrackMeta;
    }
    if (!hasSeparateAudioParts && !audioTrackMeta && parsed.audioTrackMeta) {
      audioTrackMeta = parsed.audioTrackMeta;
    }

    if (parsed.videoFragments.length > 0 && videoTrackMeta) {
      const fallbackDur = Math.max(1, Math.round(videoTrackMeta.timescale / 30));
      const flat = flattenTrackFragments(parsed.videoFragments, fallbackDur);
      for (let i = 0; i < flat.length; i++) allVideoSamples.push(flat[i]);
    }

    if (!hasSeparateAudioParts && parsed.audioFragments.length > 0 && audioTrackMeta) {
      const fallbackDur = 1024;
      const flat = flattenTrackFragments(parsed.audioFragments, fallbackDur);
      for (let i = 0; i < flat.length; i++) allAudioSamples.push(flat[i]);
    }
  }

  // 2. Parse separate audio fMP4 parts (if provided)
  if (hasSeparateAudioParts) {
    let inheritedAudioMoov = null;
    for (let pIdx = 0; pIdx < audioParts.length; pIdx++) {
      const part = audioParts[pIdx];
      if (!part || part.chunks.length === 0) continue;

      const parsed = parseFmp4Part(part.chunks, inheritedAudioMoov);
      if (parsed.sawMoov) sawAnyMoov = true;
      if (parsed.sawMoof) sawAnyMoof = true;
      if (parsed.lastMoov) inheritedAudioMoov = parsed.lastMoov;

      if (!audioTrackMeta && parsed.audioTrackMeta) {
        audioTrackMeta = parsed.audioTrackMeta;
      }

      if (parsed.audioFragments.length > 0 && audioTrackMeta) {
        const fallbackDur = 1024;
        const flat = flattenTrackFragments(parsed.audioFragments, fallbackDur);
        for (let i = 0; i < flat.length; i++) allAudioSamples.push(flat[i]);
      }
    }
  }

  if (!sawAnyMoov) {
    throw new Error('No valid fMP4 initialization segment (moov) found.');
  }

  const hasVideo = allVideoSamples.length > 0 && Boolean(videoTrackMeta);
  const hasAudio = allAudioSamples.length > 0 && Boolean(audioTrackMeta);

  if (!sawAnyMoof || (!hasVideo && !hasAudio)) {
    throw new Error('No fragmented MP4 media samples (moof/mdat) found.');
  }

  // 3. Finalize track timelines (rebased monotonically from DTS = 0)
  let videoTimeline = null;
  let videoKeyframes = null;
  let videoDurationMovie = 0;

  if (hasVideo) {
    videoTimeline = finalizeTrackTimeline(allVideoSamples);
    videoKeyframes = detectVideoKeyframes(allVideoSamples, videoTrackMeta);
    videoDurationMovie = Math.max(
      1,
      Math.round((videoTimeline.totalDurationTicks / videoTrackMeta.timescale) * MOVIE_TIMESCALE)
    );
  }

  let audioTimeline = null;
  let audioDurationMovie = 0;

  if (hasAudio) {
    audioTimeline = finalizeTrackTimeline(allAudioSamples);
    audioDurationMovie = Math.max(
      1,
      Math.round((audioTimeline.totalDurationTicks / audioTrackMeta.timescale) * MOVIE_TIMESCALE)
    );
  }

  const movieDuration = Math.max(videoDurationMovie, audioDurationMovie, 1);

  // 4. Build ~1-second interleaved mdat layout
  const { mdatPieces, totalMdatPayload, videoChunks, audioChunks } = buildInterleavedMdatLayout(
    hasVideo ? allVideoSamples : [],
    hasVideo ? videoTrackMeta.timescale : 1,
    hasAudio ? allAudioSamples : [],
    hasAudio ? audioTrackMeta.timescale : 1
  );

  const ftyp = buildFtyp(hasVideo ? videoTrackMeta.codecFourCC : '');
  const useExtendedMdat = 8 + totalMdatPayload > UINT32_MAX;
  const mdatHeaderSize = useExtendedMdat ? 16 : 8;
  let useCo64 = totalMdatPayload + 16 * 1024 * 1024 > UINT32_MAX;

  const buildMoov = (mdatPayloadStart, co64) => {
    let nextTrackId = 1;
    const videoTrackId = hasVideo ? nextTrackId++ : 0;
    const audioTrackId = hasAudio ? nextTrackId++ : 0;

    const mvhd = buildMvhd(MOVIE_TIMESCALE, movieDuration, nextTrackId);
    const moovChildren = [mvhd];

    if (hasVideo) {
      const vStblChildren = [
        videoTrackMeta.stsdBytes,
        buildStts(allVideoSamples)
      ];
      if (videoTimeline.ctsOffsets) {
        vStblChildren.push(buildCtts(videoTimeline.ctsOffsets, videoTimeline.ctsSigned));
      }
      vStblChildren.push(
        buildStss(videoKeyframes),
        buildStsc(videoChunks),
        buildStsz(allVideoSamples),
        buildChunkOffsetBox(videoChunks, mdatPayloadStart, co64)
      );

      const vVmhd = makeFullBox('vmhd', 0, 0x000001, new Uint8Array(8));
      const vMinf = makeBox('minf', vVmhd, buildDinf(), makeBox('stbl', ...vStblChildren));
      const vMdia = makeBox(
        'mdia',
        buildMdhd(videoTrackMeta.timescale, videoTimeline.totalDurationTicks, videoTrackMeta.language),
        buildHdlr('vide', 'VideoHandler'),
        vMinf
      );

      const vTrakChildren = [
        buildTkhd(
          videoTrackId,
          videoDurationMovie,
          videoTrackMeta.widthFixed,
          videoTrackMeta.heightFixed,
          false,
          videoTrackMeta.matrix
        )
      ];
      if (videoTimeline.editMediaTime > 0) {
        vTrakChildren.push(buildEdts(videoDurationMovie, videoTimeline.editMediaTime));
      }
      vTrakChildren.push(vMdia);
      moovChildren.push(makeBox('trak', ...vTrakChildren));
    }

    if (hasAudio) {
      const aStblChildren = [
        audioTrackMeta.stsdBytes,
        buildStts(allAudioSamples)
      ];
      if (audioTimeline.ctsOffsets) {
        aStblChildren.push(buildCtts(audioTimeline.ctsOffsets, audioTimeline.ctsSigned));
      }
      aStblChildren.push(
        buildStsc(audioChunks),
        buildStsz(allAudioSamples),
        buildChunkOffsetBox(audioChunks, mdatPayloadStart, co64)
      );

      const aSmhd = makeFullBox('smhd', 0, 0, new Uint8Array(4));
      const aMinf = makeBox('minf', aSmhd, buildDinf(), makeBox('stbl', ...aStblChildren));
      const aMdia = makeBox(
        'mdia',
        buildMdhd(audioTrackMeta.timescale, audioTimeline.totalDurationTicks, audioTrackMeta.language),
        buildHdlr('soun', 'SoundHandler'),
        aMinf
      );

      const aTrakChildren = [
        buildTkhd(audioTrackId, audioDurationMovie, 0, 0, true, UNITY_MATRIX)
      ];
      if (audioTimeline.editMediaTime > 0) {
        aTrakChildren.push(buildEdts(audioDurationMovie, audioTimeline.editMediaTime));
      }
      aTrakChildren.push(aMdia);
      moovChildren.push(makeBox('trak', ...aTrakChildren));
    }

    return makeBox('moov', ...moovChildren);
  };

  // Pass 1: Measure exact moov size for faststart placement (ftyp -> moov -> mdat)
  let moovPass1 = buildMoov(0, useCo64);
  let mdatPayloadStart = ftyp.byteLength + moovPass1.byteLength + mdatHeaderSize;

  // Verify 32-bit chunk offset bounds; promote to co64 if needed
  if (!useCo64 && mdatPayloadStart + totalMdatPayload > UINT32_MAX) {
    useCo64 = true;
    moovPass1 = buildMoov(0, true);
    mdatPayloadStart = ftyp.byteLength + moovPass1.byteLength + mdatHeaderSize;
  }

  // Pass 2: Build final moov with exact chunk offsets into mdat
  const moov = buildMoov(mdatPayloadStart, useCo64);

  // Build mdat header
  const mdatHeader = new Uint8Array(mdatHeaderSize);
  const mdatView = new DataView(mdatHeader.buffer);
  if (useExtendedMdat) {
    const totalMdatSize = 16 + totalMdatPayload;
    mdatView.setUint32(0, 1, false);
    mdatHeader.set(asciiBytes('mdat'), 4);
    writeUint64(mdatView, 8, totalMdatSize);
  } else {
    mdatView.setUint32(0, (8 + totalMdatPayload) >>> 0, false);
    mdatHeader.set(asciiBytes('mdat'), 4);
  }

  return concatUint8([ftyp, moov, mdatHeader, ...mdatPieces]);
}

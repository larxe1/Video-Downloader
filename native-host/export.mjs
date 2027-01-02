// Native messaging is a separate trust boundary. Never accept arbitrary
// FFmpeg switches, paths or output extensions from an export request.
export function readExport(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid export options.');
  const audioFormat = raw.audioFormat ?? null;
  if (![null, 'mp3', 'm4a'].includes(audioFormat)) throw new Error('Expected MP3 or M4A audio.');
  let trim = null;
  if (raw.trim != null) {
    if (typeof raw.trim !== 'object' || Array.isArray(raw.trim)) throw new Error('Invalid trim range or mode.');
    const { start, end: rawEnd, mode, autoSkipIntro } = raw.trim;
    const end = rawEnd == null ? null : rawEnd;
    if (!['fast', 'precise'].includes(mode) ||
        (end === null
          ? (!Number.isFinite(start) || start <= 0 || start > 604800)
          : (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 604800))) {
      throw new Error('Invalid trim range or mode.');
    }
    trim = { start, end, mode };
    if (autoSkipIntro) trim.autoSkipIntro = true;
  }
  if (!audioFormat && !trim) throw new Error('Select an audio format or clip range.');
  return {audioFormat,trim};
}

function hasStream(input, type) {
  return input?.probe.streams.some(s=>s.codec_type === type);
}

export function exportPlan({videoInput, audioInput, options, format, output, forceVideoTranscode}) {
  const {audioFormat, trim} = options;
  const audio = audioInput || videoInput;
  if ((audioFormat || audioInput) && !hasStream(audio,'audio')) throw new Error('No audio track found in this source.');
  if (!audioFormat && !hasStream(videoInput,'video')) throw new Error('No video track found in this source.');
  const main = audioFormat ? audio : videoInput;
  const rawDuration = Number(main.probe.format.duration);
  const hasInputDuration = Number.isFinite(rawDuration) && rawDuration > 0;
  const inputDuration = hasInputDuration ? rawDuration : null;
  const warnings = [];
  let effectiveTrim = trim;
  let skippedTrim = false;
  if (trim && hasInputDuration) {
    if (trim.start >= rawDuration) {
      if (trim.autoSkipIntro) {
        skippedTrim = true;
        effectiveTrim = null;
        warnings.push(`Skipped intro cut (${trim.start}s) because video is only ${Math.round(rawDuration * 10) / 10}s long; saved uncut.`);
      } else {
        throw new Error('The requested clip is outside the source duration.');
      }
    } else if (trim.end != null && trim.end > rawDuration + 0.25) {
      throw new Error('The requested clip is outside the source duration.');
    }
  }
  const args = ['-hide_banner','-nostdin','-loglevel','error','-y'];
  // Seeking a muxed source by its preceding video keyframe can add seconds
  // to a copied audio excerpt. Decode to the exact start for every audio cut.
  const fast = !audioFormat && effectiveTrim?.mode === 'fast' && !forceVideoTranscode &&
    !main.isConcatList && !audioInput?.isConcatList;
  const addInput = input => {
    if (fast) args.push('-ss', String(effectiveTrim.start));
    args.push('-protocol_whitelist','file','-fflags','+genpts+discardcorrupt');
    if (input.isConcatList) args.push('-f','concat','-safe','0');
    args.push('-i',input.path);
  };
  addInput(main);
  if (!audioFormat && audioInput) addInput(audioInput);
  if (effectiveTrim) {
    if (!fast) args.push('-ss', String(effectiveTrim.start));
    if (effectiveTrim.end != null) args.push('-t', String(effectiveTrim.end - effectiveTrim.start));
    if (effectiveTrim.mode === 'fast' && !fast) warnings.push('Used precise trimming for this source.');
  }
  args.push('-map_metadata','-1','-map_chapters','-1','-sn','-dn');
  const copyVideo = Boolean(!audioFormat && (fast || (skippedTrim && !forceVideoTranscode &&
    !main.isConcatList && !audioInput?.isConcatList)));
  let copyAudio = false;
  if (audioFormat) {
    args.push('-vn','-map','0:a:0');
    const codec = audio.probe.streams.find(s=>s.codec_type === 'audio').codec_name;
    copyAudio = !forceVideoTranscode && !effectiveTrim && (audioFormat === 'mp3' ? codec==='mp3' : codec==='aac');
    if (copyAudio) {
      args.push('-c:a','copy');
      const adts = ['ts','aac'].includes(audio.container) || (audio.container === 'direct' &&
        /\b(mpegts|aac)\b/i.test(audio.probe.format.format_name || ''));
      if (codec === 'aac' && adts) args.push('-bsf:a','aac_adtstoasc');
    } else if (audioFormat === 'mp3') args.push('-c:a','libmp3lame','-q:a','2','-ac','2');
    else args.push('-c:a','aac','-b:a','192k');
    if (audioFormat === 'mp3') args.push('-f','mp3');
    else args.push('-movflags','+faststart','-f','ipod');
  } else {
    args.push('-map','0:v:0');
    if (hasStream(audio,'audio')) args.push('-map',audioInput ? '1:a:0' : '0:a:0');
    if (copyVideo) {
      args.push('-c','copy');
      if (effectiveTrim) warnings.push('Fast cut: start may align to a nearby keyframe.');
    } else {
      args.push('-c:v','libx264','-preset','veryfast','-crf','18','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k');
    }
    if (format === 'mkv') args.push('-f','matroska');
    else args.push('-movflags','+faststart','-f','mp4');
  }
  args.push(output);
  return {args,warnings,videoCopyUsed:copyVideo,audioCopyUsed:copyAudio,skippedTrim,inputDuration};
}

export function checkResult(probe, options, fastCopy, meta = {}) {
  const duration = Number(probe.format.duration);
  const video = probe.streams.some(s=>s.codec_type === 'video');
  const audio = probe.streams.find(s=>s.codec_type === 'audio');
  const expected = options.audioFormat === 'mp3' ? 'mp3' : 'aac';
  if (!(duration > 0) || (options.audioFormat ? video || audio?.codec_name !== expected : !video)) {
    throw new Error('FFmpeg could not produce a valid ' + (options.audioFormat || 'video clip') + ' file.');
  }
  if (options.trim && !fastCopy && !meta.skippedTrim) {
    if (options.trim.end === null) {
      if (Number.isFinite(meta.inputDuration) && meta.inputDuration > options.trim.start &&
          Math.abs(duration - (meta.inputDuration - options.trim.start)) > 1.5) {
        throw new Error('Output duration does not match the requested clip.');
      }
    } else if (Math.abs(duration - (options.trim.end - options.trim.start)) > 0.4) {
      throw new Error('Output duration does not match the requested clip.');
    }
  }
}

// Native messaging is a separate trust boundary. Never accept arbitrary
// FFmpeg switches, paths or output extensions from an export request.
export function readExport(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid export options.');
  const audioFormat = raw.audioFormat ?? null;
  if (![null, 'mp3', 'm4a'].includes(audioFormat)) throw new Error('Expected MP3 or M4A audio.');
  let trim = null;
  if (raw.trim != null) {
    const {start, end, mode} = raw.trim;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start ||
        end > 604800 || !['fast','precise'].includes(mode)) throw new Error('Invalid trim range or mode.');
    trim = {start, end, mode};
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
  const inputDuration = Number(main.probe.format.duration);
  if (trim && inputDuration > 0 && (trim.start >= inputDuration || trim.end > inputDuration + 0.25)) {
    throw new Error('The requested clip is outside the source duration.');
  }
  const warnings = [];
  const args = ['-hide_banner','-nostdin','-loglevel','error','-y'];
  // Seeking a muxed source by its preceding video keyframe can add seconds
  // to a copied audio excerpt. Decode to the exact start for every audio cut.
  const fast = !audioFormat && trim?.mode === 'fast' && !forceVideoTranscode &&
    !main.isConcatList && !audioInput?.isConcatList;
  const addInput = input => {
    if (fast) args.push('-ss', String(trim.start));
    args.push('-protocol_whitelist','file','-fflags','+genpts+discardcorrupt');
    if (input.isConcatList) args.push('-f','concat','-safe','0');
    args.push('-i',input.path);
  };
  addInput(main);
  if (!audioFormat && audioInput) addInput(audioInput);
  if (trim) {
    if (!fast) args.push('-ss', String(trim.start));
    args.push('-t',String(trim.end - trim.start));
    if (trim.mode === 'fast' && !fast) warnings.push('Used precise trimming for this source.');
  }
  args.push('-map_metadata','-1','-map_chapters','-1','-sn','-dn');
  const copyVideo = Boolean(!audioFormat && fast);
  let copyAudio = false;
  if (audioFormat) {
    args.push('-vn','-map','0:a:0');
    const codec = audio.probe.streams.find(s=>s.codec_type === 'audio').codec_name;
    copyAudio = !forceVideoTranscode && !trim && (audioFormat === 'mp3' ? codec==='mp3' : codec==='aac');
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
      warnings.push('Fast cut: start may align to a nearby keyframe.');
    } else {
      args.push('-c:v','libx264','-preset','veryfast','-crf','18','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k');
    }
    if (format === 'mkv') args.push('-f','matroska');
    else args.push('-movflags','+faststart','-f','mp4');
  }
  args.push(output);
  return {args,warnings,videoCopyUsed:copyVideo,audioCopyUsed:copyAudio};
}

export function checkResult(probe, options, fastCopy) {
  const duration = Number(probe.format.duration);
  const video = probe.streams.some(s=>s.codec_type === 'video');
  const audio = probe.streams.find(s=>s.codec_type === 'audio');
  const expected = options.audioFormat === 'mp3' ? 'mp3' : 'aac';
  if (!(duration > 0) || (options.audioFormat ? video || audio?.codec_name !== expected : !video)) {
    throw new Error('FFmpeg could not produce a valid ' + (options.audioFormat || 'video clip') + ' file.');
  }
  if (options.trim && !fastCopy && Math.abs(duration - (options.trim.end - options.trim.start)) > 0.4) {
    throw new Error('Output duration does not match the requested clip.');
  }
}

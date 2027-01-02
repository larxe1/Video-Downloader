import { sanitizeFilename } from './media-utils.js';

const placeholders = /\{(title|quality|language|date|site|type)\}/g;
const unsafe = /[\x00-\x1f<>:"/\\|?*]/;
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function normalizeTemplate(value) {
  const pattern = String(value || '').trim();
  if (pattern.length > 120 || unsafe.test(pattern) || /[{}]/.test(pattern.replace(placeholders, ''))) {
    throw new Error('Use filename text and {title}, {site}, {quality}, {date}, {language} or {type}. No paths.');
  }
  return pattern;
}

export function validateExport(input) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid export options.');
  const audioFormat = input.audioFormat ?? null;
  if (![null, 'm4a', 'mp3'].includes(audioFormat)) throw new Error('Select MP3 or M4A for audio.');
  let encodeQuality = null;
  if (input.encodeQuality !== undefined && input.encodeQuality !== null && input.encodeQuality !== '') {
    if (!['balanced', 'high'].includes(input.encodeQuality)) {
      throw new Error('Invalid export options.');
    }
    encodeQuality = input.encodeQuality;
  }
  let trim = null;
  if (input.trim != null) {
    if (typeof input.trim !== 'object' || Array.isArray(input.trim)) {
      throw new Error('Choose a valid clip start, end and trim mode.');
    }
    const { start, end: rawEnd, mode, autoSkipIntro } = input.trim;
    const end = rawEnd == null ? null : rawEnd;
    if (!['fast', 'smart', 'precise'].includes(mode) ||
        (end === null
          ? (!Number.isFinite(start) || start <= 0 || start > 604800)
          : (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 604800))) {
      throw new Error('Choose a valid clip start, end and trim mode.');
    }
    trim = { start, end, mode };
    if (autoSkipIntro) trim.autoSkipIntro = true;
  }
  if (!audioFormat && !trim) return null;
  return { audioFormat, trim, ...(encodeQuality === 'high' ? { encodeQuality: 'high' } : {}) };
}

function day(date) {
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'),
    String(date.getDate()).padStart(2,'0')].join('-');
}

export function makeOutputName({title, site, quality, language, ext, settings = {}, filenameOverride,
    exportOptions, date = new Date()}) {
  const manual = String(filenameOverride || '').trim();
  if (manual && (unsafe.test(manual) || reserved.test(manual) || manual.length > 100 || /[. ]$/.test(manual))) {
    throw new Error('Choose a filename up to 100 characters, without a path or reserved characters.');
  }
  const isManualClip = Boolean(exportOptions?.trim && !exportOptions.trim.autoSkipIntro);
  const type = exportOptions?.audioFormat ? 'Audio' : isManualClip ? 'Clips' : 'Videos';
  const siteName = String(site || '').toLowerCase().replace(/[^a-z0-9.-]/g, '-')
    .replace(/^\.+|\.+$/g, '').slice(0,64).replace(/\.+$/, '') || 'Unknown';
  const values = { title:title || 'Video', site:reserved.test(siteName) ? '_' + siteName : siteName,
    quality:quality || 'Original', language:language || 'Default', type, date:day(date) };
  const pattern = normalizeTemplate(settings.filenameTemplate);
  let stem = manual || (pattern ? pattern.replace(placeholders, (_,key) => values[key])
    : values.title + (quality && !exportOptions?.audioFormat ? ' (' + quality + ')' : ''));
  if (!manual && isManualClip) {
    stem += exportOptions.trim.end == null
      ? ' [from ' + exportOptions.trim.start + 's]'
      : ' [' + exportOptions.trim.start + '-' + exportOptions.trim.end + 's]';
  }
  const group = ['site','date','type'].includes(settings.organizeBy) ? values[settings.organizeBy] : '';
  const subfolder = [settings.subfolder,group].filter(Boolean).join('/');
  if (subfolder && (subfolder.length > 120 || subfolder.split('/').some(part =>
    !part || unsafe.test(part) || reserved.test(part) || /[. ]$/.test(part) || part !== part.trim()))) {
    throw new Error('Choose a shorter, valid subfolder under Downloads.');
  }
  const leaf = sanitizeFilename(stem, ext, '');
  return [subfolder, reserved.test(leaf) ? '_' + leaf : leaf].filter(Boolean).join('/');
}

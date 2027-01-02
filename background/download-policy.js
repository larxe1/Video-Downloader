import { normalizeTemplate } from './organize.js';

export const defaults = {
  historyEnabled: false, filenameTemplate: '', organizeBy: 'none',
  minDuration: 0, minSizeMB: 0, hiddenDomains: [], hideAds: false,
  subfolder: 'FreeVideoDownloader', saveAs: false, autoReload: true,
  maxConcurrent: 2, maxHeight: 0, audioLanguage: '', outputFormat: 'mp4',
  subtitleLanguage: '', subtitleMode: 'off',
  skipIntroSec: 0, skipIntroMode: 'fast', skipIntroDomains: []
};

function language(value) {
  const tag = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (tag && !/^[a-z]{2,3}(-[a-z0-9]{1,8}){0,4}$/.test(tag)) {
    throw new Error('Use a language code such as en, ja or fil.');
  }
  return tag;
}

function normalizeDomains(raw, { stripWww = false } = {}) {
  const hosts = Array.isArray(raw)
    ? [...new Set(raw.map(host => {
      const normalized = String(host).trim().toLowerCase();
      return stripWww ? normalized.replace(/^www\./, '') : normalized;
    }).filter(Boolean))] : [];
  if (hosts.length > 100 || hosts.some(host => host.length > 253 ||
      host.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))) {
    throw new Error('Enter up to 100 domain names without paths, such as example.com.');
  }
  return hosts;
}

function normalizeHost(siteOrUrl) {
  const raw = String(siteOrUrl || '').trim();
  if (!raw) return '';
  let host = raw;
  if (raw.includes('://')) {
    try {
      host = new URL(raw).hostname;
    } catch {
      return '';
    }
  }
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
}

export function shouldApplySkipIntro(settings, siteOrUrl) {
  const sec = Number(settings?.skipIntroSec);
  if (!(sec > 0)) return false;
  const rawDomains = Array.isArray(settings?.skipIntroDomains) ? settings.skipIntroDomains : [];
  const domains = rawDomains
    .map(d => normalizeHost(d))
    .filter(Boolean);
  if (!domains.length) return true;
  const host = normalizeHost(siteOrUrl);
  if (!host) return false;
  return domains.some(d => host === d || host.endsWith('.' + d));
}

export function normalizeSettings(input) {
  const s = { ...defaults, ...input };
  const hosts = normalizeDomains(s.hiddenDomains);
  const skipIntroDomains = normalizeDomains(s.skipIntroDomains, { stripWww: true });
  const skipIntroSec = s.skipIntroSec == null ? 0 : s.skipIntroSec;
  if (typeof skipIntroSec !== 'number' || !Number.isFinite(skipIntroSec) ||
      skipIntroSec < 0 || skipIntroSec > 3600) {
    throw new Error('Enter an intro skip duration between 0 and 3600 seconds.');
  }
  const subfolder = String(s.subfolder || '').trim().replace(/\\/g, '/');
  if (subfolder && (subfolder.length > 120 || subfolder.split('/').some(part =>
    !part || part !== part.trim() || /[. ]$|[\x00-\x1f<>:"|?*]/.test(part) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
  ))) throw new Error('Choose a relative subfolder under Downloads, for example Videos/Lectures.');
  return {
    historyEnabled:s.historyEnabled === true, filenameTemplate:normalizeTemplate(s.filenameTemplate),
    organizeBy:['site','date','type'].includes(s.organizeBy) ? s.organizeBy : 'none',
    minDuration:Number.isFinite(s.minDuration) ? Math.max(0,Math.min(604800,s.minDuration)) : 0,
    minSizeMB:Number.isFinite(s.minSizeMB) ? Math.max(0,Math.min(1048576,s.minSizeMB)) : 0,
    hiddenDomains:hosts, hideAds:s.hideAds === true,
    subfolder, saveAs: Boolean(s.saveAs), autoReload: s.autoReload !== false,
    maxConcurrent: [1, 2, 3, 4].includes(s.maxConcurrent) ? s.maxConcurrent : 2,
    maxHeight: [720, 1080, 2160].includes(s.maxHeight) ? s.maxHeight : 0,
    outputFormat: s.outputFormat === 'mkv' ? 'mkv' : 'mp4',
    audioLanguage: language(s.audioLanguage), subtitleLanguage: language(s.subtitleLanguage),
    subtitleMode: ['sidecar', 'embed'].includes(s.subtitleMode) ? s.subtitleMode : 'off',
    skipIntroSec,
    skipIntroMode: ['fast', 'precise'].includes(s.skipIntroMode) ? s.skipIntroMode : 'fast',
    skipIntroDomains
  };
}

// Read older saves tolerantly, without weakening validation of new settings.
export function readSettings(input) {
  const values = { ...defaults, ...input };
  for (const field of ['subfolder','audioLanguage','subtitleLanguage','hiddenDomains','filenameTemplate','skipIntroSec','skipIntroDomains']) {
    try {
      normalizeSettings({ [field]: values[field] });
    } catch {
      values[field] = defaults[field];
    }
  }
  return normalizeSettings(values);
}

const aliases = { eng:'en', jpn:'ja', fil:'tl', tgl:'tl', fra:'fr', fre:'fr', deu:'de', ger:'de',
  spa:'es', zho:'zh', chi:'zh', kor:'ko', ita:'it', por:'pt', rus:'ru', hin:'hi', ara:'ar' };
function primary(tag) {
  const code = tag.split('-')[0];
  return aliases[code] || code;
}
function byLanguage(tracks, preference) {
  if (!preference) return null;
  const name = t => String(t.language || t.lang || '').toLowerCase().replace(/_/g, '-');
  return tracks.find(t => name(t) === preference) ||
    tracks.find(t => primary(name(t)) === primary(preference));
}

// Both manifest parsers return descending quality/bitrate. Manual picks
// always override a cap. Never silently exceed it when only larger files exist.
export function planTracks(kind, parsed, request, settings) {
  if (parsed.drmProtected) throw new Error('Protected video cannot be downloaded.');
  const warnings = [];
  const hls = kind === 'hls';
  const videos = (hls ? parsed.variants : parsed.videoTracks) || [];
  const explicit = hls ? request.variantUrl : request.videoTrackId;
  let video = videos[0];
  if (explicit != null) {
    video = videos.find(v => (hls ? v.url : v.id) === explicit);
    if (!video) throw new Error('The selected video changed. Rescan and choose again.');
  } else if (videos.length && settings.maxHeight) {
    const available = videos.filter(v => v.height > 0);
    if (available.length) {
      video = available.find(v => v.height <= settings.maxHeight);
      if (!video) throw new Error('No quality fits your resolution limit. Choose a quality manually.');
    } else warnings.push('Resolution unknown. Using the default stream.');
  }
  const allAudio = parsed.audioTracks || [];
  const audios = hls ? allAudio.filter(a => video?.audioGroupId
    ? a.groupId === video.audioGroupId
    : (!videos.some(v => v.audioGroupId) || (video?.hasSeparateAudio && !a.groupId))) : allAudio;
  let audio;
  if (request.audioTrackId != null && request.audioTrackId !== '') {
    audio = audios.find(a => String(hls ? allAudio.indexOf(a) : a.id) === String(request.audioTrackId));
    if (!audio) throw new Error('The selected audio no longer matches this quality. Choose it again.');
  } else {
    audio = byLanguage(audios, settings.audioLanguage);
    if (!audio && settings.audioLanguage && audios.length) warnings.push('Preferred audio unavailable. Using the default track.');
  }
  audio ||= hls ? audios.find(a=>a.uri === video?.audioUri) : audios[0];
  const mode = request.subtitleMode ?? settings.subtitleMode;
  const captions = (parsed.subtitleTracks || []).filter(t => !hls ||
    (t.groupId || '') === (video?.subtitleGroupId || ''));
  let subtitle;
  if (mode !== 'off') {
    subtitle = request.subtitleTrackId != null && request.subtitleTrackId !== ''
      ? captions.find(t => String(t.id) === String(request.subtitleTrackId))
      : settings.subtitleLanguage ? byLanguage(captions, settings.subtitleLanguage)
      : captions.find(t => t.isDefault) || captions[0];
    if (!subtitle) warnings.push('Requested subtitles unavailable. Saving video only.');
  }
  return {
    url: hls && video ? video.url : request.url,
    language: audio?.language || audio?.lang || '',
    videoTrackId: video?.id, qualityLabel: video?.qualityLabel || request.qualityLabel,
    audioUrl: audio?.uri || video?.audioUri || (!video ? request.audioUrl : null),
    audioTrackId: audio?.id || (!hls ? audios[0]?.id : undefined),
    subtitle, mode, warnings
  };
}

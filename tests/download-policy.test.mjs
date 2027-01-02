import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, normalizeSettings, planTracks, readSettings, shouldApplySkipIntro } from '../background/download-policy.js';
import { parseM3u8 } from '../background/media-utils.js';

const master = parseM3u8(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="eng.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese",LANGUAGE="ja",URI="jp.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",NAME="English",LANGUAGE="en",URI="other.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=3840x2160,AUDIO="b"
4.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="a"
7.m3u8`, 'https://example.test/main.m3u8');
const settings = normalizeSettings({ maxHeight:1080, audioLanguage:'ja-JP' });

test('old profiles get conservative defaults, invalid Downloads paths cannot escape', () => {
  const s = normalizeSettings({subfolder:'', autoReload:false});
  assert.equal(s.autoReload, false);
  assert.equal(s.subfolder, '');
  assert.equal(s.maxConcurrent, 2);
  assert.equal(s.subtitleMode, 'off');
  assert.equal(s.outputFormat, 'mp4');
  assert.equal(normalizeSettings({subfolder:'Media/Lectures'}).subfolder,'Media/Lectures');
  for (const subfolder of ['../Media','Media/../other','C:/other','/tmp','AUX','coM1.txt','folder.','foo//bar']) {
    assert.throws(() => normalizeSettings({subfolder}), /relative/);
  }
});

test('one-click HLS respects cap and language, manual pick takes priority and never mixes groups', () => {
  const plan = planTracks('hls', master, {}, settings);
  assert.equal(plan.url, 'https://example.test/7.m3u8');
  assert.equal(plan.audioUrl, 'https://example.test/jp.m3u8');
  const pick = planTracks('hls', master, {variantUrl:master.variants[0].url}, settings);
  assert.equal(pick.audioUrl,'https://example.test/other.m3u8');
  assert.ok(pick.warnings.length);
  assert.throws(() => planTracks('hls', master, {audioTrackId:'2'}, settings), /audio/);
  assert.equal(planTracks('hls', master, {audioTrackId:'0'}, settings).audioUrl,'https://example.test/eng.m3u8');
  assert.throws(() => planTracks('hls', {...master, drmProtected:true}, {}, settings), /Protected/);
});

test('DASH honors lower bitrate language and explicit track; missing subtitles do not abort video', () => {
  const parsed = {videoTracks:[{id:'4k',height:2160},{id:'hd',height:720}],
    audioTracks:[{id:'high',lang:'en'},{id:'low',lang:'jpn'}],
    subtitleTracks:[{id:'first',lang:'en'},{id:'second',lang:'fil'}]};
  const pref = {...settings,subtitleMode:'sidecar',subtitleLanguage:'tl'};
  const pick = planTracks('dash',parsed,{},pref);
  assert.equal(pick.audioTrackId,'low');
  assert.equal(pick.videoTrackId,'hd');
  assert.equal(pick.subtitle.id,'second');
  const override = planTracks('dash',parsed,{videoTrackId:'4k',audioTrackId:'high',subtitleTrackId:'first'},pref);
  assert.equal(override.videoTrackId,'4k');
  assert.equal(override.audioTrackId,'high');
  assert.equal(override.subtitle.id,'first');
  assert.equal(planTracks('dash',parsed,{subtitleMode:'off'},pref).subtitle, undefined);
  const missing = planTracks('dash',parsed,{}, {...pref,subtitleLanguage:'fr'});
  assert.equal(missing.subtitle, undefined);
  assert.match(missing.warnings.join(' '), /subtitles unavailable/);
  assert.throws(() => planTracks('dash',{videoTracks:[parsed.videoTracks[0]]},{},pref),/resolution limit/);
});

test('skipIntro settings normalize, validate, recover safely, and match domains accurately', () => {
  assert.equal(defaults.skipIntroSec, 0);
  assert.equal(defaults.skipIntroMode, 'fast');
  assert.deepEqual(defaults.skipIntroDomains, []);

  const normalized = normalizeSettings({
    skipIntroSec: 12.5,
    skipIntroMode: 'precise',
    skipIntroDomains: [' WWW.Example.COM ', 'example.com', 'sub.Test.org']
  });
  assert.equal(normalized.skipIntroSec, 12.5);
  assert.equal(normalized.skipIntroMode, 'precise');
  assert.deepEqual(normalized.skipIntroDomains, ['example.com', 'sub.test.org']);
  assert.equal(normalizeSettings({ skipIntroMode: 'turbo' }).skipIntroMode, 'fast');

  for (const badSec of [-1, 3601, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
    assert.throws(() => normalizeSettings({ skipIntroSec: badSec }), /0 and 3600/);
    assert.equal(readSettings({ skipIntroSec: badSec }).skipIntroSec, 0);
  }
  for (const badDomains of [['*.example.com'], ['https://example.com/v'], ['bad host'], ['a'.repeat(64) + '.com']]) {
    assert.throws(() => normalizeSettings({ skipIntroDomains: badDomains }), /domain/i);
    assert.deepEqual(readSettings({ skipIntroDomains: badDomains }).skipIntroDomains, []);
  }
  assert.throws(() => normalizeSettings({ skipIntroDomains: Array.from({ length: 101 }, (_, i) => `d${i}.test`) }));

  assert.equal(shouldApplySkipIntro({ skipIntroSec: 0, skipIntroDomains: [] }, 'https://example.com/v'), false);
  assert.equal(shouldApplySkipIntro({ skipIntroSec: 10, skipIntroDomains: [] }, ''), true);
  const scoped = { skipIntroSec: 10, skipIntroDomains: ['www.youtube.com', 'vimeo.com'] };
  assert.equal(shouldApplySkipIntro(scoped, 'https://www.YouTube.com/watch?v=1'), true);
  assert.equal(shouldApplySkipIntro(scoped, 'https://m.youtube.com/watch?v=1'), true);
  assert.equal(shouldApplySkipIntro(scoped, 'player.vimeo.com'), true);
  assert.equal(shouldApplySkipIntro(scoped, 'https://notyoutube.com/watch?v=1'), false);
  assert.equal(shouldApplySkipIntro(scoped, ''), false);
});

test('expanded maxHeight, smart skipIntroMode, codecPreference, and encodeQuality normalize cleanly', () => {
  assert.equal(defaults.codecPreference, 'auto');
  assert.equal(defaults.encodeQuality, 'balanced');

  for (const h of [0, 480, 720, 1080, 1440, 2160]) {
    assert.equal(normalizeSettings({ maxHeight: h }).maxHeight, h);
  }
  assert.equal(normalizeSettings({ maxHeight: 360 }).maxHeight, 0);
  assert.equal(normalizeSettings({ skipIntroMode: 'smart' }).skipIntroMode, 'smart');
  assert.equal(normalizeSettings({ codecPreference: 'compat' }).codecPreference, 'compat');
  assert.equal(normalizeSettings({ codecPreference: 'modern' }).codecPreference, 'modern');
  assert.equal(normalizeSettings({ codecPreference: 'invalid' }).codecPreference, 'auto');
  assert.equal(normalizeSettings({ encodeQuality: 'high' }).encodeQuality, 'high');
  assert.equal(normalizeSettings({ encodeQuality: 'ultra' }).encodeQuality, 'balanced');
  assert.equal(readSettings({ maxHeight: 1440, skipIntroMode: 'smart', codecPreference: 'modern', encodeQuality: 'high' }).encodeQuality, 'high');
});

test('planTracks ranks video by codecPreference, handles 480p/1440p caps, ranks audio by channels/bandwidth, and exposes detailLabel', () => {
  const dashParsed = {
    videoTracks: [
      { id: '1440_avc', height: 1440, frameRate: 30, bandwidth: 6000000, codecs: 'avc1.64002a', qualityLabel: '1440p', detailLabel: '1440p · H.264 · 6.0 Mbps' },
      { id: '1080_avc_30', height: 1080, frameRate: 30, bandwidth: 5000000, codecs: 'avc1.640028', qualityLabel: '1080p', detailLabel: '1080p · H.264 · 5.0 Mbps' },
      { id: '1080_hevc_30', height: 1080, frameRate: 30, bandwidth: 4200000, codecs: 'hvc1.1.6.L120', qualityLabel: '1080p', detailLabel: '1080p · HEVC · 4.2 Mbps' },
      { id: '1080_vp9_60', height: 1080, frameRate: 60, bandwidth: 3500000, codecs: 'vp09.00.41.08', qualityLabel: '1080p', detailLabel: '1080p60 · VP9 · 3.5 Mbps' },
      { id: '1080_av1_30', height: 1080, frameRate: 30, bandwidth: 3000000, codecs: 'av01.0.08M.08', qualityLabel: '1080p', detailLabel: '1080p · AV1 · 3.0 Mbps' },
      { id: '480_avc', height: 480, frameRate: 30, bandwidth: 1000000, codecs: 'avc1.4d401f', qualityLabel: '480p' }
    ],
    audioTracks: [
      { id: 'en_stereo_128', lang: 'en', channels: 2, bandwidth: 128000 },
      { id: 'en_51_384', lang: 'en', channels: 6, bandwidth: 384000 },
      { id: 'en_stereo_256', lang: 'en', channels: 2, bandwidth: 256000 },
      { id: 'ja_stereo_128', lang: 'ja', channels: 2, bandwidth: 128000 },
      { id: 'ja_stereo_256', lang: 'ja', channels: 2, bandwidth: 256000 }
    ]
  };

  // 1440p cap picks 1440p track and exposes detailLabel
  const cap1440 = planTracks('dash', dashParsed, {}, normalizeSettings({ maxHeight: 1440 }));
  assert.equal(cap1440.videoTrackId, '1440_avc');
  assert.equal(cap1440.qualityLabel, '1440p');
  assert.equal(cap1440.detailLabel, '1440p · H.264 · 6.0 Mbps');
  // Audio prefers 6ch 5.1 over stereo
  assert.equal(cap1440.audioTrackId, 'en_51_384');

  // 480p cap picks 480p; strict cap throws if nothing fits
  const cap480 = planTracks('dash', dashParsed, {}, normalizeSettings({ maxHeight: 480 }));
  assert.equal(cap480.videoTrackId, '480_avc');
  assert.throws(
    () => planTracks('dash', { videoTracks: [dashParsed.videoTracks[0]] }, {}, normalizeSettings({ maxHeight: 480 })),
    /resolution limit/
  );

  // 'auto' at 1080p: prefers 60fps (>= 48) over 30fps
  const auto1080 = planTracks('dash', dashParsed, {}, normalizeSettings({ maxHeight: 1080, codecPreference: 'auto' }));
  assert.equal(auto1080.videoTrackId, '1080_vp9_60');

  // 'auto' among same fps tier: HEVC 4.2M * 1.35 = 5.67M beats H.264 5.0M * 1.0 = 5.0M
  const no60 = { ...dashParsed, videoTracks: dashParsed.videoTracks.filter(v => v.id !== '1080_vp9_60') };
  const autoEff = planTracks('dash', no60, {}, normalizeSettings({ maxHeight: 1080, codecPreference: 'auto' }));
  assert.equal(autoEff.videoTrackId, '1080_hevc_30');

  // 'compat' at 1080p: prefers H.264 even over 60fps VP9/HEVC/AV1
  const compat1080 = planTracks('dash', dashParsed, {}, normalizeSettings({ maxHeight: 1080, codecPreference: 'compat' }));
  assert.equal(compat1080.videoTrackId, '1080_avc_30');

  // 'modern' at 1080p: prefers AV1 > HEVC > VP9 > H.264
  const modern1080 = planTracks('dash', dashParsed, {}, normalizeSettings({ maxHeight: 1080, codecPreference: 'modern' }));
  assert.equal(modern1080.videoTrackId, '1080_av1_30');

  // Language-matched audio prefers higher bandwidth when channels tie
  const jaPick = planTracks('dash', dashParsed, {}, normalizeSettings({ audioLanguage: 'ja' }));
  assert.equal(jaPick.audioTrackId, 'ja_stereo_256');

  // HLS default language audio picks higher channels within default language without jumping languages
  const hlsAudioParsed = {
    variants: [{ url: 'https://example.test/v.m3u8', height: 1080, audioGroupId: 'a', audioUri: 'https://example.test/en2.m3u8' }],
    audioTracks: [
      { groupId: 'a', language: 'en', isDefault: true, channels: 2, bandwidth: 128000, uri: 'https://example.test/en2.m3u8' },
      { groupId: 'a', language: 'en', isDefault: false, channels: 6, bandwidth: 384000, uri: 'https://example.test/en51.m3u8' },
      { groupId: 'a', language: 'es', isDefault: false, channels: 8, bandwidth: 512000, uri: 'https://example.test/es71.m3u8' }
    ]
  };
  const hlsDefault = planTracks('hls', hlsAudioParsed, {}, normalizeSettings({}));
  assert.equal(hlsDefault.audioUrl, 'https://example.test/en51.m3u8');
});

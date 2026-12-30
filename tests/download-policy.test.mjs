import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings, planTracks } from '../background/download-policy.js';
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

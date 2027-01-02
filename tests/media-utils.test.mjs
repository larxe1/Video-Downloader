import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQualityDetailLabel,
  classifyHlsPlaylistRole,
  classifyMediaRequest,
  cleanVideoTitle,
  estimateHlsBytes,
  extractAudioBitrateHint,
  formatBytes,
  formatCodecFamily,
  formatDuration,
  getDedupeKey,
  getHlsAssetGroupKey,
  getNameFromUrl,
  isGenericTitle,
  parseContentDispositionFilename,
  parseM3u8,
  pickVideoThumbnail,
  reconcileHlsItems,
  sanitizeFilename,
  sanitizeThumbnailUrl
} from '../background/media-utils.js';

test('classifyMediaRequest detects direct MP4 and parses 206 Content-Range size', () => {
  const result = classifyMediaRequest({
    url: 'https://cdn.example.com/videos/clip.mp4?token=abc',
    contentType: 'video/mp4',
    contentLength: 65536,
    contentRange: 'bytes 0-65535/15482910'
  });

  assert.equal(result.kind, 'direct');
  assert.equal(result.ext, 'mp4');
  assert.equal(result.formatLabel, 'MP4');
  assert.equal(result.sizeBytes, 15482910);
});

test('classifyMediaRequest detects video files served as octet-stream', () => {
  const result = classifyMediaRequest({
    url: 'https://cdn.example.com/media/movie.webm',
    contentType: 'application/octet-stream',
    contentLength: 2_500_000
  });

  assert.equal(result.kind, 'direct');
  assert.equal(result.ext, 'webm');
  assert.equal(result.formatLabel, 'WEBM');
});

test('classifyMediaRequest detects HLS .m3u8 and DASH .mpd streams', () => {
  const hls = classifyMediaRequest({
    url: 'https://stream.example.com/live/master.m3u8?hdnea=123',
    contentType: 'application/vnd.apple.mpegurl'
  });
  assert.equal(hls.kind, 'hls');
  assert.equal(hls.formatLabel, 'HLS');

  const dash = classifyMediaRequest({
    url: 'https://stream.example.com/dash/manifest.mpd',
    contentType: 'application/dash+xml'
  });
  assert.equal(dash.kind, 'dash');
  assert.equal(dash.formatLabel, 'DASH');
});

test('classifyMediaRequest ignores HLS segments, tiny probes, blob URLs, and HTML', () => {
  assert.equal(
    classifyMediaRequest({
      url: 'https://stream.example.com/seg-001.ts',
      contentType: 'video/mp2t',
      contentLength: 400_000
    }),
    null
  );

  assert.equal(
    classifyMediaRequest({
      url: 'https://stream.example.com/chunk-002.m4s',
      contentType: 'video/iso.segment',
      contentLength: 200_000
    }),
    null
  );

  assert.equal(
    classifyMediaRequest({
      url: 'https://cdn.example.com/probe.mp4',
      contentType: 'video/mp4',
      contentLength: 1024
    }),
    null
  );

  assert.equal(
    classifyMediaRequest({
      url: 'blob:https://example.com/1234',
      contentType: 'video/mp4'
    }),
    null
  );
});

test('getDedupeKey strips volatile byte-range parameters while preserving auth tokens', () => {
  const a = getDedupeKey('https://cdn.example.com/video.mp4?token=xyz&bytestart=0&byteend=65535');
  const b = getDedupeKey('https://cdn.example.com/video.mp4?token=xyz&bytestart=65536&byteend=131071');
  assert.equal(a, b);
  assert.equal(a, 'https://cdn.example.com/video.mp4?token=xyz');
});

test('sanitizeFilename cleans Windows invalid chars, reserved names, and duplicate extensions', () => {
  assert.equal(
    sanitizeFilename('My: Cool / Video? *2026*.mp4', 'mp4', 'Video Downloader'),
    'Video Downloader/My Cool Video 2026.mp4'
  );
  assert.equal(sanitizeFilename('CON', 'mp4'), 'CON_video.mp4');
  assert.equal(sanitizeFilename('   ', 'webm'), 'video.webm');
});

test('parseM3u8 parses master playlist variants sorted highest resolution first', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"
high/index.m3u8
`;
  const parsed = parseM3u8(master, 'https://cdn.example.com/video/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].qualityLabel, '1080p');
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/video/high/index.m3u8');
  assert.equal(parsed.variants[0].hasSeparateAudio, true);
  assert.equal(parsed.variants[1].qualityLabel, '360p');
});

test('parseM3u8 parses fMP4 media playlist with EXT-X-MAP and AES-128 key', () => {
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key",IV=0x0000000000000000000000000000000A
#EXTINF:6.0,
seg10.m4s
#EXTINF:5.5,
seg11.m4s
#EXT-X-ENDLIST
`;
  const parsed = parseM3u8(media, 'https://cdn.example.com/video/high/index.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.container, 'mp4');
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.initSegmentUri, 'https://cdn.example.com/video/high/init.mp4');
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].sequence, 10);
  assert.equal(parsed.segments[0].key.uri, 'https://cdn.example.com/video/high/keys/enc.key');
  assert.equal(parsed.totalDuration, 11.5);
});

test('parseM3u8 flags SAMPLE-AES as DRM protected', () => {
  const drmMedia = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://license"
#EXTINF:4.0,
seg1.ts
#EXT-X-ENDLIST
`;
  const parsed = parseM3u8(drmMedia, 'https://cdn.example.com/drm/index.m3u8');
  assert.equal(parsed.drmProtected, true);
});

test('formatBytes and formatDuration produce clean labels', () => {
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(25 * 1024 * 1024), '25 MB');
  assert.equal(formatDuration(125), '2:05');
  assert.equal(formatDuration(3665), '1:01:05');
});

test('sanitizeThumbnailUrl accepts valid http(s) and data:image/ URLs and trims whitespace', () => {
  assert.equal(
    sanitizeThumbnailUrl('  https://cdn.example.com/thumb.jpg?w=320  '),
    'https://cdn.example.com/thumb.jpg?w=320'
  );
  assert.equal(
    sanitizeThumbnailUrl('http://cdn.example.com/poster.png'),
    'http://cdn.example.com/poster.png'
  );
  const dataJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
  assert.equal(sanitizeThumbnailUrl(` ${dataJpeg} `), dataJpeg);
});

test('sanitizeThumbnailUrl rejects unsafe schemes, invalid inputs, and oversized URLs', () => {
  assert.equal(sanitizeThumbnailUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeThumbnailUrl('JAVASCRIPT:alert(1)'), null);
  assert.equal(sanitizeThumbnailUrl('blob:https://example.com/1234-5678'), null);
  assert.equal(sanitizeThumbnailUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeThumbnailUrl('file:///C:/secret.png'), null);
  assert.equal(sanitizeThumbnailUrl('/relative/thumb.jpg'), null);
  assert.equal(sanitizeThumbnailUrl(''), null);
  assert.equal(sanitizeThumbnailUrl('   '), null);
  assert.equal(sanitizeThumbnailUrl(null), null);
  assert.equal(sanitizeThumbnailUrl(undefined), null);
  assert.equal(sanitizeThumbnailUrl(12345), null);

  const validHttpMax = `https://cdn.example.com/${'a'.repeat(2048 - 'https://cdn.example.com/'.length)}`;
  assert.equal(validHttpMax.length, 2048);
  assert.equal(sanitizeThumbnailUrl(validHttpMax), validHttpMax);
  assert.equal(sanitizeThumbnailUrl(`${validHttpMax}x`), null);

  const dataPrefix = 'data:image/jpeg;base64,';
  const validDataMax = `${dataPrefix}${'A'.repeat(40000 - dataPrefix.length)}`;
  assert.equal(validDataMax.length, 40000);
  assert.equal(sanitizeThumbnailUrl(validDataMax), validDataMax);
  assert.equal(sanitizeThumbnailUrl(`${validDataMax}A`), null);
});

test('pickVideoThumbnail follows priority order and skips unsafe/invalid candidates', () => {
  const fullMeta = {
    activeMeta: {
      poster: 'https://cdn.example.com/active-poster.jpg',
      frameThumbnail: 'data:image/jpeg;base64,ACTIVEFRAME'
    },
    pageThumbnail: 'https://cdn.example.com/og-image.jpg'
  };

  assert.equal(
    pickVideoThumbnail(
      {
        poster: 'https://cdn.example.com/item-poster.jpg',
        frameThumbnail: 'data:image/jpeg;base64,ITEMFRAME'
      },
      fullMeta
    ),
    'https://cdn.example.com/item-poster.jpg'
  );

  assert.equal(
    pickVideoThumbnail(
      {
        poster: 'javascript:alert(1)',
        frameThumbnail: 'data:image/jpeg;base64,ITEMFRAME'
      },
      fullMeta
    ),
    'data:image/jpeg;base64,ITEMFRAME'
  );

  assert.equal(
    pickVideoThumbnail(
      {
        poster: null,
        frameThumbnail: 'blob:https://example.com/frame'
      },
      fullMeta
    ),
    'https://cdn.example.com/active-poster.jpg'
  );

  assert.equal(
    pickVideoThumbnail(
      {},
      {
        activeMeta: {
          poster: '',
          frameThumbnail: 'data:image/jpeg;base64,ACTIVEFRAME'
        },
        pageThumbnail: 'https://cdn.example.com/og-image.jpg'
      }
    ),
    'data:image/jpeg;base64,ACTIVEFRAME'
  );

  assert.equal(
    pickVideoThumbnail(
      {},
      {
        activeMeta: {
          poster: null,
          frameThumbnail: null
        },
        pageThumbnail: 'https://cdn.example.com/og-image.jpg'
      }
    ),
    'https://cdn.example.com/og-image.jpg'
  );

  assert.equal(pickVideoThumbnail(null, null), null);
});

test('estimateHlsBytes computes rounded bytes for valid inputs and returns null for invalid inputs', () => {
  assert.equal(estimateHlsBytes(800_000, 10), 1_000_000);
  assert.equal(estimateHlsBytes(1_000_000, 3.5), 437_500);
  assert.equal(estimateHlsBytes(500_001, 1), 62_500);

  assert.equal(estimateHlsBytes(0, 10), null);
  assert.equal(estimateHlsBytes(800_000, 0), null);
  assert.equal(estimateHlsBytes(-800_000, 10), null);
  assert.equal(estimateHlsBytes(800_000, -10), null);
  assert.equal(estimateHlsBytes(null, 10), null);
  assert.equal(estimateHlsBytes(800_000, null), null);
  assert.equal(estimateHlsBytes(undefined, 10), null);
  assert.equal(estimateHlsBytes(NaN, 10), null);
  assert.equal(estimateHlsBytes(800_000, NaN), null);
  assert.equal(estimateHlsBytes(Infinity, 10), null);
  assert.equal(estimateHlsBytes(800_000, Infinity), null);
  assert.equal(estimateHlsBytes('800000', 10), null);
});

test('classifyMediaRequest accepts application/mp4, application/x-mp4, and text/plain or octet-stream manifests', () => {
  const appMp4 = classifyMediaRequest({
    url: 'https://cdn.example.com/stream/video',
    contentType: 'application/mp4',
    contentLength: 500_000
  });
  assert.equal(appMp4.kind, 'direct');
  assert.equal(appMp4.ext, 'mp4');

  const xMp4 = classifyMediaRequest({
    url: 'https://cdn.example.com/stream/video2',
    contentType: 'application/x-mp4',
    contentLength: 500_000
  });
  assert.equal(xMp4.kind, 'direct');
  assert.equal(xMp4.ext, 'mp4');

  const textM3u8 = classifyMediaRequest({
    url: 'https://cdn.example.com/live/playlist.m3u8',
    contentType: 'text/plain; charset=utf-8'
  });
  assert.equal(textM3u8.kind, 'hls');

  const binMpd = classifyMediaRequest({
    url: 'https://cdn.example.com/dash/manifest.mpd',
    contentType: 'application/octet-stream'
  });
  assert.equal(binMpd.kind, 'dash');
});

test('getDedupeKey strips expanded volatile params while preserving auth tokens', () => {
  const a = getDedupeKey('https://cdn.example.com/seg?token=secret&start=0&end=1000&sq=1&rn=2&rbuf=3&cb=999');
  const b = getDedupeKey('https://cdn.example.com/seg?token=secret&start=1001&end=2000&sq=2&rn=5&rbuf=0&cb=111');
  assert.equal(a, b);
  assert.equal(a, 'https://cdn.example.com/seg?token=secret');
});

test('parseM3u8 resolves audioTracks flags and variant audioUri preference', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",LANGUAGE="es",DEFAULT=NO,AUTOSELECT=NO,URI="audio/es.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/main.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud2",NAME="AutoOnly",LANGUAGE="fr",DEFAULT=NO,AUTOSELECT=YES,URI="audio/fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aud"
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480,AUDIO="aud2"
480p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
360p.m3u8
`;
  const parsed = parseM3u8(master, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(parsed.audioTracks.length, 4);
  assert.equal(parsed.audioTracks[0].isDefault, false);
  assert.equal(parsed.audioTracks[2].isDefault, true);
  assert.equal(parsed.audioTracks[2].autoselect, true);

  assert.equal(parsed.variants[0].audioUri, 'https://cdn.example.com/hls/audio/main.m3u8');
  assert.equal(parsed.variants[1].audioUri, 'https://cdn.example.com/hls/audio/fr.m3u8');
  assert.equal(parsed.variants[2].audioUri, null);
  assert.equal(parsed.variants[2].hasSeparateAudio, false);
});

test('parseM3u8 does not false-positive DRM when FairPlay SAMPLE-AES coexists with AES-128 or NONE', () => {
  const dualAes = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay",KEYFORMAT="com.apple.streamingkeydelivery"
#EXT-X-KEY:METHOD=AES-128,URI="keys/aes.key"
#EXTINF:5.0,
seg1.ts
#EXTINF:5.0,
seg2.ts
#EXT-X-ENDLIST
`;
  const parsedAes = parseM3u8(dualAes, 'https://cdn.example.com/v/index.m3u8');
  assert.equal(parsedAes.drmProtected, false);
  assert.equal(parsedAes.segments[0].drmProtected, false);
  assert.equal(parsedAes.segments[0].key.method, 'AES-128');
  assert.equal(parsedAes.segments[1].drmProtected, false);

  const dualNone = `#EXTM3U
#EXT-X-KEY:METHOD=NONE
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:4.0,
seg1.ts
#EXT-X-ENDLIST
`;
  const parsedNone = parseM3u8(dualNone, 'https://cdn.example.com/v/index.m3u8');
  assert.equal(parsedNone.drmProtected, false);
  assert.equal(parsedNone.segments[0].drmProtected, false);
  assert.equal(parsedNone.segments[0].key, null);

  const mixedDrm = `#EXTM3U
#EXT-X-KEY:METHOD=NONE
#EXTINF:4.0,
intro.ts
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay"
#EXTINF:6.0,
protected.ts
#EXT-X-ENDLIST
`;
  const parsedMixed = parseM3u8(mixedDrm, 'https://cdn.example.com/v/index.m3u8');
  assert.equal(parsedMixed.drmProtected, true);
  assert.equal(parsedMixed.segments[0].drmProtected, false);
  assert.equal(parsedMixed.segments[1].drmProtected, true);
});

test('parseM3u8 parses BYTERANGE carry-forward, DISCONTINUITY partIndex, and per-segment EXT-X-MAP', () => {
  const playlist = `#EXTM3U
#EXT-X-MAP:URI="init1.mp4",BYTERANGE="700@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@700
media.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:1500
media.mp4
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init2.mp4",BYTERANGE="650@0"
#EXTINF:5.0,
#EXT-X-BYTERANGE:2000@0
ad.mp4
#EXT-X-ENDLIST
`;
  const parsed = parseM3u8(playlist, 'https://cdn.example.com/fmp4/index.m3u8');
  assert.equal(parsed.hasDiscontinuities, true);
  assert.equal(parsed.initSegmentUri, 'https://cdn.example.com/fmp4/init1.mp4');
  assert.equal(parsed.container, 'mp4');
  assert.equal(parsed.segments.length, 3);

  assert.deepEqual(parsed.segments[0].byteRange, { length: 1000, offset: 700 });
  assert.equal(parsed.segments[0].partIndex, 0);
  assert.deepEqual(parsed.segments[0].initSegment, {
    uri: 'https://cdn.example.com/fmp4/init1.mp4',
    byteRange: { length: 700, offset: 0 }
  });

  // Omitted @offset carries forward prevOffset + prevLength on same URI
  assert.deepEqual(parsed.segments[1].byteRange, { length: 1500, offset: 1700 });
  assert.equal(parsed.segments[1].partIndex, 0);

  // Discontinuity increments partIndex and updates per-segment initSegment
  assert.equal(parsed.segments[2].partIndex, 1);
  assert.deepEqual(parsed.segments[2].byteRange, { length: 2000, offset: 0 });
  assert.deepEqual(parsed.segments[2].initSegment, {
    uri: 'https://cdn.example.com/fmp4/init2.mp4',
    byteRange: { length: 650, offset: 0 }
  });
});

test('parseM3u8 parses Twitter-style master playlist with separate audio renditions and video-only codecs fallback', () => {
  const twitterMaster = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-32000",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="https://video.twimg.com/ext_tw_video/123456/pu/pl/mp4a/32000/abc.m3u8?tag=12"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-64000",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="https://video.twimg.com/ext_tw_video/123456/pu/pl/mp4a/64000/def.m3u8?tag=12"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-128000",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="https://video.twimg.com/ext_tw_video/123456/pu/pl/mp4a/128000/ghi.m3u8?tag=12"
#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2",AUDIO="audio-128000"
https://video.twimg.com/ext_tw_video/123456/pu/pl/avc1/720x1280/v720.m3u8?tag=12
#EXT-X-STREAM-INF:BANDWIDTH=832000,RESOLUTION=640x360,CODECS="avc1.4d001f"
https://video.twimg.com/ext_tw_video/123456/pu/pl/avc1/360x640/v360.m3u8?tag=12
`;
  const parsed = parseM3u8(twitterMaster, 'https://video.twimg.com/ext_tw_video/123456/pu/pl/master.m3u8?tag=12');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].hasSeparateAudio, true);
  assert.equal(
    parsed.variants[0].audioUri,
    'https://video.twimg.com/ext_tw_video/123456/pu/pl/mp4a/128000/ghi.m3u8?tag=12'
  );
  // Video-only CODECS without AUDIO attribute falls back to default audio rendition
  assert.equal(parsed.variants[1].hasSeparateAudio, true);
  assert.equal(
    parsed.variants[1].audioUri,
    'https://video.twimg.com/ext_tw_video/123456/pu/pl/mp4a/32000/abc.m3u8?tag=12'
  );
});

test('parseM3u8 detects raw ADTS .aac media playlists as container aac', () => {
  const aacPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:5.0,
seg0.aac
#EXTINF:5.0,
seg1.aac
#EXT-X-ENDLIST
`;
  const parsed = parseM3u8(aacPlaylist, 'https://cdn.example.com/hls/audio/index.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.container, 'aac');
  assert.equal(classifyHlsPlaylistRole('https://cdn.example.com/hls/audio/index.m3u8', parsed), 'audio');
});

test('classifyHlsPlaylistRole, getHlsAssetGroupKey, and reconcileHlsItems clean up Twitter split playlists', () => {
  const masterUrl = 'https://video.twimg.com/ext_tw_video/999/pu/pl/master.m3u8?tag=12';
  const childVideoUrl = 'https://video.twimg.com/ext_tw_video/999/pu/pl/avc1/720x1280/v720.m3u8?tag=12';
  const childAudioLowUrl = 'https://video.twimg.com/ext_tw_video/999/pu/pl/mp4a/64000/a64.m3u8?tag=12';
  const childAudioHighUrl = 'https://video.twimg.com/ext_tw_video/999/pu/pl/mp4a/128000/a128.m3u8?tag=12';

  assert.equal(classifyHlsPlaylistRole(childVideoUrl), 'video');
  assert.equal(classifyHlsPlaylistRole(childAudioHighUrl), 'audio');
  assert.equal(extractAudioBitrateHint(childAudioHighUrl), 128000);
  assert.equal(
    getHlsAssetGroupKey(childVideoUrl),
    'https://video.twimg.com/ext_tw_video/999/pu/pl'
  );
  assert.equal(
    getHlsAssetGroupKey(childAudioHighUrl),
    'https://video.twimg.com/ext_tw_video/999/pu/pl'
  );

  const relations = {
    [getDedupeKey(childVideoUrl)]: {
      masterDedupeKey: getDedupeKey(masterUrl),
      role: 'video',
      audioUri: childAudioHighUrl
    },
    [getDedupeKey(childAudioHighUrl)]: {
      masterDedupeKey: getDedupeKey(masterUrl),
      role: 'audio',
      audioUri: childAudioHighUrl
    }
  };

  // Case 1: Master present -> hides child video & audio playlists, keeps master
  const withMaster = reconcileHlsItems(
    [
      { kind: 'hls', url: masterUrl, dedupeKey: getDedupeKey(masterUrl), isMasterPlaylist: true, hasSeparateAudio: true, audioUrl: childAudioHighUrl },
      { kind: 'hls', url: childVideoUrl, dedupeKey: getDedupeKey(childVideoUrl) },
      { kind: 'hls', url: childAudioHighUrl, dedupeKey: getDedupeKey(childAudioHighUrl) }
    ],
    relations
  );
  assert.equal(withMaster.length, 1);
  assert.equal(withMaster[0].url, masterUrl);

  // Case 2: Master absent (e.g. SPA navigation cleared master) -> hides audio-only, keeps child video & attaches highest-bitrate audioUrl
  const withoutMaster = reconcileHlsItems(
    [
      { kind: 'hls', url: childVideoUrl, dedupeKey: getDedupeKey(childVideoUrl) },
      { kind: 'hls', url: childAudioLowUrl, dedupeKey: getDedupeKey(childAudioLowUrl) },
      { kind: 'hls', url: childAudioHighUrl, dedupeKey: getDedupeKey(childAudioHighUrl) }
    ],
    {}
  );
  assert.equal(withoutMaster.length, 1);
  assert.equal(withoutMaster[0].url, childVideoUrl);
  assert.equal(withoutMaster[0].hasSeparateAudio, true);
  assert.equal(withoutMaster[0].audioUrl, childAudioHighUrl);
});

test('isGenericTitle flags empty, nav/player boilerplate, hostnames, and numeric/hex/UUID strings', () => {
  for (const generic of [
    '',
    '   ',
    null,
    undefined,
    'Home',
    'Explore',
    'Search',
    'Notifications',
    'Messages',
    'Bookmarks',
    'Profile',
    'For You',
    'Following',
    'X',
    'Twitter',
    'RedGIFs',
    'Watch',
    'Video',
    'Videos',
    'Playlist',
    'Master',
    'Index',
    'Manifest',
    'Chunklist',
    'Stream',
    'Media',
    'Untitled',
    'Audio',
    'Clip',
    'Video Player',
    'Embedded video',
    'Play',
    '(3) Home / X',
    '• Notifications / Twitter',
    'x.com',
    'twitter.com',
    'redgifs.com',
    'video.twimg.com',
    'media.redgifs.com',
    '1234567890',
    'abcdef0123456789',
    '550e8400-e29b-41d4-a716-446655440000'
  ]) {
    assert.equal(isGenericTitle(generic), true, `Expected generic: ${String(generic)}`);
  }

  for (const real of [
    'Author Name - Launch demo walkthrough',
    'Tall Graceful Fox',
    'How to bake sourdough bread',
    'cats.webm',
    'My Cool Video 2026',
    'Cafe Tour in Tokyo',
    'Fade to Black Live'
  ]) {
    assert.equal(isGenericTitle(real), false, `Expected non-generic: ${real}`);
  }
});

test('cleanVideoTitle normalizes Twitter/X, badges, URLs, site suffixes, smart quotes, and length', () => {
  assert.equal(
    cleanVideoTitle('(3) Jane Doe on X: "Watch this launch https://t.co/abc123" / X'),
    'Jane Doe - Watch this launch'
  );
  assert.equal(
    cleanVideoTitle('[12+] John Smith on Twitter: \u201cHello world\u201d / Twitter'),
    'John Smith - Hello world'
  );
  assert.equal(
    cleanVideoTitle('• Author on X: "https://t.co/onlylink" / X'),
    'Author'
  );
  assert.equal(
    cleanVideoTitle('Tall Graceful Fox | RedGIFs'),
    'Tall Graceful Fox'
  );
  assert.equal(
    cleanVideoTitle('Tall Graceful Fox - Redgifs'),
    'Tall Graceful Fox'
  );
  assert.equal(
    cleanVideoTitle('Big Buck Bunny - YouTube'),
    'Big Buck Bunny'
  );
  assert.equal(
    cleanVideoTitle('Cool highlight\n\nwith   extra\tspaces https://example.com/share/123 - Reddit'),
    'Cool highlight with extra spaces'
  );
  assert.equal(cleanVideoTitle('  "   "  '), '');
  assert.equal(cleanVideoTitle('https://t.co/onlylink'), '');

  const longTitle =
    'Breaking news announcement covering an extremely detailed walkthrough of rocket propulsion systems and orbital mechanics';
  const cleanedLong = cleanVideoTitle(longTitle);
  assert.ok(cleanedLong.length <= 90, `Expected <= 90 chars, got ${cleanedLong.length}: ${cleanedLong}`);
  assert.ok(!cleanedLong.endsWith(' '), 'Should not end with whitespace');
  assert.ok(longTitle.startsWith(cleanedLong), 'Should truncate cleanly at a word boundary');
});

test('getNameFromUrl splits PascalCase RedGifs slugs and skips meaningless HLS path segments', () => {
  assert.equal(
    getNameFromUrl('https://www.redgifs.com/watch/TallGracefulFox'),
    'Tall Graceful Fox'
  );
  assert.equal(
    getNameFromUrl('https://media.redgifs.com/TallGracefulFox-mobile.mp4'),
    'Tall Graceful Fox'
  );
  assert.equal(
    getNameFromUrl('https://media.redgifs.com/TallGracefulFox-silent.mp4'),
    'Tall Graceful Fox'
  );
  assert.equal(
    getNameFromUrl('https://media.redgifs.com/TallGracefulFox-poster.jpg'),
    'Tall Graceful Fox'
  );
  assert.equal(
    getNameFromUrl('https://cdn.example.com/shows/nature-documentary/master.m3u8'),
    'nature documentary'
  );
  assert.equal(
    getNameFromUrl('https://cdn.example.com/clips/camelCaseDemo/hls/playlist.m3u8'),
    'camel Case Demo'
  );
  assert.equal(
    getNameFromUrl('https://video.twimg.com/ext_tw_video/1234567890/pu/pl/avc1/1280x720/playlist.m3u8'),
    'video.twimg.com'
  );
  assert.equal(
    getNameFromUrl('https://cdn.example.com/movies/big_buck_bunny.mp4'),
    'big buck bunny'
  );
});

test('sanitizeFilename normalizes smart quotes/dashes and truncates cleanly at word boundaries', () => {
  assert.equal(
    sanitizeFilename('\u201cHero\u2019s Journey\u201d \u2014 Part 1', 'mp4'),
    "Hero's Journey - Part 1.mp4"
  );

  const longRaw =
    'A remarkably comprehensive documentary explaining modern distributed systems architecture, consensus algorithms, and fault tolerance';
  const result = sanitizeFilename(longRaw, 'mp4');
  assert.ok(result.endsWith('.mp4'));
  const stem = result.slice(0, -4);
  assert.ok(stem.length <= 100, `Expected stem <= 100 chars, got ${stem.length}: ${stem}`);
  assert.ok(!/[.,;:!?\-\s]$/.test(stem), `Should not end with trailing punctuation: "${stem}"`);
  assert.ok(longRaw.startsWith(stem), `Expected word-boundary prefix, got: "${stem}"`);
});

test('cleanVideoTitle dynamically strips siteName, hostname stem, and generic watch suffixes', () => {
  assert.equal(
    cleanVideoTitle('Mountain Bike Run | ExampleSite', { siteName: 'ExampleSite' }),
    'Mountain Bike Run'
  );
  assert.equal(
    cleanVideoTitle('Sunset Timelapse - example.com', { pageUrl: 'https://www.example.com/watch/42' }),
    'Sunset Timelapse'
  );
  assert.equal(
    cleanVideoTitle('Coastal Drone Footage | MyCoolTube', { pageUrl: 'https://video.mycooltube.co.uk/v/99' }),
    'Coastal Drone Footage'
  );
  assert.equal(
    cleanVideoTitle('Epic Skate Session - Watch Free HD | SkateHub', {
      pageUrl: 'https://skatehub.io/clip/1',
      siteName: 'SkateHub'
    }),
    'Epic Skate Session'
  );
  // Backward compatible when options omitted
  assert.equal(
    cleanVideoTitle('Original Title | CustomBrand'),
    'Original Title | CustomBrand'
  );
});

test('parseContentDispositionFilename handles RFC 5987, quotes, traversal, control chars, and generics', () => {
  assert.equal(
    parseContentDispositionFilename("attachment; filename*=UTF-8''Cafe%20Tour%20%284K%29.mp4"),
    'Cafe Tour (4K)'
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename="fallback.mp4"; filename*=utf-8\'en\'Don%27t%20Blink.webm'),
    "Don't Blink"
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename="../../secret/Summer Trip.mp4"'),
    'Summer Trip'
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename="bad\u0007control\tname.mkv"'),
    'bad control name'
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename*=UTF-8\'\'%E0%A4%A; filename="Fallback Clip.mp4"'),
    'Fallback Clip'
  );
  assert.equal(parseContentDispositionFilename('attachment; filename="video.mp4"'), '');
  assert.equal(parseContentDispositionFilename('attachment; filename="123456.mp4"'), '');
  assert.equal(parseContentDispositionFilename(''), '');
  assert.equal(parseContentDispositionFilename(null), '');
});

test('pickVideoThumbnail defers intro-tagged frameThumbnail behind posters and pageThumbnail', () => {
  const introItem = {
    poster: null,
    frameThumbnail: 'data:image/webp;base64,INTROFRAME',
    isIntroFrame: true
  };
  const metaWithPageThumb = {
    activeMeta: {
      poster: 'https://cdn.example.com/active-poster.jpg',
      frameThumbnail: 'data:image/webp;base64,ACTIVEINTRO',
      isIntroFrame: true
    },
    pageThumbnail: 'https://cdn.example.com/jsonld-thumb.jpg'
  };

  // activeMeta poster beats intro item frame
  assert.equal(
    pickVideoThumbnail(introItem, metaWithPageThumb),
    'https://cdn.example.com/active-poster.jpg'
  );

  // pageThumbnail beats intro frame when no posters exist
  assert.equal(
    pickVideoThumbnail(introItem, {
      activeMeta: {
        poster: null,
        frameThumbnail: 'data:image/webp;base64,ACTIVEINTRO',
        isIntroFrame: true
      },
      pageThumbnail: 'https://cdn.example.com/jsonld-thumb.jpg'
    }),
    'https://cdn.example.com/jsonld-thumb.jpg'
  );

  // Intro frame still used when nothing else is valid
  assert.equal(
    pickVideoThumbnail(introItem, { pageThumbnail: 'javascript:alert(1)' }),
    'data:image/webp;base64,INTROFRAME'
  );

  // Non-intro frame retains normal priority over activeMeta.poster and pageThumbnail
  assert.equal(
    pickVideoThumbnail(
      {
        poster: null,
        frameThumbnail: 'data:image/webp;base64,POSTINTRO',
        isIntroFrame: false
      },
      metaWithPageThumb
    ),
    'data:image/webp;base64,POSTINTRO'
  );
});

test('formatCodecFamily and buildQualityDetailLabel format rich labels with backward compatibility', () => {
  assert.equal(formatCodecFamily('av01.0.08M.08,mp4a.40.2'), 'AV1');
  assert.equal(formatCodecFamily('hvc1.2.4.L150.B0'), 'HEVC');
  assert.equal(formatCodecFamily('hev1.1.6.L93.B0'), 'HEVC');
  assert.equal(formatCodecFamily('vp09.00.10.08'), 'VP9');
  assert.equal(formatCodecFamily('avc1.640028,mp4a.40.2'), 'H.264');
  assert.equal(formatCodecFamily('mp4a.40.2'), '');
  assert.equal(formatCodecFamily(''), '');

  assert.equal(
    buildQualityDetailLabel({
      height: 1080,
      frameRate: 59.94,
      hdr: true,
      codecFamily: 'HEVC',
      bandwidth: 6_400_000,
      qualityLabel: '1080p'
    }),
    '1080p60 HDR · HEVC · 6.4 Mbps'
  );

  assert.equal(
    buildQualityDetailLabel({
      height: 720,
      frameRate: 30,
      hdr: false,
      codecFamily: 'H.264',
      bandwidth: 950_000,
      qualityLabel: '720p'
    }),
    '720p · H.264 · 950 kbps'
  );

  // No high fps, hdr, codecFamily, or bandwidth -> unchanged qualityLabel
  assert.equal(
    buildQualityDetailLabel({
      height: 1080,
      frameRate: 30,
      hdr: false,
      codecFamily: '',
      bandwidth: 0,
      qualityLabel: '1080p'
    }),
    '1080p'
  );
});

test('parseM3u8 parses FRAME-RATE, VIDEO-RANGE, codecFamily, detailLabel, and audio CHANNELS/BANDWIDTH tie-breakers', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Stereo",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",BANDWIDTH=128000,URI="audio/en-2.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Surround",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="6/JOC",BANDWIDTH=384000,URI="audio/en-51.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Surround Low",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="6",BANDWIDTH=256000,URI="audio/en-51-low.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6400000,RESOLUTION=1920x1080,FRAME-RATE=59.94,VIDEO-RANGE=PQ,CODECS="hvc1.2.4.L150.B0,mp4a.40.2",AUDIO="aud"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=30,VIDEO-RANGE=SDR,CODECS="avc1.4d401f"
720p/index.m3u8
`;
  const parsed = parseM3u8(master, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(parsed.variants[0].qualityLabel, '1080p');
  assert.equal(parsed.variants[0].frameRate, 59.94);
  assert.equal(parsed.variants[0].hdr, true);
  assert.equal(parsed.variants[0].codecFamily, 'HEVC');
  assert.equal(parsed.variants[0].detailLabel, '1080p60 HDR · HEVC · 6.4 Mbps');
  // Prefers higher channels (6) and then higher bandwidth (384000) among equal DEFAULT/AUTOSELECT
  assert.equal(parsed.variants[0].audioUri, 'https://cdn.example.com/hls/audio/en-51.m3u8');

  assert.equal(parsed.variants[1].frameRate, 30);
  assert.equal(parsed.variants[1].hdr, false);
  assert.equal(parsed.variants[1].codecFamily, 'H.264');
  assert.equal(parsed.variants[1].detailLabel, '720p · H.264 · 2.0 Mbps');

  assert.equal(parsed.audioTracks[0].channels, 2);
  assert.equal(parsed.audioTracks[0].bandwidth, 128000);
  assert.equal(parsed.audioTracks[1].channels, 6);
  assert.equal(parsed.audioTracks[1].bandwidth, 384000);
});

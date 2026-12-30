import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseM3u8 } from '../background/media-utils.js';
import { parseMpd } from '../background/dash-utils.js';
import { loadSubtitle, SUBTITLE_LIMITS } from '../background/subtitles.js';

function makeResponse({
  body = '',
  status = 200,
  headers = {},
  url = '',
  redirected = false,
  useStream = false,
  bytes = null
} = {}) {
  const headerObj = new Headers(headers);
  if (useStream) {
    const data = bytes ?? new TextEncoder().encode(body);
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        if (data.byteLength === 0) {
          controller.close();
          return;
        }
        const chunkSize = 1024 * 64;
        for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
          if (cancelled) break;
          controller.enqueue(data.subarray(offset, Math.min(data.byteLength, offset + chunkSize)));
        }
        if (!cancelled) controller.close();
      },
      cancel() {
        cancelled = true;
      }
    });
    return {
      ok: status >= 200 && status < 300,
      status,
      url,
      redirected,
      headers: headerObj,
      body: stream
    };
  }

  const encoded = bytes ?? new TextEncoder().encode(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    redirected,
    headers: headerObj,
    body: null,
    async arrayBuffer() {
      return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    },
    async text() {
      return body;
    }
  };
}

async function withFakeFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// --- HLS parseM3u8 subtitleTracks ---

test('parseM3u8 extracts subtitleTracks and variant.subtitleGroupId while ignoring closed captions and unsafe URIs', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Spanish Forced",LANGUAGE="es",FORCED=YES,URI="subs/es.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Evil",LANGUAGE="xx",URI="javascript:alert(1)"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="DataUri",LANGUAGE="xx",URI="data:text/vtt,WEBVTT"
#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC1",LANGUAGE="en",INSTREAM-ID="CC1"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="subs"
720p/index.m3u8
`;
  const parsed = parseM3u8(master, 'https://cdn.example.com/video/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].subtitleGroupId, 'subs');
  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.subtitleTracks.length, 2);

  assert.equal(parsed.subtitleTracks[0].lang, 'en');
  assert.equal(parsed.subtitleTracks[0].label, 'English');
  assert.equal(parsed.subtitleTracks[0].url, 'https://cdn.example.com/video/subs/en.m3u8');
  assert.equal(parsed.subtitleTracks[0].groupId, 'subs');
  assert.equal(parsed.subtitleTracks[0].format, 'hls');
  assert.equal(parsed.subtitleTracks[0].isDefault, true);
  assert.equal(parsed.subtitleTracks[0].autoselect, true);
  assert.equal(parsed.subtitleTracks[0].forced, false);
  assert.ok(typeof parsed.subtitleTracks[0].id === 'string' && parsed.subtitleTracks[0].id.length > 0);

  assert.equal(parsed.subtitleTracks[1].lang, 'es');
  assert.equal(parsed.subtitleTracks[1].label, 'Spanish Forced');
  assert.equal(parsed.subtitleTracks[1].url, 'https://cdn.example.com/video/subs/es.m3u8');
  assert.equal(parsed.subtitleTracks[1].forced, true);
  assert.notEqual(parsed.subtitleTracks[0].id, parsed.subtitleTracks[1].id);
});

test('parseM3u8 bounds subtitleTracks count and returns empty array on media playlists', () => {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < 80; i++) {
    lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Lang ${i}",LANGUAGE="l${i}",URI="subs/sub_${i}.m3u8"`);
  }
  lines.push('#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,SUBTITLES="subs"');
  lines.push('v/index.m3u8');

  const master = parseM3u8(lines.join('\n'), 'https://cdn.example.com/master.m3u8');
  assert.equal(master.subtitleTracks.length, 64);

  const media = parseM3u8('#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n', 'https://cdn.example.com/v/index.m3u8');
  assert.deepEqual(media.subtitleTracks, []);
});

test('parseM3u8 detects direct .vtt/.srt subtitle URIs and loadSubtitle accepts direct VTT even if format is hls', async () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.vtt"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Spanish",LANGUAGE="es",URI="subs/es.srt"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",URI="subs/fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,SUBTITLES="subs"
720p/index.m3u8
`;
  const parsed = parseM3u8(master, 'https://cdn.example.com/video/master.m3u8');
  assert.equal(parsed.subtitleTracks[0].format, 'vtt');
  assert.equal(parsed.subtitleTracks[1].format, 'srt');
  assert.equal(parsed.subtitleTracks[2].format, 'hls');

  await withFakeFetch(
    () => makeResponse({
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nDirect HLS VTT\n',
      headers: { 'content-type': 'text/vtt' }
    }),
    async () => {
      const result = await loadSubtitle({
        url: 'https://cdn.example.com/video/subs/en.vtt',
        lang: 'en',
        format: 'hls'
      });
      assert.equal(result.lang, 'en');
      assert.equal(result.text, '1\n00:00:01,000 --> 00:00:03,000\nDirect HLS VTT\n');
    }
  );
});

// --- DASH parseMpd subtitleTracks ---

test('parseMpd extracts plain VTT and SRT subtitleTracks and skips TTML, WVTT MP4, DRM, and missing BaseURL', () => {
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S">
  <BaseURL>cdn/</BaseURL>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="v/init.mp4" media="v/seg_$Number$.m4s" />
      <Representation id="v720" width="1280" height="720" bandwidth="2000000" />
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <Label>English CC</Label>
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="caption" />
      <Representation id="sub_en">
        <BaseURL>subs/en.vtt</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="application/x-subrip" lang="fr">
      <Representation id="sub_fr" label="French">
        <BaseURL>subs/fr.srt</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="de">
      <Representation id="sub_no_base" />
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="application/ttml+xml" lang="it">
      <Representation id="sub_ttml">
        <BaseURL>subs/it.ttml</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="application/mp4" codecs="wvtt" lang="pt">
      <Representation id="sub_wvtt_mp4">
        <BaseURL>subs/pt.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="ja">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
      <Representation id="sub_drm">
        <BaseURL>subs/ja.vtt</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="es">
      <Representation id="sub_evil">
        <BaseURL>javascript:alert(1)</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseMpd(mpd, 'https://example.com/watch/manifest.mpd');
  assert.equal(parsed.videoTracks.length, 1);
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.subtitleTracks.length, 2);

  assert.deepEqual(parsed.subtitleTracks[0], {
    id: 'sub_en',
    lang: 'en',
    label: 'English CC',
    url: 'https://example.com/watch/cdn/subs/en.vtt',
    format: 'vtt',
    mimeType: 'text/vtt',
    kind: 'captions'
  });

  assert.deepEqual(parsed.subtitleTracks[1], {
    id: 'sub_fr',
    lang: 'fr',
    label: 'French',
    url: 'https://example.com/watch/cdn/subs/fr.srt',
    format: 'srt',
    mimeType: 'application/x-subrip'
  });
});

test('parseMpd supports static multi-segment plain VTT SegmentTemplate and skips live subtitle templates', () => {
  const staticMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT8S">
  <Period>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="en">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" media="subs/en_$Number$.vtt" />
      <Representation id="sub_seg_en" />
    </AdaptationSet>
  </Period>
</MPD>`;
  const parsed = parseMpd(staticMpd, 'https://example.com/dash/manifest.mpd');
  assert.equal(parsed.subtitleTracks.length, 1);
  assert.equal(parsed.subtitleTracks[0].url, 'https://example.com/dash/subs/en_1.vtt');
  assert.deepEqual(parsed.subtitleTracks[0].segments, [
    { uri: 'https://example.com/dash/subs/en_1.vtt', duration: 4 },
    { uri: 'https://example.com/dash/subs/en_2.vtt', duration: 4 }
  ]);

  const liveMpd = staticMpd.replace('type="static"', 'type="dynamic"');
  const liveParsed = parseMpd(liveMpd, 'https://example.com/dash/manifest.mpd');
  assert.deepEqual(liveParsed.subtitleTracks, []);

  const invalid = parseMpd('<not-mpd/>', 'https://example.com/manifest.mpd');
  assert.deepEqual(invalid.subtitleTracks, []);
});

// --- loadSubtitle ---

test('loadSubtitle normalizes standalone WebVTT with headers, comments, inline tags, and entities to SRT', async () => {
  const vtt = `\uFEFFWEBVTT - Example\r\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\r\n\r\nNOTE This is a comment\r\n\r\nSTYLE\r\n::cue { color: white; }\r\n\r\nintro-1\r\n00:01.500 --> 00:03.250 align:start position:10%\r\n<v Alice><c.yellow>Hello</c> &amp; <i>welcome</i></v>\r\n\r\n01:02:03.400 --> 01:02:05.900\r\n<01:02:03.800>Second &lt;line&gt;\r\n`;

  await withFakeFetch(
    () => makeResponse({ body: vtt, headers: { 'content-type': 'text/vtt; charset=utf-8' } }),
    async (calls) => {
      const result = await loadSubtitle({ url: 'https://cdn.example.com/subs/en.vtt', lang: ' en ' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.credentials, 'omit');
      assert.equal(calls[0].init.redirect, 'error');
      assert.equal(calls[0].init.referrerPolicy, 'no-referrer');
      assert.equal(result.lang, 'en');
      assert.equal(
        result.text,
        '1\n00:00:01,500 --> 00:00:03,250\nHello & <i>welcome</i>\n\n' +
        '2\n01:02:03,400 --> 01:02:05,900\nSecond <line>\n'
      );
    }
  );
});

test('loadSubtitle normalizes standalone SRT, sorts cues, and drops invalid timings', async () => {
  const srt = [
    '9',
    '00:00:10,000 --> 00:00:12,500',
    'Later cue',
    '',
    '1',
    '00:00:05,000 --> 00:00:03,000',
    'Reversed invalid cue',
    '',
    '2',
    '00:65:00,000 --> 00:65:02,000',
    'Out of range minutes',
    '',
    '3',
    '00:00:02,000 --> 00:00:04,000',
    '<font color="#fff">Earlier cue</font>'
  ].join('\r\n');

  await withFakeFetch(
    () => makeResponse({ body: srt, headers: { 'content-type': 'application/octet-stream' } }),
    async () => {
      const result = await loadSubtitle({ url: 'https://cdn.example.com/subs/en.srt', lang: 'en' });
      assert.equal(
        result.text,
        '1\n00:00:02,000 --> 00:00:04,000\nEarlier cue\n\n' +
        '2\n00:00:10,000 --> 00:00:12,500\nLater cue\n'
      );
    }
  );
});

test('loadSubtitle fetches VOD HLS WebVTT playlist, handles silent segments, and deduplicates overlapping cues', async () => {
  const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXTINF:10.0,
seg1.vtt
#EXTINF:10.0,
seg2.vtt
#EXTINF:10.0,
seg3.vtt
#EXT-X-ENDLIST
`;
  const fixtures = new Map([
    ['https://cdn.example.com/subs/en.m3u8', { body: playlist, mime: 'application/vnd.apple.mpegurl' }],
    ['https://cdn.example.com/subs/seg1.vtt', {
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:11.000\nOverlapping line\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/subs/seg2.vtt', {
      body: 'WEBVTT\n\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/subs/seg3.vtt', {
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:11.000\nOverlapping line\n\n00:00:12.000 --> 00:00:15.000\nNext line\n',
      mime: 'text/vtt'
    }]
  ]);

  await withFakeFetch(
    (url) => {
      const f = fixtures.get(url);
      if (!f) return makeResponse({ status: 404 });
      return makeResponse({ body: f.body, url, headers: { 'content-type': f.mime } });
    },
    async (calls) => {
      const result = await loadSubtitle({
        url: 'https://cdn.example.com/subs/en.m3u8',
        lang: 'en',
        format: 'hls'
      });
      assert.equal(calls.length, 4);
      assert.equal(result.lang, 'en');
      assert.equal(
        result.text,
        '1\n00:00:01,000 --> 00:00:11,000\nOverlapping line\n\n' +
        '2\n00:00:12,000 --> 00:00:15,000\nNext line\n'
      );
    }
  );
});

test('loadSubtitle aligns differing X-TIMESTAMP-MAP HLS segments and rejects inconsistent, discontinuous, or invalid maps', async () => {
  const vodPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXTINF:10.0,
seg1.vtt
#EXTINF:10.0,
seg2.vtt
#EXT-X-ENDLIST
`;

  // Relative cues aligned by differing MPEGTS/LOCAL maps
  const alignedFixtures = new Map([
    ['https://cdn.example.com/map/en.m3u8', { body: vodPlaylist, mime: 'application/vnd.apple.mpegurl' }],
    ['https://cdn.example.com/map/seg1.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nFirst\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/map/seg2.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:02.000,MPEGTS:1980000\n\n00:00:03.000 --> 00:00:05.000\nSecond\n',
      mime: 'text/vtt'
    }]
  ]);

  await withFakeFetch(
    (url) => {
      const f = alignedFixtures.get(url);
      return makeResponse({ body: f.body, url, headers: { 'content-type': f.mime } });
    },
    async () => {
      const result = await loadSubtitle({ url: 'https://cdn.example.com/map/en.m3u8', lang: 'en' });
      // seg1 offset = 10000ms; seg2 offset = 22000 - 2000 = 20000ms -> shift +10000ms
      assert.equal(
        result.text,
        '1\n00:00:01,000 --> 00:00:03,000\nFirst\n\n' +
        '2\n00:00:13,000 --> 00:00:15,000\nSecond\n'
      );
    }
  );

  // Constant X-TIMESTAMP-MAP leaves already-absolute timeline cues unshifted
  const constantFixtures = new Map([
    ['https://cdn.example.com/const/en.m3u8', { body: vodPlaylist, mime: 'application/vnd.apple.mpegurl' }],
    ['https://cdn.example.com/const/seg1.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nOne\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/const/seg2.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:12.000 --> 00:00:14.000\nTwo\n',
      mime: 'text/vtt'
    }]
  ]);

  await withFakeFetch(
    (url) => {
      const f = constantFixtures.get(url);
      return makeResponse({ body: f.body, url, headers: { 'content-type': f.mime } });
    },
    async () => {
      const result = await loadSubtitle({ url: 'https://cdn.example.com/const/en.m3u8', lang: 'en' });
      assert.equal(
        result.text,
        '1\n00:00:01,000 --> 00:00:03,000\nOne\n\n' +
        '2\n00:00:12,000 --> 00:00:14,000\nTwo\n'
      );
    }
  );

  // Mixed presence (mapped + unmapped cue-bearing segments) rejects
  const mixedFixtures = new Map([
    ['https://cdn.example.com/mix/en.m3u8', { body: vodPlaylist, mime: 'application/vnd.apple.mpegurl' }],
    ['https://cdn.example.com/mix/seg1.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nOne\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/mix/seg2.vtt', {
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nTwo\n',
      mime: 'text/vtt'
    }]
  ]);
  await withFakeFetch(
    (url) => {
      const f = mixedFixtures.get(url);
      return makeResponse({ body: f.body, url, headers: { 'content-type': f.mime } });
    },
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/mix/en.m3u8', lang: 'en' }),
        /inconsistent X-TIMESTAMP-MAP/i
      );
    }
  );

  // Differing maps across #EXT-X-DISCONTINUITY rejects
  const discPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXTINF:10.0,
seg1.vtt
#EXT-X-DISCONTINUITY
#EXTINF:10.0,
seg2.vtt
#EXT-X-ENDLIST
`;
  const discFixtures = new Map([
    ['https://cdn.example.com/disc/en.m3u8', { body: discPlaylist, mime: 'application/vnd.apple.mpegurl' }],
    ['https://cdn.example.com/disc/seg1.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nOne\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/disc/seg2.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:1800000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nTwo\n',
      mime: 'text/vtt'
    }]
  ]);
  await withFakeFetch(
    (url) => {
      const f = discFixtures.get(url);
      return makeResponse({ body: f.body, url, headers: { 'content-type': f.mime } });
    },
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/disc/en.m3u8', lang: 'en' }),
        /discontinuities/i
      );
    }
  );

  // Malformed or negative-shift X-TIMESTAMP-MAP rejects
  const badMapCases = [
    ['missing_local', 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000\n\n00:00:01.000 --> 00:00:02.000\nBad\n', /invalid X-TIMESTAMP-MAP/i],
    ['unknown_attr', 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000,FOO:1\n\n00:00:01.000 --> 00:00:02.000\nBad\n', /unsupported X-TIMESTAMP-MAP/i],
    ['bad_mpegts', 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:abc,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:02.000\nBad\n', /invalid X-TIMESTAMP-MAP/i]
  ];
  for (const [name, segBody, re] of badMapCases) {
    const singlePlaylist = '#EXTM3U\n#EXTINF:5.0,\nseg1.vtt\n#EXT-X-ENDLIST\n';
    await withFakeFetch(
      (url) => makeResponse({
        body: url.endsWith('.m3u8') ? singlePlaylist : segBody,
        url,
        headers: { 'content-type': url.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'text/vtt' }
      }),
      async () => {
        await assert.rejects(
          () => loadSubtitle({ url: `https://cdn.example.com/${name}/en.m3u8`, lang: 'en' }),
          re
        );
      }
    );
  }

  const negFixtures = new Map([
    ['https://cdn.example.com/neg/en.m3u8', { body: vodPlaylist, mime: 'application/vnd.apple.mpegurl' }],
    ['https://cdn.example.com/neg/seg1.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nOne\n',
      mime: 'text/vtt'
    }],
    ['https://cdn.example.com/neg/seg2.vtt', {
      body: 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nTwo\n',
      mime: 'text/vtt'
    }]
  ]);
  await withFakeFetch(
    (url) => {
      const f = negFixtures.get(url);
      return makeResponse({ body: f.body, url, headers: { 'content-type': f.mime } });
    },
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/neg/en.m3u8', lang: 'en' }),
        /out of range/i
      );
    }
  );
});

test('loadSubtitle merges plain multi-segment DASH VTT track', async () => {
  const fixtures = new Map([
    ['https://cdn.example.com/dash/en_1.vtt', 'WEBVTT\n\n00:00:00.500 --> 00:00:03.000\nPart one\n'],
    ['https://cdn.example.com/dash/en_2.vtt', 'WEBVTT\n\n00:00:04.500 --> 00:00:07.000\nPart two\n']
  ]);

  await withFakeFetch(
    (url) => makeResponse({ body: fixtures.get(url), url, headers: { 'content-type': 'text/vtt' } }),
    async () => {
      const result = await loadSubtitle({
        url: 'https://cdn.example.com/dash/en_1.vtt',
        lang: 'en',
        format: 'vtt',
        segments: [
          { uri: 'https://cdn.example.com/dash/en_1.vtt', duration: 4 },
          { uri: 'https://cdn.example.com/dash/en_2.vtt', duration: 4 }
        ]
      });
      assert.equal(
        result.text,
        '1\n00:00:00,500 --> 00:00:03,000\nPart one\n\n' +
        '2\n00:00:04,500 --> 00:00:07,000\nPart two\n'
      );
    }
  );
});

test('loadSubtitle rejects unsafe URLs, non-text extensions, and DRM tracks without fetching', async () => {
  await withFakeFetch(
    () => { throw new Error('fetch should not have been called'); },
    async (calls) => {
      for (const bad of [
        { url: 'javascript:alert(1)', lang: 'en' },
        { url: 'data:text/vtt,WEBVTT', lang: 'en' },
        { url: 'file:///C:/subs/en.vtt', lang: 'en' },
        { url: 'blob:https://example.com/abc', lang: 'en' },
        { url: 'https://user:pass@cdn.example.com/sub.vtt', lang: 'en' },
        { url: 'https://cdn.example.com/video.mp4', lang: 'en' },
        { url: 'https://cdn.example.com/seg.m4s', lang: 'en' },
        { url: 'https://cdn.example.com/sub.ttml', lang: 'en' },
        { url: 'https://cdn.example.com/page.html', lang: 'en' },
        { url: 'https://cdn.example.com/sub.vtt', lang: 'en', drmProtected: true }
      ]) {
        await assert.rejects(() => loadSubtitle(bad));
      }
      assert.equal(calls.length, 0);
    }
  );
});

test('loadSubtitle rejects bad content types, binary NUL payloads, redirects to media, and invalid timings', async () => {
  await withFakeFetch(
    () => makeResponse({ body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi', headers: { 'content-type': 'video/mp4' } }),
    async () => {
      await assert.rejects(() => loadSubtitle({ url: 'https://cdn.example.com/captions?id=1', lang: 'en' }), /content type/i);
    }
  );

  await withFakeFetch(
    () => makeResponse({
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi',
      url: 'https://cdn.example.com/redirected.mp4',
      headers: { 'content-type': 'text/vtt' }
    }),
    async () => {
      await assert.rejects(() => loadSubtitle({ url: 'https://cdn.example.com/captions?id=2', lang: 'en' }), /non-subtitle/i);
    }
  );

  await withFakeFetch(
    () => makeResponse({
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi',
      url: 'https://other.example.com/subs/en.vtt',
      redirected: true,
      headers: { 'content-type': 'text/vtt' }
    }),
    async () => {
      await assert.rejects(() => loadSubtitle({ url: 'https://cdn.example.com/subs/en.vtt', lang: 'en' }), /redirect/i);
    }
  );

  await withFakeFetch(
    () => makeResponse({
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi',
      url: 'https://other.example.com/subs/en.vtt',
      redirected: false,
      headers: { 'content-type': 'text/vtt' }
    }),
    async () => {
      await assert.rejects(() => loadSubtitle({ url: 'https://cdn.example.com/subs/en.vtt', lang: 'en' }), /redirect/i);
    }
  );

  await withFakeFetch(
    () => makeResponse({
      bytes: new Uint8Array([0x57, 0x45, 0x42, 0x56, 0x54, 0x54, 0x00, 0x01]),
      useStream: true,
      headers: { 'content-type': 'text/plain' }
    }),
    async () => {
      await assert.rejects(() => loadSubtitle({ url: 'https://cdn.example.com/sub.vtt', lang: 'en' }), /binary/i);
    }
  );

  await withFakeFetch(
    () => makeResponse({ body: 'WEBVTT\n\n00:00:05.000 --> 00:00:05.000\nZero\n', headers: { 'content-type': 'text/vtt' } }),
    async () => {
      await assert.rejects(() => loadSubtitle({ url: 'https://cdn.example.com/empty.vtt', lang: 'en' }), /no valid subtitle cues/i);
    }
  );
});

test('loadSubtitle rejects live, encrypted, DRM, fMP4, nested master, and oversized HLS subtitle playlists', async () => {
  const badPlaylists = [
    ['live', '#EXTM3U\n#EXTINF:4.0,\nseg0.vtt\n', /live/i],
    ['aes128', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:4.0,\nseg0.vtt\n#EXT-X-ENDLIST\n', /encrypted/i],
    ['drm', '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:4.0,\nseg0.vtt\n#EXT-X-ENDLIST\n', /drm/i],
    ['fmp4', '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\nseg0.vtt\n#EXT-X-ENDLIST\n', /fmp4/i],
    ['master', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8\n', /master/i],
    ['ts_seg', '#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n', /non-subtitle/i]
  ];

  for (const [name, body, pattern] of badPlaylists) {
    await withFakeFetch(
      () => makeResponse({ body, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
      async () => {
        await assert.rejects(
          () => loadSubtitle({ url: `https://cdn.example.com/${name}.m3u8`, lang: 'en' }),
          pattern,
          `Expected ${name} playlist to reject`
        );
      }
    );
  }

  const tooManyLines = ['#EXTM3U'];
  for (let i = 0; i <= SUBTITLE_LIMITS.maxSegments; i++) {
    tooManyLines.push('#EXTINF:4.0,', `seg_${i}.vtt`);
  }
  tooManyLines.push('#EXT-X-ENDLIST');
  await withFakeFetch(
    () => makeResponse({ body: tooManyLines.join('\n'), headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/huge.m3u8', lang: 'en' }),
        /maximum segment count/i
      );
    }
  );
});

test('loadSubtitle enforces byte size limits on Content-Length and streaming body, and honors AbortSignal', async () => {
  await withFakeFetch(
    () => makeResponse({
      body: 'WEBVTT\n\n',
      headers: {
        'content-type': 'text/vtt',
        'content-length': String(SUBTITLE_LIMITS.maxTotalBytes + 1)
      }
    }),
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/big.vtt', lang: 'en' }),
        /maximum allowed size/i
      );
    }
  );

  const oversized = new Uint8Array(SUBTITLE_LIMITS.maxTotalBytes + 1024).fill(0x61);
  await withFakeFetch(
    () => makeResponse({
      bytes: oversized,
      useStream: true,
      headers: { 'content-type': 'text/vtt' }
    }),
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/stream-big.vtt', lang: 'en' }),
        /maximum allowed size/i
      );
    }
  );

  const controller = new AbortController();
  controller.abort(new Error('Cancelled by user'));
  await withFakeFetch(
    () => { throw new Error('fetch should not run after abort'); },
    async () => {
      await assert.rejects(
        () => loadSubtitle({ url: 'https://cdn.example.com/en.vtt', lang: 'en' }, controller.signal),
        /Cancelled by user/
      );
    }
  );
});

// --- content/content.js DOM subtitleTracks extraction ---

test('content.js scanVideos extracts safe captions/subtitles HTML track elements into videoInfo.subtitleTracks', () => {
  const source = fs.readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');

  function makeTrack(attrs) {
    return {
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrs, name);
      },
      kind: attrs.kind || '',
      src: attrs.src || '',
      srclang: attrs.srclang || '',
      label: attrs.label || '',
      default: Object.prototype.hasOwnProperty.call(attrs, 'default')
    };
  }

  const fakeTracks = [
    makeTrack({ kind: 'subtitles', src: '/subs/en.vtt', srclang: 'en', label: 'English', default: '' }),
    makeTrack({ kind: 'subtitles', src: 'https://site.example.com/subs/en.vtt', srclang: 'en', label: 'Dup' }),
    makeTrack({ kind: 'captions', src: 'captions/es.vtt', srclang: 'es' }),
    makeTrack({ src: '/subs/default-kind.vtt', srclang: 'fr', label: 'French' }),
    makeTrack({ kind: 'descriptions', src: '/subs/desc.vtt', srclang: 'en' }),
    makeTrack({ kind: 'chapters', src: '/subs/chap.vtt', srclang: 'en' }),
    makeTrack({ kind: 'subtitles', src: 'javascript:alert(1)', srclang: 'xx' }),
    makeTrack({ kind: 'subtitles', src: 'data:text/vtt,WEBVTT', srclang: 'xx' }),
    makeTrack({ kind: 'subtitles', src: 'blob:https://site.example.com/123', srclang: 'xx' })
  ];

  const fakeVideo = {
    videoWidth: 1280,
    videoHeight: 720,
    duration: 120,
    paused: false,
    ended: false,
    readyState: 4,
    poster: '',
    currentSrc: 'https://cdn.example.com/movie.mp4',
    src: '',
    shadowRoot: null,
    getBoundingClientRect() { return { width: 640, height: 360 }; },
    getAttribute() { return null; },
    closest() { return null; },
    querySelectorAll(sel) {
      if (sel === 'track') return fakeTracks;
      return [];
    }
  };

  const sandbox = {
    window: null,
    document: {
      title: 'Example Movie',
      documentElement: {},
      body: { innerText: '' },
      readyState: 'complete',
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (sel === 'video') return [fakeVideo];
        return [];
      },
      addEventListener() {},
      removeEventListener() {}
    },
    location: {
      href: 'https://site.example.com/watch/123',
      hostname: 'site.example.com',
      pathname: '/watch/123'
    },
    URL,
    AbortController,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        sendMessage() { return Promise.resolve(); },
        onMessage: { addListener() {}, removeListener() {} }
      }
    },
    setTimeout() { return 1; },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    Node: { ELEMENT_NODE: 1 }
  };
  sandbox.window = sandbox;

  vm.runInNewContext(source, sandbox, { filename: 'content/content.js' });
  assert.equal(typeof sandbox.__freeVideoDownloaderScan, 'function');

  const scan = sandbox.__freeVideoDownloaderScan();
  assert.equal(scan.videos.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(scan.videos[0].subtitleTracks)),
    [
      {
        id: 'dom_sub_0_en',
        lang: 'en',
        label: 'English',
        url: 'https://site.example.com/subs/en.vtt',
        kind: 'subtitles',
        isDefault: true
      },
      {
        id: 'dom_sub_1_es',
        lang: 'es',
        label: 'es',
        url: 'https://site.example.com/watch/captions/es.vtt',
        kind: 'captions'
      },
      {
        id: 'dom_sub_2_fr',
        lang: 'fr',
        label: 'French',
        url: 'https://site.example.com/subs/default-kind.vtt',
        kind: 'subtitles'
      }
    ]
  );
  assert.equal(scan.activeMeta.subtitleTracks.length, 3);
});

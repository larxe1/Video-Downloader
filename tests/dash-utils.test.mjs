import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIsoDuration, parseMpd } from '../background/dash-utils.js';

test('parseIsoDuration parses ISO-8601 durations accurately', () => {
  assert.equal(parseIsoDuration('PT30S'), 30);
  assert.equal(parseIsoDuration('PT1M30.5S'), 90.5);
  assert.equal(parseIsoDuration('PT1H2M3S'), 3723);
  assert.equal(parseIsoDuration('P0DT0H10M0.0S'), 600);
  assert.equal(parseIsoDuration('invalid'), 0);
});

test('parseMpd parses SegmentTemplate with $Number$, BaseURL hierarchy, and separate video/audio tracks', () => {
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S">
  <BaseURL>cdn/</BaseURL>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg_$Number%03d$.m4s" />
      <Representation id="v360" width="640" height="360" bandwidth="800000" codecs="avc1.4d401e" />
      <Representation id="v1080" width="1920" height="1080" bandwidth="5000000" codecs="avc1.640028" />
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="audio/init.mp4" media="audio/seg_$Number$.m4s" />
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2" />
      <Representation id="a256" bandwidth="256000" codecs="mp4a.40.2" />
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseMpd(mpd, 'https://example.com/watch/manifest.mpd');
  assert.equal(parsed.type, 'dash');
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.drmProtected, false);
  assert.deepEqual(parsed.drmSchemes, []);
  assert.equal(parsed.totalDuration, 12);

  assert.equal(parsed.videoTracks.length, 2);
  assert.equal(parsed.videoTracks[0].id, 'v1080');
  assert.equal(parsed.videoTracks[0].qualityLabel, '1080p');
  assert.equal(parsed.videoTracks[0].container, 'mp4');
  assert.equal(parsed.videoTracks[0].initSegment.uri, 'https://example.com/watch/cdn/v1080/init.mp4');
  assert.equal(parsed.videoTracks[0].segments.length, 3);
  assert.equal(parsed.videoTracks[0].segments[0].uri, 'https://example.com/watch/cdn/v1080/seg_001.m4s');
  assert.equal(parsed.videoTracks[0].segments[2].uri, 'https://example.com/watch/cdn/v1080/seg_003.m4s');
  assert.equal(parsed.videoTracks[1].id, 'v360');

  assert.equal(parsed.audioTracks.length, 2);
  assert.equal(parsed.audioTracks[0].id, 'a256');
  assert.equal(parsed.audioTracks[0].lang, 'en');
  assert.equal(parsed.audioTracks[0].segments.length, 3);
  assert.equal(parsed.audioTracks[0].segments[1].uri, 'https://example.com/watch/cdn/audio/seg_2.m4s');
});

test('parseMpd parses SegmentTemplate with $Time$ and SegmentTimeline repeat counts', () => {
  const mpd = `<MPD type="dynamic" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet mimeType="video/webm">
      <Representation id="vp9" width="1280" height="720" bandwidth="2500000" codecs="vp9">
        <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.webm" media="chunk-$Time$.webm">
          <SegmentTimeline>
            <S t="0" d="2000" r="2" />
            <S d="4000" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseMpd(mpd, 'https://stream.example.com/live/manifest.mpd');
  assert.equal(parsed.isLive, true);
  assert.equal(parsed.videoTracks.length, 1);
  const track = parsed.videoTracks[0];
  assert.equal(track.container, 'webm');
  assert.equal(track.initSegment.uri, 'https://stream.example.com/live/init-vp9.webm');
  assert.equal(track.segments.length, 4);
  assert.deepEqual(
    track.segments.map((s) => s.uri),
    [
      'https://stream.example.com/live/chunk-0.webm',
      'https://stream.example.com/live/chunk-2000.webm',
      'https://stream.example.com/live/chunk-4000.webm',
      'https://stream.example.com/live/chunk-6000.webm'
    ]
  );
  assert.equal(track.segments[0].duration, 2);
  assert.equal(track.segments[3].duration, 4);
});

test('parseMpd parses SegmentList and SegmentBase tracks', () => {
  const mpd = `<MPD type="static" mediaPresentationDuration="PT8S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="listRep" width="1280" height="720" bandwidth="2000000">
        <SegmentList timescale="1000" duration="4000">
          <Initialization sourceURL="init.mp4" range="0-699" />
          <SegmentURL media="seg1.m4s" mediaRange="700-1999" />
          <SegmentURL media="seg2.m4s" />
        </SegmentList>
      </Representation>
      <Representation id="baseRep" width="854" height="480" bandwidth="1000000">
        <BaseURL>single.mp4</BaseURL>
        <SegmentBase indexRange="700-999">
          <Initialization range="0-699" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseMpd(mpd, 'https://cdn.example.com/vod/dash.mpd');
  assert.equal(parsed.videoTracks.length, 2);

  const listTrack = parsed.videoTracks[0];
  assert.equal(listTrack.id, 'listRep');
  assert.deepEqual(listTrack.initSegment, {
    uri: 'https://cdn.example.com/vod/init.mp4',
    byteRange: { offset: 0, length: 700 }
  });
  assert.equal(listTrack.segments.length, 2);
  assert.deepEqual(listTrack.segments[0].byteRange, { offset: 700, length: 1300 });
  assert.equal(listTrack.segments[1].byteRange, null);

  const baseTrack = parsed.videoTracks[1];
  assert.equal(baseTrack.id, 'baseRep');
  assert.deepEqual(baseTrack.initSegment, {
    uri: 'https://cdn.example.com/vod/single.mp4',
    byteRange: { offset: 0, length: 700 }
  });
  assert.equal(baseTrack.segments.length, 1);
  assert.equal(baseTrack.segments[0].uri, 'https://cdn.example.com/vod/single.mp4');
});

test('parseMpd distinguishes real ContentProtection DRM from unencrypted signaling', () => {
  const unencryptedWithSignaling = `<MPD type="static" mediaPresentationDuration="PT5S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4encryption:2014" />
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" />
      <Representation id="v1" width="1280" height="720" bandwidth="1500000">
        <BaseURL>clear.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const clearParsed = parseMpd(unencryptedWithSignaling, 'https://cdn.example.com/clear.mpd');
  assert.equal(clearParsed.drmProtected, false);
  assert.deepEqual(clearParsed.drmSchemes, []);

  const drmMpd = `<MPD type="static" mediaPresentationDuration="PT5S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" />
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
      <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" />
      <Representation id="v1" width="1920" height="1080" bandwidth="4000000">
        <BaseURL>encrypted.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const drmParsed = parseMpd(drmMpd, 'https://cdn.example.com/drm.mpd');
  assert.equal(drmParsed.drmProtected, true);
  assert.deepEqual(drmParsed.drmSchemes, ['Widevine', 'PlayReady']);

  const clearKeyMpd = `<MPD type="static" mediaPresentationDuration="PT5S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e" />
      <Representation id="v1" width="1280" height="720" bandwidth="2000000">
        <BaseURL>ck.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const ckParsed = parseMpd(clearKeyMpd, 'https://cdn.example.com/ck.mpd');
  assert.equal(ckParsed.drmProtected, true);
  assert.deepEqual(ckParsed.drmSchemes, ['ClearKey']);
});

test('parseMpd extracts frameRate fractions, HDR signaling, codecFamily, detailLabel, and audio channels', () => {
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4" frameRate="30">
      <SupplementalProperty schemeIdUri="urn:mpeg:mpegB:cicp:TransferCharacteristics" value="16" />
      <Representation id="v1080hdr" width="1920" height="1080" frameRate="60000/1001" bandwidth="6400000" codecs="hev1.2.4.L150.B0">
        <BaseURL>hdr.mp4</BaseURL>
      </Representation>
      <Representation id="v720sdr" width="1280" height="720" bandwidth="2500000" codecs="av01.0.05M.08">
        <BaseURL>av1.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <EssentialProperty schemeIdUri="urn:mpeg:mpegB:cicp:ColourPrimaries" value="9" />
      <Representation id="v2160" width="3840" height="2160" frameRate="24" bandwidth="12000000" codecs="vp09.02.10.10">
        <BaseURL>4k.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <Representation id="a_51" bandwidth="384000" codecs="ec-3">
        <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="6" />
        <BaseURL>audio_51.mp4</BaseURL>
      </Representation>
      <Representation id="a_dolby" bandwidth="448000" codecs="ec-3">
        <AudioChannelConfiguration schemeIdUri="tag:dolby.com,2014:dash:audio_channel_configuration:2011" value="F801" />
        <BaseURL>audio_dolby.mp4</BaseURL>
      </Representation>
      <Representation id="a_plain" bandwidth="128000" codecs="mp4a.40.2">
        <BaseURL>audio_plain.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseMpd(mpd, 'https://cdn.example.com/dash/rich.mpd');
  const v2160 = parsed.videoTracks.find((t) => t.id === 'v2160');
  const v1080 = parsed.videoTracks.find((t) => t.id === 'v1080hdr');
  const v720 = parsed.videoTracks.find((t) => t.id === 'v720sdr');

  assert.equal(v1080.qualityLabel, '1080p');
  assert.equal(v1080.frameRate, 59.94);
  assert.equal(v1080.hdr, true);
  assert.equal(v1080.codecFamily, 'HEVC');
  assert.equal(v1080.detailLabel, '1080p60 HDR · HEVC · 6.4 Mbps');

  assert.equal(v2160.frameRate, 24);
  assert.equal(v2160.hdr, true);
  assert.equal(v2160.codecFamily, 'VP9');
  assert.equal(v2160.detailLabel, '2160p HDR · VP9 · 12.0 Mbps');

  assert.equal(v720.frameRate, 30);
  assert.equal(v720.hdr, true); // inherited SupplementalProperty on AdaptationSet
  assert.equal(v720.codecFamily, 'AV1');

  const aDolby = parsed.audioTracks.find((t) => t.id === 'a_dolby');
  const a51 = parsed.audioTracks.find((t) => t.id === 'a_51');
  const aPlain = parsed.audioTracks.find((t) => t.id === 'a_plain');
  assert.equal(aDolby.channels, 6);
  assert.equal(a51.channels, 6);
  assert.equal(aPlain.channels, null);
});

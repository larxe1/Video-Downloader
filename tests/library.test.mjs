import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LIBRARY_SETTINGS,
  buildStartPayload,
  dedupeBatchItems,
  formatEta,
  formatHiddenDomains,
  formatHiddenSummary,
  formatHistoryDate,
  formatSpeed,
  getBatchDedupeKey,
  getFilterReasons,
  getHostnameFromUrl,
  isBatchEligible,
  isDomainHidden,
  isLikelyAdItem,
  normalizeDomain,
  normalizeHistoryEntries,
  normalizeLibrarySettings,
  parseHiddenDomains,
  partitionMediaItems,
  validateFilenameTemplate,
  validateHiddenDomains,
  validateMinDuration,
  validateMinSizeMB
} from '../popup/library.js';

test('default library settings are all opt-in and non-destructive', () => {
  assert.deepEqual(DEFAULT_LIBRARY_SETTINGS, {
    historyEnabled: false,
    filenameTemplate: '',
    organizeBy: 'none',
    minDuration: 0,
    minSizeMB: 0,
    hiddenDomains: [],
    hideAds: false
  });
  assert.deepEqual(normalizeLibrarySettings({}), DEFAULT_LIBRARY_SETTINGS);
  assert.deepEqual(
    normalizeLibrarySettings({
      historyEnabled: 1,
      filenameTemplate: '  {title} - {quality}  ',
      organizeBy: 'SITE',
      minDuration: '30',
      minSizeMB: '2.5',
      hiddenDomains: ['WWW.Ads.Example.com', 'ads.example.com', 'bad domain'],
      hideAds: true
    }),
    {
      historyEnabled: true,
      filenameTemplate: '{title} - {quality}',
      organizeBy: 'site',
      minDuration: 30,
      minSizeMB: 2.5,
      hiddenDomains: ['ads.example.com'],
      hideAds: true
    }
  );
});

test('validators accept safe inputs and reject unsafe or invalid values', () => {
  assert.deepEqual(validateFilenameTemplate(''), { ok: true, value: '' });
  assert.deepEqual(validateFilenameTemplate('{title} [{quality}] ({date})'), {
    ok: true,
    value: '{title} [{quality}] ({date})'
  });
  assert.equal(validateFilenameTemplate('sub/dir/{title}').ok, false);
  assert.equal(validateFilenameTemplate('bad:name').ok, false);
  assert.equal(validateFilenameTemplate('../escape').ok, false);
  assert.equal(validateFilenameTemplate('a'.repeat(121)).ok, false);

  assert.deepEqual(validateMinDuration(''), { ok: true, value: 0 });
  assert.deepEqual(validateMinDuration('45'), { ok: true, value: 45 });
  assert.equal(validateMinDuration('-5').ok, false);
  assert.equal(validateMinDuration('abc').ok, false);

  assert.deepEqual(validateMinSizeMB(''), { ok: true, value: 0 });
  assert.deepEqual(validateMinSizeMB('1.5'), { ok: true, value: 1.5 });
  assert.equal(validateMinSizeMB('-1').ok, false);

  assert.equal(normalizeDomain('https://www.Ads.Example.COM/path?a=1'), 'ads.example.com');
  assert.equal(normalizeDomain('*.example.com'), '');
  assert.deepEqual(parseHiddenDomains('www.a.com, b.com\nA.com; https://sub.c.com/watch'), [
    'a.com',
    'b.com',
    'sub.c.com'
  ]);
  assert.equal(formatHiddenDomains(['a.com', 'b.com']), 'a.com, b.com');
  assert.equal(validateHiddenDomains('ads.example.com, promo.site').ok, true);
  assert.equal(validateHiddenDomains('*.bad.com').ok, false);
});

test('domain hiding supports exact and subdomain matches without false matches', () => {
  const hidden = ['ads.example.com', 'tracker.net'];
  assert.equal(getHostnameFromUrl('https://www.Video.Example.com/watch.mp4'), 'video.example.com');
  assert.equal(getHostnameFromUrl('blob:https://example.com/123'), '');
  assert.equal(isDomainHidden('https://ads.example.com/v.mp4', hidden), true);
  assert.equal(isDomainHidden('https://cdn.ads.example.com/v.mp4', hidden), true);
  assert.equal(isDomainHidden('https://www.tracker.net/a.m3u8', hidden), true);
  assert.equal(isDomainHidden('https://mytracker.net/a.m3u8', hidden), false);
  assert.equal(isDomainHidden('https://example.com/v.mp4', hidden), false);
});

test('ad heuristic flags likely ads without false positives on ordinary words', () => {
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/video.mp4', isAd: true }), true);
  assert.equal(isLikelyAdItem({ url: 'https://pubads.g.doubleclick.net/video.mp4' }), true);
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/ads/clip.mp4' }), true);
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/media/preroll_1080.mp4' }), true);
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/stream.m3u8?ad_type=video' }), true);

  // False-positive checks
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/shadow-dance.mp4' }), false);
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/download/header-academy.mp4' }), false);
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/adaptive/broadcast.m3u8' }), false);
  assert.equal(isLikelyAdItem({ url: 'https://cdn.example.com/thread/upload.mp4' }), false);
});

test('filters never suppress unknown duration or unknown size and partition reversibly', () => {
  const settings = {
    minDuration: 60,
    minSizeMB: 10,
    hideAds: true,
    hiddenDomains: ['blocked.example']
  };

  // Unknown duration and size must NOT be filtered out
  assert.deepEqual(
    getFilterReasons({ id: 'u1', kind: 'hls', url: 'https://good.example/master.m3u8' }, settings),
    []
  );
  // Known short + tiny
  assert.deepEqual(
    getFilterReasons(
      { id: 's1', kind: 'direct', url: 'https://good.example/clip.mp4', duration: 15, sizeBytes: 2 * 1024 * 1024 },
      settings
    ),
    ['short', 'tiny']
  );
  // Unrelated non-playing item does NOT inherit activeMeta duration
  assert.deepEqual(
    getFilterReasons(
      { id: 'np', kind: 'direct', url: 'https://good.example/other.mp4', isPlaying: false },
      settings,
      { activeMeta: { duration: 5 } }
    ),
    []
  );
  // Playing item CAN use activeMeta duration when its own duration is unknown
  assert.deepEqual(
    getFilterReasons(
      { id: 'pl', kind: 'direct', url: 'https://good.example/active.mp4', isPlaying: true },
      settings,
      { activeMeta: { duration: 5 } }
    ),
    ['short']
  );

  const items = [
    { id: 'keep', kind: 'direct', url: 'https://good.example/movie.mp4', duration: 120, sizeBytes: 20 * 1024 * 1024 },
    { id: 'ad', kind: 'direct', url: 'https://cdn.doubleclick.net/spot.mp4' },
    { id: 'dom', kind: 'direct', url: 'https://sub.blocked.example/v.mp4' },
    { id: 'unk', kind: 'hls', url: 'https://good.example/live.m3u8' }
  ];
  const result = partitionMediaItems(items, settings);
  assert.deepEqual(result.visible.map((e) => e.item.id), ['keep', 'unk']);
  assert.deepEqual(result.hidden.map((e) => e.item.id), ['ad', 'dom']);
  assert.deepEqual(result.reasonCounts, { short: 0, tiny: 0, ad: 1, domain: 1 });
  assert.equal(formatHiddenSummary(result.reasonCounts, result.hidden.length), '2 hidden (1 ad, 1 domain)');
});

test('batch eligibility, deduplication, and payload builder exclude MSE and DRM', () => {
  const direct = { id: 'd1', kind: 'direct', url: 'https://cdn.example.com/a.mp4', ext: 'mp4' };
  const directDup = { id: 'd2', kind: 'direct', url: 'https://cdn.example.com/a.mp4', ext: 'mp4' };
  const hls = { id: 'h1', kind: 'hls', url: 'https://cdn.example.com/m.m3u8', audioUrl: 'https://cdn.example.com/a.m3u8' };
  const dash = { id: 'da1', kind: 'dash', url: 'https://cdn.example.com/v.mpd' };
  const mse = { id: 'm1', kind: 'mse', streamId: 's1', frameId: 0 };
  const drm = { id: 'x1', kind: 'hls', url: 'https://cdn.example.com/drm.m3u8', drmProtected: true };

  assert.equal(isBatchEligible(direct), true);
  assert.equal(isBatchEligible(hls), true);
  assert.equal(isBatchEligible(dash), true);
  assert.equal(isBatchEligible(mse), false);
  assert.equal(isBatchEligible(drm), false);
  assert.equal(getBatchDedupeKey(direct), getBatchDedupeKey(directDup));

  const deduped = dedupeBatchItems([direct, directDup, hls, dash, mse, drm]);
  assert.deepEqual(deduped.map((i) => i.id), ['d1', 'h1', 'da1']);

  assert.deepEqual(buildStartPayload(direct, 'Clip', 7), {
    type: 'START_DIRECT_DOWNLOAD',
    url: 'https://cdn.example.com/a.mp4',
    title: 'Clip',
    ext: 'mp4',
    tabId: 7
  });
  assert.deepEqual(buildStartPayload(hls, 'Stream', 7), {
    type: 'START_HLS_DOWNLOAD',
    url: 'https://cdn.example.com/m.m3u8',
    audioUrl: 'https://cdn.example.com/a.m3u8',
    title: 'Stream',
    tabId: 7
  });
  assert.deepEqual(buildStartPayload(dash, 'Dash', 7), {
    type: 'START_DASH_DOWNLOAD',
    url: 'https://cdn.example.com/v.mpd',
    title: 'Dash',
    tabId: 7
  });
  assert.equal(buildStartPayload(mse, 'MSE', 7), null);
  assert.equal(buildStartPayload(drm, 'DRM', 7), null);
});

test('speed, ETA, and history formatting handle null and invalid values cleanly', () => {
  assert.equal(formatSpeed(null), '');
  assert.equal(formatSpeed(undefined), '');
  assert.equal(formatSpeed(0), '');
  assert.equal(formatSpeed(-10), '');
  assert.equal(formatSpeed(NaN), '');
  assert.equal(formatSpeed(512), '512 B/s');
  assert.equal(formatSpeed(450 * 1024), '450 KB/s');
  assert.equal(formatSpeed(1.5 * 1024 * 1024), '1.5 MB/s');

  assert.equal(formatEta(null), '');
  assert.equal(formatEta(undefined), '');
  assert.equal(formatEta(-5), '');
  assert.equal(formatEta(NaN), '');
  assert.equal(formatEta(0), '0s');
  assert.equal(formatEta(42), '42s');
  assert.equal(formatEta(125), '2m 05s');
  assert.equal(formatEta(3900), '1h 05m');

  const sorted = normalizeHistoryEntries([
    { id: 'old|mp4|en', filename: 'old.mp4', completedAt: 1000, bytes: 1024, kind: 'direct' },
    { id: 'new|mkv|ja', filename: 'new.mkv', completedAt: 2000, bytes: 2048, kind: 'hls' },
    null
  ]);
  assert.deepEqual(sorted.map((e) => e.id), ['new|mkv|ja', 'old|mp4|en']);
  assert.ok(formatHistoryDate(Date.now()).length > 0);
  assert.equal(formatHistoryDate(0), '');
});

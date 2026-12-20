import {
  cleanVideoTitle,
  estimateHlsBytes,
  formatBytes,
  formatDuration,
  getNameFromUrl,
  isGenericTitle
} from '../background/media-utils.js';

const elements = {
  companionBanner: document.getElementById('companion-banner'),
  companionStatusText: document.getElementById('companion-status-text'),
  companionCopyCmdBtn: document.getElementById('companion-copy-cmd-btn'),
  companionRecheckBtn: document.getElementById('companion-recheck-btn'),
  videoCount: document.getElementById('video-count'),
  reloadExtBtn: document.getElementById('reload-ext-btn'),
  rescanBtn: document.getElementById('rescan-btn'),
  clearBtn: document.getElementById('clear-btn'),
  jobsSection: document.getElementById('jobs-section'),
  jobsList: document.getElementById('jobs-list'),
  clearJobsBtn: document.getElementById('clear-jobs-btn'),
  videosList: document.getElementById('videos-list'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyDesc: document.getElementById('empty-desc'),
  optSubfolder: document.getElementById('opt-subfolder'),
  optSaveAs: document.getElementById('opt-save-as'),
  optAutoReload: document.getElementById('opt-auto-reload'),
  statusMessage: document.getElementById('status-message')
};

let currentTab = null;
let latestCompanion = { connected: false };
let latestExtensionId = chrome.runtime?.id || '';
const inspectedHlsCache = new Map();
const inspectedDashCache = new Map();

function setStatus(text) {
  elements.statusMessage.textContent = text;
}

function getHostname(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function sortMediaItems(items) {
  const rankKind = { direct: 0, hls: 1, dash: 2, mse: 3 };
  return [...items].sort((a, b) => {
    if (Boolean(b.isPlaying) !== Boolean(a.isPlaying)) {
      return b.isPlaying ? 1 : -1;
    }
    const kindDiff = (rankKind[a.kind] ?? 4) - (rankKind[b.kind] ?? 4);
    if (kindDiff !== 0) return kindDiff;
    if (a.kind === 'hls' && b.kind === 'hls' && Boolean(b.isMasterPlaylist) !== Boolean(a.isMasterPlaylist)) {
      return b.isMasterPlaylist ? 1 : -1;
    }
    if ((b.height || 0) !== (a.height || 0)) {
      return (b.height || 0) - (a.height || 0);
    }
    if ((b.sizeBytes || 0) !== (a.sizeBytes || 0)) {
      return (b.sizeBytes || 0) - (a.sizeBytes || 0);
    }
    return (b.detectedAt || 0) - (a.detectedAt || 0);
  });
}

function createBadge(text, extraClass = '') {
  const span = document.createElement('span');
  span.className = `badge ${extraClass}`.trim();
  span.textContent = text;
  return span;
}

function isSafeThumbnailUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  return /^(https?:\/\/|data:image\/)/i.test(trimmed);
}

function getThumbnailCandidates(item, tabMeta) {
  const rawCandidates = [
    item?.poster,
    item?.frameThumbnail,
    tabMeta?.activeMeta?.poster,
    tabMeta?.activeMeta?.frameThumbnail,
    tabMeta?.pageThumbnail
  ];
  const seen = new Set();
  const result = [];
  for (const raw of rawCandidates) {
    if (!isSafeThumbnailUrl(raw)) continue;
    const trimmed = raw.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function createThumbSvg() {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'media-thumb-fallback-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const rect = document.createElementNS(svgNs, 'rect');
  rect.setAttribute('x', '2');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '20');
  rect.setAttribute('height', '16');
  rect.setAttribute('rx', '3');

  const polygon = document.createElementNS(svgNs, 'polygon');
  polygon.setAttribute('points', '10,9 16,12 10,15');
  polygon.setAttribute('fill', 'currentColor');
  polygon.setAttribute('stroke', 'none');

  svg.appendChild(rect);
  svg.appendChild(polygon);
  return svg;
}

function createMediaThumbnail(item, tabMeta) {
  const thumb = document.createElement('div');
  thumb.className = 'media-thumb';

  const fallback = document.createElement('div');
  fallback.className = 'media-thumb-fallback';
  fallback.setAttribute('aria-hidden', 'true');
  fallback.appendChild(createThumbSvg());

  const label = document.createElement('span');
  label.className = 'media-thumb-fallback-label';
  label.textContent = (item?.formatLabel || item?.ext || 'VIDEO').toUpperCase();
  fallback.appendChild(label);

  thumb.appendChild(fallback);

  const candidates = getThumbnailCandidates(item, tabMeta);
  if (candidates.length > 0) {
    let idx = 0;
    const img = document.createElement('img');
    img.className = 'media-thumb-img';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';

    img.addEventListener('load', () => {
      if (img.naturalWidth > 0) {
        img.classList.add('is-loaded');
        fallback.hidden = true;
      }
    });

    img.addEventListener('error', () => {
      idx += 1;
      if (idx < candidates.length) {
        img.src = candidates[idx];
      } else {
        img.remove();
        fallback.hidden = false;
      }
    });

    img.src = candidates[0];
    if (img.complete && img.naturalWidth > 0) {
      img.classList.add('is-loaded');
      fallback.hidden = true;
    }
    thumb.appendChild(img);
  }

  return thumb;
}

function renderCompanionBanner(companion, extensionId) {
  latestCompanion = companion || { connected: false };
  if (extensionId) latestExtensionId = extensionId;

  if (latestCompanion.connected) {
    elements.companionBanner.classList.add('is-connected');
    elements.companionBanner.classList.remove('is-disconnected');
    elements.companionBanner.title = '';
    elements.companionStatusText.textContent = latestCompanion.ffmpegVersion
      ? `FFmpeg Companion connected (${latestCompanion.ffmpegVersion})`
      : 'FFmpeg Companion connected';
    elements.companionCopyCmdBtn.hidden = true;
  } else {
    elements.companionBanner.classList.remove('is-connected');
    elements.companionBanner.classList.add('is-disconnected');
    elements.companionBanner.title = latestCompanion.error || '';
    elements.companionStatusText.textContent = latestCompanion.error
      ? 'FFmpeg Companion disconnected — click Copy setup cmd or Recheck'
      : 'Built-in MP4 mode active — install FFmpeg Companion for DASH, dual-audio & large files';
    elements.companionCopyCmdBtn.hidden = false;
  }
}

function renderJobs(jobs) {
  elements.jobsList.replaceChildren();
  if (!jobs || jobs.length === 0) {
    elements.jobsSection.hidden = true;
    return;
  }

  elements.jobsSection.hidden = false;
  for (const job of jobs) {
    const li = document.createElement('li');
    li.className = 'job-card';

    const topRow = document.createElement('div');
    topRow.className = 'job-row';

    const name = document.createElement('span');
    name.className = 'job-name';
    const shortFilename = job.filename?.split('/').pop() || 'Video stream';
    name.textContent = shortFilename;
    if (job.outputPath || job.filename) {
      name.title = job.outputPath || job.filename;
    }

    topRow.appendChild(name);

    const isActive = ['preparing', 'downloading', 'assembling', 'remuxing', 'saving'].includes(
      job.status
    );
    if (isActive && job.status !== 'saving') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost btn-xs';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.setAttribute('aria-label', `Cancel download ${shortFilename}`);
      cancelBtn.addEventListener('click', async () => {
        await chrome.runtime.sendMessage({ type: 'CANCEL_HLS_DOWNLOAD', jobId: job.id });
        setStatus('Stream download cancelled.');
      });
      topRow.appendChild(cancelBtn);
    }

    li.appendChild(topRow);

    if (isActive) {
      const progress = document.createElement('progress');
      progress.max = 100;
      if (job.status === 'remuxing') {
        progress.removeAttribute('value');
      } else {
        progress.value = job.progress || 0;
      }
      li.appendChild(progress);
    }

    const meta = document.createElement('div');
    meta.className = job.status === 'error' ? 'job-error' : 'job-meta';

    if (job.status === 'preparing') {
      meta.textContent = job.note || 'Reading stream playlist…';
    } else if (job.status === 'downloading') {
      const sizeStr = formatBytes(job.bytesDownloaded);
      meta.textContent = `Downloading ${job.completedSegments}/${job.totalSegments} parts (${job.progress || 0}%)${sizeStr ? ` · ${sizeStr}` : ''}`;
    } else if (job.status === 'assembling') {
      const sizeStr = formatBytes(job.bytesDownloaded);
      meta.textContent =
        job.note ||
        `Combining segments into MP4…${sizeStr ? ` · ${sizeStr}` : ''}`;
    } else if (job.status === 'remuxing') {
      meta.textContent = job.note || 'Remuxing to faststart MP4…';
    } else if (job.status === 'saving') {
      meta.textContent = 'Saving to Downloads…';
    } else if (job.status === 'completed') {
      const sizeStr = formatBytes(job.bytesDownloaded);
      const parts = [job.note || 'Saved to Downloads', sizeStr].filter(Boolean);
      meta.textContent = parts.join(' · ');
    } else if (job.status === 'cancelled') {
      meta.textContent = 'Cancelled';
    } else if (job.status === 'error') {
      meta.textContent = job.error || 'Download failed.';
    }

    li.appendChild(meta);
    elements.jobsList.appendChild(li);
  }
}

async function copyTextWithFeedback(text, button, labelText, statusText) {
  try {
    await navigator.clipboard.writeText(text);
    const original = button.textContent;
    button.textContent = labelText;
    setStatus(statusText);
    setTimeout(() => {
      button.textContent = original;
    }, 1500);
  } catch {
    setStatus('Could not copy to clipboard.');
  }
}

function renderHlsVariantsBox(container, item, title, parsed) {
  container.replaceChildren();
  container.hidden = false;

  if (parsed.drmProtected) {
    const note = document.createElement('p');
    note.className = 'variant-note';
    note.textContent = 'DRM Protected stream — encrypted playback cannot be downloaded.';
    container.appendChild(note);
    return;
  }

  if (parsed.type === 'master' && parsed.variants.length > 0) {
    const list = document.createElement('ul');
    list.className = 'variants-list';

    let anySeparateAudio = false;
    for (const variant of parsed.variants) {
      if (variant.hasSeparateAudio) anySeparateAudio = true;
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-sm variant-btn';
      const est = formatBytes(
        variant.estimatedSizeBytes || estimateHlsBytes(variant.bandwidth, parsed.totalDuration)
      );
      btn.textContent = `Download ${variant.qualityLabel}${est ? ` (~${est})` : ''}`;
      btn.setAttribute(
        'aria-label',
        `Download ${title} in ${variant.qualityLabel}${est ? `, estimated ${est}` : ''}`
      );
      if (est) {
        btn.title = 'Estimated size from stream bitrate and duration';
      }
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        setStatus(`Starting ${variant.qualityLabel} stream download…`);
        const res = await chrome.runtime.sendMessage({
          type: 'START_HLS_DOWNLOAD',
          url: variant.url,
          audioUrl: variant.audioUri || null,
          title,
          qualityLabel: variant.qualityLabel,
          tabId: currentTab?.id
        });
        btn.disabled = false;
        if (!res?.ok) {
          setStatus(res?.error || 'Failed to start stream download.');
        } else {
          setStatus(`Downloading ${variant.qualityLabel} stream…`);
        }
      });
      li.appendChild(btn);
      list.appendChild(li);
    }

    container.appendChild(list);
    if (anySeparateAudio) {
      const note = document.createElement('p');
      if (latestCompanion.connected) {
        note.className = 'variant-note is-info';
        note.textContent = 'Separate audio and video tracks will be muxed automatically into MP4.';
      } else {
        note.className = 'variant-note';
        note.textContent =
          'This stream keeps audio on a separate track; install FFmpeg Companion to mux audio & video automatically into MP4.';
      }
      container.appendChild(note);
    }
    return;
  }

  const singleBtn = document.createElement('button');
  singleBtn.type = 'button';
  singleBtn.className = 'btn btn-primary btn-sm';
  const singleEst = formatBytes(item.estimatedSizeBytes || parsed.estimatedSizeBytes);
  const durationStr = formatDuration(parsed.totalDuration || item.duration);
  const singleDetails = [
    durationStr,
    singleEst ? `~${singleEst}` : parsed.isLive || item.isLive ? 'Live' : ''
  ].filter(Boolean);
  singleBtn.textContent = `Download Stream${singleDetails.length > 0 ? ` (${singleDetails.join(' · ')})` : ''}`;
  singleBtn.addEventListener('click', async () => {
    singleBtn.disabled = true;
    const res = await chrome.runtime.sendMessage({
      type: 'START_HLS_DOWNLOAD',
      url: item.url,
      audioUrl: item.audioUrl || null,
      title,
      tabId: currentTab?.id
    });
    singleBtn.disabled = false;
    if (!res?.ok) {
      setStatus(res?.error || 'Failed to start stream download.');
    }
  });
  container.appendChild(singleBtn);
}

function renderDashVariantsBox(container, item, title, parsed) {
  container.replaceChildren();
  container.hidden = false;

  if (parsed.drmProtected) {
    const schemes = parsed.drmSchemes?.length ? ` (${parsed.drmSchemes.join(', ')})` : '';
    const note = document.createElement('p');
    note.className = 'variant-note';
    note.textContent = `DRM Protected stream${schemes} — cannot be downloaded.`;
    container.appendChild(note);
    return;
  }

  const videoTracks = parsed.videoTracks || [];
  if (videoTracks.length === 0) {
    const note = document.createElement('p');
    note.className = 'variant-note';
    note.textContent = 'No downloadable DASH video tracks found in manifest.';
    container.appendChild(note);
    return;
  }

  const defaultAudioId = parsed.audioTracks?.[0]?.id;
  const list = document.createElement('ul');
  list.className = 'variants-list';

  for (const track of videoTracks) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm variant-btn';
    const est = formatBytes(
      track.estimatedSizeBytes || estimateHlsBytes(track.bandwidth, parsed.totalDuration)
    );
    const label = track.qualityLabel || (track.height ? `${track.height}p` : 'Video');
    btn.textContent = `Download ${label}${est ? ` (~${est})` : ''}`;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      setStatus(`Starting ${label} DASH download…`);
      const res = await chrome.runtime.sendMessage({
        type: 'START_DASH_DOWNLOAD',
        url: item.url,
        videoTrackId: track.id,
        audioTrackId: defaultAudioId,
        title,
        qualityLabel: label,
        tabId: currentTab?.id
      });
      btn.disabled = false;
      if (!res?.ok) {
        setStatus(res?.error || 'Failed to start DASH download.');
      } else {
        setStatus(`Downloading ${label} DASH stream…`);
      }
    });
    li.appendChild(btn);
    list.appendChild(li);
  }

  container.appendChild(list);

  if (parsed.audioTracks?.length > 0) {
    const note = document.createElement('p');
    if (latestCompanion.connected) {
      note.className = 'variant-note is-info';
      note.textContent = 'Video and audio tracks will be muxed automatically into MP4.';
    } else {
      note.className = 'variant-note';
      note.textContent =
        'DASH stream has separate audio; install FFmpeg Companion to mux audio & video into MP4.';
    }
    container.appendChild(note);
  }
}

function renderVideos(tabState) {
  elements.videosList.replaceChildren();
  const sorted = sortMediaItems(tabState?.items || []);
  const tabMeta = tabState?.meta || {};

  const downloadableCount = sorted.length;
  if (downloadableCount === 0) {
    elements.videoCount.textContent = 'No videos found yet';
    elements.emptyState.hidden = false;

    if (tabMeta.hasActiveDrm === true) {
      elements.emptyTitle.textContent = 'DRM-protected video detected';
      elements.emptyDesc.textContent = tabMeta.drmKeySystem
        ? `This video uses hardware/EME DRM (${tabMeta.drmKeySystem}) and cannot be downloaded.`
        : 'This video uses DRM encryption and cannot be downloaded.';
    } else if (tabMeta.hasBlobVideo && !tabMeta.hasActiveDrm) {
      elements.emptyTitle.textContent = 'Streaming player detected';
      elements.emptyDesc.textContent =
        'Streaming player detected — play for a few seconds or click Rescan.';
    } else {
      elements.emptyTitle.textContent = 'No videos detected on this tab yet';
      elements.emptyDesc.textContent =
        'Start playing the video for a couple of seconds, then click Rescan.';
    }
    return;
  }

  elements.emptyState.hidden = true;
  elements.videoCount.textContent =
    downloadableCount === 1 ? '1 video detected' : `${downloadableCount} videos detected`;

  const resolveDisplayTitle = (item) => {
    const pageUrl = currentTab?.url || '';
    const candidates = [
      item.title,
      tabMeta.activeMeta?.title,
      tabMeta.pageTitle,
      currentTab?.title,
      getNameFromUrl(item.url)
    ];
    for (const candidate of candidates) {
      const cleaned = cleanVideoTitle(candidate, { pageUrl });
      if (cleaned && !isGenericTitle(cleaned)) {
        return cleaned;
      }
    }
    return 'Video';
  };

  for (const item of sorted) {
    const li = document.createElement('li');
    li.className = 'media-card';

    const displayTitle = resolveDisplayTitle(item);
    const isDrmProtected = item.drmProtected === true;

    const top = document.createElement('div');
    top.className = 'media-top';
    top.appendChild(createMediaThumbnail(item, tabMeta));

    const info = document.createElement('div');
    info.className = 'media-info';

    const titleEl = document.createElement('p');
    titleEl.className = 'media-title';
    titleEl.textContent = displayTitle;
    info.appendChild(titleEl);

    const metaRow = document.createElement('div');
    metaRow.className = 'media-meta';
    metaRow.appendChild(createBadge(item.formatLabel || 'VIDEO'));

    if (item.isPlaying) {
      metaRow.appendChild(createBadge('Playing', 'badge-playing'));
    }

    if (isDrmProtected) {
      metaRow.appendChild(createBadge('DRM Protected', 'badge-danger'));
    }

    if (item.kind === 'hls' && item.hasSeparateAudio && !latestCompanion.connected) {
      const b = createBadge('Companion needed for audio', 'badge-warn');
      b.title = 'This stream has a separate audio track. Install or reconnect FFmpeg Companion to include audio.';
      metaRow.appendChild(b);
    }

    if (item.kind === 'mse' && item.hasVideo && !item.hasAudio) {
      const b = createBadge('No audio buffered', 'badge-warn');
      b.title = 'No audio track has been buffered yet (video may be muted). Unmute the video or download the HLS stream instead.';
      metaRow.appendChild(b);
    }

    const allowActiveDims = item.kind !== 'hls' || item.isMasterPlaylist !== false;
    const activeWidth = item.width || (allowActiveDims ? tabMeta.activeMeta?.width : 0) || 0;
    const activeHeight = item.height || (allowActiveDims ? tabMeta.activeMeta?.height : 0) || 0;
    if (activeHeight > 0) {
      metaRow.appendChild(createBadge(`${activeHeight}p`));
    } else if (activeWidth > 0) {
      metaRow.appendChild(createBadge(`${activeWidth}px`));
    }

    const exactSize = formatBytes(item.sizeBytes);
    const estSize = !exactSize ? formatBytes(item.estimatedSizeBytes) : '';
    if (exactSize) {
      metaRow.appendChild(createBadge(exactSize, 'badge-size'));
    } else if (estSize) {
      const b = createBadge(`~${estSize}`, 'badge-size');
      b.title = 'Estimated size';
      metaRow.appendChild(b);
    } else if (item.isLive) {
      metaRow.appendChild(createBadge('Live stream', 'badge-muted'));
    } else {
      metaRow.appendChild(createBadge('Size unknown', 'badge-muted'));
    }

    const durationVal = item.duration || tabMeta.activeMeta?.duration;
    const durStr = formatDuration(durationVal);
    if (durStr) {
      metaRow.appendChild(createBadge(durStr));
    }

    const host = getHostname(item.url);
    if (host) {
      const hostEl = document.createElement('span');
      hostEl.className = 'media-host';
      hostEl.textContent = host;
      metaRow.appendChild(hostEl);
    }

    info.appendChild(metaRow);
    top.appendChild(info);
    li.appendChild(top);

    const actions = document.createElement('div');
    actions.className = 'media-actions';

    const variantsBox = document.createElement('div');
    variantsBox.className = 'variants-box';
    variantsBox.hidden = true;

    if (item.kind === 'direct') {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn btn-primary btn-sm';
      dlBtn.textContent = 'Download';
      dlBtn.disabled = isDrmProtected;
      dlBtn.setAttribute('aria-label', `Download ${displayTitle} (${item.formatLabel})`);
      if (isDrmProtected) {
        dlBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        dlBtn.addEventListener('click', async () => {
          dlBtn.disabled = true;
          setStatus('Starting download…');
          const res = await chrome.runtime.sendMessage({
            type: 'START_DIRECT_DOWNLOAD',
            url: item.url,
            title: displayTitle,
            ext: item.ext || 'mp4',
            tabId: currentTab?.id
          });
          dlBtn.disabled = false;
          if (res?.ok) {
            dlBtn.textContent = 'Saved!';
            setStatus(`Downloading ${res.filename}`);
            setTimeout(() => {
              dlBtn.textContent = 'Download';
            }, 1800);
          } else {
            setStatus(res?.error || 'Download failed.');
          }
        });
      }
      actions.appendChild(dlBtn);
    } else if (item.kind === 'hls') {
      const dlBestBtn = document.createElement('button');
      dlBestBtn.type = 'button';
      dlBestBtn.className = 'btn btn-primary btn-sm';
      dlBestBtn.textContent = 'Download';
      dlBestBtn.disabled = isDrmProtected;
      dlBestBtn.setAttribute('aria-label', `Download ${displayTitle} HLS stream`);
      if (isDrmProtected) {
        dlBestBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        dlBestBtn.addEventListener('click', async () => {
          dlBestBtn.disabled = true;
          setStatus('Preparing HLS stream…');
          const res = await chrome.runtime.sendMessage({
            type: 'START_HLS_DOWNLOAD',
            url: item.url,
            audioUrl: item.audioUrl || null,
            title: displayTitle,
            tabId: currentTab?.id
          });
          dlBestBtn.disabled = false;
          if (!res?.ok) {
            setStatus(res?.error || 'Could not start stream download.');
          } else {
            setStatus('Downloading stream segments…');
          }
        });
      }
      actions.appendChild(dlBestBtn);

      const qualitiesBtn = document.createElement('button');
      qualitiesBtn.type = 'button';
      qualitiesBtn.className = 'btn btn-secondary btn-sm';
      qualitiesBtn.textContent = 'Qualities';
      qualitiesBtn.disabled = isDrmProtected;
      qualitiesBtn.setAttribute('aria-label', `Choose quality for ${displayTitle}`);
      qualitiesBtn.addEventListener('click', async () => {
        if (!variantsBox.hidden) {
          variantsBox.hidden = true;
          return;
        }
        if (inspectedHlsCache.has(item.url)) {
          renderHlsVariantsBox(variantsBox, item, displayTitle, inspectedHlsCache.get(item.url));
          return;
        }
        qualitiesBtn.disabled = true;
        qualitiesBtn.textContent = 'Loading…';
        const res = await chrome.runtime.sendMessage({
          type: 'INSPECT_HLS',
          url: item.url,
          tabId: currentTab?.id
        });
        qualitiesBtn.disabled = false;
        qualitiesBtn.textContent = 'Qualities';
        if (res?.ok && res.parsed) {
          inspectedHlsCache.set(item.url, res.parsed);
          renderHlsVariantsBox(variantsBox, item, displayTitle, res.parsed);
        } else {
          setStatus(res?.error || 'Could not inspect stream qualities.');
        }
      });
      actions.appendChild(qualitiesBtn);
    } else if (item.kind === 'dash') {
      const dlDashBtn = document.createElement('button');
      dlDashBtn.type = 'button';
      dlDashBtn.className = 'btn btn-primary btn-sm';
      dlDashBtn.textContent = 'Download';
      dlDashBtn.disabled = isDrmProtected;
      dlDashBtn.setAttribute('aria-label', `Download ${displayTitle} DASH stream`);
      if (isDrmProtected) {
        dlDashBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        dlDashBtn.addEventListener('click', async () => {
          dlDashBtn.disabled = true;
          setStatus('Preparing DASH stream…');
          const res = await chrome.runtime.sendMessage({
            type: 'START_DASH_DOWNLOAD',
            url: item.url,
            title: displayTitle,
            tabId: currentTab?.id
          });
          dlDashBtn.disabled = false;
          if (!res?.ok) {
            setStatus(res?.error || 'Could not start DASH download.');
          } else {
            setStatus('Downloading DASH stream…');
          }
        });
      }
      actions.appendChild(dlDashBtn);

      const qualitiesBtn = document.createElement('button');
      qualitiesBtn.type = 'button';
      qualitiesBtn.className = 'btn btn-secondary btn-sm';
      qualitiesBtn.textContent = 'Qualities';
      qualitiesBtn.disabled = isDrmProtected;
      qualitiesBtn.setAttribute('aria-label', `Choose DASH quality for ${displayTitle}`);
      qualitiesBtn.addEventListener('click', async () => {
        if (!variantsBox.hidden) {
          variantsBox.hidden = true;
          return;
        }
        if (inspectedDashCache.has(item.url)) {
          renderDashVariantsBox(variantsBox, item, displayTitle, inspectedDashCache.get(item.url));
          return;
        }
        qualitiesBtn.disabled = true;
        qualitiesBtn.textContent = 'Loading…';
        const res = await chrome.runtime.sendMessage({
          type: 'INSPECT_DASH',
          url: item.url,
          tabId: currentTab?.id
        });
        qualitiesBtn.disabled = false;
        qualitiesBtn.textContent = 'Qualities';
        if (res?.ok && res.parsed) {
          inspectedDashCache.set(item.url, res.parsed);
          renderDashVariantsBox(variantsBox, item, displayTitle, res.parsed);
        } else {
          setStatus(res?.error || 'Could not inspect DASH qualities.');
        }
      });
      actions.appendChild(qualitiesBtn);
    } else if (item.kind === 'mse') {
      const dlMseBtn = document.createElement('button');
      dlMseBtn.type = 'button';
      dlMseBtn.className = 'btn btn-primary btn-sm';
      dlMseBtn.textContent = 'Download';
      dlMseBtn.disabled = isDrmProtected;
      dlMseBtn.setAttribute('aria-label', `Download ${displayTitle} MSE stream`);
      if (isDrmProtected) {
        dlMseBtn.title = 'DRM-protected streams cannot be downloaded';
      } else {
        if (!latestCompanion.connected) {
          dlMseBtn.title = 'Requires FFmpeg Companion';
        }
        dlMseBtn.addEventListener('click', async () => {
          dlMseBtn.disabled = true;
          setStatus(
            latestCompanion.connected
              ? 'Exporting buffered MSE stream…'
              : 'FFmpeg Companion required for MSE download…'
          );
          const res = await chrome.runtime.sendMessage({
            type: 'START_MSE_DOWNLOAD',
            tabId: currentTab?.id,
            frameId: item.frameId,
            streamId: item.streamId,
            title: displayTitle
          });
          dlMseBtn.disabled = false;
          if (!res?.ok) {
            setStatus(res?.error || 'Could not export MSE stream.');
          } else {
            setStatus('Saving MSE stream via FFmpeg Companion…');
          }
        });
      }
      actions.appendChild(dlMseBtn);

      if (!latestCompanion.connected) {
        actions.appendChild(createBadge('Companion required', 'badge-warn'));
      }
    }

    if (item.url && /^https?:\/\//i.test(item.url)) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-secondary btn-sm';
      copyBtn.textContent = 'Copy URL';
      copyBtn.setAttribute('aria-label', `Copy video link for ${displayTitle}`);
      copyBtn.addEventListener('click', () =>
        copyTextWithFeedback(item.url, copyBtn, 'Copied', 'Video link copied to clipboard.')
      );
      actions.appendChild(copyBtn);
    }

    li.appendChild(actions);
    li.appendChild(variantsBox);
    elements.videosList.appendChild(li);
  }
}

function renderSettings(settings = {}) {
  elements.optSubfolder.checked = Boolean(settings.subfolder);
  elements.optSaveAs.checked = Boolean(settings.saveAs);
  elements.optAutoReload.checked = settings.autoReload !== false;
}

async function settingsChanged(statusText = 'Settings saved.') {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTINGS',
    settings: {
      subfolder: elements.optSubfolder.checked ? 'Video Downloader' : '',
      saveAs: elements.optSaveAs.checked,
      autoReload: elements.optAutoReload.checked
    }
  });
  setStatus(statusText);
}

async function refreshState() {
  if (!currentTab) return;
  const state = await chrome.runtime.sendMessage({
    type: 'GET_TAB_STATE',
    tabId: currentTab.id
  });

  if (!state) return;

  renderCompanionBanner(state.companion, state.extensionId);
  renderSettings(state.settings);
  renderJobs(state.jobs);
  renderVideos(state);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;

  if (!currentTab || !currentTab.url || (!currentTab.url.startsWith('http://') && !currentTab.url.startsWith('https://'))) {
    elements.videoCount.textContent = 'Open a video webpage';
    elements.rescanBtn.disabled = true;
    elements.clearBtn.disabled = true;
    elements.emptyState.hidden = false;
    elements.emptyTitle.textContent = 'Not a standard webpage';
    elements.emptyDesc.textContent = 'Switch to a tab with a playing video, then open this extension again.';
    try {
      const state = await chrome.runtime.sendMessage({
        type: 'GET_TAB_STATE',
        tabId: currentTab?.id ?? -1
      });
      if (state) {
        renderCompanionBanner(state.companion, state.extensionId);
        if (state.settings) renderSettings(state.settings);
      }
    } catch {
      // Ignore if background is still waking up
    }
    return;
  }

  await refreshState();

  // Trigger a lightweight page scan so already-loaded <video> tags appear immediately
  chrome.runtime.sendMessage({ type: 'RESCAN_TAB', tabId: currentTab.id }).catch(() => {});
}

elements.companionRecheckBtn.addEventListener('click', async () => {
  elements.companionRecheckBtn.disabled = true;
  setStatus('Checking FFmpeg Companion…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CHECK_COMPANION' });
    renderCompanionBanner(res, latestExtensionId);
    if (res?.connected) {
      setStatus(`FFmpeg Companion connected (${res.ffmpegVersion || 'ready'}).`);
    } else {
      setStatus(res?.error || 'FFmpeg Companion not detected.');
    }
    await refreshState();
  } catch {
    setStatus('Could not check FFmpeg Companion.');
  } finally {
    elements.companionRecheckBtn.disabled = false;
  }
});

elements.companionCopyCmdBtn.addEventListener('click', async () => {
  const extId = latestExtensionId || chrome.runtime?.id || '<EXTENSION_ID>';
  let nativeHostDir = '';

  try {
    const manifestUrl = chrome.runtime.getURL(
      'native-host/com.freevideodownloader.companion.json'
    );
    const res = await fetch(manifestUrl);
    if (res.ok) {
      const manifest = await res.json();
      const manifestPath = typeof manifest?.path === 'string' ? manifest.path.trim() : '';
      if (manifestPath) {
        const lastSep = Math.max(manifestPath.lastIndexOf('\\'), manifestPath.lastIndexOf('/'));
        if (lastSep > 0) {
          nativeHostDir = manifestPath.slice(0, lastSep);
        }
      }
    }
  } catch {
    // Manifest may not have been generated yet; fall back to relative path command
  }

  const cmd = nativeHostDir
    ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${nativeHostDir}\\install-companion.ps1" -ExtensionId ${extId}`
    : `powershell -NoProfile -ExecutionPolicy Bypass -File ".\\native-host\\install-companion.ps1" -ExtensionId ${extId}`;

  const statusNote = nativeHostDir
    ? 'Setup command copied — paste anywhere in PowerShell or CMD.'
    : 'Copied — run from the extension folder or double-click native-host\\install-companion.bat.';

  await copyTextWithFeedback(
    cmd,
    elements.companionCopyCmdBtn,
    'Copied',
    statusNote
  );
});

elements.reloadExtBtn.addEventListener('click', () => {
  elements.reloadExtBtn.disabled = true;
  setStatus('Reloading extension…');
  chrome.runtime.reload();
});

elements.rescanBtn.addEventListener('click', async () => {
  if (!currentTab) return;
  elements.rescanBtn.disabled = true;
  setStatus('Scanning page for videos…');
  const res = await chrome.runtime.sendMessage({ type: 'RESCAN_TAB', tabId: currentTab.id });
  elements.rescanBtn.disabled = false;
  await refreshState();
  setStatus(res?.ok ? 'Page scan complete.' : (res?.error || 'Could not scan this page.'));
});

elements.clearBtn.addEventListener('click', async () => {
  if (!currentTab) return;
  await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: currentTab.id });
  await refreshState();
  setStatus('Cleared detected videos for this tab.');
});

elements.clearJobsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_FINISHED_JOBS' });
  await refreshState();
});

elements.optSubfolder.addEventListener('change', () => settingsChanged('Download folder setting saved.'));

elements.optSaveAs.addEventListener('change', () => settingsChanged('Save prompt setting saved.'));

elements.optAutoReload.addEventListener('change', () =>
  settingsChanged(elements.optAutoReload.checked ? 'Auto-reload enabled.' : 'Auto-reload disabled.')
);

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'session' && (changes.tabMedia || changes.tabMeta || changes.downloadJobs)) {
    refreshState().catch(() => {});
  }
});

init().catch(() => {
  setStatus('Could not load extension state.');
});

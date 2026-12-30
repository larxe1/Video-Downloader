// Queue entries live only in storage.session. The worker serializes every
// change and claims slots before starting any asynchronous network work.
const busy = new Set(['preparing', 'downloading', 'assembling', 'remuxing', 'saving']);
export const settled = new Set(['cancelled', 'completed', 'error']);

export function claimJobs(jobs, limit) {
  const list = Object.values(jobs);
  const free = limit - list.filter(job => busy.has(job.status)).length;
  if (free <= 0) return [];
  const selected = list.filter(job => job.status === 'queued')
    .sort((a,b) => a.queuedAt - b.queuedAt).slice(0, free);
  for (const job of selected) job.status = 'preparing';
  return selected;
}

export function publicJob(job) {
  const { request, options, sidecar, blobUrl, url, ruleId, historyKey, historyGeneration, ...visible } = job;
  const { status, kind } = visible;
  const pausable = ['direct', 'hls', 'dash'].includes(kind);
  return {
    ...visible,
    canPause: pausable && status === 'downloading',
    canResume: pausable && (status === 'paused' || status === 'interrupted'),
    canCancel: ['queued','paused','interrupted','downloading'].includes(status) ||
      (status === 'assembling' && kind === 'mse')
  };
}

export function patchJob(jobs, id, patch, now = Date.now()) {
  const old = jobs[id];
  if (!old && !patch.request) return null; // stale callback after Clear finished
  if (old && settled.has(old.status)) return null;
  const next = { ...old, ...patch, id, updatedAt: now };
  // Progress in flight when Pause was acknowledged must not consume a slot.
  if (old && ['paused','interrupted','queued'].includes(old.status) && patch.status === 'downloading'
      && !patch.externalResume) next.status = old.status;
  delete next.externalResume;
  if (next.status === 'downloading') delete next.resuming;
  if (settled.has(next.status)) {
    delete next.request;
    delete next.options;
    delete next.url;
    delete next.resuming;
    delete next.ruleId;
    if (next.status !== 'completed') {
      delete next.sidecar;
      next.note = '';
    }
  }
  jobs[id] = next;
  const finished = Object.values(jobs).filter(j => settled.has(j.status))
    .sort((a,b) => b.updatedAt - a.updatedAt);
  for (const previous of finished.slice(12)) delete jobs[previous.id];
  return next;
}

export function browserState(file) {
  if (file.state === 'complete') return { status:'completed', progress:100, error:null,
    bytesDownloaded:file.bytesReceived, note:'Saved to Downloads' };
  if (file.state === 'interrupted') {
    if (file.error === 'USER_CANCELED') return { status:'cancelled' };
    return file.canResume ? { status:'interrupted', note:'Interrupted. Resume when ready.' }
      : { status:'error', error:'Download interrupted: ' + (file.error || 'cannot resume') };
  }
  return { status:file.paused ? 'paused' : 'downloading', externalResume:!file.paused,
    bytesDownloaded:file.bytesReceived || 0, note:'',
    progress:file.totalBytes > 0 ? Math.floor(100 * file.bytesReceived / file.totalBytes) : 0 };
}

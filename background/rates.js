// Progress samples are deliberately transient. Restart the clock on pause,
// counter resets and long gaps rather than including idle time in the rate.
export function createMeter() {
  const samples = new Map();
  return function measure(job, now = Date.now()) {
    const empty = { speedBps:null, etaSeconds:null };
    const bytes = Number(job.bytesDownloaded);
    if (job.status !== 'downloading' || !Number.isFinite(bytes) || bytes < 0) {
      samples.delete(job.id);
      return empty;
    }
    let sample = samples.get(job.id);
    if (!sample || now < sample.time || bytes < sample.bytes || now - sample.time > 15000) {
      samples.set(job.id, {time:now,bytes,rate:0});
      return empty;
    }
    const elapsed = now - sample.time;
    if (elapsed >= 500 && bytes > sample.bytes) {
      const recent = (bytes - sample.bytes)*1000 / elapsed;
      sample.rate = sample.rate ? sample.rate * 0.65 + recent * 0.35 : recent;
      sample.time = now;
      sample.bytes = bytes;
    }
    if (!sample.rate || now - sample.time > 5000) return empty;
    let remaining = null;
    if (!job.isLive && job.totalBytes > bytes) remaining = job.totalBytes - bytes;
    else if (!job.isLive && job.completedSegments > 0 && job.totalSegments > job.completedSegments) {
      remaining = bytes * (job.totalSegments - job.completedSegments) / job.completedSegments;
    }
    return {speedBps:Math.max(1, Math.round(sample.rate)),
      etaSeconds:remaining == null ? null : Math.max(1,Math.ceil(remaining/sample.rate))};
  };
}

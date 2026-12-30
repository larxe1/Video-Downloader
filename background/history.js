// No URLs, page content or full filesystem paths are stored in local history.
// Identity includes requested output, not filename, so renaming doesn't hide a repeat.
export async function historyKey(request, options) {
  const source = new URL(request.url);
  source.hash = '';
  const spec = [source.href,request.type,request.variantUrl || request.videoTrackId || options.maxHeight,
    request.audioTrackId ?? options.audioLanguage,request.exportOptions || null,
    request.type === 'START_DIRECT_DOWNLOAD' && !request.exportOptions
      ? String(request.ext || 'mp4').toLowerCase() : request.exportOptions?.audioFormat || options.outputFormat,
    request.subtitleMode ?? options.subtitleMode,request.subtitleTrackId ?? options.subtitleLanguage];
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(spec)));
  return Array.from(new Uint8Array(digest), n=>n.toString(16).padStart(2,'0')).join('');
}

export function readHistoryState(data) {
  const saved = data?.downloadHistory;
  return { generation: Number.isSafeInteger(saved?.generation) ? saved.generation : 0,
    entries: Array.isArray(saved?.entries) ? saved.entries.slice(0,200) : [] };
}

export function nextHistory(state, job) {
  if (job.status !== 'completed' || !job.historyKey || job.historyGeneration !== state.generation) return state;
  const item = { id:job.historyKey, filename:String(job.filename || 'Video').split(/[\\/]/).pop().slice(0,180),
    completedAt:job.updatedAt, bytes:Math.max(0,Number(job.bytesDownloaded) || 0), kind:job.kind };
  return { generation:state.generation, entries:[item,...state.entries.filter(old=>old.id!==item.id)].slice(0,200) };
}

export function clearedHistory(state) {
  return {generation:state.generation+1, entries:[]};
}

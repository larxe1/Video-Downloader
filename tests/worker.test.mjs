import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';

function event() {
  const listeners = [];
  return { addListener(fn) { listeners.push(fn); }, fire(...args) { for (const fn of listeners) fn(...args); } };
}

function store(data = {}) {
  return {
    data,
    async get(fallback) {
      const copy = {};
      for (const [key, value] of Object.entries(fallback)) copy[key] = data[key] ?? value;
      return structuredClone(copy);
    },
    async set(patch) { Object.assign(data, structuredClone(patch)); }
  };
}

async function until(condition) {
  for (let n=0; n<80; n++) {
    if (condition()) return;
    await nextTurn();
  }
  assert.fail('Expected worker transition did not arrive: ' + condition);
}

let instance = 0;
async function fixture(t, settings = {}, priorSession) {
  const local = store({userSettings:{autoReload:false, ...settings}});
  const session = store(priorSession);
  const onMessage = event();
  const onChanged = event();
  const files = new Map();
  const sent = [];
  const downloads = {
    onChanged,
    async download(options) {
      const id = files.size + 1;
      files.set(id,{...options,id,state:'in_progress',paused:false,bytesReceived:0,totalBytes:100});
      return id;
    },
    async search({id}) { return files.has(id) ? [structuredClone(files.get(id))] : []; },
    async pause(id) { files.get(id).paused = true; },
    async resume(id) { Object.assign(files.get(id),{paused:false,state:'in_progress'}); },
    async cancel(id) {
      if (files.get(id).state !== 'in_progress') throw new Error('Not active');
      Object.assign(files.get(id),{state:'interrupted',error:'USER_CANCELED'});
    }
  };
  const runtime = {
    id:'fixture',onMessage,onInstalled:event(),onStartup:event(),
    async getContexts() { return [{ contextType:'OFFSCREEN_DOCUMENT' }]; },
    async sendMessage(message) { sent.push(message); return {ok:true}; }
  };
  const originalFetch = globalThis.fetch;
  globalThis.chrome = {
    storage:{session,local}, downloads, runtime,
    tabs:{onRemoved:event(),onUpdated:event()}, webRequest:{onBeforeSendHeaders:event(),onHeadersReceived:event()},
    alarms:{onAlarm:event(),async clear() {}}
  };
  globalThis.fetch = async url => {
    if (url === 'https://unit.test/main.m3u8') return new Response(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="EN",DEFAULT=YES,URI="en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",NAME="JA",URI="ja.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4000,RESOLUTION=3840x2160,AUDIO="a"
big.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1280x720,AUDIO="a"
small.m3u8`);
    if (url === 'https://unit.test/big.m3u8') return new Response('#EXTM3U\n#EXTINF:3,\n1.ts\n#EXT-X-ENDLIST');
    if (String(url) === 'https://unit.test/en.vtt') return new Response('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello there\n',
      {headers:{'Content-Type':'text/vtt'}});
    throw new Error('Unexpected network request in isolated test');
  };
  t.after(() => { delete globalThis.chrome; globalThis.fetch = originalFetch; });
  await import('../background/service-worker.js?test=' + (++instance));
  const send = (type,fields={}) => new Promise(resolve=>onMessage.fire({type,tabId:3,...fields},{},resolve));
  const start = n => send('START_DIRECT_DOWNLOAD',{url:'https://unit.test/'+n+'.mp4',title:'Lesson '+n,ext:'mp4'});
  const change = (id,patch) => {
    Object.assign(files.get(id),patch);
    onChanged.fire({id,state:{current:files.get(id).state}});
  };
  return { files, sent, send, start, change, session, local, job:id=>session.data.downloadJobs?.[id] };
}

test('real service worker handlers: direct queue survives popup close, pause frees slot, resume waits, cancelled never restarts',async t=>{
  const {files, send, start, change, job} = await fixture(t,{maxConcurrent:1});
  const a = await start(1);
  const b = await start(2);
  const c = await start(3);
  assert.equal(a.ok,true);
  assert.equal(b.queued,true);
  assert.equal(files.size,1);
  assert.equal(job(a.jobId).status,'downloading');
  await send('CANCEL_HLS_DOWNLOAD',{jobId:c.jobId});
  await send('PAUSE_DOWNLOAD',{jobId:a.jobId});
  await until(()=>job(b.jobId).status==='downloading');
  assert.equal(files.get(1).paused,true);
  assert.equal(job(a.jobId).status,'paused');
  await send('RESUME_DOWNLOAD',{jobId:a.jobId});
  assert.equal(job(a.jobId).status,'queued');
  await send('CLEAR_FINISHED_JOBS');
  assert.equal(job(c.jobId),undefined);
  change(2,{state:'complete',bytesReceived:100});
  await until(()=>job(a.jobId).status==='downloading');
  assert.equal(files.get(1).paused,false);
  assert.equal(files.size,2);
  assert.equal(job(b.jobId).status,'completed');
  change(1,{state:'interrupted',canResume:true,error:'NETWORK_FAILED'});
  await until(()=>job(a.jobId).status==='interrupted');
  const response = await send('GET_TAB_STATE');
  assert.equal(response.jobs.find(j=>j.id===a.jobId).canResume,true);
  await send('RESUME_DOWNLOAD',{jobId:a.jobId});
  await until(()=>job(a.jobId).status==='downloading');
  change(1,{state:'complete',bytesReceived:100});
  await until(()=>job(a.jobId).status==='completed');
  await nextTurn();
});

test('HLS automatic selection and controls use the correct stream job and ignore late events',async t=>{
  const {send, sent, job} = await fixture(t);
  const save = await send('SAVE_SETTINGS',{settings:{maxHeight:1080,audioLanguage:'ja',subfolder:'My Videos'}});
  assert.equal(save.ok,true);
  const {jobId} = await send('START_HLS_DOWNLOAD',{url:'https://unit.test/main.m3u8',title:'Lesson'});
  await until(()=>sent.some(m=>m.type==='OFFSCREEN_DOWNLOAD_HLS'));
  const m = sent.find(x=>x.type==='OFFSCREEN_DOWNLOAD_HLS');
  assert.equal(m.url,'https://unit.test/small.m3u8');
  assert.equal(m.audioUrl,'https://unit.test/ja.m3u8');
  assert.match(m.baseFilename,/^My Videos\/.+720p.+mp4$/);
  await send('HLS_PROGRESS',{jobId,status:'downloading',progress:20});
  assert.equal((await send('PAUSE_DOWNLOAD',{jobId})).ok,true);
  await send('HLS_PROGRESS',{jobId,status:'downloading',progress:21});
  assert.equal(job(jobId).status,'paused');
  await send('RESUME_DOWNLOAD',{jobId});
  await until(()=>job(jobId).status==='downloading');
  await send('CANCEL_HLS_DOWNLOAD',{jobId});
  await send('HLS_PROGRESS',{jobId,status:'downloading',progress:22});
  assert.equal(job(jobId).status,'cancelled');
  assert.deepEqual(sent.filter(m=>m.jobId===jobId).map(m=>m.type),
    ['OFFSCREEN_DOWNLOAD_HLS','OFFSCREEN_PAUSE','OFFSCREEN_RESUME','OFFSCREEN_CANCEL_HLS']);
});

test('direct captions are downloaded as SRT only after successful video completion',async t=>{
  const url = 'https://unit.test/1.mp4';
  const {files, start, change, job} = await fixture(t,{subtitleMode:'sidecar',subfolder:'Lessons'},
    {tabMedia:{3:[{url,subtitleTracks:[{id:'english',lang:'en',url:'https://unit.test/en.vtt'}]}]}});
  const {jobId} = await start(1);
  await until(()=>job(jobId).status==='downloading');
  assert.equal(files.size,1);
  change(1,{state:'complete'});
  await until(()=>files.size===2);
  assert.equal(files.get(2).filename,'Lessons/Lesson 1.en.srt');
  assert.match(decodeURIComponent(files.get(2).url),/00:00:01,000 --> 00:00:02,000\nHello there/);
  assert.equal(job(jobId).status,'completed');
  change(2,{state:'interrupted',error:'FILE_FAILED'});
  await until(()=>job(jobId).warning?.includes('Subtitle save interrupted'));
  assert.equal(job(jobId).status,'completed');
  await nextTurn();
});

test('interrupted browser job queued for resume can still be cancelled', async t=>{
  const {start,send,change,job} = await fixture(t,{maxConcurrent:1});
  const a = await start(1);
  const b = await start(2);
  change(1,{state:'interrupted',canResume:true,error:'NETWORK_FAILED'});
  await until(()=>job(b.jobId).status==='downloading');
  await send('RESUME_DOWNLOAD',{jobId:a.jobId});
  assert.equal(job(a.jobId).status,'queued');
  assert.equal((await send('CANCEL_HLS_DOWNLOAD',{jobId:a.jobId})).ok,true);
  assert.equal(job(a.jobId).status,'cancelled');
  assert.equal(job(b.jobId).status,'downloading');
  await nextTurn();
});

test('legacy invalid settings do not block startup; strict new saves reject unsafe paths', async t=>{
  const {send} = await fixture(t,{subfolder:'Old/',audioLanguage:'invalid code',maxConcurrent:3});
  const state = await send('GET_TAB_STATE');
  assert.equal(state.settings.audioLanguage,'');
  assert.equal(state.settings.maxConcurrent,3);
  assert.equal(state.settings.subfolder,'FreeVideoDownloader');
  assert.equal((await send('SAVE_SETTINGS',{settings:{subfolder:'../no'}})).ok,false);
  assert.equal((await send('SAVE_SETTINGS',{settings:{subfolder:'Videos'}})).ok,true);
});

test('declining the browser stream save cannot block queued jobs', async t=>{
  const {send,job,start} = await fixture(t,{maxConcurrent:1,saveAs:true});
  const {jobId} = await send('START_HLS_DOWNLOAD',{url:'https://unit.test/main.m3u8',title:'Sample'});
  const next = await start(2);
  await send('HLS_PROGRESS',{jobId,status:'assembling'});
  const original = chrome.downloads.download;
  chrome.downloads.download = async options=>{
    if (options.url.startsWith('blob:')) throw new Error('Save declined');
    return original(options);
  };
  const res = await send('HLS_READY',{jobId,blobUrl:'blob:test',filename:'sample.mp4'});
  assert.equal(res.ok,false);
  assert.equal(job(jobId).status,'error');
  await until(()=>job(next.jobId).status==='downloading');
  await nextTurn();
});

test('a changed queue limit starts waiting jobs without changing their captured save preferences',async t=>{
  const {files, start, send, job} = await fixture(t,{maxConcurrent:1,subfolder:'Original'});
  const [a,b,c] = await Promise.all([start(1),start(2),start(3)]);
  await until(()=>job(a.jobId).status==='downloading');
  assert.equal(files.size,1);
  assert.equal(job(b.jobId).status,'queued');
  await send('SAVE_SETTINGS',{settings:{maxConcurrent:2,subfolder:'New'}});
  await until(()=>job(b.jobId).status==='downloading');
  assert.equal(files.size,2);
  assert.match(files.get(2).filename,/^Original\//);
  assert.equal(job(c.jobId).status,'queued');
  assert.equal((await send('SAVE_SETTINGS',{settings:{subfolder:'../bad'}})).ok,false);
  await nextTurn();
});

test('a failed browser save frees a slot; stale completion cannot overwrite the next job',async t=>{
  const {start,send,files,change,job} = await fixture(t,{maxConcurrent:1});
  const {jobId} = await start(1);
  const other = await start(2);
  files.get(1).bytesReceived = 31;
  const popup = await send('GET_TAB_STATE');
  assert.equal(popup.jobs[0].progress,31);
  change(1,{state:'interrupted',canResume:false,error:'FILE_NO_SPACE'});
  await until(()=>job(other.jobId).status==='downloading');
  assert.equal(job(jobId).status,'error');
  change(1,{state:'complete'});
  await nextTurn();
  assert.equal(job(jobId).status,'error');
  assert.equal(job(other.jobId).status,'downloading');
  assert.equal(files.size,2);
});

test('worker wake reconciles missing streams and claims waiting work exactly once',async t=>{
  const queued = {id:'next',status:'queued',kind:'direct',queuedAt:1,options:{subfolder:''},
    request:{title:'Next',url:'https://unit.test/next.mp4',ext:'mp4',tabId:3}};
  const {files,job,send} = await fixture(t,{maxConcurrent:1},{downloadJobs:{
    stale:{id:'stale',status:'paused',kind:'hls'}, next:queued
  }});
  await until(()=>job('next').status==='downloading');
  assert.equal(job('stale').status,'error');
  assert.equal(files.size,1);
  assert.equal((await send('RESUME_DOWNLOAD',{jobId:'stale'})).ok,false);
  assert.equal((await send('GET_TAB_STATE')).jobs[0].id,'next');
  await nextTurn();
});

test('unavailable MKV companion and missing captions never turn into mislabeled files',async t=>{
  const {files,job,send,start} = await fixture(t,{maxConcurrent:1,outputFormat:'mkv',subtitleMode:'embed'});
  const stream = await send('START_HLS_DOWNLOAD',{url:'https://unit.test/main.m3u8',title:'Lesson'});
  const direct = await start(1);
  await until(()=>job(direct.jobId).status==='downloading');
  assert.equal(job(stream.jobId).status,'error');
  assert.match(job(stream.jobId).error,/MKV/);
  assert.match(job(direct.jobId).warning,/subtitles unavailable/);
  assert.equal(files.size,1);
  assert.match(files.get(1).filename,/\.mp4$/);
  await nextTurn();
});

test('worker and offscreen exchange: pause during a transient failure, retry one segment, pass chosen audio and subtitles to companion',async t=>{
  const {send,job} = await fixture(t,{maxHeight:1080,outputFormat:'mkv',audioLanguage:'ja',
    subtitleMode:'embed',subtitleLanguage:'en', subfolder:'Fixtures'});
  const runtime = chrome.runtime;
  const offscreen = event();
  runtime.onMessage = offscreen;
  await import('../offscreen/offscreen.js?fixture');
  runtime.sendMessage = async message => message.type.startsWith('OFFSCREEN_') ?
    new Promise(resolve => offscreen.fire(message,{},resolve)) : send(message.type,message);
  const native = [];
  runtime.connectNative = () => {
    const onMessage = event();
    return {
      onMessage,onDisconnect:event(),disconnect(){},
      postMessage(msg) {
        native.push(msg);
        const answer = {ping:{type:'pong',supportsMkv:true,supportsSubtitles:true},
          start_job:{type:'job_started'}, write_chunk:{type:'chunk_ack',seq:msg.seq},
          finish_job:{type:'job_done',filename:'result.mkv',byteLength:4}}[msg.type];
        if (answer) queueMicrotask(()=>onMessage.fire({ok:true,...answer}));
      }
    };
  };
  const fallback = globalThis.fetch;
  let attempts = 0;
  let releaseFailure;
  const failure = new Promise(resolve=>{releaseFailure=resolve;});
  globalThis.fetch = async url => {
    if (url === 'https://unit.test/main.m3u8') {
      const text = await (await fallback(url)).text();
      return new Response(text.replace('#EXTM3U','#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",URI="en.vtt"')
        .replaceAll('AUDIO="a"','AUDIO="a",SUBTITLES="s"'));
    }
    if (url === 'https://unit.test/small.m3u8') return new Response('#EXTM3U\n#EXTINF:3,\nfirst.ts\n#EXTINF:3,\nsecond.ts\n#EXT-X-ENDLIST');
    if (url === 'https://unit.test/ja.m3u8') return new Response('#EXTM3U\n#EXTINF:6,\naudio.ts\n#EXT-X-ENDLIST');
    if (url === 'https://unit.test/first.ts') {
      attempts++;
      if (attempts===1) { await failure; return new Response('',{status:503}); }
      return new Response('A');
    }
    if (url === 'https://unit.test/second.ts') return new Response('B');
    if (url === 'https://unit.test/audio.ts') return new Response('C');
    return fallback(url);
  };
  const {jobId} = await send('START_HLS_DOWNLOAD',{url:'https://unit.test/main.m3u8',title:'Lesson'});
  await until(()=>attempts===1 && job(jobId).status==='downloading');
  assert.equal((await send('PAUSE_DOWNLOAD',{jobId})).ok,true);
  releaseFailure();
  await new Promise(resolve=>setTimeout(resolve,350));
  assert.equal(attempts,1);
  assert.equal(job(jobId).status,'paused');
  assert.equal((await send('RESUME_DOWNLOAD',{jobId})).ok,true);
  for(let i=0;i<40 && job(jobId).status!=='completed';i++) await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(job(jobId).status,'completed',job(jobId).error);
  const start = native.find(m=>m.type==='start_job');
  assert.equal(start.outputFormat,'mkv');
  assert.match(start.filename,/\.mkv$/);
  assert.equal(start.subfolder,'Fixtures');
  assert.match(start.subtitle.text,/Hello there/);
  assert.equal(start.subtitle.lang,'en');
  assert.equal(attempts,2);
  const writes = native.filter(m=>m.type==='write_chunk');
  assert.deepEqual(writes.map(m=>[m.track,atob(m.dataBase64)]),[['video','A'],['video','B'],['audio','C']]);
  await nextTurn();
});

const video = n => ({ type:'START_DIRECT_DOWNLOAD', url:'https://media.test/' + n + '.mp4',
  ext:'mp4', title:'Class ' + n, tabId:3 });
const tabItems = [1,2,3].map(n=>({...video(n),kind:'direct',height:720,referer:'https://school.test/classes'}));

test('a batch is admitted atomically, deduplicated, and obeys the same two transfer limit', async t=>{
  const {files,send,session,change} = await fixture(t,{maxConcurrent:2,organizeBy:'site',
    subfolder:'Videos',filenameTemplate:'{title} [{quality}]'},{tabMedia:{3:tabItems}});
  const invalid = await send('START_BATCH',{items:[video(1),video(4)]});
  assert.equal(invalid.ok,false);
  assert.equal(files.size,0);
  const denied = await send('START_BATCH',{items:[video(1),{...video(2),tabId:4}]});
  assert.equal(denied.ok,false);
  assert.equal(files.size,0);
  const result = await send('START_BATCH',{items:[video(1),video(1),video(2),video(3)]});
  assert.deepEqual(result,{ok:true,count:3,queued:1});
  await until(()=>files.size===2);
  assert.equal(files.get(1).filename,'Videos/school.test/Class 1 [720p].mp4');
  assert.equal(Object.keys(session.data.downloadJobs).length,3);
  change(1,{state:'complete',bytesReceived:100});
  await until(()=>files.size===3);
  assert.equal(files.get(3).url,video(3).url);
  await nextTurn();
});

test('protected and buffered entries never start a batch; active export needs a compatible companion',async t=>{
  const {files,send,job} = await fixture(t,{}, {tabMedia:{3:[tabItems[0],{...tabItems[1],drmProtected:true}]}});
  assert.equal((await send('START_BATCH',{items:[video(1),video(2)]})).ok,false);
  assert.equal((await send('START_BATCH',{items:[video(1),{type:'START_MSE_DOWNLOAD'}]})).ok,false);
  assert.equal((await send('START_DIRECT_DOWNLOAD',{...video(1),filenameOverride:'../escape'})).ok,false);
  assert.equal((await send('START_DIRECT_DOWNLOAD',{...video(1),exportOptions:{trim:{start:10,end:1,mode:'fast'}}})).ok,false);
  const result = await send('START_DIRECT_DOWNLOAD',{...video(1),exportOptions:{audioFormat:'mp3'}});
  await until(()=>job(result.jobId).status==='error');
  assert.match(job(result.jobId).error,/Companion/);
  assert.equal(files.size,0);
  await nextTurn();
});

test('local history is opt-in, bounded to file info, warns before repeating individual or batch downloads',async t=>{
  const {files,local,send,change,job} = await fixture(t,{}, {tabMedia:{3:tabItems}});
  const a = await send('START_DIRECT_DOWNLOAD',video(1));
  await until(()=>job(a.jobId).status==='downloading');
  change(1,{state:'complete',bytesReceived:100});
  await until(()=>job(a.jobId).status==='completed');
  assert.equal(local.data.downloadHistory,undefined);
  await send('SAVE_SETTINGS',{settings:{historyEnabled:true}});
  const b = await send('START_DIRECT_DOWNLOAD',video(1));
  await until(()=>job(b.jobId).status==='downloading');
  change(2,{state:'complete',bytesReceived:100});
  await until(()=>local.data.downloadHistory?.entries.length===1);
  assert.doesNotMatch(JSON.stringify(local.data.downloadHistory),/media.test|school.test|https:|outputPath|tabId/);
  const before = await send('GET_TAB_STATE');
  assert.equal(before.history[0].filename,'Class 1.mp4');
  assert.equal(before.history[0].bytes,100);
  assert.equal((await send('START_DIRECT_DOWNLOAD',video(1))).duplicate,true);
  assert.equal((await send('START_BATCH',{items:[video(2),video(1)]})).duplicate,true);
  assert.equal(files.size,2);
  const again = await send('START_BATCH',{items:[video(2),video(1)],allowDuplicate:true});
  assert.equal(again.count,2);
  await until(()=>files.size===4);
  await send('CLEAR_HISTORY');
  change(3,{state:'complete',bytesReceived:100});
  await nextTurn();
  assert.deepEqual((await send('GET_TAB_STATE')).history,[]);
  await send('SAVE_SETTINGS',{settings:{historyEnabled:false}});
  change(4,{state:'complete',bytesReceived:100});
  await nextTurn();
  assert.deepEqual(local.data.downloadHistory.entries,[]);
});

test('private context never exposes, records or checks download history',async t=>{
  const {send,local,start,change,job} = await fixture(t,{historyEnabled:true});
  chrome.tabs.get = async ()=>({incognito:true});
  local.data.downloadHistory = {generation:1,entries:[{id:'some-id',filename:'not visible'}]};
  assert.deepEqual((await send('GET_TAB_STATE')).history,[]);
  const a = await start(1);
  await until(()=>job(a.jobId).status==='downloading');
  change(1,{state:'complete',bytesReceived:100});
  await until(()=>job(a.jobId).status==='completed');
  assert.equal(local.data.downloadHistory.entries.length,1);
  await nextTurn();
});

test('integrated local audio clip streams bytes through the offscreen job and companion without normal downloads',async t=>{
  const {send,job,files} = await fixture(t,{organizeBy:'type',subfolder:'Saved',subtitleMode:'embed'});
  const runtime = chrome.runtime;
  const offscreen = event();
  runtime.onMessage = offscreen;
  await import('../offscreen/offscreen.js?audio-high');
  runtime.sendMessage = async message => message.type.startsWith('OFFSCREEN_') ?
    new Promise(resolve => offscreen.fire(message,{},resolve)) : send(message.type,message);
  const native = [];
  runtime.connectNative = () => {
    const onMessage = event();
    return {onMessage,onDisconnect:event(),disconnect(){},postMessage(msg) {
      native.push(msg);
      const answer = {ping:{type:'pong',supportsAudioExport:true,supportsTrim:true,supportsOpenEndTrim:true},
        start_job:{type:'job_started'}, write_chunk:{type:'chunk_ack',seq:msg.seq},
        finish_job:{type:'job_done',filename:'My clip.m4a',byteLength:4}}[msg.type];
      if (answer) queueMicrotask(()=>onMessage.fire({ok:true,...answer}));
    }};
  };
  globalThis.fetch = async (url,opts) => {
    assert.equal(url,video(1).url);
    assert.equal(opts.credentials,'omit');
    return new Response('data',{headers:{'Content-Type':'video/mp4','Content-Length':'4'}});
  };
  const exportOptions = {audioFormat:'m4a',trim:{start:1,end:10,mode:'precise'}};
  const {jobId} = await send('START_DIRECT_DOWNLOAD',{...video(1),exportOptions,filenameOverride:'My clip'});
  await until(()=>['error','completed'].includes(job(jobId).status));
  assert.equal(job(jobId).status,'completed',job(jobId).error);
  const start = native.find(m=>m.type==='start_job');
  assert.equal(start.filename,'My clip.m4a');
  assert.equal(start.subfolder,'Saved/Audio');
  assert.deepEqual(start.exportOptions,exportOptions);
  assert.equal(start.videoContainer,'direct');
  assert.equal(start.subtitle,null);
  assert.equal(files.size,0);
  assert.equal(atob(native.find(m=>m.type==='write_chunk').dataBase64),'data');
  await nextTurn();
});

test('real FFmpeg pipeline: streamed direct audio clip and precise video use the chosen names, lengths and folders',
  {timeout:30000}, async t=>{
  const {createCompanionSession,findBinary} = await import('../native-host/host.mjs');
  const ffmpeg = findBinary('ffmpeg');
  const probe = findBinary('ffprobe');
  if (!ffmpeg || !probe) return t.skip('Requires local FFmpeg and FFprobe');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const run = promisify(execFile);
  const dir = await fs.mkdtemp(path.join(tmpdir(),'fvd-worker-high-'));
  const previous = process.env.FVD_DOWNLOADS_DIR;
  process.env.FVD_DOWNLOADS_DIR = dir;
  const sessions = [];
  t.after(async()=>{
    await Promise.allSettled(sessions.map(s=>s.cleanupAllJobs()));
    if (previous === undefined) delete process.env.FVD_DOWNLOADS_DIR;
    else process.env.FVD_DOWNLOADS_DIR = previous;
    await fs.rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  });
  const {send,job,files} = await fixture(t,{organizeBy:'type',subfolder:'Fixture',maxConcurrent:1});
  const runtime = chrome.runtime;
  const offscreen = event();
  runtime.onMessage = offscreen;
  await import('../offscreen/offscreen.js?native-export');
  runtime.sendMessage = async m=>m.type.startsWith('OFFSCREEN_')
    ? new Promise(resolve=>offscreen.fire(m,{},resolve)) : send(m.type,m);
  runtime.connectNative = () => {
    const onMessage = event();
    const session = createCompanionSession({send:msg=>queueMicrotask(()=>onMessage.fire(msg))});
    sessions.push(session);
    return {onMessage,onDisconnect:event(),disconnect(){},postMessage(msg){
      session.handleMessage(msg).catch(err=>onMessage.fire({type:'error',error:err.message,ok:false}));
    }};
  };
  const file = path.join(dir,'example.mp4');
  const opts = {windowsHide:true,timeout:10000};
  await run(ffmpeg,['-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=20',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','4','-c:v','libx264','-threads','1',
    '-g','20','-pix_fmt','yuv420p','-c:a','aac',file],opts);
  const data = await fs.readFile(file);
  globalThis.fetch = async () => new Response(data,{headers:{'Content-Type':'video/mp4','Content-Length':String(data.length)}});
  const trim={start:1.25,end:2.75,mode:'precise'};
  const audio = await send('START_DIRECT_DOWNLOAD',{...video(1),filenameOverride:'Sound',
    exportOptions:{audioFormat:'mp3',trim}});
  const clip = await send('START_DIRECT_DOWNLOAD',{...video(1),filenameOverride:'Cut',
    exportOptions:{audioFormat:null,trim}});
  assert.equal(audio.ok,true);
  assert.equal(clip.ok,true);
  for (const [id,name,types] of [[audio.jobId,'Audio/Sound.mp3',['audio']],[clip.jobId,'Clips/Cut.mp4',['audio','video']]]) {
    const deadline = Date.now()+10500;
    while(!['completed','error'].includes(job(id)?.status) && Date.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,40));
    }
    assert.equal(job(id)?.status,'completed',job(id)?.error || 'Export timed out');
    const output = path.join(dir,'Fixture',name);
    assert.equal(path.resolve(job(id).outputPath),path.resolve(output));
    const {stdout} = await run(probe,['-v','error','-of','json','-show_streams','-show_format',output],opts);
    const parsed=JSON.parse(stdout);
    assert.deepEqual(parsed.streams.map(s=>s.codec_type).sort(),types);
    assert.ok(Math.abs(Number(parsed.format.duration)-1.5)<0.3,'Clip duration was '+parsed.format.duration);
  }
  assert.equal(files.size,0);
});

test('global skipIntro precedence, live/short/override warnings, companion guards, and warning merge', async t => {
  const mediaItem = { ...video(1), kind: 'direct', pageUrl: 'https://www.school.test/lesson', duration: 60 };
  const liveItem = { ...video(2), kind: 'direct', pageUrl: 'https://www.school.test/live', isLive: true };
  const shortItem = { ...video(3), kind: 'direct', pageUrl: 'https://www.school.test/short', duration: 8 };
  const otherDomain = { type: 'START_DIRECT_DOWNLOAD', url: 'https://other.test/4.mp4', ext: 'mp4', title: 'Other', tabId: 3, kind: 'direct', pageUrl: 'https://other.test/page', duration: 60 };
  const mseItem = { kind: 'mse', streamId: 'mse-1', frameId: 0, pageUrl: 'https://www.school.test/mse', title: 'MSE Vid', url: 'https://www.school.test/mse' };

  const { send, job, files } = await fixture(
    t,
    { maxConcurrent: 4, skipIntroSec: 15, skipIntroMode: 'precise', skipIntroDomains: ['school.test'], organizeBy: 'type', subtitleMode: 'embed' },
    { tabMedia: { 3: [mediaItem, liveItem, shortItem, otherDomain, mseItem] } }
  );
  const runtime = chrome.runtime;
  const offscreen = event();
  runtime.onMessage = offscreen;
  await import('../offscreen/offscreen.js?skip-intro-guards');
  runtime.sendMessage = async message => message.type.startsWith('OFFSCREEN_')
    ? new Promise(resolve => offscreen.fire(message, {}, resolve))
    : send(message.type, message);
  globalThis.fetch = async () => new Response('data', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' } });

  // 1. Offline companion fails autoSkipIntro with exact message
  const offlineAuto = await send('START_DIRECT_DOWNLOAD', video(1));
  await until(() => job(offlineAuto.jobId).status === 'error');
  assert.equal(
    job(offlineAuto.jobId).error,
    'Skip intro requires the FFmpeg Companion. Start or install the Companion, or set Skip intro to 0s.'
  );

  // 2. Offline companion fails manual open-ended trim with exact message
  const offlineManual = await send('START_DIRECT_DOWNLOAD', {
    ...video(1),
    exportOptions: { audioFormat: null, trim: { start: 5, end: null, mode: 'fast' } }
  });
  await until(() => job(offlineManual.jobId).status === 'error');
  assert.equal(job(offlineManual.jobId).error, 'Open-ended trimming requires the FFmpeg Companion.');

  // 3. Domain mismatch bypasses skip-intro and downloads directly
  const other = await send('START_DIRECT_DOWNLOAD', { type: 'START_DIRECT_DOWNLOAD', url: otherDomain.url, ext: 'mp4', title: 'Other' });
  await until(() => job(other.jobId).status === 'downloading');
  assert.equal(files.size, 1);

  // 4. Per-video skipIntroOverride: 'off' bypasses skip-intro
  const overridden = await send('START_DIRECT_DOWNLOAD', { ...video(1), skipIntroOverride: 'off' });
  await until(() => job(overridden.jobId).status === 'downloading');
  assert.equal(files.size, 2);

  // 5. Live stream does not inject trim and preserves initialWarning
  const live = await send('START_DIRECT_DOWNLOAD', video(2));
  await until(() => job(live.jobId).status === 'downloading');
  assert.match(job(live.jobId).warning, /Skip intro is not applied to live streams\./);

  // 6. Known short duration does not inject trim and preserves exact uncut warning
  const shortJob = await send('START_DIRECT_DOWNLOAD', video(3));
  await until(() => job(shortJob.jobId).status === 'downloading');
  assert.match(job(shortJob.jobId).warning, /Skipped intro cut \(15s\) because video is only 8s long; saved uncut\./);

  // 7. Outdated companion (supportsOpenEndTrim: false) fails with exact message
  const outdated = await fixture(
    t,
    { skipIntroSec: 15, skipIntroMode: 'precise', skipIntroDomains: ['school.test'], organizeBy: 'type' },
    { tabMedia: { 3: [mediaItem] } }
  );
  chrome.runtime.connectNative = () => {
    const onMessage = event();
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage(msg) {
        if (msg.type === 'ping') {
          queueMicrotask(() => onMessage.fire({
            ok: true, type: 'pong', supportsMkv: true, supportsSubtitles: true,
            supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: false
          }));
        }
      }
    };
  };
  const oldAuto = await outdated.send('START_DIRECT_DOWNLOAD', video(1));
  await until(() => outdated.job(oldAuto.jobId).status === 'error');
  assert.equal(
    outdated.job(oldAuto.jobId).error,
    'Skip intro needs the updated FFmpeg Companion. Re-run install-companion.bat or set Skip intro to 0s.'
  );

  // 8. Updated companion: autoSkipIntro keeps Videos/ folder, omits [...], sets subtitle warning, merges job_done warnings
  const updated = await fixture(
    t,
    { skipIntroSec: 15, skipIntroMode: 'precise', skipIntroDomains: ['school.test'], organizeBy: 'type', subtitleMode: 'embed' },
    { tabMedia: { 3: [mediaItem, mseItem] } }
  );
  const upRuntime = chrome.runtime;
  const upOffscreen = event();
  upRuntime.onMessage = upOffscreen;
  await import('../offscreen/offscreen.js?skip-intro-updated');
  upRuntime.sendMessage = async message => message.type.startsWith('OFFSCREEN_')
    ? new Promise(resolve => upOffscreen.fire(message, {}, resolve))
    : updated.send(message.type, message);
  globalThis.fetch = async () => new Response('data', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' } });
  let doneWarnings = ['Skipped intro cut (15s) because video is only 10s long; saved uncut.'];
  const native = [];
  upRuntime.connectNative = () => {
    const onMessage = event();
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage(msg) {
        native.push(msg);
        const answer = {
          ping: { type: 'pong', supportsMkv: true, supportsSubtitles: true, supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: true },
          start_job: { type: 'job_started' },
          write_chunk: { type: 'chunk_ack', seq: msg.seq },
          finish_job: { type: 'job_done', filename: 'Class 1.mp4', byteLength: 4, warnings: doneWarnings }
        }[msg.type];
        if (answer) queueMicrotask(() => onMessage.fire({ ok: true, ...answer }));
      }
    };
  };
  const autoOk = await updated.send('START_DIRECT_DOWNLOAD', video(1));
  await until(() => updated.job(autoOk.jobId).status === 'completed');
  const startMsg = native.find(m => m.type === 'start_job');
  assert.equal(startMsg.subfolder, 'FreeVideoDownloader/Videos');
  assert.equal(startMsg.filename, 'Class 1.mp4');
  assert.deepEqual(startMsg.exportOptions, {
    audioFormat: null,
    trim: { start: 15, end: null, mode: 'precise', autoSkipIntro: true }
  });
  assert.match(updated.job(autoOk.jobId).warning, /Intro skip does not include subtitles\./);
  assert.match(updated.job(autoOk.jobId).warning, /Skipped intro cut \(15s\) because video is only 10s long; saved uncut\./);
  assert.match(updated.job(autoOk.jobId).note, /Faststart MP4 \(FFmpeg\)/);

  // 9. MSE stream gets initialWarning without injecting trim
  const mseJob = await updated.send('START_MSE_DOWNLOAD', { streamId: 'mse-1', frameId: 0, title: 'MSE Vid' });
  await until(() => Boolean(updated.job(mseJob.jobId)?.warning));
  assert.match(updated.job(mseJob.jobId).warning, /Skip intro is not supported for MSE streams; saved uncut\./);
  assert.equal(updated.job(mseJob.jobId).request.exportOptions, null);

  // 10. Manual trim overrides global skip-intro (uses Clips/ + suffix)
  doneWarnings = [];
  const manualClip = await updated.send('START_DIRECT_DOWNLOAD', {
    ...video(1),
    exportOptions: { audioFormat: null, trim: { start: 2, end: null, mode: 'fast' } }
  });
  await until(() => updated.job(manualClip.jobId).status === 'completed');
  const manualStart = native.filter(m => m.type === 'start_job').at(-1);
  assert.equal(manualStart.subfolder, 'FreeVideoDownloader/Clips');
  assert.equal(manualStart.filename, 'Class 1 [from 2s].mp4');
  assert.deepEqual(manualStart.exportOptions, {
    audioFormat: null,
    trim: { start: 2, end: null, mode: 'fast' }
  });
});

test('real FFmpeg pipeline: global skipIntro cuts to end in Videos/ and saves short video uncut with warning',
  { timeout: 30000 }, async t => {
  const { createCompanionSession, findBinary } = await import('../native-host/host.mjs');
  const ffmpeg = findBinary('ffmpeg');
  const probe = findBinary('ffprobe');
  if (!ffmpeg || !probe) return t.skip('Requires local FFmpeg and FFprobe');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'fvd-worker-skip-'));
  const previous = process.env.FVD_DOWNLOADS_DIR;
  process.env.FVD_DOWNLOADS_DIR = dir;
  const sessions = [];
  t.after(async () => {
    await Promise.allSettled(sessions.map(s => s.cleanupAllJobs()));
    if (previous === undefined) delete process.env.FVD_DOWNLOADS_DIR;
    else process.env.FVD_DOWNLOADS_DIR = previous;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const { send, job } = await fixture(t, { organizeBy: 'type', subfolder: 'AutoSkip', skipIntroSec: 1.5, skipIntroMode: 'precise', maxConcurrent: 1 });
  const runtime = chrome.runtime;
  const offscreen = event();
  runtime.onMessage = offscreen;
  await import('../offscreen/offscreen.js?native-skip-intro');
  runtime.sendMessage = async m => m.type.startsWith('OFFSCREEN_')
    ? new Promise(resolve => offscreen.fire(m, {}, resolve)) : send(m.type, m);
  runtime.connectNative = () => {
    const onMessage = event();
    const session = createCompanionSession({ send: msg => queueMicrotask(() => onMessage.fire(msg)) });
    sessions.push(session);
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage(msg) {
        session.handleMessage(msg).catch(err => onMessage.fire({ type: 'error', error: err.message, ok: false }));
      }
    };
  };
  const file = path.join(dir, 'sample.mp4');
  const opts = { windowsHide: true, timeout: 10000 };
  await run(ffmpeg, ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '4', '-c:v', 'libx264', '-threads', '1',
    '-g', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file], opts);
  const data = await fs.readFile(file);
  globalThis.fetch = async () => new Response(data, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(data.length) } });

  const trimmed = await send('START_DIRECT_DOWNLOAD', { ...video(1), filenameOverride: 'Lesson' });
  await send('SAVE_SETTINGS', { settings: { skipIntroSec: 10 } });
  const tooShort = await send('START_DIRECT_DOWNLOAD', { ...video(2), filenameOverride: 'Short' });

  for (const [id, name, expected, warnPattern] of [
    [trimmed.jobId, 'Videos/Lesson.mp4', 2.5, null],
    [tooShort.jobId, 'Videos/Short.mp4', 4.0, /Skipped intro cut \(10s\) because video is only 4(\.\d)?s long; saved uncut\./]
  ]) {
    const deadline = Date.now() + 12000;
    while (!['completed', 'error'].includes(job(id)?.status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.equal(job(id)?.status, 'completed', job(id)?.error || 'Export timed out');
    const output = path.join(dir, 'AutoSkip', name);
    assert.equal(path.resolve(job(id).outputPath), path.resolve(output));
    const { stdout } = await run(probe, ['-v', 'error', '-of', 'json', '-show_format', output], opts);
    const parsed = JSON.parse(stdout);
    assert.ok(Math.abs(Number(parsed.format.duration) - expected) < 0.4, `Expected ~${expected}s, got ${parsed.format.duration}`);
    if (warnPattern) assert.match(job(id).warning, warnPattern);
  }
});

test('late-detected live HLS stream drops autoSkipIntro cleanly with warning; START_BATCH applies global skipIntro', async t => {
  // 1. Live HLS manifest not flagged as isLive in tabMedia (companion offline -> must NOT fail on companion guard)
  const liveHls = await fixture(t, { skipIntroSec: 15, skipIntroMode: 'fast' }, { tabMedia: { 3: [] } });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url) === 'https://unit.test/live.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n');
    }
    return prevFetch(url);
  };
  const liveJob = await liveHls.send('START_HLS_DOWNLOAD', {
    url: 'https://unit.test/live.m3u8',
    title: 'Live Show'
  });
  await until(() => liveHls.sent.some(m => m.type === 'OFFSCREEN_DOWNLOAD_HLS' && m.jobId === liveJob.jobId));
  const hlsMsg = liveHls.sent.find(m => m.type === 'OFFSCREEN_DOWNLOAD_HLS' && m.jobId === liveJob.jobId);
  assert.equal(hlsMsg.exportOptions, undefined);
  assert.equal(liveHls.job(liveJob.jobId).request.exportOptions, null);
  assert.match(liveHls.job(liveJob.jobId).warning, /Skip intro is not applied to live streams\./);

  // 2. Manual trim on a late-detected live HLS stream still throws
  chrome.runtime.connectNative = () => {
    const onMessage = event();
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage(msg) {
        if (msg.type === 'ping') {
          queueMicrotask(() => onMessage.fire({
            ok: true, type: 'pong', supportsMkv: true, supportsSubtitles: true,
            supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: true
          }));
        }
      }
    };
  };
  await new Promise(resolve => setTimeout(resolve, 1600)); // bypass 1500ms disconnected cache
  const manualLive = await liveHls.send('START_HLS_DOWNLOAD', {
    url: 'https://unit.test/live.m3u8',
    title: 'Live Clip',
    exportOptions: { audioFormat: null, trim: { start: 2, end: 8, mode: 'fast' } }
  });
  await until(() => liveHls.job(manualLive.jobId).status === 'error');
  assert.equal(liveHls.job(manualLive.jobId).error, 'Choose an on-demand video for trimming.');

  // 3. START_BATCH injects autoSkipIntro for eligible items and preserves it on queued jobs
  const batchItems = [
    { ...video(1), kind: 'direct', pageUrl: 'https://school.test/a', duration: 90 },
    { ...video(2), kind: 'direct', pageUrl: 'https://school.test/b', duration: 5 }
  ];
  const batchEnv = await fixture(
    t,
    { maxConcurrent: 1, skipIntroSec: 12, skipIntroMode: 'precise', skipIntroDomains: ['school.test'], organizeBy: 'type' },
    { tabMedia: { 3: batchItems } }
  );
  const res = await batchEnv.send('START_BATCH', { items: [video(1), video(2)] });
  assert.equal(res.ok, true);
  assert.equal(res.count, 2);
  const allJobs = Object.values(batchEnv.session.data.downloadJobs);
  const job1 = allJobs.find(j => j.request.url === video(1).url);
  const job2 = allJobs.find(j => j.request.url === video(2).url);
  assert.deepEqual(job1.request.exportOptions, {
    audioFormat: null,
    trim: { start: 12, end: null, mode: 'precise', autoSkipIntro: true }
  });
  assert.equal(job1.filename, 'FreeVideoDownloader/Videos/Class 1.mp4');
  assert.equal(job2.request.exportOptions, null);
  assert.match(job2.request.initialWarning, /Skipped intro cut \(12s\) because video is only 5s long; saved uncut\./);
});

test('cross-origin iframe title propagation, Content-Disposition fallback, and thumbnail overwrite guard', async t => {
  const { send, session } = await fixture(t, {});
  const onMessage = chrome.runtime.onMessage;
  const sendFromFrame = (type, fields, sender) =>
    new Promise(resolve => onMessage.fire({ type, ...fields }, sender, resolve));

  // 1. Main frame establishes pageTitle + siteName; subframe with generic title inherits main frame title & cannot overwrite siteName
  await sendFromFrame('CONTENT_VIDEOS_FOUND', {
    payload: {
      pageTitle: 'Quantum Computing Explained - CourseHub',
      siteName: 'CourseHub',
      pageUrl: 'https://coursehub.example/watch/1',
      videos: [],
      sniffedManifests: [],
      mseStreams: []
    }
  }, { tab: { id: 3, url: 'https://coursehub.example/watch/1', title: 'Quantum Computing Explained - CourseHub' }, frameId: 0 });

  assert.equal(session.data.tabMeta['3'].pageTitle, 'Quantum Computing Explained');
  assert.equal(session.data.tabMeta['3'].mainFrameTitle, 'Quantum Computing Explained');
  assert.equal(session.data.tabMeta['3'].siteName, 'CourseHub');

  await sendFromFrame('CONTENT_VIDEOS_FOUND', {
    payload: {
      pageTitle: 'Video Player',
      siteName: 'EmbedHost',
      pageUrl: 'https://embed.other.example/player',
      videos: [{
        url: 'https://cdn.other.example/lecture.mp4',
        frameThumbnail: 'data:image/webp;base64,INTRO1',
        frameTimeSec: 1.5,
        isIntroFrame: true
      }],
      activeMeta: {
        title: 'Video Player',
        frameThumbnail: 'data:image/webp;base64,INTRO1',
        frameTimeSec: 1.5,
        isIntroFrame: true
      }
    }
  }, { tab: { id: 3, url: 'https://coursehub.example/watch/1', title: 'Quantum Computing Explained - CourseHub' }, frameId: 2 });

  assert.equal(session.data.tabMeta['3'].pageTitle, 'Quantum Computing Explained');
  assert.equal(session.data.tabMeta['3'].siteName, 'CourseHub');
  let item = session.data.tabMedia['3'].find(i => i.url === 'https://cdn.other.example/lecture.mp4');
  assert.equal(item.title, 'Quantum Computing Explained');
  assert.equal(item.frameThumbnail, 'data:image/webp;base64,INTRO1');
  assert.equal(item.isIntroFrame, true);
  assert.equal(item.frameTimeSec, 1.5);

  // 2. Post-intro frame ALWAYS replaces intro frame; subsequent intro frame NEVER overwrites post-intro frame
  await sendFromFrame('CONTENT_VIDEOS_FOUND', {
    payload: {
      pageTitle: '',
      videos: [{
        url: 'https://cdn.other.example/lecture.mp4',
        frameThumbnail: 'data:image/webp;base64,POSTINTRO',
        frameTimeSec: 8.2,
        isIntroFrame: false
      }],
      activeMeta: {
        title: '',
        frameThumbnail: 'data:image/webp;base64,POSTINTRO',
        frameTimeSec: 8.2,
        isIntroFrame: false
      }
    }
  }, { tab: { id: 3, url: 'https://coursehub.example/watch/1', title: 'Quantum Computing Explained - CourseHub' }, frameId: 2 });

  item = session.data.tabMedia['3'].find(i => i.url === 'https://cdn.other.example/lecture.mp4');
  assert.equal(item.frameThumbnail, 'data:image/webp;base64,POSTINTRO');
  assert.equal(item.isIntroFrame, false);
  assert.equal(item.frameTimeSec, 8.2);
  assert.equal(session.data.tabMeta['3'].activeMeta.frameThumbnail, 'data:image/webp;base64,POSTINTRO');
  assert.equal(session.data.tabMeta['3'].activeMeta.isIntroFrame, false);

  await sendFromFrame('CONTENT_VIDEOS_FOUND', {
    payload: {
      pageTitle: '',
      videos: [{
        url: 'https://cdn.other.example/lecture.mp4',
        frameThumbnail: 'data:image/webp;base64,INTRO2',
        frameTimeSec: 0.4,
        isIntroFrame: true
      }],
      activeMeta: {
        title: '',
        frameThumbnail: 'data:image/webp;base64,INTRO2',
        frameTimeSec: 0.4,
        isIntroFrame: true
      }
    }
  }, { tab: { id: 3, url: 'https://coursehub.example/watch/1', title: 'Quantum Computing Explained - CourseHub' }, frameId: 2 });

  item = session.data.tabMedia['3'].find(i => i.url === 'https://cdn.other.example/lecture.mp4');
  assert.equal(item.frameThumbnail, 'data:image/webp;base64,POSTINTRO');
  assert.equal(item.isIntroFrame, false);
  assert.equal(session.data.tabMeta['3'].activeMeta.frameThumbnail, 'data:image/webp;base64,POSTINTRO');

  // 3. Subframe PAGE_MANIFEST_SNIFFED and PAGE_MSE_UPDATED inherit sender.tab.title when tabMeta is empty
  await sendFromFrame('PAGE_MANIFEST_SNIFFED', {
    payload: { url: 'https://cdn.other.example/stream.m3u8', kind: 'hls', pageTitle: 'Embedded Video' }
  }, { tab: { id: 9, url: 'https://lectures.example/ep2', title: 'Episode 2: Sorting - Lectures' }, frameId: 3 });

  const hlsItem = session.data.tabMedia['9'].find(i => i.url === 'https://cdn.other.example/stream.m3u8');
  assert.equal(hlsItem.title, 'Episode 2: Sorting');

  await sendFromFrame('PAGE_MSE_UPDATED', {
    payload: { stream: { streamId: 's1', hasVideo: true, hasAudio: true }, pageTitle: '' }
  }, { tab: { id: 9, url: 'https://lectures.example/ep2', title: 'Episode 2: Sorting - Lectures' }, frameId: 3 });

  const mseItem = session.data.tabMedia['9'].find(i => i.streamId === 's1');
  assert.equal(mseItem.title, 'Episode 2: Sorting');

  // 4. onHeadersReceived derives clean fallback title from Content-Disposition for direct media
  chrome.webRequest.onHeadersReceived.fire({
    tabId: 11,
    statusCode: 200,
    url: 'https://files.example/download?id=999',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Length', value: '500000' },
      { name: 'Content-Disposition', value: 'attachment; filename*=UTF-8\'\'Summer%20Keynote%202026.mp4' }
    ]
  });
  await until(() => session.data.tabMedia['11']?.length === 1);
  assert.equal(session.data.tabMedia['11'][0].title, 'Summer Keynote 2026');

  // 5. RESCAN_TAB inherits tab.title when main frame has generic title and subframe has empty title
  chrome.tabs.get = async () => ({ id: 12, url: 'https://video.example/show', title: 'Nature Documentary - Video' });
  chrome.scripting = {
    async executeScript(opts) {
      if (opts.files) return [];
      return [
        { frameId: 1, result: { pageTitle: '', videos: [{ url: 'https://cdn.example/doc.mp4' }] } },
        { frameId: 0, result: { pageTitle: 'Video', siteName: 'Video', videos: [] } }
      ];
    }
  };
  const rescan = await send('RESCAN_TAB', { tabId: 12 });
  assert.equal(rescan.ok, true);
  assert.equal(session.data.tabMeta['12'].pageTitle, 'Nature Documentary');
  assert.equal(session.data.tabMedia['12'][0].title, 'Nature Documentary');
});

test('Smart Cut companion guards and encodeQuality high propagation into exportOptions and start_job', async t => {
  const mediaItem = { ...video(1), kind: 'direct', pageUrl: 'https://school.test/lesson', duration: 60 };

  // 1. Offline companion fails smart cut with exact message
  const offline = await fixture(t, {}, { tabMedia: { 3: [mediaItem] } });
  const offJob = await offline.send('START_DIRECT_DOWNLOAD', {
    ...video(1),
    exportOptions: { audioFormat: null, trim: { start: 2, end: 10, mode: 'smart' } }
  });
  await until(() => offline.job(offJob.jobId).status === 'error');
  assert.equal(offline.job(offJob.jobId).error, 'Smart cut requires the FFmpeg Companion.');

  // 2. Outdated companion (supportsSmartCut: false) fails smart cut with exact message
  const outdated = await fixture(t, {}, { tabMedia: { 3: [mediaItem] } });
  chrome.runtime.connectNative = () => {
    const onMessage = event();
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage(msg) {
        if (msg.type === 'ping') {
          queueMicrotask(() => onMessage.fire({
            ok: true, type: 'pong', supportsMkv: true, supportsSubtitles: true,
            supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: true,
            supportsSmartCut: false
          }));
        }
      }
    };
  };
  const oldJob = await outdated.send('START_DIRECT_DOWNLOAD', {
    ...video(1),
    exportOptions: { audioFormat: null, trim: { start: 2, end: 10, mode: 'smart' } }
  });
  await until(() => outdated.job(oldJob.jobId).status === 'error');
  assert.equal(outdated.job(oldJob.jobId).error, 'Smart cut needs the updated FFmpeg Companion.');

  // 3. Updated companion with supportsSmartCut: true + encodeQuality: 'high' propagates encodeQuality into exportOptions & start_job
  const ready = await fixture(t, { encodeQuality: 'high' }, { tabMedia: { 3: [mediaItem] } });
  const runtime = chrome.runtime;
  const offscreen = event();
  runtime.onMessage = offscreen;
  await import('../offscreen/offscreen.js?smart-cut-high');
  runtime.sendMessage = async message => message.type.startsWith('OFFSCREEN_')
    ? new Promise(resolve => offscreen.fire(message, {}, resolve))
    : ready.send(message.type, message);
  globalThis.fetch = async () => new Response('data', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' } });
  const native = [];
  runtime.connectNative = () => {
    const onMessage = event();
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage(msg) {
        native.push(msg);
        const answer = {
          ping: {
            type: 'pong', supportsMkv: true, supportsSubtitles: true,
            supportsAudioExport: true, supportsTrim: true, supportsOpenEndTrim: true,
            supportsSmartCut: true
          },
          start_job: { type: 'job_started' },
          write_chunk: { type: 'chunk_ack', seq: msg.seq },
          finish_job: { type: 'job_done', filename: 'Class 1 [2-10s].mp4', byteLength: 4, warnings: [] }
        }[msg.type];
        if (answer) queueMicrotask(() => onMessage.fire({ ok: true, ...answer }));
      }
    };
  };

  const state = await ready.send('GET_TAB_STATE');
  assert.equal(state.companion.supportsSmartCut, true);
  assert.equal(state.settings.encodeQuality, 'high');

  const okJob = await ready.send('START_DIRECT_DOWNLOAD', {
    ...video(1),
    exportOptions: { audioFormat: null, trim: { start: 2, end: 10, mode: 'smart' } }
  });
  await until(() => ready.job(okJob.jobId).status === 'completed');
  const startMsg = native.find(m => m.type === 'start_job');
  assert.equal(startMsg.encodeQuality, 'high');
  assert.deepEqual(startMsg.exportOptions, {
    audioFormat: null,
    trim: { start: 2, end: 10, mode: 'smart' },
    encodeQuality: 'high'
  });
});

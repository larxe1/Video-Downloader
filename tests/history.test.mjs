import test from 'node:test';
import assert from 'node:assert/strict';
import { historyKey, nextHistory, readHistoryState, clearedHistory } from '../background/history.js';
import { defaults } from '../background/download-policy.js';

test('record keys distinguish tracks, clips and output format but not renames', async()=>{
  const r = {url:'https://media.test/file.mp4?version=42',type:'START_HLS_DOWNLOAD'};
  const key = await historyKey(r,defaults);
  assert.equal(await historyKey({...r,filenameOverride:'New name'},defaults),key);
  for(const choice of [{audioTrackId:'0'},{videoTrackId:'HD'}, {exportOptions:{audioFormat:'mp3'}},
    {exportOptions:{trim:{start:1,end:5,mode:'fast'}}}]) {
    assert.notEqual(await historyKey({...r,...choice},defaults),key);
  }
  assert.notEqual(await historyKey(r,{...defaults,outputFormat:'mkv'}),key);
  assert.notEqual(await historyKey(r,{...defaults,audioLanguage:'ja'}),key);
  assert.doesNotMatch(key,/media|file|version|https/);
});

test('history is bounded, includes only completed file metadata, old in-flight jobs respect clear',()=>{
  let state = readHistoryState({});
  const job = {historyKey:'id',historyGeneration:0,status:'completed',filename:'C:\\Downloads\\Lesson.mp4',
    url:'https://fixture.test/download',outputPath:'C:\\Downloads\\Lesson.mp4',bytesDownloaded:99,kind:'direct',updatedAt:12};
  for(const status of ['error','cancelled','paused']) assert.equal(nextHistory(state,{...job,status}),state);
  for(let n=0;n<210;n++) state=nextHistory(state,{...job,historyKey:String(n)});
  assert.equal(state.entries.length,200);
  assert.equal(state.entries[0].id,'209');
  assert.equal(state.entries[0].filename,'Lesson.mp4');
  assert.doesNotMatch(JSON.stringify(state),/Downloads|fixture|https|outputPath/);
  state=nextHistory(state,{...job,historyKey:'201'});
  assert.equal(state.entries.length,200);
  assert.equal(state.entries[0].id,'201');
  const cleared = clearedHistory(state);
  assert.deepEqual(nextHistory(cleared,job).entries,[]);
});

test('history keys distinguish autoSkipIntro open-ended trims from uncut and manual clips', async () => {
  const r = { url: 'https://media.test/file.mp4?version=42', type: 'START_HLS_DOWNLOAD' };
  const uncut = await historyKey(r, defaults);
  const autoSkip = await historyKey({ ...r, exportOptions: { audioFormat: null, trim: { start: 15, end: null, mode: 'fast', autoSkipIntro: true } } }, defaults);
  const manualOpen = await historyKey({ ...r, exportOptions: { audioFormat: null, trim: { start: 15, end: null, mode: 'fast' } } }, defaults);
  assert.notEqual(autoSkip, uncut);
  assert.notEqual(manualOpen, uncut);
  assert.notEqual(autoSkip, manualOpen);
});

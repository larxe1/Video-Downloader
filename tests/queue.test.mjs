import test from 'node:test';
import assert from 'node:assert/strict';
import { browserState, claimJobs, patchJob, publicJob } from '../background/queue.js';

test('claim available slots in FIFO order, never drop paused or waiting items', () => {
  const jobs = {};
  for (let i = 0; i < 40; i++) patchJob(jobs, String(i), {request:{}, status:'queued', kind:'hls', queuedAt:i});
  assert.deepEqual(claimJobs(jobs,2).map(j=>j.id),['0','1']);
  assert.deepEqual(claimJobs(jobs,2),[]);
  patchJob(jobs,'0',{status:'paused'});
  patchJob(jobs,'0',{status:'downloading', progress:40});
  assert.equal(jobs[0].status,'paused');
  assert.equal(publicJob(jobs[0]).canResume,true);
  assert.deepEqual(claimJobs(jobs,2).map(j=>j.id),['2']);
  for (let i=1;i<30;i++) patchJob(jobs,String(i),{status:'completed'},100+i);
  assert.equal(Object.values(jobs).length, 23);
  assert.equal(jobs[0].status,'paused');
  assert.equal(jobs[39].status,'queued');
  assert.equal(patchJob(jobs,'29',{status:'downloading'}),null);
  assert.equal(patchJob(jobs,'1',{status:'downloading'}),null);
  assert.equal(jobs[29].request,undefined);
});

test('browser completion, interruption and cancellation are distinct', () => {
  assert.equal(browserState({state:'in_progress',paused:true}).status,'paused');
  assert.equal(browserState({state:'interrupted',canResume:true}).status,'interrupted');
  assert.equal(browserState({state:'interrupted',canResume:false}).status,'error');
  assert.equal(browserState({state:'interrupted',error:'USER_CANCELED'}).status,'cancelled');
  assert.equal(browserState({state:'complete'}).status,'completed');
  assert.equal(publicJob({status:'remuxing',kind:'dash'}).canPause,false);
  assert.equal(publicJob({status:'assembling',kind:'mse'}).canResume,false);
});

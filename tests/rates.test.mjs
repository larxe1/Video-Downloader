import test from 'node:test';
import assert from 'node:assert/strict';
import {createMeter} from '../background/rates.js';

test('independent direct byte rate and ETA, no invented ETA for unknown totals or live content',()=>{
  const sample=createMeter();
  const a={id:'1',status:'downloading',bytesDownloaded:0,totalBytes:10000};
  const b={id:'2',status:'downloading',bytesDownloaded:300};
  assert.equal(sample(a,0).speedBps,null);
  sample(b,0);
  assert.deepEqual(sample({...a,bytesDownloaded:1000},1000),{speedBps:1000,etaSeconds:9});
  assert.deepEqual(sample({...b,bytesDownloaded:800},1000),{speedBps:500,etaSeconds:null});
  assert.equal(sample({...a,bytesDownloaded:2000,isLive:true},2000).etaSeconds,null);
});

test('segment estimates reset on pause, long stall, rollback and finish',()=>{
  const sample=createMeter();
  const job={id:'stream',status:'downloading',bytesDownloaded:0,completedSegments:0,totalSegments:10};
  sample(job,0);
  Object.assign(job,{bytesDownloaded:4000,completedSegments:2});
  assert.deepEqual(sample(job,2000),{speedBps:2000,etaSeconds:8});
  assert.equal(sample(job,8000).speedBps,null);
  sample({...job,status:'paused'},8100);
  assert.equal(sample(job,50000).speedBps,null);
  assert.equal(sample({...job,bytesDownloaded:5000},51000).speedBps,1000);
  assert.equal(sample({...job,bytesDownloaded:10},52000).speedBps,null);
  assert.equal(sample({...job,status:'completed'},53000).etaSeconds,null);
});

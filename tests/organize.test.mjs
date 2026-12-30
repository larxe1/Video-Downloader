import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOutputName, validateExport } from '../background/organize.js';
import { normalizeSettings, readSettings } from '../background/download-policy.js';

const base = {title:'Procedural Law',site:'Media.Example',quality:'1080p',language:'ja',ext:'mp4',
  date:new Date(2026,11,30), settings:{subfolder:'Lectures'}};

test('folder grouping, filename tokens and manual stems are Windows-safe', () => {
  assert.equal(makeOutputName(base),'Lectures/Procedural Law (1080p).mp4');
  const settings = {...base.settings,organizeBy:'site',
    filenameTemplate:'{site} {date} - {title} [{quality}] [{language}]'};
  assert.equal(makeOutputName({...base,settings}),'Lectures/media.example/media.example 2026-12-30 - Procedural Law [1080p] [ja].mp4');
  assert.equal(makeOutputName({...base,settings,filenameOverride:'Short name'}),'Lectures/media.example/Short name.mp4');
  assert.equal(makeOutputName({...base,settings:{organizeBy:'type',filenameTemplate:'{type} - {title}'},
    exportOptions:{audioFormat:'mp3'},ext:'mp3'}),'Audio/Audio - Procedural Law.mp3');
  assert.equal(makeOutputName({...base,settings:{organizeBy:'date'},exportOptions:{trim:{start:10,end:20}}}),
    '2026-12-30/Procedural Law (1080p) [10-20s].mp4');
  assert.doesNotMatch(makeOutputName({...base,settings:{},title:'../../CON bad: title'}),/[\\/:]/);
  for (const filenameOverride of ['CON','NUL.mp4','../x','bad\\path','invalid:filename','trail.']) {
    assert.throws(()=>makeOutputName({...base,filenameOverride}));
  }
});

test('invalid templates, filter rules and exports are rejected; malformed stored settings recover',()=>{
  for (const filenameTemplate of ['{title}/abc','{bad}', 'title}}', '../x']) {
    assert.throws(()=>normalizeSettings({filenameTemplate}));
    assert.equal(readSettings({filenameTemplate}).filenameTemplate,'');
  }
  assert.deepEqual(normalizeSettings({hiddenDomains:['CDN.example','cdn.example']}).hiddenDomains,['cdn.example']);
  assert.throws(()=>normalizeSettings({hiddenDomains:['https://bad.example/v']}));
  assert.equal(readSettings({}).historyEnabled,false);
  assert.equal(readSettings({}).hideAds,false);
  assert.equal(validateExport({audioFormat:null,trim:null}),null);
  assert.throws(()=>validateExport({audioFormat:'exe'}));
  for(const trim of [{start:0,end:Infinity,mode:'fast'},{start:-1,end:30,mode:'precise'},
    {start:100,end:100,mode:'fast'},{start:0,end:10,mode:'bogus'}]) assert.throws(()=>validateExport({trim}));
  const options = {audioFormat:'m4a',trim:{start:0.25,end:6,mode:'precise'}};
  assert.deepEqual(validateExport(options),options);
});

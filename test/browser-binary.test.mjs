import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BROWSER_BINARY_CANDIDATES,findBrowserBinary,resolveBrowserBinary} from '../src/browser-binary.mjs';

test('the candidate list names the same browser in the places a Linux host puts it',()=>{
  assert.ok(BROWSER_BINARY_CANDIDATES.length>=2);
  assert.ok(BROWSER_BINARY_CANDIDATES.every(candidate=>candidate.startsWith('/')));
  assert.ok(BROWSER_BINARY_CANDIDATES.includes('/usr/bin/google-chrome'));
  assert.ok(BROWSER_BINARY_CANDIDATES.includes('/usr/bin/chromium-headless-shell'));
  assert.equal(new Set(BROWSER_BINARY_CANDIDATES).size,BROWSER_BINARY_CANDIDATES.length);
});

test('the first candidate that is really there is the one that is used',()=>{
  const dir=mkdtempSync(join(tmpdir(),'eternyx-browser-binary-'));
  try{
   mkdirSync(join(dir,'bin'));
   const first=join(dir,'bin','first');
   const second=join(dir,'bin','second');
   writeFileSync(first,'');
   writeFileSync(second,'');
   assert.equal(findBrowserBinary([join(dir,'missing'),first,second]),first);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a directory is not a browser',()=>{
  const dir=mkdtempSync(join(tmpdir(),'eternyx-browser-binary-'));
  try{
   mkdirSync(join(dir,'not-a-file'));
   assert.equal(findBrowserBinary([join(dir,'not-a-file')]),null);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a host with no browser answers with no browser, never with a download',()=>{
  assert.equal(findBrowserBinary(['/nonexistent-eternyx-browser']),null);
  assert.equal(resolveBrowserBinary(undefined,['/nonexistent-eternyx-browser']),null);
});

test('a named browser is used exactly as it was named',()=>{
  assert.equal(resolveBrowserBinary('/opt/chromium/chrome'),'/opt/chromium/chrome');
  assert.equal(resolveBrowserBinary(null,['/nonexistent-eternyx-browser']),null);
});

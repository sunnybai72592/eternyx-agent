import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {buildPreview} from '../scripts/build-edge-preview.mjs';
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'agent-edge-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
test('static preview exports only six allowlisted assets',t=>{
 const dir=fixture(t),expected=['404.html','_headers','index.html','presentation.js','preview.js','style.css'];
 assert.deepEqual(buildPreview(dir),expected);assert.deepEqual(readdirSync(dir).sort(),expected);
});
test('build refuses nonempty output without deleting private files',t=>{
 const dir=fixture(t);writeFileSync(join(dir,'private.txt'),'preserve');assert.throws(()=>buildPreview(dir),/NOT_EMPTY/);assert.equal(readFileSync(join(dir,'private.txt'),'utf8'),'preserve');
});
test('preview cannot solicit credentials or invoke local and hosted APIs',t=>{
 const dir=fixture(t);buildPreview(dir);
 const html=readFileSync(join(dir,'index.html'),'utf8'),js=readFileSync(join(dir,'preview.js'),'utf8');
 assert.match(html,/static design preview/i);assert.doesNotMatch(html,/<form\b|<textarea\b|<input\b|\/api\//i);
 assert.doesNotMatch(js,/\bfetch\s*\(|XMLHttpRequest|WebSocket|\/api\/|supabase\.co|127\.0\.0\.1/);
 const headers=readFileSync(join(dir,'_headers'),'utf8');for(const value of ["connect-src 'none'","form-action 'none'","frame-ancestors 'none'","default-src 'none'","X-Robots-Tag: noindex, nofollow"])assert.ok(headers.includes(value));
});
test('five accents are inside profile personalization only',t=>{
 const dir=fixture(t);buildPreview(dir);const html=readFileSync(join(dir,'index.html'),'utf8');
 const match=html.match(/<details class="preferences"><summary>Profile<\/summary>(.*?)<\/details>/s);assert.ok(match);assert.match(match[1],/id="personalization"/);
 for(const value of ['violet','blue','teal','amber','rose'])assert.equal((match[1].match(new RegExp('value="'+value+'"','g'))||[]).length,1);
});
test('no fallback app or login is shipped as 404 page',t=>{
 const dir=fixture(t);buildPreview(dir);const html=readFileSync(join(dir,'404.html'),'utf8');assert.match(html,/No hosted API/);assert.doesNotMatch(html,/<script|<form/i);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const html=readFileSync(new URL('../examples/field-tools/eternyx-coating-report.html',import.meta.url),'utf8');
const source=html.match(/<script>([\s\S]+)<\/script>/)[1];
function fixture(){
 const elements=new Map();
 let copied,downloaded,selected=false,confirm=true;
 const el=id=>{
  if(!elements.has(id))elements.set(id,{value:'',disabled:true,textContent:'',listeners:{},select(){selected=true;},focus(){},addEventListener(name,fn){this.listeners[name]=fn;}});
  return elements.get(id);
 };
 const context=createContext({
  document:{getElementById:id=>el(id),body:{append(){}},createElement:()=>({click(){},remove(){}})},
  navigator:{clipboard:{async writeText(text){copied=text;}}},window:{confirm:()=>confirm},Blob,
  URL:{createObjectURL:blob=>{downloaded=blob;return 'blob:test';},revokeObjectURL(){}},setTimeout:fn=>fn()
 });
 runInContext(source,context);
 return {el,context,call:(id,event='click')=>el(id).listeners[event](),build:notes=>context.buildReport(notes),copied:()=>copied,downloaded:()=>downloaded,selected:()=>selected,confirm:x=>confirm=x};
}
test('synthetic example reaches an editable downloadable draft through its controls',async()=>{
 const f=fixture();f.call('sample');f.call('generate');
 assert.match(f.el('draft').value,/Project: FICTIONAL TRAINING YARD/);
 assert.match(f.el('draft').value,/WFT: 190 µm/);
 assert.match(f.el('draft').value,/DFT: Not recorded/);
 assert.match(f.el('draft').value,/Holiday test: Not recorded/);
 assert.match(f.el('notice').textContent,/2 missing fields and 1 unclassified/);
 f.el('draft').value+='\nReviewed draft note';f.call('draft','input');
 await f.call('copy');assert.match(f.copied(),/Reviewed draft note/);
 f.call('download');assert.equal(await f.downloaded().text(),f.el('draft').value);
});
test('keeps warnings, measurements, repeated entries and unclassified data as written',()=>{
 const f=fixture();const result=f.build('DFT: 0 µm\r\nDFT: 32 µm\r\n Holiday detection: Not done\r\nSurface prep: Done in zone A\r\nUnknown: value: details');
 assert.match(result.text,/DFT:\n  - 0 µm\n  - 32 µm/);
 assert.match(result.text,/Holiday test: Not done/);
 assert.match(result.text,/Surface preparation: Done in zone A/);
 assert.match(result.text,/UNCLASSIFIED NOTES[\s\S]+Unknown: value: details/);
 assert.doesNotMatch(result.text,/passed|acceptable/i);
});
test('blank and oversized notes are rejected; free text stays unclassified',()=>{
 const f=fixture();
 assert.throws(()=>f.build(' \n '),/Enter shift notes/);
 assert.throws(()=>f.build('x'.repeat(12001)),/12,000/);
 const result=f.build('We painted sample line A. DFT measured but no reading recorded.');
 assert.match(result.text,/Work completed: Not recorded/);
 assert.match(result.text,/UNCLASSIFIED NOTES[\s\S]+We painted sample line A/);
});
test('a rejected replacement keeps edits, and input is never rendered as HTML',()=>{
 const f=fixture();f.el('notes').value='Project: <img src=x onerror=alert(1)>';f.call('generate');
 assert.match(f.el('draft').value,/<img src=x onerror=alert\(1\)>/);
 assert.doesNotMatch(source,/\binnerHTML\b|\binsertAdjacentHTML\b/);
 f.el('draft').value='Manual edit';f.confirm(false);f.call('generate');assert.equal(f.el('draft').value,'Manual edit');
 f.call('sample');assert.match(f.el('notes').value,/^Project: <img/);
});
test('clipboard errors fall back to selecting the text',async()=>{
 const f=fixture();f.el('draft').value='draft';f.context.navigator.clipboard=undefined;
 await f.call('copy');assert.equal(f.selected(),true);
});
test('document has no network dependencies or saved state',()=>{
 assert.doesNotMatch(html,/<(?:script|link|img)[^>]+(?:src=|href=)|\blocalStorage\b|\bsessionStorage\b|\bfetch\s*\(/);
 assert.match(html,/connect-src 'none'/);
});

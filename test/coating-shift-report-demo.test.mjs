import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const html=readFileSync(new URL('../examples/field-tools/eternyx-coating-report.html',import.meta.url),'utf8');
const source=html.match(/<script>([\s\S]+)<\/script>/)[1];
function fixture(){
 const elements=new Map();
 let copied,downloaded,selected=false,confirm=true;
 function node(tag=''){
  return {tag,value:'',disabled:true,hidden:false,textContent:'',listeners:{},children:[],select(){selected=true;},focus(){this.focused=true;},
   addEventListener(name,fn){this.listeners[name]=fn;},append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=nodes;},
   querySelector(wanted){for(const child of this.children){if(child.tag===wanted)return child;const inside=child.querySelector(wanted);if(inside)return inside;}return null;}
  };
 }
 const el=id=>{if(!elements.has(id))elements.set(id,node());return elements.get(id);};
 const context=createContext({
  document:{getElementById:id=>el(id),body:{append(){}},createElement:tag=>Object.assign(node(tag),{click(){},remove(){}})},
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

test('rough example opens the sorter and applies only explicitly assigned lines',()=>{
 const f=fixture();f.call('rough-sample');
 assert.equal(f.el('sort-panel').hidden,false);
 const rows=f.el('sort-rows').children;
 const reading=rows.find(row=>row.children[0].textContent.includes('190 µm'));
 const select=reading.children[1];select.value='WFT';select.listeners.change();
 assert.match(f.el('sort-count').textContent,/1 assigned/);
 f.call('generate');
 assert.match(f.el('draft').value,/WFT: S-04 point A read 190 µm wet film\./);
 assert.match(f.el('draft').value,/DFT: Not recorded/);
 assert.match(f.el('draft').value,/UNCLASSIFIED NOTES[\s\S]+Bay B/);
 assert.equal(f.el('draft').value.match(/190 µm/g).length,1);
});
test('changing source notes never silently reuses earlier line assignments',()=>{
 const f=fixture();f.el('notes').value='A reading was 0 µm.\nLine inspected by X.';
 f.call('sort-open');const select=f.el('sort-rows').children[0].children[1];
 select.value='DFT';select.listeners.change();f.call('generate');
 const original=f.el('draft').value;assert.match(original,/DFT: A reading was 0 µm/);
 f.el('notes').value='Unrelated test note.\n'+f.el('notes').value;
 f.call('notes','input');assert.equal(f.el('sort-panel').hidden,true);
 assert.equal(f.el('draft').value,original);
 assert.match(f.el('sort-notice').textContent,/Sort again/);
 f.call('generate');assert.match(f.el('draft').value,/DFT: Not recorded/);
 assert.match(f.el('draft').value,/UNCLASSIFIED NOTES[\s\S]+A reading was 0 µm/);
});
test('the sorter preserves line order, explicit labels, literal values and reset',()=>{
 const f=fixture();f.el('notes').value='DFT: 95 µm\nReading 0 µm\nDFT: 67 µm\n<img src=x onerror=alert(1)>';
 f.call('sort-open');
 const rows=f.el('sort-rows').children;assert.equal(rows.length,2);
 assert.match(rows[1].children[0].textContent,/<img src=x/);
 const dd=rows[0].children[1];dd.value='DFT';dd.listeners.change();
 f.call('generate');assert.match(f.el('draft').value,/DFT:\n  - 95 µm\n  - Reading 0 µm\n  - 67 µm/);
 f.call('sort-reset');assert.equal(f.el('sort-reset').disabled,true);
 f.call('generate');assert.match(f.el('draft').value,/UNCLASSIFIED NOTES[\s\S]+Reading 0 µm/);
});
test('notes beyond sorter display cap survive in full in the draft',()=>{
 const f=fixture();f.el('notes').value=Array.from({length:65},(_,i)=>'Raw note '+i).join('\n');
 f.call('sort-open');assert.equal(f.el('sort-rows').children.length,60);
 assert.match(f.el('sort-count').textContent,/65 still unclassified/);
 f.call('generate');assert.match(f.el('draft').value,/- Raw note 64/);
});

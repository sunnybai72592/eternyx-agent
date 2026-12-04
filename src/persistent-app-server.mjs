// Fixed acceptance-only application. No user source or remote bindings.
import {createServer} from 'node:http';
import {readFileSync,existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {timingSafeEqual} from 'node:crypto';
const config=JSON.parse(readFileSync(new URL('./spec.json',import.meta.url),'utf8'));
const token=readFileSync(new URL('./run-token',import.meta.url),'utf8');
const path=new URL('./inventory.db',import.meta.url);
const fresh=!existsSync(path);
const batch=Array.isArray(config.operations);
const kinds=new Map([
 ['inventory',{max:1000000,caption:'Inventory',label:'Item',measure:'Quantity'}],
 ['task-progress',{max:100,caption:'Task progress',label:'Task',measure:'Progress (%)'}],
 ['service-capacity',{max:1000,caption:'Service capacity',label:'Service',measure:'Available slots'}]
]);
const kind=config.spec.template??'inventory',domain=kinds.get(kind);
if(!domain||(!batch&&Object.hasOwn(config.spec,'template')))throw Error('APP_TEMPLATE_DENIED');
const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;');
if(fresh){
 db.exec('BEGIN IMMEDIATE');
 try{
  db.exec('CREATE TABLE items(id TEXT PRIMARY KEY,label TEXT NOT NULL,quantity INTEGER NOT NULL CHECK(quantity BETWEEN 0 AND '+domain.max+'),revision INTEGER NOT NULL CHECK(revision>=1)) STRICT; CREATE TABLE applied(event TEXT PRIMARY KEY,id TEXT NOT NULL,quantity INTEGER NOT NULL) STRICT; PRAGMA application_id=1163152729;');
  if(batch)db.exec('CREATE TABLE crud_events(sequence INTEGER PRIMARY KEY,event TEXT UNIQUE NOT NULL,operation TEXT NOT NULL,id TEXT NOT NULL) STRICT;');
  const insert=db.prepare('INSERT INTO items VALUES(?,?,?,1)');
  for(const i of config.spec.items)insert.run(i.id,i.label,i.quantity);
  db.exec('COMMIT');
 }catch(e){db.exec('ROLLBACK');throw e;}
}
if(db.prepare('PRAGMA application_id').get().application_id!==1163152729||db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('APP_DB_INVALID');
const list=()=>db.prepare('SELECT id,label,quantity,revision FROM items ORDER BY id').all();
const escape=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const equalToken=v=>typeof v==='string'&&Buffer.byteLength(v)===64&&timingSafeEqual(Buffer.from(v),Buffer.from(token));
const server=createServer({requestTimeout:5000,headersTimeout:3000},async(req,res)=>{
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');
 res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 const json=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
 if(req.headers.host!=='127.0.0.1:'+server.address().port||req.headers.origin!==undefined||Object.keys(req.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-'))||!equalToken(req.headers['x-acceptance-token']))return json(403,{error:'DENIED'});
 try{
  if(req.method==='GET'&&req.url==='/api/items')return json(200,{items:list()});
  if(batch&&Object.hasOwn(config.spec,'template')&&req.method==='GET'&&req.url==='/api/summary'){
   const totals=db.prepare('SELECT count(*) AS records,coalesce(sum(quantity),0) AS total,coalesce(sum(quantity=0),0) AS zero,coalesce(sum(quantity=100),0) AS complete FROM items').get();
   const {records,total,zero,complete}=totals;
   if(kind==='task-progress')return json(200,{template:kind,records,completed:complete,averageBasisPoints:records?Math.floor(total*100/records):0});
   if(kind==='service-capacity')return json(200,{template:kind,records,totalSlots:total,unavailable:zero});
   return json(200,{template:kind,records,totalQuantity:total,outOfStock:zero});
  }
  if(req.method==='GET'&&req.url==='/'){
   const rows=list().map(i=>'<tr><td>'+escape(i.id)+'</td><td>'+escape(i.label)+'</td><td>'+i.quantity+'</td><td>'+i.revision+'</td></tr>').join('');
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
   return res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'+escape(config.spec.title)+'</title></head><body><main><h1>'+escape(config.spec.title)+'</h1><table><caption>'+domain.caption+'</caption><thead><tr><th>ID</th><th>'+domain.label+'</th><th>'+domain.measure+'</th><th>Revision</th></tr></thead><tbody>'+rows+'</tbody></table></main></body></html>');
  }
  if(batch&&req.url==='/api/crud'){
   if(req.method!=='POST')return json(405,{error:'METHOD_DENIED'});
   if(req.headers['content-type']!=='application/json'||!/^\d+$/.test(req.headers['content-length']??'')||Number(req.headers['content-length'])>1024)return json(400,{error:'INVALID_BODY'});
   const chunks=[];let size=0;
   for await(const chunk of req){size+=chunk.length;if(size>1024)return json(400,{error:'INVALID_BODY'});chunks.push(chunk);}
   let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return json(400,{error:'INVALID_BODY'});}
   if(!v||Object.getPrototypeOf(v)!==Object.prototype)return json(400,{error:'INVALID_BODY'});
   const index=config.operations.findIndex(o=>o.event===v.event),op=config.operations[index];
   if(!op||Object.keys(v).length!==Object.keys(op).length||!Object.keys(op).every(k=>Object.hasOwn(v,k)&&v[k]===op[k]))return json(403,{error:'UNREVIEWED'});
   db.exec('BEGIN IMMEDIATE');
   try{
    if(db.prepare('SELECT 1 FROM crud_events WHERE event=?').get(op.event)){db.exec('ROLLBACK');return json(409,{error:'ALREADY_APPLIED'});}
    if(db.prepare('SELECT count(*) AS n FROM crud_events').get().n!==index){db.exec('ROLLBACK');return json(409,{error:'OUT_OF_ORDER'});}
    let result;
    if(op.operation==='create')result=db.prepare('INSERT OR IGNORE INTO items VALUES(?,?,?,1)').run(op.id,op.label,op.quantity);
    else if(op.operation==='update')result=db.prepare('UPDATE items SET label=?,quantity=?,revision=revision+1 WHERE id=? AND revision=?').run(op.label,op.quantity,op.id,op.expectedRevision);
    else if(op.operation==='delete')result=db.prepare('DELETE FROM items WHERE id=? AND revision=?').run(op.id,op.expectedRevision);
    else throw Error('INVALID_OPERATION');
    if(result.changes!==1){db.exec('ROLLBACK');return json(409,{error:'STALE'});}
    db.prepare('INSERT INTO crud_events VALUES(?,?,?,?)').run(index+1,op.event,op.operation,op.id);
    db.exec('COMMIT');return json(200,{applied:true});
   }catch(e){db.exec('ROLLBACK');throw e;}
  }
  if(batch)return json(404,{error:'NOT_FOUND'});
  if(req.url!=='/api/update')return json(404,{error:'NOT_FOUND'});
  if(req.method!=='POST')return json(405,{error:'METHOD_DENIED'});
  if(req.headers['content-type']!=='application/json'||!/^\d+$/.test(req.headers['content-length']??'')||Number(req.headers['content-length'])>1024)return json(400,{error:'INVALID_BODY'});
  const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>1024)return json(400,{error:'INVALID_BODY'});chunks.push(chunk);}
  let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return json(400,{error:'INVALID_BODY'});}
  const m=config.mutation;
  if(!v||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).length!==4||!['event','id','quantity','expectedRevision'].every(k=>Object.hasOwn(v,k)))return json(400,{error:'INVALID_BODY'});
  if(v.event!==m.event||v.id!==m.id||v.quantity!==m.quantity||v.expectedRevision!==m.expectedRevision)return json(403,{error:'UNREVIEWED'});
  db.exec('BEGIN IMMEDIATE');
  try{
   if(db.prepare('SELECT event FROM applied WHERE event=?').get(m.event)){db.exec('ROLLBACK');return json(409,{error:'ALREADY_APPLIED'});}
   const updated=db.prepare('UPDATE items SET quantity=?,revision=revision+1 WHERE id=? AND revision=?').run(m.quantity,m.id,m.expectedRevision);
   if(updated.changes!==1){db.exec('ROLLBACK');return json(409,{error:'STALE'});}
   db.prepare('INSERT INTO applied VALUES(?,?,?)').run(m.event,m.id,m.quantity);
   db.exec('COMMIT');
   return json(200,{applied:true});
  }catch(e){db.exec('ROLLBACK');throw e;}
 }catch{return json(500,{error:'APP_FAILED'});}
});
server.maxConnections=8;
server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({port:server.address().port})+'\n'));

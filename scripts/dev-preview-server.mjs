import {createServer} from 'node:http';
import {existsSync,readFileSync,rmSync,statSync} from 'node:fs';
import {extname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildPreview} from './build-edge-preview.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const port=Number(process.env.PORT)||4000;
const out=join(root,'dist-edge-preview');
const fallback=join(out,'404.html');

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 rmSync(out,{recursive:true,force:true});
 buildPreview();
}

const types=new Map([['.html','text/html; charset=utf-8'],['.js','text/javascript; charset=utf-8'],['.css','text/css; charset=utf-8'],['.json','application/json; charset=utf-8'],['.svg','image/svg+xml'],['.ico','image/x-icon']]);

function send(res,status,file){
 const body=readFileSync(file);
 res.writeHead(status,{
  'Content-Type':types.get(extname(file))||'application/octet-stream',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors *; object-src 'none'",
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Cross-Origin-Opener-Policy':'same-origin',
  'Cross-Origin-Resource-Policy':'cross-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Robots-Tag':'noindex, nofollow',
  'Cache-Control':'no-store',
 });
 res.end(body);
}

const server=createServer({requestTimeout:10000,headersTimeout:5000},(req,res)=>{
 if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405,{'Allow':'GET, HEAD'});res.end();return;}
 const path=decodeURIComponent((req.url||'/').split('?')[0]);
 const target=resolve(out,'.'+(path==='/'?'/index.html':path));
 if(!target.startsWith(resolve(out))||!existsSync(target)||!statSync(target).isFile()){
  if(existsSync(fallback))send(res,404,fallback);
  else{res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});res.end('Not found');}
  return;
 }
 send(res,200,target);
});

server.listen(port,'0.0.0.0',()=>console.log('ETERNYX static preview on http://127.0.0.1:'+port+'/'));
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close(()=>process.exit(0)));

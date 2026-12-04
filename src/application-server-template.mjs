// Fixed, dependency-free application template. Data never becomes executable code.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('./index.html',import.meta.url));
const data=readFileSync(new URL('./data.json',import.meta.url));
const server=createServer({requestTimeout:5000,headersTimeout:3000},(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 res.setHeader('X-Frame-Options','DENY');
 const send=(status,type,body)=>{res.writeHead(status,{'Content-Type':type});res.end(body);};
 if(req.headers.host!=='127.0.0.1:'+server.address().port)return send(403,'text/plain','Denied');
 if(req.method!=='GET')return send(405,'text/plain','Method denied');
 if(req.url==='/')return send(200,'text/html; charset=utf-8',html);
 if(req.url==='/api/items')return send(200,'application/json; charset=utf-8',data);
 return send(404,'text/plain','Not found');
});
server.maxConnections=8;
server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({port:server.address().port})+'\n'));

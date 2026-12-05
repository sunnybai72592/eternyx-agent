import {writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {compileWasmProject} from './controlled-build-runtime.mjs';
import {isDeepStrictEqual as same} from 'node:util';
// This fixed worker runs only compiler-generated straight-line Wasm, never
// an imported executable artifact, arbitrary project source, or command.
const digest=v=>createHash('sha256').update(v).digest('hex');
try{
 let length=0;const chunks=[];
 for await(const chunk of process.stdin){length+=chunk.length;if(length>32768)throw Error('limit');chunks.push(chunk);}
 const plan=compileWasmProject(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
 if(readdirSync('.').length!==0)throw Error('workspace not empty');
 const artifacts=[],tests=[];
 for(const m of plan.modules){
  const a=m.artifact,bytes=Buffer.from(a.content,'base64');
  writeFileSync(a.name,bytes,{flag:'wx',mode:0o600});
  const persisted=readFileSync(a.name);
  if(persisted.length!==a.bytes||digest(persisted)!==a.sha256)throw Error('artifact mismatch');
  const module=new WebAssembly.Module(persisted);
  if(WebAssembly.Module.imports(module).length||!same(WebAssembly.Module.exports(module),[{name:'run',kind:'function'}]))throw Error('capability mismatch');
  const run=new WebAssembly.Instance(module,{}).exports.run;
  artifacts.push({name:a.name,bytes:persisted.length,sha256:digest(persisted)});
  for(const t of m.tests){const actual=run(...t.inputs);tests.push({module:m.name,id:t.id,expected:t.expected,actual,passed:actual===t.expected});}
 }
 if(!same(readdirSync('.').sort(),artifacts.map(a=>a.name).sort()))throw Error('unexpected file');
 console.log(JSON.stringify({artifacts,tests,buildGate:tests.every(t=>t.passed)?'passed':'blocked',imports:0,memoryPages:0,externalActions:false}));
}catch{console.error('BUILD_WORKER_REJECTED');process.exitCode=1;}

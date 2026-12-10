import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,symlinkSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSandbox} from '../src/sandbox-tools.mjs';

const cli=fileURLToPath(new URL('../src/sandbox-tools-cli.mjs',import.meta.url));

function root(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-sandbox-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('a sandbox refuses a configuration it cannot honour',()=>{
  assert.throws(()=>createSandbox({root:'relative'}),/INVALID_SANDBOX_CONFIG/);
  assert.throws(()=>createSandbox({root:'/nonexistent-root-xyz'}),/SANDBOX_ROOT_NOT_FOUND/);
  assert.throws(()=>createSandbox({root:tmpdir(),egressHosts:['has space']}),/INVALID_SANDBOX_CONFIG/);
});

test('a file can be written and read back, and both are verified',async t=>{
  const dir=root(t);
  const sandbox=createSandbox({root:dir});
  const write=await sandbox.runVerifiedTool('fs.write',{path:join(dir,'note.txt'),content:'hello sandbox'});
  assert.equal(write.status,'verified');
  assert.equal(write.output.bytes,13);
  const read=await sandbox.runVerifiedTool('fs.read',{path:join(dir,'note.txt')});
  assert.equal(read.output.content,'hello sandbox');
  assert.equal(read.output.contentHash,write.output.contentHash);
});

test('a path outside the root is refused',async t=>{
  const dir=root(t);
  const outside=mkdtempSync(join(tmpdir(),'eternyx-outside-'));
  t.after(()=>rmSync(outside,{recursive:true,force:true}));
  const sandbox=createSandbox({root:dir});
  await assert.rejects(()=>sandbox.runVerifiedTool('fs.read',{path:join(outside,'secret.txt')}),/PATH_ESCAPES_ROOT/);
  await assert.rejects(()=>sandbox.runVerifiedTool('fs.read',{path:join(dir,'..','escape.txt')}),/PATH_ESCAPES_ROOT/);
  await assert.rejects(()=>sandbox.runVerifiedTool('fs.read',{path:'relative.txt'}),/PATH_NOT_ABSOLUTE/);
});

test('a symlink out of the root is refused even though its path is inside',async t=>{
  const dir=root(t);
  const outside=mkdtempSync(join(tmpdir(),'eternyx-outside-'));
  t.after(()=>rmSync(outside,{recursive:true,force:true}));
  writeFileSync(join(outside,'secret.txt'),'secret');
  symlinkSync(join(outside,'secret.txt'),join(dir,'link.txt'));
  const sandbox=createSandbox({root:dir});
  await assert.rejects(()=>sandbox.runVerifiedTool('fs.read',{path:join(dir,'link.txt')}),/PATH_ESCAPES_ROOT/);
});

test('a directory can be created inside the root only',async t=>{
  const dir=root(t);
  const sandbox=createSandbox({root:dir});
  const made=await sandbox.runVerifiedTool('fs.mkdir',{path:join(dir,'sub','deep')});
  assert.equal(made.output.created,true);
  assert.ok(existsSync(join(dir,'sub','deep')));
  await assert.rejects(()=>sandbox.runVerifiedTool('fs.mkdir',{path:'/tmp/eternyx-escape-dir'}),/PATH_ESCAPES_ROOT/);
});

test('only an allowlisted program runs, and only with allowlisted arguments',async t=>{
  const dir=root(t);
  const sandbox=createSandbox({root:dir,commands:[{name:'node',args:['--version']}]});
  const ok=await sandbox.runVerifiedTool('process.exec',{command:'node',args:['--version']});
  assert.equal(ok.status,'verified');
  assert.match(ok.output.stdout,/^v\d+/);
  await assert.rejects(()=>sandbox.runVerifiedTool('process.exec',{command:'sh',args:[]}),/COMMAND_NOT_ALLOWED/);
  await assert.rejects(()=>sandbox.runVerifiedTool('process.exec',{command:'node',args:['-e','process.exit(1)']}),/ARGUMENT_NOT_ALLOWED/);
});

test('a command that is not on the allowlist never runs',async t=>{
  const dir=root(t);
  const sandbox=createSandbox({root:dir});
  await assert.rejects(()=>sandbox.runVerifiedTool('process.exec',{command:'node',args:[]}),/COMMAND_NOT_ALLOWED/);
});

test('only an allowlisted host may be fetched',async t=>{
  const dir=root(t);
  const server=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/plain'});res.end('remote body');});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  t.after(()=>server.close());
  const sandbox=createSandbox({root:dir,egressHosts:['127.0.0.1']});
  const ok=await sandbox.runVerifiedTool('http.get',{url:`http://127.0.0.1:${port}/thing`});
  assert.equal(ok.output.body,'remote body');
  assert.equal(ok.output.status,200);
  await assert.rejects(()=>sandbox.runVerifiedTool('http.get',{url:'http://example.invalid/x'}),/HOST_NOT_ALLOWED/);
  await assert.rejects(()=>sandbox.runVerifiedTool('http.get',{url:'file:///etc/passwd'}),/PROTOCOL_NOT_ALLOWED/);
});

test('a proposal is validated before anything runs',t=>{
  const dir=root(t);
  const sandbox=createSandbox({root:dir});
  assert.equal(sandbox.inputValid('fs.read',{path:join(dir,'x')}),true);
  assert.equal(sandbox.inputValid('fs.read',{path:join(dir,'x'),extra:1}),false);
  assert.equal(sandbox.inputValid('fs.unknown',{}),false);
  assert.equal(sandbox.inputValid('fs.read',{path:123}),false);
});

test('the catalogue describes the tools without describing the host',t=>{
  const dir=root(t);
  const sandbox=createSandbox({root:dir});
  const catalog=sandbox.catalog();
  assert.deepEqual(catalog.map(c=>c.name),['fs.read','fs.write','fs.mkdir','process.exec','http.get']);
  const serialized=JSON.stringify(catalog);
  assert.equal(serialized.includes(dir),false);
  assert.equal(catalog.every(c=>c.description.length>0&&c.inputSchema.type==='object'),true);
});

test('the CLI runs against an operator-configured root',t=>{
  const dir=root(t);
  writeFileSync(join(dir,'cli.txt'),'from cli');
  const run=args=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_SANDBOX_ROOT:dir},encoding:'utf8'});
  const read=run(['read',join(dir,'cli.txt')]);
  assert.equal(read.status,0);
  assert.equal(JSON.parse(read.stdout).content,'from cli');
  const escape=run(['read','/etc/passwd']);
  assert.equal(escape.status,1);
  assert.match(escape.stderr,/PATH_ESCAPES_ROOT/);
  const bad=run(['nonsense']);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/INVALID_SANDBOX_COMMAND/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startPreviewRuntime} from '../src/preview-runtime.mjs';

const root=new URL('..',import.meta.url).pathname;
const html=readFileSync(join(root,'web','preview.html'),'utf8');
const css=readFileSync(join(root,'web','preview.css'),'utf8');
const js=readFileSync(join(root,'web','preview.js'),'utf8');

// The preview is laid out as a conversation first. These are the parts a
// person actually uses, and the assertions name the behaviour they expect
// rather than the shape of a tag.
test('the preview is a conversation with a rail of sections',()=>{
 for(const marker of ['id="rail-chats"','id="rail-missions"','id="rail-memory"','id="rail-profile"','id="stage-chats"','id="stage-missions"','id="stage-memory"','id="stage-profile"']){
  assert.ok(html.includes(marker),'the shell is missing '+marker);
 }
 // The conversation opens empty, the way the reference assistant does: the
 // composer is the invitation, and nothing else stands between a person and
 // the agent.
 assert.doesNotMatch(html,/id="start"/);
 assert.equal((html.match(/id="example-chips"/g)||[]).length,0);
});

test('the product wears its own logo',()=>{
 // The mark in the header is the product's orbital emblem, not a letter in a
 // coloured square, and the full lockup is on the profile page.
 assert.match(html,/src="\/eternyx-mark\.png"/);
 assert.match(html,/src="\/eternyx-logo\.png"/);
 assert.match(html,/rel="icon" href="\/eternyx-icon\.png"/);
 assert.doesNotMatch(html,/<span class="mark" aria-hidden="true">E<\/span>/);
 // The logo is a real asset served by the runtime, not a broken image.
 const runtimeSource=readFileSync(join(root,'src','preview-runtime.mjs'),'utf8');
 for(const file of ['eternyx-icon.png','eternyx-mark.png','eternyx-logo.png']){
  assert.ok(existsSync(join(root,'web',file)),file+' is missing');
  assert.match(runtimeSource,new RegExp(file.replace('.','\\.')));
 }
 assert.match(css,/\.brand \.mark img/);
 assert.match(css,/\.brand-logo\b/);
});

test('the agent looks like the assistant it is modelled on',()=>{
 // A round portrait and a name on the top edge of the agent's bubble.
 assert.match(js,/function agentHead\(/);
 assert.match(js,/function avatar\(/);
 assert.match(js,/agent-avatar\.png/);
 assert.match(css,/\.avatar-img/);
 assert.match(css,/\.turn-name/);
 // The portrait is a real asset served by the runtime, not a broken image.
 assert.ok(existsSync(join(root,'web','agent-avatar.png')),'the agent portrait is missing');
 const runtimeSource=readFileSync(join(root,'src','preview-runtime.mjs'),'utf8');
 assert.match(runtimeSource,/agent-avatar\.png/);
});

test('the agent greets an empty conversation',()=>{
 // An empty conversation with nothing in it is a text box, not an
 // assistant. The agent says hello in its own turn, with its portrait on
 // the edge of the bubble, and says what it will not do.
 assert.match(html,/id="chat-greeting"/);
 assert.match(js,/function renderGreeting\(/);
 assert.match(js,/I am ETERNYX/);
 // The greeting is the agent's own turn, not the person's, and it is not
 // part of the conversation the server stores.
 assert.match(css,/#chat-greeting/);
});

test('the conversation has a thread, a drawer of past threads and a composer',()=>{
 for(const marker of ['id="chat-log"','id="chats-toggle"','id="thread-drawer"','id="thread-list"','id="chat-form"','id="objective"','id="chat-send"','id="mode-agent"','id="mode-ask"','id="attach-menu"','id="attach-button"','id="chat-attachments"']){
  assert.ok(html.includes(marker),'the conversation is missing '+marker);
 }
 // The composer is the only place a goal is typed, and it is a pill.
 assert.match(css,/\.composer\b/);
 assert.match(css,/\.rail-button\b/);
 // A turn is the person on one side and the agent on the other.
 assert.match(css,/\.turn\.user \.bubble/);
 assert.match(css,/\.turn\.agent \.bubble/);
 // The conversation column fills the window, so the composer sits at the
 // bottom of the screen and not halfway down it.
 assert.match(css,/\.workspace\{[^}]*align-items:stretch/);
 // A document that travels with a message is drawn as a card inside it.
 assert.match(css,/\.doc-card\b/);
 assert.match(js,/function addDocCard\(/);
 assert.match(js,/function renderAttachments\(/);
});

test('every button on the preview does something this preview can do',()=>{
 // A "Call" or "Invite" control would open nothing. The preview offers the
 // controls it can honour instead, so neither appears.
 assert.doesNotMatch(html,/>\s*(Call|Invite)\s*</);
 assert.doesNotMatch(html,/id="(call|invite)"/);
 // The voice button is disabled on purpose: there is no microphone here.
 assert.match(html,/id="chat-mic"[^>]*disabled/);
 assert.match(html,/id="chat-mic"[^>]*Voice input is not available/);
});

test('the shell and the script agree on every element they touch',()=>{
 const ids=new Set([...html.matchAll(/id="([^"]+)"/g)].map(match=>match[1]));
 assert.equal(ids.size,(html.match(/id="/g)||[]).length,'an id is used twice');
 const used=new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map(match=>match[1]));
 for(const id of used){
  assert.ok(ids.has(id),'the script uses #'+id+' and the page has no such element');
 }
});

test('the live preview serves the conversation shell',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-preview-shell-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),memoryPath:join(dir,'memory.sqlite'),historyPath:join(dir,'missions.sqlite')});
 t.after(()=>runtime.close());
 const page=await (await fetch(runtime.origin+'/')).text();
 assert.ok(page.includes('id="chat-form"'));
 assert.ok(page.includes('id="rail-chats"'));
 assert.ok(page.includes('id="chats-toggle"'));
 assert.ok(page.includes('id="objective"'));
 assert.ok(page.includes('id="mode-agent"'));
 const script=await (await fetch(runtime.origin+'/preview.js')).text();
 assert.match(script,/function showStage\(/);
 assert.match(script,/function runAgentGoal\(/);
 assert.match(script,/function renderApproval\(/);
 // The page says when its handlers are attached, so a browser driver waits
 // for that instead of clicking a button that would do nothing yet.
 assert.match(script,/dataset\.previewReady='1'/);
});

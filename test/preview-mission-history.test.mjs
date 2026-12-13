import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPreviewMissionHistory} from '../src/preview-mission-history.mjs';
import {DatabaseSync} from 'node:sqlite';

function scratch(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-history-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return dir;
}
const scope={actor:'acct-1',tenant:'preview'};

test('a recorded mission is listed back with its facts and exact cost',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1000});
 t.after(()=>store.close());
 const written=store.record(scope,{missionId:'m-1',objective:'Sum 480 and 512',status:'completed',taskCount:1,verifiedCount:1,costUsd:0.000012});
 assert.deepEqual(written,{recorded:true,missionId:'m-1'});
 const list=store.list(scope);
 assert.equal(list.length,1);
 assert.equal(list[0].objective,'Sum 480 and 512');
 assert.equal(list[0].status,'completed');
 assert.equal(list[0].costMicro,12);
});

test('history is scoped to the account that ran the mission',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 store.record(scope,{missionId:'m-1',objective:'a',status:'completed',taskCount:1,verifiedCount:1,costUsd:0});
 store.record({actor:'acct-2',tenant:'preview'},{missionId:'m-2',objective:'b',status:'failed',taskCount:2,verifiedCount:1,costUsd:0});
 assert.equal(store.list(scope).length,1);
 assert.equal(store.list({actor:'acct-2',tenant:'preview'}).length,1);
 assert.equal(store.list({actor:'acct-3',tenant:'preview'}).length,0);
});

test('a duplicate mission id is not recorded twice',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 const entry={missionId:'m-1',objective:'a',status:'completed',taskCount:1,verifiedCount:1,costUsd:0};
 assert.equal(store.record(scope,entry).recorded,true);
 assert.equal(store.record(scope,entry).recorded,false);
 assert.equal(store.list(scope).length,1);
});

test('a row cannot claim more verified tasks than it ran',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 assert.throws(()=>store.record(scope,{missionId:'m-1',objective:'a',status:'completed',taskCount:1,verifiedCount:2,costUsd:0}),/INVALID_HISTORY_ENTRY/);
 assert.throws(()=>store.record(scope,{missionId:'m-1',objective:'a',status:'maybe',taskCount:1,verifiedCount:1,costUsd:0}),/INVALID_HISTORY_ENTRY/);
});

test('the summary totals missions, verified tasks and cost',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 store.record(scope,{missionId:'m-1',objective:'a',status:'completed',taskCount:2,verifiedCount:2,costUsd:0.000010});
 store.record(scope,{missionId:'m-2',objective:'b',status:'failed',taskCount:1,verifiedCount:0,costUsd:0.000005});
 const s=store.summary(scope);
 assert.equal(s.total,2);
 assert.equal(s.completed,1);
 assert.equal(s.tasks,3);
 assert.equal(s.verified,2);
 assert.equal(s.costMicro,15);
});

test('clear removes only the account\'s own history',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 store.record(scope,{missionId:'m-1',objective:'a',status:'completed',taskCount:1,verifiedCount:1,costUsd:0});
 store.record({actor:'acct-2',tenant:'preview'},{missionId:'m-2',objective:'b',status:'completed',taskCount:1,verifiedCount:1,costUsd:0});
 assert.equal(store.clear(scope),1);
 assert.equal(store.list(scope).length,0);
 assert.equal(store.list({actor:'acct-2',tenant:'preview'}).length,1);
});

test('the task graph is stored and read back so a mission can be replayed',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 const tasks=[{id:'t1',tool:'math.sum',input:{values:[480,512]}}];
 store.record(scope,{missionId:'m-1',objective:'Sum',status:'completed',taskCount:1,verifiedCount:1,costUsd:0,tasks});
 const got=store.get(scope,'m-1');
 assert.deepEqual(got.tasks,tasks);
 assert.equal(store.get(scope,'nope'),null);
 assert.equal(store.get({actor:'other',tenant:'preview'},'m-1'),null);
});

test('an entry whose task graph does not match its count is refused',t=>{
 const dir=scratch(t);
 const store=openPreviewMissionHistory({path:join(dir,'h.sqlite'),clock:()=>1});
 t.after(()=>store.close());
 const tasks=[{id:'t1',tool:'math.sum',input:{values:[1]}}];
 assert.throws(()=>store.record(scope,{missionId:'m-1',objective:'a',status:'completed',taskCount:2,verifiedCount:1,costUsd:0,tasks}),/INVALID_HISTORY_ENTRY/);
});

test('a file written before missions carried their task graph is migrated, not rejected',t=>{
 const dir=scratch(t);
 const path=join(dir,'legacy.sqlite');
 // Build a v1 file by hand: the schema the store shipped first.
 const db=new DatabaseSync(path);
 db.exec("PRAGMA application_id=1163152734; PRAGMA user_version=1; CREATE TABLE missions (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, tenant TEXT NOT NULL, mission_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('completed','failed')), task_count INTEGER NOT NULL CHECK(task_count>=0), verified_count INTEGER NOT NULL CHECK(verified_count>=0), cost_micro INTEGER NOT NULL CHECK(cost_micro>=0), at INTEGER NOT NULL) STRICT; CREATE INDEX history_scope ON missions(tenant,actor,id); INSERT INTO missions(actor,tenant,mission_id,objective,status,task_count,verified_count,cost_micro,at) VALUES('acct-1','preview','old-1','legacy','completed',1,1,5,1);");
 db.close();
 const store=openPreviewMissionHistory({path,clock:()=>2});
 t.after(()=>store.close());
 const got=store.get(scope,'old-1');
 assert.equal(got.objective,'legacy');
 assert.deepEqual(got.tasks,[]);
});

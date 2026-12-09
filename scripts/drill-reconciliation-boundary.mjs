// Test-only child. The parent supplies temporary databases and a fixed reviewed
// request. Never use this process-kill fixture with a real workload.
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openDurableScheduler} from '../src/durable-scheduler.mjs';
import {objectiveAdapter} from '../src/mission-scheduler.mjs';
const [queuePath,schedulerPath,boundary,raw,ms]=process.argv.slice(2);
if(!['before-inner','after-inner','after-outer'].includes(boundary))throw Error('INVALID_DRILL_BOUNDARY');
const opts={mode:'local-rehearsal',clock:()=>Number(ms)};
const store=openObjectiveQueue(queuePath,opts),q=store.scope({actor:'owner',tenant:'local'});
const scheduler=openDurableScheduler(schedulerPath,opts);
const adapter=objectiveAdapter('objectives',q);
function crash(){process.kill(process.pid,'SIGKILL');throw Error('DRILL_KILL_FAILED');}
scheduler.register({...adapter,resumeReviewed(body,digest){
 if(boundary==='before-inner')crash();
 const receipt=adapter.resumeReviewed(body,digest);
 if(boundary==='after-inner')crash();
 return receipt;
}});
const result=scheduler.reconcile(JSON.parse(raw));
if(boundary==='after-outer'&&result.state==='pending'&&result.executionPerformed===false)crash();
throw Error('DRILL_BOUNDARY_NOT_REACHED');

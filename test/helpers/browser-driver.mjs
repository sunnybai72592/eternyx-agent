import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// Test-owned process only. On POSIX isolate its process group so that a
// Chrome descendant retaining stdout cannot hang the test runner's cleanup.
export function launchTestDriver(command, args, {startupMs=10000}={}) {
  const grouped=process.platform!=='win32';
  const child=spawn(command,args,{detached:grouped,stdio:['ignore','pipe','inherit']});
  let settled=false,stopPromise=null;
  const exited=new Promise(resolve=>{
    child.once('exit',()=>{settled=true;resolve();});
    child.once('error',()=>{settled=true;resolve();});
  });
  const ready=new Promise((resolve,reject)=>{
    let log='',finished=false;
    const finish=(error,port)=>{
      if(finished)return;
      finished=true;clearTimeout(timer);
      child.stdout.removeListener('data',onData);
      child.stdout.resume();
      child.removeListener('error',onError);
      child.removeListener('exit',onExit);
      if(error)reject(error);else resolve('http://127.0.0.1:'+port);
    };
    const onData=chunk=>{
      log=(log+chunk).slice(-4096);
      const m=/successfully on port (\d+)/i.exec(log);
      if(m&&Number(m[1])>0&&Number(m[1])<=65535)finish(null,Number(m[1]));
    };
    const onError=()=>finish(Error('BROWSER_DRIVER_SPAWN_FAILED'));
    const onExit=()=>finish(Error('BROWSER_DRIVER_EARLY_EXIT'));
    const timer=setTimeout(()=>finish(Error('BROWSER_DRIVER_STARTUP_TIMEOUT')),startupMs);
    child.stdout.on('data',onData);
    child.once('error',onError);
    child.once('exit',onExit);
  });
  function stop(){
    return stopPromise??=(async()=>{
      try{
        if(child.pid){
          // Only the dedicated group created by this spawn, never a global
          // Chrome process-name kill. Windows uses the direct child handle.
          const signal=signal=>{
            try{if(grouped)process.kill(-child.pid,signal);else if(!settled)child.kill(signal);}
            catch(e){if(e.code!=='ESRCH')throw e;}
          };
          signal('SIGTERM');
          const grace=new AbortController();
          try{await Promise.race([exited,delay(1500,null,{signal:grace.signal})]);}
          finally{grace.abort();}
          signal('SIGKILL');
        }
        const timer=new AbortController();
        try{
          await Promise.race([exited,delay(1500,null,{signal:timer.signal}).then(()=>{throw Error('BROWSER_DRIVER_CLEANUP_TIMEOUT');})]);
        }finally{timer.abort();}
      }finally{
        // Do not wait for a descendant's inherited stdout pipe to close.
        child.stdout.destroy();child.unref();
      }
    })();
  }
  return Object.freeze({ready,stop});
}

// Retry only the pre-assertion browser bootstrap. Never retry a browser
// journey or its assertions. A failed driver must be cleaned up before retry.
export async function startTestBrowser(launch,createSession,{signal,onRetry=()=>{}}={}){
  for(let attempt=1;attempt<=2;attempt++){
    signal?.throwIfAborted();
    const driver=launch();
    try{
      const endpoint=await driver.ready;
      signal?.throwIfAborted();
      const sessionId=await createSession(endpoint);
      if(typeof sessionId!=='string'||!sessionId)throw Error('BROWSER_SESSION_MISSING');
      signal?.throwIfAborted();
      return {driver,endpoint,sessionId};
    }catch(error){
      // Do not create a replacement if cleanup itself is unsuccessful.
      await driver.stop();
      signal?.throwIfAborted();
      if(attempt===2)throw error;
      onRetry(error);
    }
  }
}

import {startLocalWeb} from './local-web.mjs';
try {
 const web=await startLocalWeb();
 console.log('ETERNYX local workspace: '+web.origin);
 console.log('Local trusted operator only. Do not expose this port or use a tunnel.');
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await web.close();process.exitCode=0;});
}catch{console.error('Unable to start local workspace. Check whether port 4173 is available.');process.exitCode=1;}

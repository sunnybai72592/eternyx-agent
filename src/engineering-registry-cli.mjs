import {openSync,closeSync,readSync,fstatSync,constants} from 'node:fs';
import {openEngineeringRegistry,REGISTRY_CHECKPOINT_MAX_BYTES} from './engineering-registry.mjs';
import {PROJECT_PACKAGE_MAX_BYTES} from './project-release-engine.mjs';
function input(path,limit){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
 try{
  const s=fstatSync(fd);if(!s.isFile()||s.size>limit)throw Error('REGISTRY_PACKAGE_LIMIT');
  const b=Buffer.alloc(limit+1);let n=0;
  while(n<b.length){const count=readSync(fd,b,n,b.length-n,null);if(!count)break;n+=count;}
  if(n>limit)throw Error('REGISTRY_PACKAGE_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(0,n)));
 }finally{closeSync(fd);}
}
let registry;
try{
 const [directory,actor,tenant,command,...args]=process.argv.slice(2),scope={actor,tenant};
 const arity={list:0,history:1,inspect:2,compare:3,publish:3,checkpoint:3,restore:2};
 if(!Object.hasOwn(arity,command)||args.length!==arity[command])throw Error('REGISTRY_USAGE');
 if(process.env.ETERNYX_ENGINEERING_REGISTRY!=='1')throw Error('REGISTRY_LOCKED');
 registry=openEngineeringRegistry({mode:'local-rehearsal',directory,scope});
 let result;
 switch(command){
  case 'list':result=registry.list(scope);break;
  case 'history':result=registry.history(scope,args[0]);break;
  case 'inspect':result=registry.inspect(scope,args[0],Number(args[1]));break;
  case 'compare':result=registry.compare(scope,args[0],Number(args[1]),Number(args[2]));break;
  case 'publish':result=registry.publish(scope,{package:input(args[0],PROJECT_PACKAGE_MAX_BYTES),expectedHead:args[1]==='none'?null:args[1],confirmation:args[2]});break;
  case 'checkpoint':result=registry.checkpoint(scope,{projectId:args[0],expectedHead:args[1],confirmation:args[2]});break;
  case 'restore':result=registry.restore(scope,{checkpoint:input(args[0],REGISTRY_CHECKPOINT_MAX_BYTES),confirmation:args[1]});break;
 }
 console.log(JSON.stringify(result));
}catch(e){console.error(/^REGISTRY_[A-Z_]+$/.test(e.message)?e.message:'REGISTRY_OPERATION_REJECTED');process.exitCode=1;}
finally{registry?.close();}

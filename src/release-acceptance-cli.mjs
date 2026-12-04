import {acceptLocalRelease} from './release-acceptance.mjs';
try{console.log(JSON.stringify(await acceptLocalRelease(),null,2));}catch{console.error(JSON.stringify({state:'failed',error:'LOCAL_RELEASE_ACCEPTANCE_FAILED'}));process.exitCode=1;}

import {buildStagingReleaseBundle,verifyStagingReleaseBundle,planStagingReleaseUpgrade,maxStagingManifestInput} from './staging-release-bundle.mjs';

const argv=process.argv.slice(2), [mode,arg,rev]=argv;
const valid=(mode==='build'&&argv.length<=2)||(mode==='verify'&&argv.length===2&&arg)||(mode==='plan'&&[2,3].includes(argv.length)&&arg);
async function input(){
 const chunks=[];let size=0;
 for await(const chunk of process.stdin){
  size+=chunk.length;
  if(size>maxStagingManifestInput)throw Error('MANIFEST_INPUT_TOO_LARGE');
  chunks.push(chunk);
 }
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''));}
 catch{throw Error('INVALID_MANIFEST_JSON');}
}
if(!valid){
 console.error('Usage: node src/staging-release-bundle-cli.mjs build [commit] | verify EXPECTED_HASH | plan BASELINE_HASH [commit]');
 process.exitCode=2;
}else{
 try{
  const root=process.cwd();
  const value=mode==='build'?buildStagingReleaseBundle(root,arg):
   mode==='verify'?verifyStagingReleaseBundle(root,await input(),arg):planStagingReleaseUpgrade(root,await input(),arg,rev);
  console.log(JSON.stringify(value,null,2));
 }catch(e){
  const code=typeof e?.message==='string'&&/^[A-Z_]{3,64}$/.test(e.message)?e.message:'RELEASE_BUNDLE_FAILED';
  console.error(code);process.exitCode=1;
 }
}

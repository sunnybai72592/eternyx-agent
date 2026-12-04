import {mkdirSync,lstatSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const mapping=Object.freeze({'index.html':'edge-preview/index.html','preview.js':'edge-preview/preview.js','style.css':'web/style.css','presentation.js':'web/presentation.js','_headers':'edge-preview/_headers','404.html':'edge-preview/404.html'});
export function buildPreview(output=join(root,'dist-edge-preview')){
 // Only an empty directory is accepted. Never delete or overwrite arbitrary files.
 const out=resolve(output);
 mkdirSync(out,{recursive:true});
 const stat=lstatSync(out);
 if(!stat.isDirectory()||stat.isSymbolicLink()||readdirSync(out).length)throw Error('PREVIEW_OUTPUT_NOT_EMPTY');
 const assets=Object.entries(mapping).map(([name,source])=>[name,readFileSync(join(root,source))]);
 for(const [name,bytes] of assets)writeFileSync(join(out,name),bytes,{flag:'wx'});
 return Object.keys(mapping).sort();
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 try{const files=buildPreview();console.log('Static preview prepared: '+files.join(', '));}
 catch(e){console.error(e.message);process.exitCode=1;}
}

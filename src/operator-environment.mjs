// The operator environment, read from the file that holds it.
//
// The repository keeps the operator's credentials in a `.env` file that is
// not committed, and the hosted drills read their connection strings from the
// process environment. When the operator exports those values the drills read
// them from the environment, as they always have.
//
// This module is the one place that reads the file, and it does two things
// that matter:
//
//   * a value already in the process environment wins, so an explicit export
//     is never overwritten by a file;
//   * a value is never printed, never logged and never returned in a report.
//
// What this does not close: the file is plain text on the operator's disk.
// It is a convenience for a local operator, not a secret store, and a
// production deployment takes its credentials from the environment of the
// process it runs in.

import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {root} from './hosted-connection.mjs';

// The names the repository's own scripts read. Nothing else is loaded, so a
// stray key in the file is not swept into the process.
export const OPERATOR_ENV_KEYS = Object.freeze([
  'DATABASE_URL',
  'SUPABASE_DATABASE_URL',
  'SUPABASE_DATABASE_URL_POOLED',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEON_API_KEY',
  'NEON_PROJECT_ID'
]);

export function readOperatorEnvironment({path=null,keys=OPERATOR_ENV_KEYS,env=process.env}={}){
  const file=path||join(root,'.env');
  const loaded={};
  if(!existsSync(file))return loaded;
  const wanted=new Set(keys);
  for(const line of readFileSync(file,'utf8').split('\n')){
   const trimmed=line.trim();
   if(!trimmed||trimmed.startsWith('#'))continue;
   const index=trimmed.indexOf('=');
   if(index<1)continue;
   const name=trimmed.slice(0,index).trim();
   if(!wanted.has(name))continue;
   let value=trimmed.slice(index+1).trim();
   if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);
   if(!value)continue;
   loaded[name]=value;
  }
  return loaded;
}

// Load the operator environment into the process. A value the operator
// exported already is left exactly as it is.
export function loadOperatorEnvironment({path=null,keys=OPERATOR_ENV_KEYS,env=process.env}={}){
  const loaded=readOperatorEnvironment({path,keys});
  const applied=[];
  for(const [name,value] of Object.entries(loaded)){
   if(env[name])continue;
   env[name]=value;
   applied.push(name);
  }
  return applied;
}

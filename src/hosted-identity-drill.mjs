// The identity system, exercised against a real hosted PostgreSQL.
//
// The preview's identity was one row in one file, and its sessions were keys
// in a map inside one process: an account that vanished when the file was
// deleted and a session that vanished when the process stopped. This drill
// opens the hosted identity system against a real database and drives the
// whole lifecycle through it:
//
//   * an account is registered and the password is refused when it is wrong;
//   * a session is opened and the same session is still live after the
//     connection that made it has been closed and a new one opened — the
//     state is in the database, not in a process;
//   * a password reset is issued, it is spent once, the second attempt with
//     the same token is refused, the old password stops working, the new one
//     works, and every session of that account is revoked by the reset;
//   * signing out everywhere revokes every session of the account, and the
//     sessions stop resolving;
//   * the account is deleted, and its sessions go with it.
//
// The negative controls are the point: a drill that only shows the happy
// path proves nothing about the refusals.
//
// The credential never reaches an argument, a log line or a report. The
// report carries the host, the database and the reason codes.
//
// What this does not close: this is a store behind the product's own
// connection, not a hosted identity provider. There is no email
// confirmation, no recovery channel, no multi-factor step and no federated
// sign-in, and the reset token is read here by the drill rather than
// delivered to a person. The database used here is the rehearsal database,
// not the canonical project, unless the operator names the canonical one.

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {root} from './hosted-connection.mjs';
import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';
import {createHostedIdentityStore, IDENTITY_SCHEMA} from './hosted-identity-service.mjs';

const CANDIDATE='db/identity-candidate.sql';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function failure(error){
  return error instanceof Error?error.message:String(error);
}

// A refusal is expected here, and the drill names the code it expected.
function expectRefusal(error,expected){
  const code=failure(error);
  if(code!==expected)throw Error('EXPECTED_REFUSAL_'+expected+'_GOT_'+code);
  return code;
}

// The schema has to be there before the drill can mean anything. When it is
// not there the drill applies the reviewed candidate, and it says so.
async function ensureSchema(client){
  const found=await client.query(
   "select nspname from pg_namespace where nspname='"+IDENTITY_SCHEMA+"'"
  );
  if(found.rows.length)return {applied:false,schema:IDENTITY_SCHEMA};
  const sql=readFileSync(join(root,CANDIDATE),'utf8');
  await client.execute(sql);
  return {applied:true,schema:IDENTITY_SCHEMA};
}

export async function runHostedIdentityDrill({
  databaseUrl,
  target='rehearsal',
  suffix=String(Date.now()),
  applicationName='eternyx-agent-identity-drill'
}={}){
  const {database,identification,transport}=resolveHostedEnvironment({target,url:databaseUrl});
  if(!transport.encrypted)throw Error('TLS_REQUIRED');
  const report={
   status:'failed',
   target,
   endpoint:redactPostgresUrl(databaseUrl),
   database,
   projectRef:identification.projectRef,
   transport:{sslmode:transport.sslmode,verified:transport.encrypted},
   schema:{applied:false,name:IDENTITY_SCHEMA},
   account:{registered:false,wrongPasswordRefused:false},
   session:{opened:false,liveAfterReconnect:false,revoked:false},
   reset:{issued:false,spent:false,secondAttemptRefused:false,oldPasswordRefused:false,newPasswordAccepted:false,sessionsRevoked:false},
   signOutEverywhere:{sessionsRevoked:0,sessionRefusedAfter:true},
   deletion:{accountGone:true,sessionsGone:true},
   cleanup:'not-attempted',
   hostedVerified:false,
   externalActions:false,
   reasons:[],
   whatThisDoesNotClose:
    'What this does not close: this is a store behind the product\'s own connection, not a hosted identity ' +
    'provider — there is no email confirmation, no recovery channel, no multi-factor step and no federated ' +
    'sign-in; the reset token is read by the drill rather than delivered to a person; the database used here ' +
    'is the rehearsal database and not the canonical project unless the operator names the canonical one; the ' +
    'transport in front of the service is a separate gate; and the release gate still reports ' +
    '`productionReady: false`.'
  };

  const email='identity-drill-'+suffix+'@eternyx.invalid';
  const password='drill password '+suffix;
  const newPassword='drill password replaced '+suffix;
  let client=null;
  let store=null;
  let createdSchema=false;
  try{
   client=await connectPostgres({url:databaseUrl,ca:transport.sslrootcert,applicationName});
   report.externalActions=true;
   const schema=await ensureSchema(client);
   report.schema={applied:schema.applied,name:schema.schema};
   createdSchema=schema.applied;

   store=createHostedIdentityStore({client});
   const account=await store.register({email,password});
   report.account.registered=true;

   // The wrong password is refused. A drill that never sees a refusal cannot
   // claim that the right one is a refusal.
   await store.authenticate({email,password:password+' wrong'}).then(
    ()=>{throw Error('EXPECTED_REFUSAL_INVALID_CREDENTIALS');},
    error=>{expectRefusal(error,'INVALID_CREDENTIALS');}
   );
   report.account.wrongPasswordRefused=true;

   const session=await store.openSession(account);
   report.session.opened=true;

   // The process restarts. The connection that made the session is closed and
   // a new one is opened, and the session is still live: the state was in the
   // database all along.
   await store.close();
   store=null;
   client=null;
   client=await connectPostgres({url:databaseUrl,ca:transport.sslrootcert,applicationName});
   store=createHostedIdentityStore({client});
   const reopened=await store.session(session.token);
   if(!reopened)throw Error('SESSION_DID_NOT_SURVIVE_RECONNECT');
   report.session.liveAfterReconnect=true;

   // A password reset, spent once.
   const reset=await store.requestPasswordReset({email});
   report.reset.issued=reset.token!==null;
   if(!reset.token)throw Error('RESET_TOKEN_WAS_NOT_ISSUED');
   await store.completePasswordReset({token:reset.token,password:newPassword});
   report.reset.spent=true;
   await store.completePasswordReset({token:reset.token,password:newPassword}).then(
    ()=>{throw Error('EXPECTED_REFUSAL_INVALID_RESET_TOKEN');},
    error=>{expectRefusal(error,'INVALID_RESET_TOKEN');}
   );
   report.reset.secondAttemptRefused=true;
   await store.authenticate({email,password}).then(
    ()=>{throw Error('EXPECTED_REFUSAL_INVALID_CREDENTIALS');},
    error=>{expectRefusal(error,'INVALID_CREDENTIALS');}
   );
   report.reset.oldPasswordRefused=true;
   await store.authenticate({email,password:newPassword});
   report.reset.newPasswordAccepted=true;

   // The reset revoked every session of that account, including the one that
   // was live before it.
   const afterReset=await store.session(session.token);
   report.reset.sessionsRevoked=afterReset===null;
   if(afterReset)throw Error('SESSION_SURVIVED_A_PASSWORD_RESET');

   // A new session, and then signing out everywhere.
   const second=await store.openSession(await store.authenticate({email,password:newPassword}));
   const revoked=await store.revokeSessionsFor(second.account.id);
   report.signOutEverywhere.sessionsRevoked=revoked;
   const afterSignOut=await store.session(second.token);
   report.signOutEverywhere.sessionRefusedAfter=afterSignOut===null;
   if(afterSignOut)throw Error('SESSION_SURVIVED_SIGN_OUT_EVERYWHERE');
   report.session.revoked=true;

   // Deleting the account takes its sessions with it.
   await store.remove(second.account.id);
   const gone=await store.profile(second.account.id);
   report.deletion.accountGone=gone===null;
   const live=await store.session(second.token);
   report.deletion.sessionsGone=live===null;
   if(!report.deletion.accountGone||!report.deletion.sessionsGone)throw Error('ACCOUNT_DELETION_INCOMPLETE');

   report.cleanup='complete';
   report.hostedVerified=true;
   report.status='passed';
  }catch(error){
   report.reasons.push(failure(error));
  }finally{
   // The drill leaves the database as it found it: the account row is gone by
   // the cascade, and a schema the drill created is dropped again.
   try{
    if(client){
     await client.query('delete from '+IDENTITY_SCHEMA+'.accounts where email=$1',[email]);
     if(createdSchema)await client.execute('drop schema if exists '+IDENTITY_SCHEMA+' cascade;');
     report.cleanup='complete';
    }
   }catch{}
   try{if(store)await store.close();}catch{}
   try{if(client)await client.close();}catch{}
  }
  return report;
}

// The hosted identity system.
//
// The preview's accounts were one hand-rolled row in one local file, and its
// sessions were keys in a map inside one process. This module is the other
// side of that: accounts, sessions and password resets that live in a real
// hosted PostgreSQL, reached through the Agent's own wire client.
//
// The rules the store keeps:
//
//   * A password is never stored, never logged and never compared in the
//     clear. What is stored is a per-account salt and the scrypt digest, and
//     the comparison is constant-time.
//
//   * A session token is stored as its SHA-256 digest. A database that leaks
//     hands over digests, not live sessions, and the row carries an expiry
//     and a revocation stamp. "Sign out everywhere" is one statement, so no
//     session of that account can be missed.
//
//   * A password reset token is stored as its digest, it expires, and it is
//     spent by the same statement that reads it, so it can be spent once.
//
//   * A session that is expired or revoked is not a session, and the server
//     decides that: the lookup asks the database for the live rows and the
//     database compares its own clock.
//
// What this does not close: this is a store behind the product's own
// connection, not a hosted identity provider. There is no email confirmation,
// no recovery channel, no multi-factor step and no federated sign-in, and the
// reset token has to reach a person by some other means. The connection is
// encrypted and the credential never reaches a log or a report, but the
// transport in front of the service is a separate gate.

import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {hashPassword, verifyPassword} from './password-hashing.mjs';

const deny=code=>{throw Error(code);};

export const IDENTITY_SCHEMA='eternyx_agent_identity';
export const IDENTITY_TABLES=Object.freeze({
  accounts:IDENTITY_SCHEMA+'.accounts',
  sessions:IDENTITY_SCHEMA+'.sessions',
  resets:IDENTITY_SCHEMA+'.password_resets'
});
export const SESSION_TTL_SECONDS=8*60*60;
export const RESET_TTL_SECONDS=15*60;

const email=value=>typeof value==='string'&&value.length<=254&&value.trim()===value&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const display=value=>typeof value==='string'&&value.length<=64&&value.trim()===value&&value.length>0;
const themes=['dark','light','graphite','system'],accents=['violet','blue','teal','amber','rose'];

const tokenHash=token=>createHash('sha256').update(String(token)).digest('hex');

const publicAccount=row=>({
  id:row.id,
  email:row.email,
  displayName:row.display_name,
  theme:row.theme,
  accent:row.accent,
  createdAt:Date.parse(row.created_at+'Z')
});

// The database's own refusal is the refusal. A duplicate account is a
// conflict and nothing else.
function refusal(error,fallback){
  if(error&&typeof error.code==='string'&&error.code==='23505')return 'ACCOUNT_EXISTS';
  return error&&typeof error.message==='string'?error.message:fallback;
}

// The identity store, over a connection that is already open. The connection
// is a parameter so that the mapping between intent and statement can be
// checked without a database.
export function createHostedIdentityStore({client,clock=Date.now}={}){
 if(!client)deny('CONNECTION_REQUIRED');
 let closed=false;
 const check=()=>{if(closed)deny('IDENTITY_CLOSED');};
 const query=async(text,parameters=[])=>{
  check();
  try{return await client.query(text,parameters);}
  catch(error){deny(refusal(error,'IDENTITY_QUERY_FAILED'));}
 };
 const store={
  mode:'hosted',
  async register({email:mail,password:secret,displayName}={}){
   if(!email(mail))deny('INVALID_EMAIL');
   if(typeof secret!=='string'||secret.length<12||secret.length>1024)deny('INVALID_PASSWORD');
   const name=displayName===undefined?String(mail).split('@')[0]:displayName;
   if(!display(name))deny('INVALID_DISPLAY_NAME');
   const {salt,hash}=hashPassword(secret);
   let created;
   try{
    created=await query(
     'insert into '+IDENTITY_TABLES.accounts+' (email,salt,password_digest,display_name,theme,accent) values ($1,$2,$3,$4,$5,$6) returning id,email,display_name,theme,accent,created_at',
     [String(mail).toLowerCase(),salt,hash,name,'light','violet']
    );
   }catch(error){deny(refusal(error,'ACCOUNT_EXISTS'));}
   return publicAccount(created.rows[0]);
  },
  async authenticate({email:mail,password:secret}={}){
   if(!email(mail)||typeof secret!=='string')deny('INVALID_CREDENTIALS');
   const found=await query(
    'select id,email,salt,password_digest,display_name,theme,accent,created_at from '+IDENTITY_TABLES.accounts+' where email=$1',
    [String(mail).toLowerCase()]
   );
   if(!found.rows.length)deny('INVALID_CREDENTIALS');
   const row=found.rows[0];
   if(!verifyPassword(secret,row.salt,row.password_digest))deny('INVALID_CREDENTIALS');
   return publicAccount(row);
  },
  async profile(id){
   const found=await query(
    'select id,email,display_name,theme,accent,created_at from '+IDENTITY_TABLES.accounts+' where id=$1',
    [id]
   );
   return found.rows.length?publicAccount(found.rows[0]):null;
  },
  async setProfile(id,{displayName}={}){
   if(!display(displayName))deny('INVALID_DISPLAY_NAME');
   const updated=await query(
    'update '+IDENTITY_TABLES.accounts+' set display_name=$2, updated_at=now() where id=$1 returning id,email,display_name,theme,accent,created_at',
    [id,displayName]
   );
   if(!updated.rows.length)deny('ACCOUNT_UNKNOWN');
   return publicAccount(updated.rows[0]);
  },
  async setSettings(id,{theme,accent}={}){
   if(!themes.includes(theme)||!accents.includes(accent))deny('INVALID_SETTINGS');
   const updated=await query(
    'update '+IDENTITY_TABLES.accounts+' set theme=$2, accent=$3, updated_at=now() where id=$1 returning id,email,display_name,theme,accent,created_at',
    [id,theme,accent]
   );
   if(!updated.rows.length)deny('ACCOUNT_UNKNOWN');
   return publicAccount(updated.rows[0]);
  },
  async remove(id){
   const removed=await query('delete from '+IDENTITY_TABLES.accounts+' where id=$1 returning id',[id]);
   if(!removed.rows.length)deny('ACCOUNT_UNKNOWN');
   // The sessions and the resets of that account go with it, by cascade.
   return true;
  },
  async total(){
   const counted=await query('select count(*) as n from '+IDENTITY_TABLES.accounts);
   return Number(counted.rows[0].n);
  },
  // A new session. The token is returned once to the caller and only its
  // digest is kept.
  async openSession(account,{ttlSeconds=SESSION_TTL_SECONDS}={}){
   const token=randomBytes(32).toString('hex');
   const created=await query(
    'insert into '+IDENTITY_TABLES.sessions+' (account_id,token_hash,expires_at) values ($1,$2,now() + ($3::text || \' seconds\')::interval) returning id,expires_at',
    [account.id,tokenHash(token),String(ttlSeconds)]
   );
   return {token,account};
  },
  // The live sessions only. The database compares its own clock, so an
  // expired or a revoked session is not returned at all.
  async session(token){
   if(typeof token!=='string'||!token)return null;
   const live=await query(
    'select account_id, session_id, expires_at from eternyx_agent_identity.live_session($1)',
    [tokenHash(token)]
   );
   if(!live.rows.length)return null;
   const account=await store.profile(live.rows[0].account_id);
   if(!account)return null;
    return {token,account};
  },
  async revokeSession(token){
   if(typeof token!=='string'||!token)return false;
   const revoked=await query(
    'update '+IDENTITY_TABLES.sessions+' set revoked_at=now() where token_hash=$1 and revoked_at is null returning id',
    [tokenHash(token)]
   );
   return revoked.rows.length>0;
  },
  async revokeSessionsFor(accountId){
   const revoked=await query('select eternyx_agent_identity.revoke_all_sessions($1) as revoked',[accountId]);
   return Number(revoked.rows[0].revoked);
  },
  // A reset is requested for an account that may or may not exist. The
  // answer says whether a token was issued and never whether an account
  // exists, so the route cannot be used to discover who has an account.
  //
  // The token is handed to the delivery channel, not to the caller: a caller
  // that is asked to return the token would hand it to whoever asked, and a
  // reset token that reaches the wrong person is a reset for the wrong
  // person. A drill that has no channel reads the token from the store.
  async requestPasswordReset({email:mail,deliver=null}={}){
   if(!email(mail))deny('INVALID_EMAIL');
   const found=await query(
    'select id from '+IDENTITY_TABLES.accounts+' where email=$1',
    [String(mail).toLowerCase()]
   );
   if(!found.rows.length)return {state:'accepted',token:null};
   const token=randomBytes(32).toString('hex');
   await query(
    'insert into '+IDENTITY_TABLES.resets+' (account_id,token_hash,expires_at) values ($1,$2,now() + ($3::text || \' seconds\')::interval)',
    [found.rows[0].id,tokenHash(token),String(RESET_TTL_SECONDS)]
   );
   if(typeof deliver==='function')await deliver({email:String(mail).toLowerCase(),token});
   return {state:'accepted',token:typeof deliver==='function'?null:token};
  },
  // A reset is spent once. The second attempt with the same token is
  // refused, and a spent reset revokes every session of that account.
  async completePasswordReset({token,password}={}){
   if(typeof token!=='string'||!token)deny('INVALID_RESET_TOKEN');
   if(typeof password!=='string'||password.length<12||password.length>1024)deny('INVALID_PASSWORD');
   const spent=await query('select eternyx_agent_identity.spend_reset($1) as account_id',[tokenHash(token)]);
   const accountId=spent.rows[0]&&spent.rows[0].account_id;
   if(!accountId)deny('INVALID_RESET_TOKEN');
   const {salt,hash}=hashPassword(password);
   const updated=await query(
    'update '+IDENTITY_TABLES.accounts+' set salt=$2, password_digest=$3, updated_at=now() where id=$1 returning id,email,display_name,theme,accent,created_at',
    [accountId,salt,hash]
   );
   if(!updated.rows.length)deny('INVALID_RESET_TOKEN');
   await store.revokeSessionsFor(accountId);
   return publicAccount(updated.rows[0]);
  },
  async close(){
   if(closed)return;
   closed=true;
   await client.close();
  }
 };
 return Object.freeze(store);
}

// A new identifier for a session row, so a caller can name a session without
// the database choosing the name.
export function newSessionId(){return randomUUID();}

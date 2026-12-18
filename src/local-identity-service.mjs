// The local identity service.
//
// The preview used to keep its accounts in one SQLite file and its sessions in
// a map inside the server process. The accounts file is still here, because a
// sandbox rehearsal needs a store it can wipe without a network; what changed
// is that the account and the session now have one owner, and that owner
// speaks the same interface as the hosted identity system. The preview asks
// for an identity service and does not know which one it got.
//
// The interface, in both implementations, and every method is a promise so
// that the hosted store and the local store are interchangeable:
//
//   register({email,password,displayName})  -> the account
//   authenticate({email,password})          -> the account
//   profile(id) / setProfile / setSettings  -> the account
//   remove(id)                              -> true
//   total()                                 -> a count
//   openSession(account)                    -> {token, account}
//   session(token)                          -> {token, account} or null
//   revokeSession(token)                    -> whether it was live
//   revokeSessionsFor(accountId)            -> how many were revoked
//   requestPasswordReset({email})           -> {state, token}
//   completePasswordReset({token,password}) -> the account
//
// What this does not close: the accounts are still one local file, the
// sessions are still in the memory of one process and are lost when it
// stops, there is no email confirmation and no password reset, and no hosted
// identity provider was exercised. This service exists so that the hosted
// one has the same surface to replace.

import {randomBytes} from 'node:crypto';
import {openPreviewAccounts} from './preview-accounts.mjs';
import {validPassword} from './password-hashing.mjs';

const deny=code=>{throw Error(code);};

export const SESSION_TTL_MS=8*60*60*1000;
const MAX_SESSIONS=512;

const email=v=>typeof v==='string'&&v.length<=254&&v.trim()===v&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const display=v=>typeof v==='string'&&v.length<=64&&v.trim()===v&&v.length>0;
const themes=['dark','light','graphite','system'],accents=['violet','blue','teal','amber','rose'];

export function openLocalIdentityService({path,clock=Date.now}={}){
 if(typeof path!=='string'||!path.trim())deny('INVALID_ACCOUNTS_PATH');
 const accounts=openPreviewAccounts({path,clock});
 const sessions=new Map();
 let closed=false;
 const check=()=>{if(closed)deny('IDENTITY_CLOSED');};
 async function register(body={}){
  check();
  const mail=body.email;
  if(!email(mail))deny('INVALID_EMAIL');
  if(!validPassword(body.password))deny('INVALID_PASSWORD');
  const displayName=body.displayName===undefined?String(mail).split('@')[0]:body.displayName;
  if(!display(displayName))deny('INVALID_DISPLAY_NAME');
  return accounts.register({email:mail,password:body.password,displayName});
 }
 async function authenticate(body={}){
  check();
  if(!email(body.email)||!validPassword(body.password))deny('INVALID_CREDENTIALS');
  return accounts.authenticate({email:body.email,password:body.password});
 }
  // The sessions of that account hold a copy of the account, so a change to
  // the profile has to reach the live sessions. Otherwise the person at the
  // keyboard would see the old name until they signed in again.
  function refreshSessions(account){
   for(const session of sessions.values())if(session.account.id===account.id)session.account=account;
   return account;
  }
  async function profile(id){check();return accounts.profile(id);}
  async function setProfile(id,body={}){
   check();
   if(!display(body.displayName))deny('INVALID_DISPLAY_NAME');
   return refreshSessions(accounts.setProfile(id,{displayName:body.displayName}));
  }
  async function setSettings(id,body={}){
   check();
   if(!themes.includes(body.theme)||!accents.includes(body.accent))deny('INVALID_SETTINGS');
   return refreshSessions(accounts.setSettings(id,{theme:body.theme,accent:body.accent}));
  }
  async function remove(id){
   check();
   accounts.remove(id);
   // The sessions of a deleted account are not sessions any more.
   for(const [token,s] of sessions)if(s.account.id===id)sessions.delete(token);
   return true;
  }
 async function total(){check();return accounts.total();}
 async function openSession(account){
  check();
  if(sessions.size>=MAX_SESSIONS)deny('PREVIEW_SESSION_CAPACITY');
  const token=randomBytes(32).toString('hex');
  sessions.set(token,{token,account,startedAt:clock()});
  return {token,account};
 }
 async function session(token){
  check();
  if(typeof token!=='string'||!token)return null;
  const session=sessions.get(token);
  if(!session)return null;
  if(clock()-session.startedAt>=SESSION_TTL_MS){sessions.delete(token);return null;}
  return {token,account:session.account};
 }
 async function revokeSession(token){check();return sessions.delete(token);}
 async function revokeSessionsFor(accountId){
  check();
  let revoked=0;
  for(const [token,s] of sessions)if(s.account.id===accountId){sessions.delete(token);revoked++;}
  return revoked;
 }
 return Object.freeze({
  mode:'local',
  register,authenticate,profile,setProfile,setSettings,remove,total,
  openSession,session,revokeSession,revokeSessionsFor,
  // A sandbox has no delivery channel, so a reset cannot be offered here
  // rather than being offered and never arriving.
  async requestPasswordReset(){deny('PASSWORD_RESET_UNAVAILABLE');},
  async completePasswordReset(){deny('PASSWORD_RESET_UNAVAILABLE');},
  close:()=>{if(closed)return;closed=true;sessions.clear();accounts.close();}
 });
}

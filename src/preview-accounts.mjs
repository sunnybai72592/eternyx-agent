import {DatabaseSync} from 'node:sqlite';
import {randomBytes,randomUUID,scryptSync,timingSafeEqual} from 'node:crypto';

const deny=code=>{throw Error(code);};
const APP_ID=1163152733;
const MAX_ACCOUNTS=256;
const email=v=>typeof v==='string'&&v.length<=254&&v.trim()===v&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const password=v=>typeof v==='string'&&v.length>=12&&v.length<=1024;
const display=v=>typeof v==='string'&&v.length<=64&&v.trim()===v&&v.length>0;
const SCRYPT={N:16384,r:8,p:1,maxmem:64*1024*1024};
const themes=['dark','light','graphite','system'],accents=['violet','blue','teal','amber','rose'];

export function hashPassword(plain,salt=randomBytes(16)){
 if(!password(plain))deny('INVALID_PASSWORD');
 const bytes=scryptSync(plain,salt,64,SCRYPT);
 return {salt:salt.toString('base64'),hash:bytes.toString('base64')};
}

export function verifyPassword(plain,salt,hash){
 if(!password(plain)||typeof salt!=='string'||typeof hash!=='string')deny('INVALID_PASSWORD');
 const saltBytes=Buffer.from(salt,'base64');
 const expected=Buffer.from(hash,'base64');
 if(saltBytes.length!==16||expected.length!==64)return false;
 const actual=scryptSync(plain,saltBytes,64,SCRYPT);
 return timingSafeEqual(actual,expected);
}

// A local account store for the preview.
//
// The store is one SQLite file in one process. There is no hosted identity
// provider here, no email confirmation, no password reset and no recovery
// channel: an account is a row in this file, and the file is the only place
// it exists.
//
// What this does not close: the file is unauthenticated and unencrypted at
// rest beyond the scrypt hash, a password reset is impossible without an
// operator, sessions are held in the process that opened the file, and no
// hosted identity provider was exercised at all.
export function openPreviewAccounts({path,clock=Date.now}={}){
 if(typeof path!=='string'||!path.trim()||path.includes('\0'))deny('INVALID_ACCOUNTS_PATH');
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 const check=()=>{if(closed)deny('ACCOUNTS_CLOSED');};
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;');
  db.exec('BEGIN IMMEDIATE');
  const app=db.prepare('PRAGMA application_id').get().application_id;
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if(app===0&&version===0){
   if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_DATABASE');
   db.exec('CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, hash TEXT NOT NULL, display_name TEXT NOT NULL, theme TEXT NOT NULL, accent TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT; PRAGMA application_id=1163152733; PRAGMA user_version=1;');
  }else if(app!==APP_ID||version!==1)deny('UNSUPPORTED_ACCOUNTS_SCHEMA');
  db.exec('COMMIT');
 }catch(e){db.close();throw e;}
 const find=db.prepare('SELECT * FROM accounts WHERE email=?');
 const byId=db.prepare('SELECT * FROM accounts WHERE id=?');
 const count=db.prepare('SELECT count(*) AS n FROM accounts');
 const insert=db.prepare('INSERT INTO accounts (id,email,salt,hash,display_name,theme,accent,created_at) VALUES (?,?,?,?,?,?,?,?)');
 const updateProfile=db.prepare('UPDATE accounts SET display_name=? WHERE id=?');
 const updateSettings=db.prepare('UPDATE accounts SET theme=?,accent=? WHERE id=?');
 const publicAccount=row=>({id:row.id,email:row.email,displayName:row.display_name,theme:row.theme,accent:row.accent,createdAt:row.created_at});
 function register({email:mail,password:secret,displayName}={}){
  check();
  if(!email(mail))deny('INVALID_EMAIL');
  if(!password(secret))deny('INVALID_PASSWORD');
  if(displayName===undefined)displayName=mail.split('@')[0];
  if(!display(displayName))deny('INVALID_DISPLAY_NAME');
  const now=clock();
  if(now<0||!Number.isSafeInteger(now))deny('INVALID_CLOCK');
  const existing=find.get(mail.toLowerCase());
  if(existing)deny('ACCOUNT_EXISTS');
  if(count.get().n>=MAX_ACCOUNTS)deny('ACCOUNT_CAPACITY');
  const {salt,hash}=hashPassword(secret);
  const id=randomUUID();
  // A new account opens in the light theme. The preview is a conversation
  // product and this is how it is meant to be seen first; the profile panel
  // can move it to midnight, graphite or the system setting.
  insert.run(id,mail.toLowerCase(),salt,hash,displayName,'light','violet',now);
  return publicAccount(byId.get(id));
 }
 function authenticate({email:mail,password:secret}={}){
  check();
  if(!email(mail)||!password(secret))deny('INVALID_CREDENTIALS');
  const row=find.get(mail.toLowerCase());
  if(!row)deny('INVALID_CREDENTIALS');
  if(!verifyPassword(secret,row.salt,row.hash))deny('INVALID_CREDENTIALS');
  return publicAccount(row);
 }
 function profile(id){check();const row=byId.get(id);return row?publicAccount(row):null;}
 // Deleting an account removes the row and nothing else: the caller owns
 // whatever that account left behind in another store.
 function remove(id){
  check();
  if(typeof id!=='string'||!id.trim())deny('INVALID_ACCOUNT_ID');
  const row=byId.get(id);
  if(!row)deny('ACCOUNT_UNKNOWN');
  db.prepare('DELETE FROM accounts WHERE id=?').run(id);
  return true;
 }
 function total(){check();return count.get().n;}
 function setProfile(id,{displayName}={}){
  check();
  if(!display(displayName))deny('INVALID_DISPLAY_NAME');
  const row=byId.get(id);
  if(!row)deny('ACCOUNT_UNKNOWN');
  updateProfile.run(displayName,id);
  return publicAccount(byId.get(id));
 }
 function setSettings(id,{theme,accent}={}){
  check();
  if(!themes.includes(theme)||!accents.includes(accent))deny('INVALID_SETTINGS');
  const row=byId.get(id);
  if(!row)deny('ACCOUNT_UNKNOWN');
  updateSettings.run(theme,accent,id);
  return publicAccount(byId.get(id));
 }
 return Object.freeze({register,authenticate,profile,setProfile,setSettings,remove,total,close:()=>{if(closed)return;closed=true;db.close();}});
}

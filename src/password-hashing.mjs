// The password hash, in one place.
//
// The preview's local account store and the hosted identity system both need
// the same rule: a password is never stored, never logged and never
// comparable in the clear. What is stored is a salt and the scrypt digest of
// the password under that salt, and the comparison is a constant-time
// comparison of the two digests.
//
// One implementation, so the local rehearsal and the hosted system cannot
// drift apart in how they treat a secret.
//
// What this does not close: scrypt with these parameters is a deliberate
// choice, not a certificate. A host that does not have the memory to run it
// can be denied service by a login attempt, and there is no pepper held
// outside the database here, so a database that leaks also leaks the input to
// the offline attack. A hosted deployment that wants a pepper or a memory
// hard function puts one in front of this module.

import {randomBytes,scryptSync,timingSafeEqual} from 'node:crypto';

const deny=code=>{throw Error(code);};

export const SCRYPT={N:16384,r:8,p:1,maxmem:64*1024*1024};

// The password policy is the policy of the account, not of one store: long
// enough that a guess is expensive, bounded so that the work is bounded too.
export function validPassword(value){
  return typeof value==='string'&&value.length>=12&&value.length<=1024;
}

export function hashPassword(plain,salt=randomBytes(16)){
  if(!validPassword(plain))deny('INVALID_PASSWORD');
  const bytes=scryptSync(plain,salt,64,SCRYPT);
  return {salt:salt.toString('base64'),hash:bytes.toString('base64')};
}

export function verifyPassword(plain,salt,hash){
  if(!validPassword(plain)||typeof salt!=='string'||typeof hash!=='string')deny('INVALID_PASSWORD');
  const saltBytes=Buffer.from(salt,'base64');
  const expected=Buffer.from(hash,'base64');
  if(saltBytes.length!==16||expected.length!==64)return false;
  const actual=scryptSync(plain,saltBytes,64,SCRYPT);
  return timingSafeEqual(actual,expected);
}

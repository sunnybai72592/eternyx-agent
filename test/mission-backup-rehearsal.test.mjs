import assert from 'node:assert/strict';
import test from 'node:test';
import {rehearseMissionBackup} from '../src/mission-backup-rehearsal.mjs';

test('a paired offline backup restores receipts and resumes only unfinished reviewed work',{timeout:15000},async()=>{
 assert.deepEqual(await rehearseMissionBackup(),{
  state:'passed',
  checks:[
   'paired-store-fixture-quiesced',
   'paired-snapshot-restored-and-byte-verified',
   'historical-receipts-checkpoint-and-audit-preserved',
   'foreign-tenant-cannot-read-restored-mission',
   'interrupted-work-not-dispatched-automatically',
   'unrelated-approved-work-runs-during-quarantine',
   'exact-one-use-recovery-approval-required',
   'only-unfinished-work-completed-and-audit-verified',
   'restore-did-not-modify-backup'
  ],
  externalActions:false,
  hostedRecoveryVerified:false
 });
});

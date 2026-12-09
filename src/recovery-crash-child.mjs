// Child process for the disaster-recovery drill. It opens one SQLite store
// directly, applies the uncommitted torn write, reports readiness, and then
// waits to be killed. It never commits: the only correct outcome of the
// SIGKILL is a rollback of the torn change.
import {DatabaseSync} from 'node:sqlite';
const file=process.argv[2],sql=process.argv[3];
const db=new DatabaseSync(file,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
db.exec('PRAGMA busy_timeout=5000');
db.exec('BEGIN IMMEDIATE');
db.exec(sql);
process.stdout.write('TORN\n');
setInterval(()=>{},1000);

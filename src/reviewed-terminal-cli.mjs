import {reviewedCli} from './reviewed-terminal-entry.mjs';
process.exitCode=await reviewedCli(process.argv.slice(2));

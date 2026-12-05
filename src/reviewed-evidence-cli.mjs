import {runEvidenceCli} from './reviewed-evidence-operator.mjs';
process.exitCode=runEvidenceCli(process.argv.slice(2));

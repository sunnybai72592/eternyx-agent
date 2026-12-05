import {runQualificationCli} from './reviewed-model-qualification-operator.mjs';
process.exitCode=await runQualificationCli(process.argv.slice(2));

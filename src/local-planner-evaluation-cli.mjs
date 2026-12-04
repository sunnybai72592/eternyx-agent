import { evaluateLocalPlanner } from './local-planner-evaluation.mjs';

try {
  if (process.argv.length > 3) throw Error('EXPECTED_OPTIONAL_SEED');
  const report = await evaluateLocalPlanner({
    enabled:process.env.ETERNYX_LOCAL_MODEL === '1',
    offlineConfirmed:process.env.ETERNYX_EVALUATE_LOCAL === 'I_CONFIRM_OFFLINE_PLANNING_ONLY',
    model:process.env.ETERNYX_MODEL,
    seed:process.argv[2]
  });
  console.log(JSON.stringify(report,null,2));
  if (!report.allPassed) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({complete:false,error:error.message}));
  process.exitCode = 2;
}

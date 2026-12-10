import { runBasicQualification } from '../src/basic-qualification-run.mjs';

try {
  const [flag, directory, ...extra] = process.argv.slice(2);
  if (flag !== '--staging' || !directory || extra.length) throw Error('EXPECTED_STAGING_AND_NEW_DIRECTORY');
  const result = await runBasicQualification({ directory, key: process.env.ETERNYX_STAGING_OPENROUTER_KEY });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
} catch (error) {
  console.error(error.code === 'EEXIST' ? 'EVIDENCE_DIRECTORY_ALREADY_EXISTS' :
    /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'QUALIFICATION_INTERRUPTED');
  process.exitCode = 2;
}

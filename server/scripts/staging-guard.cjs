// The staging-only guard shared by the scripts that write to the STAGING database (run-staging-sql-test.cjs,
// staging-concurrency-submit-intake.cjs). A URL passes only if it contains the staging project ref and not the live one.
const STAGING_REF = 'eqhnaarawjbnjikajfpz';
const LIVE_REF = 'jvccvdxfilzlncbgiplk';

function isStagingUrl(url) {
  const u = typeof url === 'string' ? url : '';
  return u.includes(STAGING_REF) && !u.includes(LIVE_REF);
}

module.exports = { STAGING_REF, LIVE_REF, isStagingUrl };

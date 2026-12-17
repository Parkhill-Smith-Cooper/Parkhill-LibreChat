require('dotenv').config();
const mongoose = require('mongoose');
const { rotateCredentialKeys } = require('@librechat/data-schemas');
const connect = require('./connect');

/**
 * Re-encrypts every stored credential from one CREDS_KEY/CREDS_IV pair to another.
 * Stop the application first: values written during the run keep the old key.
 * Keys are read from the environment only, never from arguments:
 *   OLD_CREDS_KEY, OLD_CREDS_IV, NEW_CREDS_KEY, NEW_CREDS_IV
 *
 * Usage: npm run rotate:creds [-- --dry-run]
 * Prints counts and failing record ids; never values.
 */
(async () => {
  const names = ['OLD_CREDS_KEY', 'OLD_CREDS_IV', 'NEW_CREDS_KEY', 'NEW_CREDS_IV'];
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`Set ${missing.join(', ')} in the environment.`);
    process.exit(1);
  }

  let exitCode = 0;
  try {
    await connect();
    const result = await rotateCredentialKeys(mongoose.connection, {
      from: { key: process.env.OLD_CREDS_KEY, iv: process.env.OLD_CREDS_IV },
      to: { key: process.env.NEW_CREDS_KEY, iv: process.env.NEW_CREDS_IV },
      dryRun: process.argv.includes('--dry-run'),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.failures.length > 0) {
      exitCode = 2;
    }
  } catch (error) {
    console.error(
      'Credential rotation failed:',
      error instanceof Error ? error.message : 'unknown',
    );
    exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
  process.exit(exitCode);
})();

// Cross-platform launcher for the live integration suite (npm scripts run through cmd.exe on
// Windows, where `VAR=value cmd` is not valid). Sets the opt-in flag and forwards extra args.
const { spawnSync } = require('child_process');
const path = require('path');

const result = spawnSync(
  process.execPath,
  [
    require.resolve('jest/bin/jest'),
    '--config',
    path.join(__dirname, '..', 'jest-int.config.js'),
    '--runInBand',
    ...process.argv.slice(2),
  ],
  {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, RUN_LIVE_INT_TESTS: 'true' },
  },
);
process.exit(result.status ?? 1);

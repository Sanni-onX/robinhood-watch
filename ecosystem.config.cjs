/**
 * pm2 process config for Robinhood Watch.
 *
 * Runs the TypeScript app under tsx via `node --import tsx` (robust on Windows — avoids the
 * .cmd shim issues you hit when pm2 tries to exec a tsx wrapper directly). pm2 keeps it alive
 * across crashes and, with pm2-windows-startup, across reboots.
 *
 * Usage:
 *   pm2 start ecosystem.config.cjs     # launch
 *   pm2 logs rhwatch                   # tail logs
 *   pm2 restart rhwatch                # after code changes
 *   pm2 save                           # snapshot so it resurrects on boot
 */
module.exports = {
  apps: [
    {
      name: 'rhwatch',
      script: 'src/index.ts',
      interpreter: 'node',
      interpreter_args: '--import tsx',
      cwd: __dirname,

      // Only ONE instance may run — two would fight over Telegram getUpdates (409 conflict).
      instances: 1,
      exec_mode: 'fork',

      // Resilience: keep restarting with exponential backoff instead of giving up.
      autorestart: true,
      exp_backoff_restart_delay: 3000,
      min_uptime: '30s',
      max_memory_restart: '500M',

      // Never hot-reload on file change in production — a mid-trade restart is bad.
      watch: false,

      time: true, // timestamp every log line
      merge_logs: true,
      out_file: 'logs/rhwatch-out.log',
      error_file: 'logs/rhwatch-err.log',

      env: { NODE_ENV: 'production' },
    },
  ],
};

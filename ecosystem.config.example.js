// Copy to ecosystem.config.js (not in git) and fill API_KEY, WEBHOOK_API_KEY, SENTRY_DSN and SLACK_TOKEN.
// Same Node as the USCIS scraper: arla-core's native module (canvas) has no Windows build for Node 22.
// Its own file and its own app names: the USCIS scraper's `pm2 restart ecosystem.config.js` never touches these apps.

// pm2 starts an app with whatever `node` is active on the PC unless the interpreter is an absolute path.
const NODE_18 = 'C:\\Users\\HP_234\\AppData\\Local\\nvm\\v18.19.1\\node.exe';
const PORT = '3001';

module.exports = {
  apps: [
    {
      name: 'registry-api',
      script: 'dist-scripts/service/main.js',
      interpreter: NODE_18,
      exec_mode: 'fork',
      autorestart: true,
      time: true,
      // On a restart pm2 asks the app to stop and gives the lookups in flight this long to finish before killing it.
      shutdown_with_message: true,
      kill_timeout: 180000,
      env: {
        NODE_ENV: 'production',
        PORT,
        API_KEY: '',
        // The api's own WEBHOOK_API_KEY: arla's webhook rejects an answer without it.
        WEBHOOK_API_KEY: '',
        CLIENT_LOCAL_REDIS: 'localhost:6379/1',
        AWS_REGION: 'us-east-1',
        AWS_PROFILE: 'default',
        REGISTRY_CONCURRENCY: '3',
        REGISTRY_MAX_ATTEMPTS: '3',
        BANK_SCRAPER_HEADLESS: 'true',
        // Without SENTRY_DSN or SLACK_TOKEN that one stays off and failures only go to the pm2 log.
        // The channel is shared by everything that runs on this PC; the Slack bot has to be invited to it.
        SENTRY_DSN: '',
        SLACK_TOKEN: '',
        SLACK_CHANNEL: '#local-pc-errors',
        // No answer from the Registry in this many seconds counts as no connection: the lookups stop until it is back.
        CONNECTION_SLOW_SECONDS: '15',
        // Surfshark: when the Registry blocks the exit or the name stops resolving, the service moves the VPN to
        // the next US city and retries. Turn off with SURFSHARK_ENABLED=false when Surfshark is not on this PC.
        SURFSHARK_ENABLED: 'true',
        // SURFSHARK_US_CITIES: 'New York, Los Angeles, Chicago, Miami, Seattle',
        // SURFSHARK_MAX_ROTATIONS: '5',
        // SURFSHARK_WINDOW_TITLE: 'Surfshark',
        // SURFSHARK_CONNECT_TIMEOUT_SECONDS: '30',
        // SURFSHARK_SETTLE_SECONDS: '8',
        // SURFSHARK_PS_PATH: 'C:\\path\\to\\surfshark-switch.ps1',
      },
    },
    {
      name: 'registry-ngrok',
      script: 'C:\\ngrok\\ngrok.exe',
      interpreter: 'none',
      exec_mode: 'fork',
      autorestart: true,
      time: true,
      // --config points at the registry account's own file, so the USCIS tunnel's token is never read or replaced.
      args: `http --config C:\\ngrok\\ngrok-registry.yml --domain=nonindividualistic-cestoid-cali.ngrok-free.dev ${PORT}`,
    },
  ],
};

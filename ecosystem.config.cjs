// PM2: pm2 start ecosystem.config.cjs
module.exports = {
  apps: [
    {
      name: 'bot-telegram',
      script: 'src/index.js',
      cwd: __dirname,
      node_args: '--env-file=.env',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      kill_timeout: 10000,
    },
  ],
};

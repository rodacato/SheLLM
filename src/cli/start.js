'use strict';

const { parseArgs } = require('node:util');
const { SERVER_SCRIPT } = require('./paths');

// Foreground only. On a server systemd owns the process (start, stop, restart, journald); locally
// Ctrl+C stops it. A second, PID-file process manager here only drifted from the first.
function run(args) {
  const { values } = parseArgs({
    args,
    options: { port: { type: 'string', short: 'p' } },
    strict: false,
  });

  if (values.port) {
    process.env.PORT = values.port;
  }

  const { boot } = require(SERVER_SCRIPT);
  const config = require('../config');
  const scheme = config.get('SHELLM_TLS_CERT') && config.get('SHELLM_TLS_KEY') ? 'https' : 'http';

  return boot({
    onListening(listening) {
      const { address, port } = listening.address();
      const host = address.includes(':') ? `[${address}]` : address;
      console.log(`SheLLM running on ${scheme}://${host}:${port} (Ctrl+C to stop)`);
    },
  }).catch((err) => {
    console.error(`SheLLM failed to start: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { run };

'use strict';

// Re-export connection lifecycle and all domain modules (barrel file)
const connection = require('./connection');
const clients = require('./clients');
const requestLogs = require('./request-logs');
const providers = require('./providers');
const audit = require('./audit');
const stats = require('./stats');

module.exports = {
  ...connection,
  ...clients,
  ...requestLogs,
  ...providers,
  ...audit,
  ...stats,
};

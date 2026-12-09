const { randomUUID } = require('node:crypto');

const MAX_REQUEST_ID_LENGTH = 128;
const VALID_REQUEST_ID = /^[\x21-\x7E]+$/;

function validId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_REQUEST_ID_LENGTH
    && VALID_REQUEST_ID.test(value)
    ? value
    : null;
}

// Runs again once a late-parsed body is in, so a body request_id replaces the generated one.
function requestId(req, res, next) {
  req.requestId =
    validId(req.headers['x-request-id']) ||
    validId(req.body?.request_id) ||
    req.requestId ||
    randomUUID();
  res.set('x-request-id', req.requestId);
  res.set('request-id', req.requestId);
  next();
}

module.exports = { requestId };

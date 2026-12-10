const { invalidRequest, providerUnavailable, isClientError, blame } = require('../errors');
const { recordSuccess, recordFailure, holdsProbe, releaseProbe } = require('../infra/circuit-breaker');
const { queue } = require('../infra/queue');
const { engines } = require('./engines');
const { resolveProvider, checkProviderAvailability, getAvailableProviders } = require('./provider-select');
const logger = require('../lib/logger');
const config = require('../config');

const FALLBACK_ORDER_ENV = config.get('SHELLM_FALLBACK_ORDER');

function buildCandidates(model, allowedModels) {
  const primary = resolveProvider(model);
  if (!primary) {
    throw invalidRequest(`Unknown provider: ${model}`);
  }

  // Build candidate list: primary first, then by priority (from DB or env)
  const candidates = [primary];
  let fallbackNames;
  if (FALLBACK_ORDER_ENV) {
    fallbackNames = FALLBACK_ORDER_ENV.split(',').map((s) => s.trim());
  } else {
    try {
      const { getProviders } = require('../db');
      fallbackNames = getProviders().map((p) => p.name);
    } catch {
      fallbackNames = Object.keys(engines);
    }
  }
  // A candidate runs its own default model, so a key limited to some models may only fall back to
  // a provider it could have asked for by name.
  const keyMayUse = (name) => !allowedModels?.length || allowedModels.includes(name);
  for (const name of fallbackNames) {
    if (engines[name] && engines[name].name !== primary.name && keyMayUse(engines[name].name)) {
      candidates.push(engines[name]);
    }
  }

  return { primary, candidates };
}

async function routeWithFallback({ model, prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext, request_id, allowedModels, job, signal }) {
  const { primary, candidates } = buildCandidates(model, allowedModels);

  const errors = [];
  for (const candidate of candidates) {
    if (signal?.aborted) {
      const err = new Error('Request aborted');
      err.name = 'AbortError';
      throw err;
    }

    const reason = checkProviderAvailability(candidate);
    if (reason) {
      logger.debug({ event: 'fallback_skip', provider: candidate.name, reason });
      continue;
    }

    const probe = holdsProbe(candidate.name);
    const startTime = Date.now();
    // A model id belongs to one provider; the next one runs its own default instead.
    const candidateModel = candidate === primary ? model : candidate.name;
    try {
      const result = await queue.enqueue(({ queued_ms, position }) => {
        const cliStart = Date.now();
        return candidate.chat({ prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext, model: candidateModel, signal })
          .then((r) => ({ ...r, queued_ms, queue_position: position, cli_ms: Date.now() - cliStart }), (err) => { throw blame(err, candidate.name, Date.now() - cliStart); });
      }, { ...job, provider: candidate.name, model: candidateModel || candidate.name }, { signal });
      recordSuccess(candidate.name);

      const isFallback = candidate.name !== primary.name;
      if (isFallback) {
        logger.info({ event: 'fallback_success', original: primary.name, actual: candidate.name, request_id });
      }

      return {
        content: result.content,
        provider: candidate.name,
        model: candidateModel,
        duration_ms: Date.now() - startTime,
        queued_ms: result.queued_ms,
        queue_position: result.queue_position,
        cli_ms: result.cli_ms,
        request_id: request_id || null,
        ...(result.cost_usd != null && { cost_usd: result.cost_usd }),
        ...(result.usage && { usage: result.usage }),
        ...(result.metrics && { metrics: result.metrics }),
        ...(isFallback && { original_provider: primary.name }),
      };
    } catch (err) {
      // An answer past the output cap would be just as long on the next provider; an aborted
      // client is not a provider fault either.
      const aborted = Boolean(signal?.aborted || err?.name === 'AbortError');
      const notTheProvider = aborted || isClientError(err) || Boolean(err?.truncated);
      if (!notTheProvider) recordFailure(candidate.name, err);
      errors.push({ provider: candidate.name, error: err.message || err.stderr });
      if (!aborted) {
        logger.warn({ event: 'fallback_attempt', provider: candidate.name, error: err.message || err.stderr, request_id });
      }

      if (notTheProvider) {
        throw err;
      }
    } finally {
      if (probe) releaseProbe(candidate.name);
    }
  }

  const available = getAvailableProviders();
  const err = providerUnavailable(`All providers failed for ${model}`);
  err.available_providers = available;
  throw err;
}

function listProviders({ includeDisabled = true } = {}) {
  try {
    const { getProviders, getDb } = require('../db');
    if (!getDb()) throw new Error('DB not initialized');
    const dbProviders = getProviders();
    return dbProviders
      .filter((p) => includeDisabled || p.enabled)
      .map((p) => ({
        name: p.name,
        type: p.type,
        models: engines[p.name]?.models || [],
        ...p.capabilities,
        enabled: !!p.enabled,
        priority: p.priority,
      }));
  } catch {
    // DB not initialized (tests) — fall back to engines
    return Object.values(engines).map((p) => ({
      name: p.name,
      models: p.models || [],
      ...(p.capabilities || {}),
      enabled: true,
    }));
  }
}

module.exports = { buildCandidates, routeWithFallback, listProviders };

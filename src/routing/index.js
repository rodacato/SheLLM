const { recordSuccess, recordFailure, holdsProbe, releaseProbe } = require('../infra/circuit-breaker');
const { isClientError, blame, fromCatchable, providerUnavailable, rateLimited } = require('../errors');
const { queue } = require('../infra/queue');
const { acquireStreamSlot, releaseStreamSlot } = require('../infra/stream-slots');
const { engines } = require('./engines');
const { resolveProvider, selectProvider, checkProviderAvailability, getAvailableProviders } = require('./provider-select');
const { buildCandidates, routeWithFallback, listProviders } = require('./fallback');
const logger = require('../lib/logger');
const config = require('../config');

const FALLBACK_ENABLED = config.get('SHELLM_FALLBACK_ENABLED');

// A request can opt out of fallback, never into it: the operator's setting is the ceiling, so a
// key holder cannot send a claude request to the codex account the operator kept out of it.
async function route({ model, prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext, request_id, allowFallback, allowedModels, job, signal }) {
  const useFallback = FALLBACK_ENABLED && allowFallback !== false;
  if (useFallback) {
    return routeWithFallback({ model, prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext, request_id, allowedModels, job, signal });
  }

  const provider = selectProvider(model);
  const probe = holdsProbe(provider.name);
  const startTime = Date.now();

  let result;
  try {
    result = await queue.enqueue(({ queued_ms, position }) => {
      const cliStart = Date.now();
      return provider.chat({ prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext, model, signal })
        .then((r) => ({ ...r, queued_ms, queue_position: position, cli_ms: Date.now() - cliStart }), (err) => { throw blame(err, provider.name, Date.now() - cliStart); });
    }, { ...job, provider: provider.name, model: model || provider.name }, { signal });
    recordSuccess(provider.name);
  } catch (err) {
    if (!isClientError(err) && !err.truncated && err.name !== 'AbortError' && !signal?.aborted) {
      recordFailure(provider.name, err);
    }
    throw err;
  } finally {
    if (probe) releaseProbe(provider.name);
  }

  return {
    content: result.content,
    provider: provider.name,
    model,
    duration_ms: Date.now() - startTime,
    queued_ms: result.queued_ms,
    queue_position: result.queue_position,
    cli_ms: result.cli_ms,
    request_id: request_id || null,
    ...(result.cost_usd != null && { cost_usd: result.cost_usd }),
    ...(result.usage && { usage: result.usage }),
    ...(result.metrics && { metrics: result.metrics }),
  };
}

// Streams route through the same provider-selection, circuit-breaker probe, queue, and fallback
// policy as buffered calls — with one hard rule: once a delta chunk has been emitted, fallback
// stops, because bytes already sent to the client cannot be taken back.
async function routeStream({
  model,
  prompt,
  parts,
  system,
  max_tokens,
  temperature,
  top_p,
  response_format,
  effort,
  longContext,
  request_id,
  allowFallback,
  allowedModels,
  job,
  signal,
  onSelected,
  onQueued,
  onQueueEntered,
  onProvider,
  onStreamStart,
  onDelta,
  onUsage,
}) {
  if (signal?.aborted) {
    const err = new Error('Request aborted');
    err.name = 'AbortError';
    throw err;
  }

  const useFallback = FALLBACK_ENABLED && allowFallback !== false;
  let primary;
  let initialCandidate = null;
  let remainingCandidates = [];

  if (useFallback) {
    const built = buildCandidates(model, allowedModels);
    primary = built.primary;
    for (let i = 0; i < built.candidates.length; i++) {
      const candidate = built.candidates[i];
      const reason = checkProviderAvailability(candidate);
      if (reason) {
        logger.debug({ event: 'fallback_skip', provider: candidate.name, reason });
        continue;
      }
      initialCandidate = candidate;
      remainingCandidates = built.candidates.slice(i + 1);
      break;
    }
    if (!initialCandidate) {
      const err = providerUnavailable(`All providers failed for ${model}`);
      err.available_providers = getAvailableProviders();
      throw err;
    }
  } else {
    initialCandidate = selectProvider(model);
    primary = initialCandidate;
  }

  let currentCandidate = initialCandidate;
  let currentProbe = holdsProbe(currentCandidate.name);
  const initialModel = currentCandidate === primary ? model : currentCandidate.name;
  const initialOriginal = currentCandidate.name !== primary.name ? primary.name : null;

  try {
    if (onSelected) {
      onSelected({
        provider: currentCandidate.name,
        model: initialModel,
        original_provider: initialOriginal,
      });
    }

    const streamStart = Date.now();
    // The queue keeps this object, so a fallback updates what its running entry reports.
    const streamJob = { ...job, provider: currentCandidate.name, model: initialModel || currentCandidate.name };
    return await queue.enqueue(async ({ queued_ms, position }) => {
      if (onQueueEntered) onQueueEntered({ queued_ms, position });
      if (signal?.aborted) {
        const err = new Error('Request aborted');
        err.name = 'AbortError';
        throw err;
      }

      if (!acquireStreamSlot()) {
        throw rateLimited('Too many concurrent streams, try again later');
      }

      try {
        let emittedContent = false;
        let streamStarted = false;
        let ttftMs = null;
        let lastUsage = null;
        let candidate = currentCandidate;
        let nextIndex = 0;

        while (candidate) {
          const candidateModel = candidate === primary ? model : candidate.name;
          const isFallback = candidate.name !== primary.name;
          const cliStart = Date.now();
          lastUsage = null;

          // Defer onStreamStart until the winning provider actually emits content (or finishes
          // empty) so fallback streams announce the winning model and pre-content failures never
          // leave an unclosed block open before an error event.
          const ensureStreamStarted = () => {
            if (!streamStarted && !signal?.aborted) {
              streamStarted = true;
              if (onStreamStart) onStreamStart({ provider: candidate.name, model: candidateModel });
            }
          };

          try {
            const streamFn = candidate.chatStream;
            if (streamFn) {
              logger.debug({ event: 'stream_calling_provider', provider: candidate.name, hasChatStream: true });
              for await (const event of streamFn({
                prompt, parts, system, max_tokens, temperature, top_p,
                response_format, effort, longContext, model: candidateModel, signal,
              })) {
                if (signal?.aborted) break;
                if (event.type === 'usage') {
                  lastUsage = {
                    usage: event.usage ?? null,
                    cost_usd: event.cost_usd ?? null,
                    metrics: event.metrics ?? null,
                  };
                  if (onUsage) onUsage(lastUsage);
                }
                if (event.type === 'delta') {
                  ensureStreamStarted();
                  const isFirst = !emittedContent;
                  emittedContent = true;
                  if (isFirst) {
                    ttftMs = Date.now() - streamStart;
                    logger.debug({ event: 'stream_first_token', ttft_ms: ttftMs, request_id });
                  }
                  if (onDelta) {
                    onDelta(event.content, { isFirst, ttft_ms: ttftMs, provider: candidate.name, model: candidateModel });
                  }
                }
              }
            } else {
              logger.debug({ event: 'stream_fallback', provider: candidate.name });
              const result = await candidate.chat({
                prompt, parts, system, max_tokens, temperature, top_p,
                response_format, effort, longContext, model: candidateModel, signal,
              });
              if (!signal?.aborted) {
                if (result.usage || result.cost_usd != null || result.metrics) {
                  lastUsage = {
                    usage: result.usage ?? null,
                    cost_usd: result.cost_usd ?? null,
                    metrics: result.metrics ?? null,
                  };
                  if (onUsage) onUsage(lastUsage);
                }
                ensureStreamStarted();
                const isFirst = !emittedContent;
                emittedContent = true;
                if (isFirst) ttftMs = Date.now() - streamStart;
                if (onDelta) {
                  onDelta(result.content, { isFirst, ttft_ms: ttftMs, provider: candidate.name, model: candidateModel });
                }
              }
            }

            const cliMs = Date.now() - cliStart;
            if (signal?.aborted) {
              return {
                provider: candidate.name,
                model: candidateModel,
                queued_ms,
                queue_position: position,
                cli_ms: cliMs,
                ttft_ms: ttftMs,
                aborted: true,
                ...(lastUsage || {}),
                ...(isFallback && { original_provider: primary.name }),
              };
            }

            ensureStreamStarted();
            recordSuccess(candidate.name);
            if (isFallback) {
              logger.info({ event: 'fallback_success', original: primary.name, actual: candidate.name, request_id });
            }
            return {
              provider: candidate.name,
              model: candidateModel,
              queued_ms,
              queue_position: position,
              cli_ms: cliMs,
              ttft_ms: ttftMs,
              ...(lastUsage || {}),
              ...(isFallback && { original_provider: primary.name }),
            };
          } catch (err) {
            const cliMs = Date.now() - cliStart;
            const aborted = Boolean(signal?.aborted || err?.name === 'AbortError');
            const failure = aborted ? err : fromCatchable(err, candidate.name);
            const notTheProvider = aborted || isClientError(failure) || Boolean(err?.truncated);

            if (!notTheProvider) {
              recordFailure(candidate.name, failure);
            }

            if (currentProbe) {
              releaseProbe(candidate.name);
              currentProbe = false;
            }

            if (!useFallback || notTheProvider || emittedContent) {
              throw aborted ? err : blame(failure, candidate.name, cliMs);
            }

            logger.warn({ event: 'fallback_attempt', provider: candidate.name, error: failure.message || err.stderr, request_id });

            candidate = null;
            while (nextIndex < remainingCandidates.length) {
              const next = remainingCandidates[nextIndex++];
              const reason = checkProviderAvailability(next);
              if (reason) {
                logger.debug({ event: 'fallback_skip', provider: next.name, reason });
                continue;
              }
              candidate = next;
              currentCandidate = next;
              streamJob.provider = next.name;
              streamJob.model = next.name;
              currentProbe = holdsProbe(next.name);
              if (onProvider) {
                onProvider({
                  provider: next.name,
                  model: next.name,
                  original_provider: primary.name,
                });
              }
              break;
            }

            if (!candidate) {
              const unavailable = providerUnavailable(`All providers failed for ${model}`);
              unavailable.available_providers = getAvailableProviders();
              throw blame(unavailable, currentCandidate.name, cliMs);
            }
          }
        }
      } finally {
        releaseStreamSlot();
      }
    }, streamJob, { onQueued, signal });
  } finally {
    if (currentProbe) {
      releaseProbe(currentCandidate.name);
      currentProbe = false;
    }
  }
}

module.exports = {
  route,
  routeStream,
  queue,
  listProviders,
  resolveProvider,
  selectProvider,
  providers: engines,
  engines,
  getAvailableProviders,
  acquireStreamSlot,
  releaseStreamSlot,
};

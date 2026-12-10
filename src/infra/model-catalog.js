'use strict';

const { listCodexModels, listClaudeModels } = require('../providers/model-list');
const config = require('../config');

// Asking a CLI costs a spawn, and a model catalog changes on the order of weeks.
const TTL_MS = config.get('SHELLM_MODEL_CATALOG_TTL_MS');

const LISTERS = { codex: listCodexModels, claude: listClaudeModels };

function baked() {
  try {
    return require('../catalog/models.json');
  } catch {
    return { generated_at: null, cli: {}, providers: {} };
  }
}

// Read at require time and never spawned for: this is what resolves a bare provider name on the
// request path, where a five-second probe would be worse than a stale answer.
function bakedDefault(provider) {
  const models = baked().providers?.[provider]?.models || [];
  return models.find((m) => m.isDefault)?.id ?? null;
}

// The short names a provider's CLI answers to, as the catalog last saw them. Read from disk so
// the request path can strip a prefix without waiting on a spawn.
function bakedAliases(provider) {
  const prefix = `${provider}-`;
  return new Set((baked().providers?.[provider]?.models || [])
    .map((m) => m.id)
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length)));
}

// The CLI's own aliases, used when there is no catalog at all. Tier names outlive versions, which
// is the whole reason they are safe to hardcode and the version strings are not.
function declared(provider) {
  const { engines } = require('../routing/engines');
  return (engines[provider]?.models || []).map((id) => ({
    id, label: id, description: null, isDefault: false, retiresAt: null, upgradeTo: null,
  }));
}

const cache = new Map();
const inflight = new Map();

async function probe(provider) {
  const lister = LISTERS[provider];
  if (!lister) return null;
  const { engines } = require('../routing/engines');
  const engine = engines[provider];
  const run = () => lister({ env: engine?.env });
  try {
    return engine?.withLock ? await engine.withLock(run) : await run();
  } catch {
    return null;
  }
}

// Three answers, and the caller is always told which one it got. A catalog that cannot say it is
// stale repeats the defect this dashboard just stopped having.
async function readCatalog(provider) {
  const hit = cache.get(provider);
  if (hit && Date.now() - hit.readAt < TTL_MS) return hit.value;

  const pending = inflight.get(provider);
  if (pending) return pending;

  const run = (async () => {
    const live = await probe(provider);
    const value = live
      ? { models: live, source: 'cli', readAt: new Date().toISOString(), generatedAt: null, cli: null }
      : offline(provider);

    cache.set(provider, { readAt: Date.now(), value });
    return value;
  })();

  inflight.set(provider, run);
  try {
    return await run;
  } finally {
    if (inflight.get(provider) === run) inflight.delete(provider);
  }
}

function offline(provider) {
  const file = baked();
  return file.providers?.[provider]?.models?.length
    ? {
      models: file.providers[provider].models,
      source: 'baked',
      readAt: null,
      generatedAt: file.generated_at,
      cli: file.cli?.[provider] ?? null,
    }
    : { models: declared(provider), source: 'declared', readAt: null, generatedAt: null, cli: null };
}

// For the request path, which must never wait on a spawn: the cached read while it is fresh,
// otherwise the baked file. Whatever refreshes the cache (the dashboard, the warm-up at start)
// is what makes this live.
function peekCatalog(provider) {
  const hit = cache.get(provider);
  return hit && Date.now() - hit.readAt < TTL_MS ? hit.value : offline(provider);
}

function resetCatalogCache() {
  cache.clear();
  inflight.clear();
}

module.exports = { readCatalog, peekCatalog, bakedDefault, bakedAliases, resetCatalogCache, declared };

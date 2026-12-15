// DeepSeek Harness (dsh) plugin: registers a modlens_read_image tool backed
// by the modlens CLI that ships in this very package. dsh models are
// text-only, so the tool is the vision bridge; unlike prompt-triggered
// skills, a registered tool schema reaches the model on every request, so
// there is no trigger gamble. The name is ours rather than the host's
// `read_image` (see the registration in apply, and issue #34).
// The engine is spawned from ../dist/main.js inside this package:
// no PATH lookup, no npx, the plugin and its engine version-lock together.
//
// Loaded via the cordis.patch.yml row `@liustack/modlens/dsh` (see the
// package.json `dsh.bundle` manifest). Providers, reuse grants, and guard
// rules keep living in ~/.modlens/config.json, shared with every harness.

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { builtinModelVisionMode } from './modelCapabilities.js'
import { spawnHidden } from './spawnHidden.js'

const CLI_PATH = fileURLToPath(new URL('../dist/main.js', import.meta.url))
// Kept in lockstep with src/schema.ts by a repo test; the plugin file cannot
// import the TS source and stays fully dependency-free (node builtins only).
const OUTPUT_SCHEMA = JSON.parse(readFileSync(new URL('./vision-schema.json', import.meta.url), 'utf8'))

const CLI_TIMEOUT_MS = 180_000
const DEFAULT_VISION_FAMILIES = ['deepseek', 'glm']
// TokensAPI's model list currently exposes transport compatibility but not a
// modality field. The family list remains the conservative default for the
// generic ModLens wrapper. The managed TokensAPI product route has a stronger
// promise: every selectable chat model must remain usable in image-bearing
// sessions, so models without confirmed native vision use the selected visual
// model as a bridge instead of falling back to an image-rejecting direct route.
const MANAGED_ENDPOINT_TYPES = new Set(['anthropic', 'gemini', 'openai', 'openai-response', 'openai-response-compact'])
const MANAGED_MODEL_APIS = new Set(['anthropic-messages', 'openai-completions', 'openai-responses'])
const MANAGED_MODEL_API_LABELS = Object.freeze({
  'anthropic-messages': 'Anthropic Messages',
  'openai-completions': 'Chat Completions',
  'openai-responses': 'Responses API',
})
const RESPONSES_ONLY_MODEL_ID = /(?:^|\/)(?:gpt-|codex-)/i
const ANTHROPIC_ONLY_MODEL_ID = /(?:^|\/)claude(?:-|$)/i

/**
 * Models that are not conversation models, by name: the one place they are listed.
 *
 * A catalogue that declares `supported_endpoint_types` is filtered on that
 * first (see the parsers); this table catches what the declaration does not.
 * Names are compared case-insensitively, split into segments at `-`, `_`, `.`
 * (and a `provider/` prefix is dropped), so `qwen3-vl-plus` never matches a
 * rule for `vl` and `glm-5.3-flashx` never matches `flux`. A rule is one of:
 * - `first`: the first segment equals one of these words;
 * - `firstPrefix`: the first segment starts with one of these words;
 * - `segment`: any run of segments, first included, equals one of these (`dall-e` is two);
 * - `segmentEnd`: any segment, trailing digits dropped, ends with one of these
 *   (`ocr` catches `deepseek-ocr`, `got-ocr2.0`, `PaddleOCR-VL` and `olmocr-7b`).
 *
 * These name kinds of model a conversation can never use; nothing lifts them,
 * neither the market's model policy nor a setting. Which conversation models
 * are shown is the model policy's business ({@link DEFAULT_MODEL_POLICY}).
 */
const EXCLUDED_MODEL_RULES = Object.freeze([
  { kind: 'embedding', segment: ['embed', 'embedding', 'rerank', 'reranker'] },
  { kind: 'speech', segment: ['asr', 'tts', 'whisper', 'audio', 'speech'] },
  {
    kind: 'media',
    segment: ['dall-e', 'image-gen', 'flux', 'sora', 'seedream', 'seedance', 'wanx', 'kling', 't2i', 't2v'],
  },
  { kind: 'moderation', segment: ['moderation'] },
  { kind: 'ocr', segmentEnd: ['ocr'] },
  { kind: 'decision', firstPrefix: ['startlux'] },
])

/**
 * The order maker groups come in when the catalogue's `created` cannot be
 * trusted (TokensAPI today: every entry carries the same fixed value), because
 * version numbers in names cannot be compared across makers. Makers not listed
 * here follow, alphabetically. Keys are the letter prefixes of model names; a
 * group named by a meaningful `owned_by` takes the place of its models' prefix.
 * To change the order, change only this list.
 */
const MODEL_VENDOR_ORDER = Object.freeze(['deepseek', 'qwen', 'kimi', 'glm', 'gemma', 'claude'])

/**
 * Which conversation models TokensCowork shows when the market has not said
 * (T0143, user decision 2026-12-15): gpt-*, codex* and claude-* are hidden.
 * The market's model policy replaces this list as a whole once it answers.
 */
const DEFAULT_MODEL_POLICY = Object.freeze([
  Object.freeze({ pattern: 'gpt-*', visible: false }),
  Object.freeze({ pattern: 'codex*', visible: false }),
  Object.freeze({ pattern: 'claude-*', visible: false }),
])

/** Where the model policy is read; the plugin config's `marketBaseURL` overrides it. */
const DEFAULT_MARKET_BASE_URL = 'https://market.tokensapi.ai'
const MODEL_POLICY_TIMEOUT_MS = 5_000
const MODEL_POLICY_PATTERN = /^[a-z0-9._-]{1,127}\*?$/u
const MAX_MODEL_POLICY_RULES = 1_000

/**
 * The model policy's rules from a `/v1/model-policy` body, or null when the
 * body is not a policy this client understands (then the last valid one, or
 * the default, stays in force). One bad rule rejects the whole answer: a
 * half-read policy could show a model the market meant to hide.
 * @param payload - the parsed JSON body.
 * @returns frozen rules, or null.
 */
function parseModelPolicy(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null
  if (payload.schemaVersion !== 1 || !Array.isArray(payload.rules)) return null
  if (payload.rules.length > MAX_MODEL_POLICY_RULES) return null
  const rules = []
  for (const rule of payload.rules) {
    const pattern = rule?.pattern
    if (typeof pattern !== 'string' || pattern.length > 128 || !MODEL_POLICY_PATTERN.test(pattern)) return null
    if (typeof rule.visible !== 'boolean') return null
    rules.push(Object.freeze({ pattern, visible: rule.visible }))
  }
  return Object.freeze(rules)
}

/**
 * The policy rule that decides a model: an exact name before any prefix, a
 * longer prefix before a shorter one.
 * @param name - bare, lower-case model name.
 * @param rules - policy rules.
 * @returns the deciding rule, or null when none matches.
 */
function modelPolicyRule(name, rules) {
  let best = null
  let bestRank = -1
  for (const rule of rules) {
    const prefix = rule.pattern.endsWith('*')
    const stem = prefix ? rule.pattern.slice(0, -1) : rule.pattern
    if (prefix ? !name.startsWith(stem) : name !== stem) continue
    // An exact name outranks every prefix, whatever their lengths.
    const rank = prefix ? stem.length : 1_000 + stem.length
    if (rank > bestRank) {
      best = rule
      bestRank = rank
    }
  }
  return best
}

/**
 * Which exclusion rule a model id falls under, if any.
 *
 * In order: a kind of model a conversation can never use is always out; then
 * `allowGpt` (the local `allowGptModels`) shows gpt-* whatever the policy
 * says; then the model policy (the market's last valid answer, else
 * {@link DEFAULT_MODEL_POLICY}) decides, the most specific rule first.
 *
 * @param id - model id as the catalogue lists it.
 * @param options - `allowGpt` shows gpt-*; `policy` is the rule list in force.
 * @returns the rule's kind ('policy' for a model the policy hides), or '' for a shown model.
 */
function excludedModelKind(id, options = {}) {
  const name = String(id ?? '')
    .toLowerCase()
    .split('/')
    .pop()
  const segments = name.split(/[-_.]/).filter(Boolean)
  if (segments.length === 0) return ''
  const kind = nonConversationModelKind(segments)
  if (kind) return kind
  if (options.allowGpt === true && segments[0] === 'gpt') return ''
  const rule = modelPolicyRule(name, Array.isArray(options.policy) ? options.policy : DEFAULT_MODEL_POLICY)
  return rule && rule.visible === false ? 'policy' : ''
}

/**
 * The kind of a model no conversation can use, from its name segments.
 * @param segments - the lower-case name split at `-`, `_`, `.`.
 * @returns the rule's kind, or ''.
 */
function nonConversationModelKind(segments) {
  const hasRun = (word, from) => {
    const run = word.split('-')
    for (let i = from; i + run.length <= segments.length; i++) {
      if (run.every((part, j) => segments[i + j] === part)) return true
    }
    return false
  }
  for (const rule of EXCLUDED_MODEL_RULES) {
    if (rule.first?.includes(segments[0])) return rule.kind
    if (rule.firstPrefix?.some((word) => segments[0].startsWith(word))) return rule.kind
    if (rule.segment?.some((word) => hasRun(word, 0))) return rule.kind
    if (rule.segmentEnd?.some((word) => segments.some((segment) => segment.replace(/\d+$/, '').endsWith(word)))) {
      return rule.kind
    }
  }
  return ''
}

/**
 * Whether TokensCowork keeps a model out of every list (pickers, routes, vision candidates).
 * @param id - model id.
 * @param options - see {@link excludedModelKind}.
 */
function isExcludedModelId(id, options = {}) {
  return excludedModelKind(id, options) !== ''
}

/** The catalogue filter options for a runtime: the GPT switch and the model policy in force. */
function catalogFilter(runtime) {
  return {
    allowGpt: runtime?.allowGptModels === true,
    policy: Array.isArray(runtime?.modelPolicy) ? runtime.modelPolicy : DEFAULT_MODEL_POLICY,
  }
}

/**
 * The market address from the plugin config, checked like the TokensAPI one.
 * @param value - `marketBaseURL` as configured.
 * @returns the normalised address; the default when unset or invalid.
 */
function normalizeMarketBaseURL(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MARKET_BASE_URL
  try {
    if (typeof value !== 'string') throw new TypeError('接口地址格式无效')
    return normalizeManagedBaseURL(value)
  } catch (error) {
    console.error(`[tokens-model-manager] marketBaseURL ignored: ${error?.message ?? error}`)
    return DEFAULT_MARKET_BASE_URL
  }
}

/**
 * Read the market's model policy for this key and keep it if it is valid.
 *
 * Never throws and never holds the catalogue up beyond its 5 s deadline: a
 * failed read (offline, timeout, non-200, a body that is not a policy) leaves
 * the last valid policy in force, or the default when there never was one.
 * The key goes to the market address only, as the market's catalogue
 * endpoints already receive it.
 *
 * @param runtime - manager runtime.
 * @param apiKey - the TokensAPI key.
 * @param request - fetch.
 * @returns the rules in force afterwards.
 */
async function refreshModelPolicy(runtime, apiKey, request = globalThis.fetch) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MODEL_POLICY_TIMEOUT_MS)
  try {
    const response = await abortableWait(
      Promise.resolve().then(() =>
        request(`${runtime.marketBaseURL ?? DEFAULT_MARKET_BASE_URL}/v1/model-policy`, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        }),
      ),
      controller.signal,
    )
    if (response?.status !== 200) {
      throw new Error(Number.isInteger(response?.status) ? `status ${response.status}` : 'no response')
    }
    const payload = await abortableWait(
      Promise.resolve().then(() => response.json()),
      controller.signal,
    )
    const rules = parseModelPolicy(payload)
    if (!rules) throw new SyntaxError('not a model policy')
    runtime.modelPolicy = rules
  } catch (error) {
    // Never the key, the body or a transport message: only the kind of failure.
    const status = /^status \d{3}$/u.test(String(error?.message)) ? error.message : ''
    const reason = controller.signal.aborted
      ? 'timeout'
      : status || (error instanceof SyntaxError ? 'not a model policy' : 'network')
    console.warn(
      `[tokens-model-manager] model policy unavailable (${reason}); keeping the ${Array.isArray(runtime.modelPolicy) ? 'last valid' : 'built-in'} rules`,
    )
  } finally {
    clearTimeout(timer)
  }
  return catalogFilter(runtime).policy
}

/**
 * `owned_by` values that name the channel or the gateway, not the model's maker.
 * A catalogue that uses any of them is grouped by name instead.
 */
const PLACEHOLDER_MODEL_OWNERS = new Set(['custom', 'openai', 'system', 'unknown', 'default'])

/** A segment that gives a model's size, not its version: `27b`, `a3b`, `1.5t`. */
const MODEL_SIZE_SEGMENT = /^a?\d+(?:\.\d+)?[bkmt]$/

/** A model id without its `provider/` prefix, lower-cased. */
function modelBaseName(id) {
  return String(id ?? '')
    .toLowerCase()
    .split('/')
    .pop()
}

/**
 * The maker a model's name gives: the letters its first segment starts with
 * (`qwen3.8-flash-next` → `qwen`, `kimi-k3` → `kimi`).
 */
function modelVendorFromName(id) {
  const first = modelBaseName(id).split(/[-_.]/)[0] ?? ''
  return first.match(/^[a-z]+/)?.[0] ?? first
}

/**
 * The version numbers a model's name carries, in order, size segments left out:
 * `claude-opus-5-5` → [5, 5], `gemma-4-27b-a4b` → [4], `qwen3.8-flash-next` → [3, 8].
 */
function modelNameVersion(id) {
  const kept = modelBaseName(id)
    .split(/[-_]/)
    .filter((segment) => !MODEL_SIZE_SEGMENT.test(segment))
  return (kept.join('-').match(/\d+/g) ?? []).map(Number)
}

/** Newer name first: numbers compared one by one (`3.8` > `3.6` > `3`); a name with none goes last. */
function compareNameVersionsNewestFirst(left, right) {
  const a = modelNameVersion(left)
  const b = modelNameVersion(right)
  if (a.length === 0 || b.length === 0) return b.length - a.length
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (b[i] ?? -1) - (a[i] ?? -1)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * The one order every model list uses: the settings pickers, the composer
 * menu, the provider models written for llm-pi-ai, the vision candidates and
 * the "first usable model" a replacement picks.
 *
 * Models are grouped by maker, and each group lists its models newest first.
 *
 * - When the whole catalogue gives a believable `created` (every entry has a
 *   positive number, and they are not all the same), age is `created` and
 *   groups come newest first, by their newest model: take the newest model,
 *   then the rest of its maker's, then the newest of what is left, and so on.
 * - Otherwise the whole catalogue is compared by the version numbers in the
 *   names instead (the two are never mixed), and since those mean nothing
 *   across makers, groups come in the fixed {@link MODEL_VENDOR_ORDER}, other
 *   makers after it alphabetically. Ties go alphabetically either way.
 * - The maker is `owned_by` when the whole catalogue gives a meaningful one
 *   (every entry has one, none is a gateway placeholder such as `custom` or
 *   `openai`, and there are at least two). Otherwise it is the name's prefix.
 *
 * The current model is pinned first by the caller, not here ({@link pinModelFirst}).
 *
 * @param entries - `{ model, created, ownedBy }` per catalogue entry, `model` carrying the `id`.
 * @returns the models, in order.
 */
function orderCatalogModels(entries) {
  const times = entries.map((entry) => entry.created)
  const byCreated =
    times.length > 0 &&
    times.every((time) => typeof time === 'number' && Number.isFinite(time) && time > 0) &&
    new Set(times).size > 1
  const owners = entries.map((entry) =>
    String(entry.ownedBy ?? '')
      .trim()
      .toLowerCase(),
  )
  const byOwner = owners.every((owner) => owner && !PLACEHOLDER_MODEL_OWNERS.has(owner)) && new Set(owners).size > 1
  const vendor = (entry, index) => (byOwner ? owners[index] : modelVendorFromName(entry.model.id))
  const indexed = entries.map((entry, index) => ({ entry, vendor: vendor(entry, index) }))
  indexed.sort((left, right) => {
    const age = byCreated
      ? right.entry.created - left.entry.created
      : compareNameVersionsNewestFirst(left.entry.model.id, right.entry.model.id)
    if (age !== 0) return age
    return left.entry.model.id < right.entry.model.id ? -1 : left.entry.model.id > right.entry.model.id ? 1 : 0
  })
  const groups = new Map()
  for (const item of indexed) {
    if (!groups.has(item.vendor)) groups.set(item.vendor, [])
    groups.get(item.vendor).push(item.entry.model)
  }
  if (byCreated) return [...groups.values()].flat()
  // A group named by owned_by ('moonshot', 'anthropic') takes its place from
  // its models' name prefixes ('kimi', 'claude') when its own name is not listed.
  const rank = ([vendor, models]) => {
    const places = [vendor, ...models.map((model) => modelVendorFromName(model.id))]
      .map((name) => MODEL_VENDOR_ORDER.indexOf(name))
      .filter((index) => index !== -1)
    return places.length > 0 ? Math.min(...places) : MODEL_VENDOR_ORDER.length
  }
  return [...groups.entries()]
    .sort((left, right) => rank(left) - rank(right) || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .flatMap(([, models]) => models)
}

/** The list with `id` moved to the front, everything else in its order. */
function pinModelFirst(models, id) {
  const index = id ? models.findIndex((model) => model?.id === id) : -1
  if (index <= 0) return models
  return [models[index], ...models.slice(0, index), ...models.slice(index + 1)]
}
const CLAUDE_PROXY_PATH = '/tokens/model-manager/claude-proxy'
const CLAUDE_COMPAT_USER_AGENT = 'claude-cli/2.1.0'
const PROTOCOL_PROBE_TIMEOUT_MS = 20_000

// Product defaults and stable service ids. The settings page may override the
// runtime endpoint after sign-in; the gate itself deliberately keeps using the
// official default below until its login policy is changed explicitly.
export const TOKENSAPI = Object.freeze({
  credentialRef: 'TOKENSAPI_API_KEY',
  verificationRef: 'TOKENSAPI_API_KEY_VERIFIED_SHA256',
  settingsNamespace: 'tokens-model-manager',
  llmSettingsNamespace: 'llm-pi-ai',
  providerId: 'tokensapi',
  agentProviderId: 'modlens-tokensapi',
  baseURL: 'https://tokensapi.ai/v1',
  mainModel: 'deepseek-v4.1-flash',
  visionModel: 'qwen3.8-flash-next',
})

const DEFAULT_FALLBACK_MODELS = Object.freeze([])

// Optional fallback for chat requests. Its endpoint, model, and key are a
// separate route; none of them can overwrite the TokensAPI sign-in or visual
// bridge configuration. The route is hosted by the already bundled generic
// llm-pi-ai adapter instead of assuming the optional llm-deepseek adapter is
// installed in every Desktop build.
export const DEEPSEEK_OFFICIAL = Object.freeze({
  credentialRef: 'DEEPSEEK_API_KEY',
  settingsNamespace: TOKENSAPI.llmSettingsNamespace,
  providerId: 'modlens-tokens-fallback',
  upstreamProviderId: 'tokens-fallback',
  api: 'openai-completions',
  baseURL: 'https://api.deepseek.com',
  mainModel: '',
  models: DEFAULT_FALLBACK_MODELS,
})

let lastVisionFailure = null
const managerRuntimes = new WeakMap()

/**
 * How old the TokensAPI catalogue may get before a read is allowed to fetch it again.
 *
 * TokensAPI adds and retires models while Desktop stays open. Nothing polls for
 * that: every request is made on demand. A catalogue older than this is read
 * again by the next status read that may fetch, and behind a plain
 * settings-page read once the answer has gone; `?refresh=1` ignores the age.
 * A model call that fails because TokensAPI no longer has the model also
 * reads it again (see {@link MODEL_GONE_REFRESH_MIN_MS}).
 */
const MANAGED_CATALOG_MAX_AGE_MS = 10 * 60 * 1000

/**
 * The least time between two catalogue reads triggered by failed model calls.
 *
 * Every message to a retired model fails the same way until the catalogue is
 * read and the selection moves; one read per minute is enough to notice, and
 * it bounds the requests a burst of failures can cause.
 */
const MODEL_GONE_REFRESH_MIN_MS = 60 * 1000
// The latest catalogue read with the writes it made, settled either way; the
// way `lastPasteSweep` exposes the sweeper's tail.
let lastCatalogRefresh = Promise.resolve()

/**
 * The DSH 0.2 settings service behind the shape this plugin was written for.
 *
 * DSH 0.2 removed the namespace registry (`register`/`get`): live settings
 * are the volatile fields of profile entries, written into the profile's
 * cordis.patch.yml with `update(entryId, patch)` and read back through
 * `describe()`. The LLM route lives in such an entry (`llm-pi-ai`), so it is
 * written for real. This plugin declares no Cordis Config, so its own choices
 * have no entry to live in on 0.2: they are kept for the running session, and
 * the main model survives restarts through the Host's own persisted default.
 *
 * @param settings - the DSH 0.2 settings service.
 * @returns the get/update/mutate surface the manager calls.
 */
function profileSettingsAdapter(settings, persistent = false) {
  const own = {}
  const entryValue = (ns) => {
    try {
      return settings.describe().find((row) => row?.ns === ns)?.value
    } catch {
      return undefined
    }
  }
  return {
    get: (ns) => (ns === TOKENSAPI.settingsNamespace ? { ...own } : entryValue(ns)),
    update: async (ns, patch) => {
      if (ns === TOKENSAPI.settingsNamespace) {
        Object.assign(own, patch)
        if (!persistent || typeof settings.replace !== 'function') return
        // Always the complete settings, through replace: update merges objects,
        // so a removed per-model override would come back after a restart.
        // A failed save keeps this run working and is reported, never thrown:
        // it must not undo a model selection that already took effect.
        try {
          await settings.replace(ns, JSON.parse(JSON.stringify(own)))
        } catch (error) {
          console.error(`[tokens-model-manager] settings not saved for the next start: ${error}`)
        }
        return
      }
      await settings.update(ns, patch)
    },
    // The complete settings in force at startup, so the first save is whole.
    seed: (values) => {
      Object.assign(own, values)
    },
    ...(typeof settings.mutate === 'function' ? { mutate: (ns, ops) => settings.mutate(ns, ops) } : {}),
  }
}

/**
 * The main model the Host persisted as its default, when it is a TokensAPI one.
 * @param settings - the DSH 0.2 settings service.
 * @returns the model id, or '' when the Host default is not a TokensAPI route.
 */
function hostDefaultTokensModel(settings) {
  try {
    const value = settings.describe().find((row) => row?.ns === 'agent-default-model')?.value
    const provider = typeof value?.provider === 'string' ? value.provider : ''
    if (provider !== TOKENSAPI.providerId && provider !== TOKENSAPI.agentProviderId) return ''
    return normalizeModelId(value?.model, '')
  } catch {
    return ''
  }
}

function managerRuntime(ctx) {
  let runtime = managerRuntimes.get(ctx)
  if (!runtime) {
    runtime = {
      baseURL: TOKENSAPI.baseURL,
      claudeProxyBaseURL: '',
      claudeProxyPromise: null,
      claudeProxyServer: null,
      claudeProxyDisposerRegistered: false,
      mainModel: TOKENSAPI.mainModel,
      protocolByModel: {},
      visionModeByModel: {},
      // Revision of the stored settings (see migrateManagerSettings).
      settingsVersion: MANAGER_SETTINGS_VERSION,
      tokensMainProvider: TOKENSAPI.agentProviderId,
      mainProvider: TOKENSAPI.agentProviderId,
      activeChannel: 'tokensapi',
      fallbackBaseURL: DEEPSEEK_OFFICIAL.baseURL,
      fallbackModel: DEEPSEEK_OFFICIAL.mainModel,
      fallbackModels: DEFAULT_FALLBACK_MODELS.map((model) => ({ ...model })),
      visionMode: 'bridge',
      visionModel: TOKENSAPI.visionModel,
      visionFamilies: DEFAULT_VISION_FAMILIES,
      visionProviderEnabled: true,
      // Plugin entry config, not a saved setting: shows gpt-* whatever the policy says.
      allowGptModels: false,
      // Plugin entry config: where the model policy is read (T0143).
      marketBaseURL: DEFAULT_MARKET_BASE_URL,
      // The market's last valid model policy, in memory; null: never read,
      // the default rules apply (see refreshModelPolicy).
      modelPolicy: null,
      models: [],
      // When `models` last came from TokensAPI (0: never) and the refresh in
      // flight (see refreshManagedCatalog).
      modelsFetchedAt: 0,
      catalogRefresh: null,
      // When a failed model call last triggered a catalogue read (0: never).
      modelGoneRefreshAt: 0,
      // Models whose image handling was only inferred and that refused an
      // image this run; their image requests go through the bridge at once
      // (see withImageRejectionFallback). In memory: a restart tries again.
      imageRejectedModels: new Set(),
      // The plugin-wide evidence cache, set by apply; the image fallback reads
      // pictures through it like every wrapper route.
      evidenceCache: null,
      settings: null,
      // DSH 0.2 only: route writes run in one background worker (see
      // queueMainRoutePersist); model calls wait for it in the llm/stream gate.
      profileSettings: false,
      routeTarget: null,
      routeWorker: null,
      routeFailure: null,
      persistedMain: null,
      settingsReady: Promise.resolve(),
      // The serialized tail of the refreshes a credential change triggers
      // (see watchManagedCredential); settled when none is pending.
      credentialRefresh: Promise.resolve(),
      agentDefaultModel: null,
    }
    managerRuntimes.set(ctx, runtime)
  }
  return runtime
}

export const name = 'modlens'
export const inject = ['tools', 'agents', 'attachments', 'llm', 'credentials']

export const MEDIA_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
}

/** The manager's own settings, persisted per DSH profile on DSH 0.2. */
const MANAGER_SETTING_KEYS = [
  'baseURL',
  'mainModel',
  'protocolByModel',
  'visionModeByModel',
  'visionModel',
  'fallbackBaseURL',
  'fallbackModel',
  'activeChannel',
  'settingsVersion',
]

/**
 * The settings revision this build writes (see migrateManagerSettings).
 *
 * 1 (T0141, 2026-12-14): per-model 'bridge' records written before undeclared
 * models defaulted to native images are dropped once.
 */
const MANAGER_SETTINGS_VERSION = 1

/**
 * The Host's schemastery when it can declare volatile Config fields, else null.
 *
 * DSH 0.2 keeps plugin settings as volatile fields of the plugin's Cordis
 * Config. DSH 0.1's schemastery has no `volatile()`, and its Loader passes the
 * entry config through any exported Config, so a Config there could only change
 * behaviour. The probe is synchronous (schemastery ships a CommonJS build): no
 * top-level await, so how a Host loads this module never matters.
 *
 * @param load - resolves the schemastery module; injectable for tests.
 * @returns the schema builder, or null to declare no Config.
 */
export function volatileSchemastery(load = () => createRequire(import.meta.url)('@deepseek-ai/schemastery')) {
  try {
    const loaded = load()
    const z = loaded?.default ?? loaded
    return typeof z?.string === 'function' && typeof z.string().volatile === 'function' ? z : null
  } catch {
    return null
  }
}

/**
 * The plugin Config for a volatile-capable schemastery, or undefined.
 *
 * Only the manager's own settings are declared, all volatile. The entry's other
 * keys (upstream, providerId, settingsCard, ...) are not declared: the Loader
 * validates non-strictly and keeps them unchanged.
 *
 * @param z - schemastery with volatile support, or null.
 * @returns the Config schema, or undefined to declare none.
 */
export function createManagerConfig(z) {
  if (!z) return undefined
  return z.object({
    baseURL: z.string().volatile(),
    mainModel: z.string().volatile(),
    protocolByModel: z.dict(z.string()).volatile(),
    visionModeByModel: z.dict(z.string()).volatile(),
    visionModel: z.string().volatile(),
    fallbackBaseURL: z.string().volatile(),
    fallbackModel: z.string().volatile(),
    activeChannel: z.string().volatile(),
    settingsVersion: z.number().volatile(),
    // Edited in the profile's entry config, never by the settings page: gpt-*
    // models stay out of every list until this is set to true.
    allowGptModels: z.boolean().default(false),
    // Edited in the profile's entry config: where the model policy is read.
    marketBaseURL: z.string().default(DEFAULT_MARKET_BASE_URL),
  })
}

// Undefined on DSH 0.1: the Loader then treats the plugin exactly as before.
export const Config = createManagerConfig(volatileSchemastery())

/**
 * The manager settings present in a config, as plain values.
 * @param config - the plugin config; DSH 0.2 delivers volatile references.
 * @returns the settings that hold a value; empty when none was ever saved.
 */
function savedManagerSettings(config) {
  const saved = {}
  for (const key of MANAGER_SETTING_KEYS) {
    const raw = config?.[key]
    const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw
    if (value === undefined || value === null) continue
    // An unset map reads as {}; it holds nothing to restore.
    if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) continue
    saved[key] = value
  }
  return saved
}

/** The complete manager settings currently in force, in their stored shape. */
function managerSettingsSnapshot(runtime) {
  return {
    baseURL: runtime.baseURL,
    mainModel: runtime.mainModel,
    protocolByModel: { ...runtime.protocolByModel },
    visionModeByModel: { ...runtime.visionModeByModel },
    visionModel: runtime.visionModel,
    fallbackBaseURL: runtime.fallbackBaseURL,
    fallbackModel: runtime.fallbackModel,
    activeChannel: runtime.activeChannel,
    settingsVersion: runtime.settingsVersion,
  }
}

/**
 * Bring restored settings up to MANAGER_SETTINGS_VERSION, once.
 *
 * Before T0141 an undeclared model was read as text-only, and picking one in
 * the composer recorded `visionModeByModel[model] = 'bridge'` by itself. The
 * settings page also lets a user choose bridge, and the saved data cannot tell
 * the two apart, so revision 1 drops every 'bridge' record once. Nothing else
 * depends on them: reconcileVisionModeByModel already drops records for models
 * that declare their input, so a declared text-only model keeps the bridge
 * from its own declaration, and an undeclared model that refuses an image is
 * bridged by withImageRejectionFallback. Every later save carries the new
 * revision, so a bridge the user chooses afterwards is never dropped.
 *
 * @param runtime - manager runtime, already restored from `saved`.
 * @param saved - the stored settings.
 * @returns whether stored settings are older than this build.
 */
function migrateManagerSettings(runtime, saved) {
  const stored = Number.isSafeInteger(saved?.settingsVersion) && saved.settingsVersion > 0 ? saved.settingsVersion : 0
  runtime.settingsVersion = Math.max(stored, MANAGER_SETTINGS_VERSION)
  if (stored >= MANAGER_SETTINGS_VERSION) return { outdated: false, cleared: [] }
  const cleared = Object.keys(runtime.visionModeByModel).filter(
    (model) => runtime.visionModeByModel[model] === 'bridge',
  )
  if (cleared.length > 0) {
    const modes = { ...runtime.visionModeByModel }
    for (const model of cleared) delete modes[model]
    runtime.visionModeByModel = modes
  }
  return { outdated: true, cleared }
}

/**
 * Settings a user saved before DSH 0.2, when this profile has none yet.
 *
 * DSH 0.1 kept them in the `tokens-model-manager` section of
 * `<DSH home>/settings.yaml`. DSH 0.2 imports that file once, renaming it to
 * `settings.yaml.imported`, and leaves any section it could not import there;
 * a plugin without a volatile Config could not take this section, so it stays.
 * Both names are read, so the values survive whichever ran first. The files are
 * never modified.
 *
 * @param settings - the DSH 0.2 settings service.
 * @returns the saved settings and their file, or null.
 */
function legacyManagerSettings(settings) {
  let documentPath = ''
  try {
    documentPath = settings.documentPath
  } catch {
    return null
  }
  if (typeof documentPath !== 'string' || !documentPath) return null
  // <home>/profiles/<profile>/cordis.patch.yml
  const profileDir = dirname(documentPath)
  if (basename(dirname(profileDir)) !== 'profiles') return null
  const home = dirname(dirname(profileDir))
  let parse
  try {
    parse = createRequire(import.meta.url)('yaml').parse
  } catch {
    return null
  }
  for (const name of ['settings.yaml', 'settings.yaml.imported']) {
    const file = join(home, name)
    if (!existsSync(file)) continue
    try {
      const section = parse(readFileSync(file, 'utf8'))?.[TOKENSAPI.settingsNamespace]
      if (section && typeof section === 'object' && !Array.isArray(section)) {
        const saved = savedManagerSettings(section)
        if (Object.keys(saved).length > 0) return { saved, file }
      }
    } catch (error) {
      console.error(`[tokens-model-manager] earlier settings in ${file} ignored: ${error}`)
    }
  }
  return null
}

/**
 * Restore the manager runtime from saved settings, falling back per field.
 * @param runtime - manager runtime.
 * @param saved - saved settings; missing fields keep their defaults.
 */
function restoreManagerSettings(runtime, saved) {
  try {
    runtime.baseURL = normalizeManagedBaseURL(saved.baseURL)
  } catch (error) {
    runtime.baseURL = TOKENSAPI.baseURL
    console.error(`[tokens-model-manager] saved endpoint ignored: ${error}`)
  }
  runtime.mainModel = normalizeModelId(saved.mainModel, TOKENSAPI.mainModel)
  runtime.protocolByModel = normalizeProtocolByModel(saved.protocolByModel)
  runtime.visionModeByModel = normalizeVisionModeByModel(saved.visionModeByModel)
  runtime.visionModel = normalizeModelId(saved.visionModel, TOKENSAPI.visionModel)
  try {
    runtime.fallbackBaseURL = normalizeManagedBaseURL(saved.fallbackBaseURL ?? DEEPSEEK_OFFICIAL.baseURL)
  } catch (error) {
    runtime.fallbackBaseURL = DEEPSEEK_OFFICIAL.baseURL
    console.error(`[tokens-model-manager] saved fallback endpoint ignored: ${error}`)
  }
  runtime.fallbackModel = normalizeModelId(saved.fallbackModel, DEEPSEEK_OFFICIAL.mainModel)
  if (runtime.fallbackModel && !runtime.fallbackModels.some((model) => model.id === runtime.fallbackModel)) {
    runtime.fallbackModels.push({ id: runtime.fallbackModel, name: runtime.fallbackModel })
  }
  runtime.activeChannel = normalizeActiveChannel(saved.activeChannel)
  if (runtime.activeChannel === 'official' && !runtime.fallbackModel) runtime.activeChannel = 'tokensapi'
  runtime.mainProvider =
    runtime.activeChannel === 'official' ? DEEPSEEK_OFFICIAL.providerId : runtime.tokensMainProvider
}

/**
 * Reload the managed catalogue when the TokensAPI key changes under us.
 *
 * The plugin's own model lists and the route it writes for them come from one
 * place: a status read, which fetches the TokensAPI catalogue when it holds
 * none. Everything that reached that read was a user action on the settings
 * page, so a key stored by anything else — the sign-in plugin writes the same
 * reference, and `dsh credentials set` writes it from a terminal — left the
 * main-model and vision-model lists empty and the Host route advertising only
 * the bootstrap model, until the page was opened again or Desktop restarted.
 * On DSH 0.2.1 that gap became the ordinary first-run path, because a route
 * whose key does not resolve now advertises nothing at all (see
 * {@link CATALOG_CHANGE_EVENTS}).
 *
 * Observing the write covers every writer, including this plugin: its own save
 * has already loaded the catalogue by the time the key lands, so the refresh
 * finds nothing to fetch and costs no request. The route write the refresh
 * performs emits `settings/document-updated`, one of the events the Host's own
 * model directory refreshes on, so the composer's dropdown fills in without a
 * restart.
 *
 * A key replaced with a different one is a separate case and keeps its current
 * behaviour: the stored verification marker no longer matches, the status read
 * reports the route as unauthenticated, and the settings page asks for the key
 * to be verified again.
 *
 * @param ctx - plugin context.
 * @param request - fetch used for the catalogue read; defaults to the global
 *   one at the moment of each refresh, so a test can install its own after
 *   the plugin has been applied.
 */
function watchManagedCredential(ctx, request) {
  // No credential service is no key to react to: a harness that mounts the
  // tool half alone has nothing to refresh, and reaching for the status read
  // there would only log a failure per notification.
  if (typeof ctx.on !== 'function' || typeof ctx.credentials?.describe !== 'function') return
  const watched = new Set([TOKENSAPI.credentialRef, TOKENSAPI.verificationRef])
  const runtime = managerRuntime(ctx)
  ctx.on('credentials/reference-updated', (ref) => {
    if (!watched.has(ref)) return
    // Serialized, and never a rejection: a credential write has already
    // committed when its notification runs, and the Host contains listener
    // failures rather than failing that write, so a TokensAPI that cannot be
    // reached must leave the key stored and say so on the settings page (the
    // status read records the failure there) instead of surfacing here.
    runtime.credentialRefresh = runtime.credentialRefresh.then(() =>
      modelManagerStatus(ctx, request ?? globalThis.fetch).then(
        () => {},
        (error) => {
          console.error(`[tokens-model-manager] model refresh after a credential change skipped: ${error}`)
        },
      ),
    )
  })
}

/**
 * Model requests carry `X-Session-Id: <session id>` (T0117), so the model
 * service can group a session's requests. DSH 0.2.3 offers the
 * `llm-pi-ai/request-headers` waterfall for exactly this: every pi-ai
 * inference call (conversation, compaction, title; never model discovery)
 * passes its headers through it, for every route. DSH 0.2.1 has no such hook
 * and never emits it; TokensCowork 0.7.x adds the header there with a build
 * overlay instead. A header the route configured itself (any case) wins; a
 * value that is not visible ASCII of at most 256 characters is left out
 * rather than altered, so a request never fails over it.
 */
function registerSessionIdHeader(ctx) {
  if (typeof ctx.on !== 'function') return
  ctx.on('llm-pi-ai/request-headers', (request, _headers, next) => {
    const headers = next()
    const value = sessionHeaderValue(request?.sessionId)
    if (value !== undefined && typeof headers?.has === 'function' && !headers.has('x-session-id')) {
      headers.set('X-Session-Id', value)
    }
    return headers
  })
}

/** The session id as a header value, or undefined when it cannot be sent unaltered. */
export function sessionHeaderValue(sessionId) {
  if (sessionId === undefined || sessionId === null) return undefined
  const value = String(sessionId).trim()
  return value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/u.test(value) ? value : undefined
}

export function apply(ctx, config = {}) {
  const managed = managerRuntime(ctx)
  registerSessionIdHeader(ctx)
  // Every model call passes through the Host's llm/stream waterfall. A call to
  // a TokensAPI route made while a route switch is still being written waits
  // for it here, so it goes out with the protocol the user just picked.
  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', async function* (options, next) {
      const failure = await awaitManagedRoute(ctx, options)
      if (failure) {
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }
      if (!isManagedProvider(options?.provider)) {
        yield* next()
        return
      }
      // A TokensAPI call is passed through unchanged; one that failed because
      // the model is gone also starts a catalogue read (see
      // refreshAfterModelGone). The failure itself still reaches the caller.
      // A model whose image handling was only inferred gets one more chance
      // through the vision bridge when it refuses the picture.
      const chunks = imageFallbackApplies(ctx, options) ? withImageRejectionFallback(ctx, options, next) : next()
      try {
        for await (const chunk of chunks) {
          if (chunk?.type === 'finish' && chunk.reason?.kind === 'error' && modelGoneFailure(chunk.reason.failure)) {
            refreshAfterModelGone(ctx)
          }
          yield chunk
        }
      } catch (error) {
        if (modelGoneFailure(error)) refreshAfterModelGone(ctx)
        throw error
      }
    })
  }
  let settleManagerSettings = () => {}
  if (typeof ctx.inject === 'function') {
    let settled = false
    managed.settingsReady = new Promise((resolve) => {
      settleManagerSettings = () => {
        if (settled) return
        settled = true
        resolve()
      }
    })
  } else {
    managed.settingsReady = Promise.resolve()
  }
  managed.visionFamilies = Array.isArray(config.families) ? [...config.families] : DEFAULT_VISION_FAMILIES
  managed.visionProviderEnabled = config.visionProvider !== false
  managed.allowGptModels = config.allowGptModels === true
  managed.marketBaseURL = normalizeMarketBaseURL(config.marketBaseURL)
  // One evidence cache for the whole plugin: every wrapper route and the
  // auto-read path share it, so the same pasted attachment is read once,
  // whichever surface asks first (issue #68; auto-read used to bypass
  // caching entirely and re-read every image on every step).
  const evidenceCache = new Map()
  managed.evidenceCache = evidenceCache
  // Off by default since the vision provider converts at request time and
  // keeps the durable log (and the UI thumbnail) intact; turn it on only for
  // setups where images enter through a provider this plugin does not wrap.
  if (config.autoRead === true) {
    registerAutoRead(ctx, evidenceCache)
  }
  // The managed catalogue follows the key, whoever stores it.
  watchManagedCredential(ctx)
  // The provider ids this plugin registered itself. The takeover verdict has
  // to skip them: our wrapper models are synthetic twins of upstream ones,
  // carrying the upstream id and declaring image input, so a plain text-only
  // label matches the twin and the twin's declaration vetoes the takeover
  // that label deserved (issue #36). Filled by registerVisionProvider as
  // wrappers land, including the later sweeps, and read by the verdict.
  const ownProviders = new Set()
  if (config.visionProvider !== false) {
    registerVisionProvider(ctx, config, ownProviders, evidenceCache)
    // The Tokens product pins its managed route instead of enabling broad
    // provider discovery. Register the one intentionally supported fallback
    // alongside that pin: chat delegates to a private llm-pi-ai route, while
    // this wrapper keeps image-bearing sessions on the same TokensAPI visual
    // bridge used by the primary route.
    if (config.upstream === TOKENSAPI.providerId) {
      registerVisionProvider(
        ctx,
        {
          ...config,
          upstream: DEEPSEEK_OFFICIAL.upstreamProviderId,
          providerId: DEEPSEEK_OFFICIAL.providerId,
        },
        ownProviders,
        evidenceCache,
      )
    }
  }
  // Paste-to-path: the browser half (dsh/client.js) intercepts image pastes
  // and POSTs the bytes here; the file lands in a private temp dir and the
  // path text goes into the composer instead of an image attachment. A
  // text-only model then never trips image admission, and the path is the
  // same trigger shape Pi, OpenCode, and Claude Code hand their models.
  // webServer exists only under the web profile, and this cordis has no
  // optional-inject form, so the route rides a scoped ctx.inject: the closure
  // runs when the service appears and never runs where it does not (headless
  // stays untouched, and the plugin itself never waits on it).
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      try {
        if (config.pasteToPath !== false) {
          // scope carries webServer; the plugin's own ctx carries llm for the
          // takeover verdicts.
          registerPasteRoute(scope, ctx, ownProviders, config)
        } else {
          // Switched off (the TokensCowork product layer does this): the
          // browser half still asks once, so answer "off" instead of leaving
          // it a 404, which every host logs as a failed page request.
          registerPasteOffRoute(scope)
        }
      } catch (error) {
        console.error(`[modlens] paste-to-path route skipped: ${error}`)
      }
      // Same web server, a separate switch: turning paste-to-path off is a
      // statement about how images enter, not about whether the engine can
      // be configured. The card the browser half contributes talks to this
      // route rather than to a settings schema, because modlens config lives
      // in ~/.modlens/config.json and is shared with the CLI and every other
      // harness (issue #39).
      if (config.settingsCard !== false) {
        try {
          registerConfigRoute(scope)
        } catch (error) {
          console.error(`[modlens] settings card route skipped: ${error}`)
        }
      }
      // Register the branded route last so existing ModLens routes keep their
      // stable order and remain independently testable.
      try {
        registerModelManagerRoute(scope, ctx)
      } catch (error) {
        console.error(`[tokens-model-manager] settings route skipped: ${error}`)
      }
    })
  }
  // Since rc.7 the settings page dispatches plugin cards by served settings
  // namespace: a card renders only when its slot key matches a namespace the
  // host answers for in settings.describe (issues #61, #65). The namespace
  // registered here is an empty pass-through object, because its whole job is
  // to make the card dispatchable; the values stay in ~/.modlens/config.json,
  // behind the loopback route above, where every other harness can read them.
  // The schema is duck-typed to what the seam calls on it, callable plus
  // toJSON, the same stance the LlmAdapter takes: importing a dsh package for
  // it would pin this plugin to one harness version. Harnesses without the
  // settings service never run the closure, and their older settings page
  // rendered every registered card anyway.
  if (config.settingsCard !== false && typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (scope) => {
      try {
        const passThrough = (value) => ({ ...(value ?? {}) })
        passThrough.toJSON = () => ({
          uid: 0,
          refs: { 0: { type: 'object', meta: { default: {} }, dict: {} } },
        })
        scope.settings.register('modlens', passThrough, { base: {} })
      } catch (error) {
        console.error(`[modlens] settings namespace skipped: ${error}`)
      }
    })
  }
  // Model choices are ordinary DSH settings, not credentials. Keeping them in
  // a separate namespace makes the selections survive Desktop restarts while
  // the API key remains exclusively in the credential service.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (scope) => {
      if (typeof scope.settings?.register !== 'function' || typeof scope.settings?.get !== 'function') {
        if (typeof scope.settings?.update !== 'function' || typeof scope.settings?.describe !== 'function') {
          settleManagerSettings()
          return
        }
        // DSH 0.2: there is no namespace to register. Without this branch the
        // manager never received a settings handle, so every route write was
        // skipped while still reporting success.
        const runtime = managerRuntime(ctx)
        // With a volatile Config (DSH 0.2) the manager's own settings persist in
        // the profile; otherwise they live for this run only, as before.
        const persistent = Config !== undefined
        runtime.settings = profileSettingsAdapter(scope.settings, persistent)
        runtime.profileSettings = true
        let saved = persistent ? savedManagerSettings(config) : {}
        let migratedFrom = ''
        if (persistent && Object.keys(saved).length === 0) {
          const legacy = legacyManagerSettings(scope.settings)
          if (legacy) {
            saved = legacy.saved
            migratedFrom = legacy.file
          }
        }
        restoreManagerSettings(runtime, saved)
        const migration = migrateManagerSettings(runtime, saved)
        // The Host's persisted default stays authoritative for the main model.
        runtime.mainModel = hostDefaultTokensModel(scope.settings) || runtime.mainModel || TOKENSAPI.mainModel
        runtime.persistedMain = mainRouteSnapshot(runtime)
        runtime.settings.seed?.(managerSettingsSnapshot(runtime))
        // Without an explicit owner, configure() would apply the policy to the
        // settings service's own fiber instead of this plugin.
        const presentationOwner = ctx.fiber ?? scope.fiber
        if (persistent && presentationOwner && typeof scope.settings.configure === 'function') {
          // The settings section below is this plugin's page; a generated form
          // over the raw fields would offer a second, unguarded editor.
          try {
            const stopPresentation = scope.settings.configure({ auto: false }, presentationOwner)
            if (typeof scope.effect === 'function') {
              scope.effect(() => stopPresentation, 'tokens-model-manager: settings page policy')
            }
          } catch (error) {
            console.error(`[tokens-model-manager] settings page policy skipped: ${error}`)
          }
        }
        Promise.resolve()
          .then(async () => {
            if (migratedFrom) {
              await runtime.settings.update(TOKENSAPI.settingsNamespace, managerSettingsSnapshot(runtime))
              console.error(`[tokens-model-manager] restored earlier settings from ${migratedFrom}`)
            } else if (migration.cleared.length > 0) {
              // The snapshot carries the new revision, so this runs once.
              await runtime.settings.update(TOKENSAPI.settingsNamespace, managerSettingsSnapshot(runtime))
              console.error(`[tokens-model-manager] cleared recorded image bridge for ${migration.cleared.join(', ')}`)
            }
            const models =
              runtime.models.length > 0 ? runtime.models : [{ id: runtime.mainModel, name: runtime.mainModel }]
            await synchronizeMainModel(ctx, runtime.mainModel, models)
            if (runtime.activeChannel === 'official') await synchronizeFallbackModel(ctx)
            else await hideFallbackModel(ctx)
          })
          .catch((error) => {
            console.error(`[tokens-model-manager] saved model route activation skipped: ${error}`)
          })
          .finally(settleManagerSettings)
        return
      }
      try {
        const modelSettings = (value) => ({ ...(value ?? {}) })
        modelSettings.toJSON = () => ({
          uid: 0,
          refs: {
            0: {
              type: 'object',
              meta: {
                default: {
                  baseURL: TOKENSAPI.baseURL,
                  mainModel: TOKENSAPI.mainModel,
                  protocolByModel: {},
                  visionModeByModel: {},
                  visionModel: TOKENSAPI.visionModel,
                  fallbackBaseURL: DEEPSEEK_OFFICIAL.baseURL,
                  fallbackModel: DEEPSEEK_OFFICIAL.mainModel,
                  activeChannel: 'tokensapi',
                },
              },
              dict: {},
            },
          },
        })
        scope.settings.register(TOKENSAPI.settingsNamespace, modelSettings, {
          base: {
            baseURL: TOKENSAPI.baseURL,
            mainModel: TOKENSAPI.mainModel,
            protocolByModel: {},
            visionModeByModel: {},
            visionModel: TOKENSAPI.visionModel,
            fallbackBaseURL: DEEPSEEK_OFFICIAL.baseURL,
            fallbackModel: DEEPSEEK_OFFICIAL.mainModel,
            activeChannel: 'tokensapi',
          },
        })
        const runtime = managerRuntime(ctx)
        runtime.settings = scope.settings
        const saved = scope.settings.get(TOKENSAPI.settingsNamespace) ?? {}
        restoreManagerSettings(runtime, saved)
        const migration = migrateManagerSettings(runtime, saved)
        Promise.resolve()
          .then(async () => {
            // Saves here merge partial patches, so the revision is written even
            // when nothing was cleared: a later bridge choice must outlive it.
            if (migration.outdated) {
              await runtime.settings.update(TOKENSAPI.settingsNamespace, {
                visionModeByModel: { ...runtime.visionModeByModel },
                settingsVersion: runtime.settingsVersion,
              })
            }
            // Keep the parked TokensAPI route current even while the fallback
            // route is active, so switching back never resurrects defaults.
            await synchronizeMainModel(ctx, runtime.mainModel, [{ id: runtime.mainModel, name: runtime.mainModel }])
            if (runtime.activeChannel === 'official') await synchronizeFallbackModel(ctx)
            else await hideFallbackModel(ctx)
          })
          .catch((error) => {
            console.error(`[tokens-model-manager] saved model route activation skipped: ${error}`)
          })
          .finally(settleManagerSettings)
      } catch (error) {
        console.error(`[tokens-model-manager] model settings namespace skipped: ${error}`)
        settleManagerSettings()
      }
    })
    ctx.inject(['agentDefaultModel'], (scope) => {
      if (typeof scope.agentDefaultModel?.saveSelection !== 'function') return
      const runtime = managerRuntime(ctx)
      runtime.agentDefaultModel = scope.agentDefaultModel
      Promise.resolve(runtime.settingsReady)
        .then(() => {
          const model = runtime.activeChannel === 'official' ? runtime.fallbackModel : runtime.mainModel
          if (!model) return
          return runtime.agentDefaultModel.saveSelection({
            provider: runtime.mainProvider,
            model,
          })
        })
        .catch((error) => {
          console.error(`[tokens-model-manager] saved Agent model activation skipped: ${error}`)
        })
    })
  }
  // Registered as a raw JSON-Schema tool definition (no dsh package imports:
  // the developer-preview registry accepts these and out-of-tree resolution
  // of @deepseek-ai/dsh-tools is not yet reliable), so this plugin owns its
  // own argument validation inside execute.
  //
  // The name is ours by default (see the registration below): hosts with a
  // durable attachment store mount their own native read_image (dsh-tool-fs),
  // which is gated on the model declaring image input and so refuses the
  // text-only models this plugin exists for. Any registration error degrades
  // loudly instead of taking the vision wrapper down with it (issue #21).
  const readImageTool = (toolName) => ({
    name: toolName,
    description:
      'Read an image through the TokensAPI vision bridge. Use whenever a message references an image the current model cannot see: a local file path or an http(s) URL to a screenshot, photo, chart, diagram, or document scan. Returns structured evidence with every word transcribed (ocr.full_text), layout regions in reading order, semantics, and an uncertainty list; quote the evidence instead of guessing. Vision configuration is managed in TokensAPI model settings.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute local file path or http(s) URL of the image',
        },
        prompt: {
          type: 'string',
          description: 'Optional extra focus for the reading (e.g. "focus on the axis labels")',
        },
      },
      required: ['path'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderEvidence(value) }],
    },
    // The CLI enforces its own deadline; this is the cooperative backstop.
    timeoutMs: CLI_TIMEOUT_MS + 20_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: 'generic',
      title: toolName,
      kind: 'read',
      rawInput: args,
      ...(typeof args?.path === 'string' && !/^https?:\/\//i.test(args.path)
        ? { locations: [{ path: args.path }] }
        : {}),
    }),
    async execute(args, exec) {
      if (typeof args?.path !== 'string' || args.path.trim() === '') {
        throw new Error(`${toolName} needs a non-empty string "path".`)
      }
      const cliArgs = [
        CLI_PATH,
        '-i',
        args.path,
        '--provider',
        'openai',
        '--model',
        selectedVisionModel(ctx),
        '--timeout',
        String(CLI_TIMEOUT_MS),
      ]
      if (args.prompt) {
        cliArgs.push('--prompt', args.prompt)
      }
      const { stdout, stderr, code } = await runManagedVision(ctx, cliArgs, exec.signal)
      if (code !== 0) {
        throw new Error(`modlens failed (exit ${code}): ${(stderr || stdout).trim().slice(0, 500)}`)
      }
      let parsed
      try {
        parsed = JSON.parse(stdout)
      } catch {
        throw new Error(`modlens produced no JSON: ${stdout.trim().slice(0, 300)}`)
      }
      // The canonical value is the vision result itself; routing details
      // (meta.attempts, whose quota a reused engine spent) stay operational.
      return parsed.result
    },
  })
  // A name of our own rather than the host's. dsh's registry is layered and
  // a scoped tool shadows a global one, so a host `read_image` mounted in the
  // agent-preset scope and ours registered globally are not a duplicate at
  // all: the registration succeeds, nothing throws, and the model still
  // resolves the host's (issue #34). Detecting that from here would mean
  // walking every agent (`agents.list()` plus `agent/created`) and asking
  // `tools.get(name, agent)` per scope, then mutating a global catalog per
  // agent. Not entering the collision is cheaper: no host tool is known to
  // use this name, and the model finds ours through its schema, which reaches
  // it on every request regardless of what the tool is called. `toolName`
  // still pins whatever a host prefers.
  const preferred = config.toolName || 'modlens_read_image'
  try {
    ctx.tools.register(readImageTool(preferred))
  } catch (error) {
    // Same-layer duplicate of the chosen name, or a preview-era surface
    // change: degrade loudly instead of taking the whole plugin down.
    console.error(`[modlens] ${preferred} registration skipped: ${error}`)
  }
}

// Image magic bytes for the paste route: refuse anything that is not a real
// image before a byte touches disk. Mirrors the CLI's sniffing table
// (src/imageInput.ts SNIFFERS) signature for signature: full PNG magic, both
// GIF variants, and ftyp only with a known heic/heif brand — a generic BMFF
// (`ftypmp42`, plain video) must not be saved as an image.
const PASTE_SNIFFS = [
  {
    ext: '.png',
    test: (b) =>
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a,
  },
  { ext: '.jpg', test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    ext: '.gif',
    test: (b) => b.length >= 6 && ['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6)),
  },
  {
    ext: '.webp',
    test: (b) => b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  },
  {
    ext: '.heic',
    test: (b) =>
      b.length >= 12 &&
      b.toString('ascii', 4, 8) === 'ftyp' &&
      ['heic', 'heix', 'hevc', 'hevx'].includes(b.toString('ascii', 8, 12)),
  },
  {
    ext: '.heif',
    test: (b) =>
      b.length >= 12 &&
      b.toString('ascii', 4, 8) === 'ftyp' &&
      ['mif1', 'msf1', 'heif'].includes(b.toString('ascii', 8, 12)),
  },
]
const PASTE_MAX_BYTES = 25 * 1024 * 1024

/**
 * Should the browser take a paste over for the model behind this selector
 * label? Decided here, not in the browser, because only the host holds the
 * structured model metadata: a name regex in the client called every vision
 * model it did not recognize text-only and hijacked its native paste.
 *
 * The label carries no provider id, only prose plus a display name, so the
 * host cannot know WHICH matching model is selected: a longest-match pick
 * was still hijackable (a text route named "Current Pro" outscored a selected
 * vision model named "Pro", because the label's own "current" prose completed
 * the longer name). So no picking at all: the answer is true only when EVERY
 * model whose name or id appears in the label is positively confirmed
 * text-only. One image-capable match anywhere vetoes; a model with no
 * declared inputModalities is UNKNOWN, not text-only; and a provider whose
 * catalog cannot be read is unknown too, a veto rather than a shrug, since the
 * unreadable route is exactly where the vision twin could live. Anything
 * unresolvable answers false: the native path is the safe default, and a
 * text-only model merely keeps its old error message.
 */
// The provider ids registerVisionProvider mints: the legacy deepseek wrap and
// the `modlens-<upstream>` form auto-discovery uses. A sibling instance of
// this plugin derives its ids the same way, which is what makes the pair of
// checks below meaningful. A custom `config.providerId` is outside the
// convention on purpose and is covered by the registered-id set instead.
const OWN_PROVIDER_ID = /^(deepseek-modlens$|modlens-)/

async function pasteTakeoverVerdict(host, label, ownProviders) {
  if (typeof label !== 'string' || label.trim() === '') return false
  // Our own wrappers convert pastes at request time with the thumbnail
  // preserved; taking their paste over would defeat the better path.
  if (/\(modlens vision\)/i.test(label)) return false
  const llm = host.llm
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return false
  }
  const lowered = label.toLowerCase()
  let matchedAny = false
  for (const info of llm.listProviders()) {
    const providerId = info?.id
    if (!providerId) continue
    // Our own wrapper: every model in it is a synthetic twin of an upstream
    // one, carrying that upstream id and declaring image input because that
    // is how the wrapper unlocks admission. Scanning it means a plain
    // text-only label matches the twin by id and the twin vetoes the
    // takeover the real model deserved (issue #36). Only ids this plugin
    // registered itself are skipped, so a real vision provider, including
    // one that happens to be named like ours, still votes.
    if (ownProviders?.has(providerId)) continue
    let models = []
    try {
      models = await llm.listModels(providerId)
    } catch {
      return false
    }
    for (const model of models) {
      // A twin from another instance of this plugin, which the set above
      // cannot know about: a second apply() in the same process hits the
      // duplicate branch, does not claim the id, and would otherwise be
      // vetoed by the first instance's wrapper. Both halves are required.
      // The name marker alone proves nothing, since any provider can put that
      // string in a model name and would then slip past a veto it deserves;
      // the id is what makes it ours, because a sibling instance derives its
      // provider id from the same rule this one does.
      if (
        OWN_PROVIDER_ID.test(providerId) &&
        typeof model?.name === 'string' &&
        /\(modlens vision\)/i.test(model.name)
      ) {
        continue
      }
      for (const candidate of [model?.name, model?.id]) {
        if (typeof candidate !== 'string' || candidate.length === 0) continue
        if (!lowered.includes(candidate.toLowerCase())) continue
        // The veto has no length floor: a vision model named "AI" appears in
        // the label just as legitimately as a long name does, and skipping
        // short names let a longer text-only name confirm the takeover alone.
        const modalities = model?.inputModalities
        if (!Array.isArray(modalities) || modalities.includes('image')) {
          return false
        }
        // Positive confirmation does have a floor: one- and two-character
        // text-only names match label prose far too easily to identify the
        // selected model.
        if (candidate.length >= 3) {
          matchedAny = true
        }
      }
    }
  }
  return matchedAny
}

/**
 * Every Host event after which a provider route can advertise something else.
 *
 * `llm/adapters-updated` used to be the whole list, because what a route
 * advertised was a function of the registry alone. Since DSH 0.2.1 it is also
 * a function of the stored credentials: the Host's pi-ai adapter resolves a
 * route's apiKey reference inside `listModels` and answers with an EMPTY
 * catalog while that reference does not resolve (upstream
 * `dsh-llm-pi-ai` listModels, `MISSING_CREDENTIAL` -> `[]`), so on DSH 0.2.1
 * a profile without a key has an empty TokensAPI group — the new normal, not
 * a failure. `credentials.set` emits no `llm/adapters-updated`, so anything
 * that reconciled on topology alone kept the answer it computed before the key
 * existed until an unrelated topology change or a restart (T0033). The Host's
 * own model directory already refreshes its catalog on all three
 * (dsh-client-ui-model-selection), which is why the native dropdown recovers
 * by itself and this plugin's own half did not.
 */
const CATALOG_CHANGE_EVENTS = Object.freeze([
  'llm/adapters-updated',
  'credentials/reference-updated',
  'credentials/record-updated',
])

/**
 * Run `listener` after every event that can change a route's catalog.
 *
 * The listener is called with no arguments: the credential events carry the
 * reference or record that changed, and a reconciliation that is driven by
 * what the registry currently says must not start filtering on which key it
 * was. Every supported Host emits all three, DSH 0.1.5 included; a context
 * with no event bus gets no subscription at all, exactly as before.
 *
 * @param bus - the Host context, or any handle carrying `on`.
 * @param listener - called once per event, with no arguments.
 */
function onCatalogChange(bus, listener) {
  if (typeof bus?.on !== 'function') return
  for (const event of CATALOG_CHANGE_EVENTS) bus.on(event, () => listener())
}

// Verdicts are stable for the lifetime of a model route but the inventory can
// grow (llm-pi-ai mounts after settings load), so cache briefly, not forever.
/**
 * The paste route while paste-to-path is switched off. GET answers
 * `{ takeover: false, enabled: false }` so the browser half stands down for
 * the page's lifetime; every other request is a 404, exactly as if the route
 * did not exist. No image is ever accepted here.
 */
function registerPasteOffRoute(ctx) {
  ctx.webServer.register({
    name: 'modlens-paste',
    kind: 'exact',
    path: '/modlens/paste',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ takeover: false, enabled: false }))
    },
  })
}

const PASTE_VERDICT_TTL_MS = 15_000
const PASTE_VERDICT_CAP = 32

/**
 * The paste route. POST /modlens/paste: image bytes in, `{ path }` out; the
 * file is private (0600) in a fresh unpredictable temp dir, magic-byte
 * checked and size-capped. GET /modlens/paste?model=<selector label>:
 * `{ takeover }`: the browser half asks before ever touching a paste, so a
 * disabled route (pasteToPath: false, or no web profile) means the client
 * stands down instead of swallowing pastes into a 404. Bound to the dsh web
 * server, which listens on loopback by default.
 */
function registerPasteRoute(ctx, host, ownProviders, config = {}) {
  const verdicts = new Map()
  // The cache key is only the selector label, which cannot tell two
  // same-named models on different routes apart. A route mounting mid-TTL
  // (llm-pi-ai lands after settings load) could therefore serve a stale
  // verdict computed before its vision twin existed, so every topology
  // change empties the cache at exactly the boundary that invalidates it.
  // The epoch guards the async gap the clear cannot reach: a verdict whose
  // computation STARTED before the event describes a registry that no longer
  // exists, and without the counter it was written back into the just-
  // emptied cache and served for a full TTL.
  let topologyEpoch = 0
  onCatalogChange(host, () => {
    topologyEpoch += 1
    verdicts.clear()
  })
  ctx.webServer.register({
    name: 'modlens-paste',
    kind: 'exact',
    path: '/modlens/paste',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        try {
          const label = new URL(req.url, 'http://localhost').searchParams.get('model') ?? ''
          const cached = verdicts.get(label)
          let takeover
          if (cached && Date.now() - cached.at < PASTE_VERDICT_TTL_MS) {
            takeover = cached.takeover
          } else {
            // Recompute while the topology moves under the computation: an
            // answer read from a pre-event registry snapshot must be neither
            // cached nor served. Bounded, and the give-up answer is the
            // conservative one.
            let attempts = 0
            for (;;) {
              const startedEpoch = topologyEpoch
              takeover = await pasteTakeoverVerdict(host, label, ownProviders)
              if (topologyEpoch === startedEpoch) {
                verdicts.delete(label)
                verdicts.set(label, { takeover, at: Date.now() })
                if (verdicts.size > PASTE_VERDICT_CAP) {
                  verdicts.delete(verdicts.keys().next().value)
                }
                break
              }
              attempts += 1
              if (attempts >= 3) {
                takeover = false
                break
              }
            }
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ takeover }))
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: String(error?.message ?? error) }))
        }
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      try {
        const chunks = []
        let total = 0
        for await (const chunk of req) {
          total += chunk.length
          if (total > PASTE_MAX_BYTES) {
            res.writeHead(413, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: `image over the ${PASTE_MAX_BYTES}-byte limit` }))
            req.destroy()
            return
          }
          chunks.push(chunk)
        }
        const buffer = Buffer.concat(chunks)
        const sniff = PASTE_SNIFFS.find((s) => s.test(buffer))
        if (!sniff) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'not a recognized image (png/jpeg/gif/webp/heic)' }))
          return
        }
        const { mkdtemp, writeFile } = await import('node:fs/promises')
        const { join } = await import('node:path')
        const root = await openPasteRoot(config.pasteDir)
        const dir = await mkdtemp(join(root, 'p-'))
        const file = join(dir, `paste${sniff.ext}`)
        await writeFile(file, buffer, { mode: 0o600 })
        // This one cannot be deleted when the request ends: its path is what
        // goes into the composer, so the file has to outlive the response and
        // survive until the model reads it. Nothing was ever collecting them
        // afterwards though, so they accumulated for as long as dsh was
        // installed (issue #51). Sweeping the expired ones here keeps it to
        // the moment a paste already costs a disk write, with no timer to
        // own and nothing running when nobody is pasting.
        // Fire and forget: the response must not wait on housekeeping. The
        // promise is kept so a test can await the side effect instead of
        // racing it, which is otherwise a coin flip decided by the scheduler.
        lastPasteSweep = sweepExpiredPastes(Date.now(), root)
        void lastPasteSweep
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ path: file }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error?.message ? error.message : error) }))
      }
    },
  })
}

/**
 * Phase 3: the paste unlock. dsh's image admission asks the selected
 * provider's adapter for inputModalities, and the DeepSeek adapter hardcodes
 * text-only, so pastes are refused before any plugin hook runs. This wrapper
 * registers a NEW provider whose model metadata declares image input and
 * whose stream() is a one-line delegation back to the real route. Pick the
 * wrapped model in the model selector, paste, and the request-time rewrite
 * turns the image into evidence text before the delegated request goes out;
 * the upstream serializer's own image rejection stays as the fail-closed
 * backstop. Guarded feature-detection: if the llm registration surface moved
 * (developer preview), the plugin quietly stays a read-only-tool plugin.
 *
 * Two modes (issue #29, design contributed by @zlycode01):
 * - `config.upstream` set: wrap exactly that one route, legacy behavior.
 * - unset: auto-discovery — every registered provider route carrying
 *   wrappable text-only family models gets its own `modlens-<provider>`
 *   wrapper, so a machine with several subscription packages (opencode-go,
 *   zai, ...) wraps them all instead of hand-picking one. A `discover` array
 *   of provider ids narrows the set. Routes that register late (llm-pi-ai
 *   mounts its routes after settings load) are picked up by re-sweeping on
 *   the registry's own `llm/adapters-updated` notification, no polling. The
 *   deepseek-official wrap keeps its historical `deepseek-modlens` id, so a
 *   selector remembering that provider survives the upgrade.
 */
/**
 * Whether this wrapper id proves, by itself, which upstream produced the
 * turns recorded under it.
 *
 * Auto-discovery mints `modlens-<upstream>` (and `deepseek-modlens` for
 * `deepseek-official`), so the id carries its own provenance and cannot drift.
 * A hand-configured `upstream` under some other id can be repointed between
 * runs, and then history recorded under that id was produced by a provider
 * that is no longer the one behind it. Relabelling there would hand one
 * adapter another adapter's private replay state, which at best fails the
 * request. Unprovable means no relabelling, so those setups keep exactly the
 * behaviour they have today rather than gaining a worse one.
 */
function wrapperIdEncodes(wrapperId, upstream) {
  return wrapperId === `modlens-${upstream}` || (wrapperId === 'deepseek-modlens' && upstream === 'deepseek-official')
}

/**
 * Re-label our own turns as the upstream provider's before delegating.
 *
 * dsh drops an assistant message's adapter-private replayState whenever the
 * provider recorded on that message belongs to a different adapter instance
 * than the one about to run (LlmService.forAdapter, an identity comparison).
 * This wrapper is a different instance by construction, so every turn it
 * produced reached upstream stripped of the state that carries reasoning
 * continuity, and the model answered without engaging thinking mode:
 * reasoning blocks went missing and the chain of thought landed inline in the
 * text (issue #49). Nothing about the message content differed, which is why
 * passing messages through unchanged looked correct.
 *
 * Renaming is the truth rather than a trick, but only where the id proves it
 * (see wrapperIdEncodes): these turns are upstream's own work, produced by
 * upstream's adapter, and the replayState in them is upstream's to read. Only
 * the copy going over the wire is relabelled. The durable session log keeps
 * the wrapper id, so the UI and the model selector still show the chosen route.
 */
function restoreUpstreamSource(messages, wrapperId, upstream) {
  if (!wrapperIdEncodes(wrapperId, upstream)) {
    return messages
  }
  let changed = false
  const out = messages.map((message) => {
    const source = message?.source
    if (message?.role !== 'assistant' || source?.kind !== 'model' || source.provider !== wrapperId) {
      return message
    }
    changed = true
    return { ...message, source: { ...source, provider: upstream } }
  })
  return changed ? out : messages
}

/**
 * Use the text-to-vision bridge only for supported text-only model families.
 * Native image models and models outside the configured bridge families stay
 * on the upstream provider, which keeps the selector and the actual request
 * route aligned.
 */
function modelUsesVisionBridge(info, families = DEFAULT_VISION_FAMILIES) {
  const id = String(info?.id ?? '').toLowerCase()
  if (!families.some((family) => id.startsWith(String(family).toLowerCase()))) return false
  if (managedModelInput(info).includes('image')) return false
  return true
}

/**
 * Describe how the selected main model receives image input.
 *
 * Explicit provider metadata wins. A shared verified table fills the gap for
 * known routes. Everything else remains `unknown` until the user confirms the
 * route, so a future model is never silently forced through the visual bridge.
 */
function managedVisionMode(info, preferredMode = '') {
  return managedModelCapability(info, preferredMode).visionMode
}

/**
 * The Host's own `LlmAdapter`: the base class every adapter it registers extends.
 *
 * dsh keeps adding methods to the adapter contract with a base-class default,
 * and a duck-typed plain object inherits none of them — it has to restate each
 * one or the Host ends up calling a method that is not there. That has now
 * happened three times (`prepareCall`, then `imageRequestPricing`, then
 * 0.2.1's `imageRequestTarget`, whose absence made image routing on
 * `modlens-tokensapi` throw `adapter.imageRequestTarget is not a function` on a
 * real 0.2.1 Host). Extending the Host's base ends the pattern: whatever
 * upstream adds next arrives with the default it shipped it with.
 *
 * Resolved from the Host's module tree at runtime rather than imported, the
 * same stance {@link volatileSchemastery} takes: a static import would pin this
 * plugin to one harness version, and the copy that must answer is the Host's
 * own. `require` of the Host's ESM build settles synchronously on the Node
 * versions every supported Desktop ships, so registration order is unchanged.
 *
 * @param load - resolves the Host's llm module; injectable for tests.
 * @returns the base class, or null when the Host exposes none.
 */
function hostLlmAdapterBase(load = () => createRequire(import.meta.url)('@deepseek-ai/dsh-llm')) {
  try {
    const base = load()?.LlmAdapter
    return typeof base === 'function' && typeof base.prototype?.prepareCall === 'function' ? base : null
  } catch {
    return null
  }
}

/**
 * The defaults the wrapper inherits when the Host's base cannot be resolved.
 *
 * It restates the two methods of today's contract the wrapper does not
 * implement itself, so a Host whose llm package is not resolvable from here is
 * never worse off than it was with the duck-typed object. Only today's: that a
 * local copy cannot know what upstream adds next is precisely why the Host's
 * own base is preferred.
 */
class LlmAdapterDefaults {
  /** dsh's default: the normalized image is what the request carries. */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }
  /** dsh's default: resolve once, then bind the one-shot stream to this adapter. */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }
}

function registerVisionProvider(ctx, config, ownProviders, evidenceCache) {
  // Generic routes expose only models that actually need the bridge. The
  // managed TokensAPI wrapper also keeps native models resolvable for saved
  // sessions from older releases. New native selections use tokensapi directly.
  const families = config.families || DEFAULT_VISION_FAMILIES
  const managedTokensApiRoute = config.upstream === TOKENSAPI.providerId
  const managedFallbackRoute = config.upstream === DEEPSEEK_OFFICIAL.upstreamProviderId
  const managedRuntime = managedTokensApiRoute ? managerRuntime(ctx) : null
  // The managed route resolves an undeclared model to the default handling
  // (see DEFAULT_UNKNOWN_VISION_MODE), the same answer the route itself uses.
  const managedMode = (info) =>
    managedModelRouteCapability(info, managedRuntime?.visionModeByModel?.[info?.id]).visionMode
  const shouldExpose = (info) =>
    managedTokensApiRoute
      ? managedMode(info) !== 'unknown'
      : managedFallbackRoute
        ? !managedModelInput(info).includes('image')
        : modelUsesVisionBridge(info, families)
  if (typeof ctx.llm?.registerAdapter !== 'function' || typeof ctx.llm?.stream !== 'function') {
    return
  }
  // Resolved once for every wrapper this call registers, not once per wrapper.
  const AdapterBase = hostLlmAdapterBase() ?? LlmAdapterDefaults

  // dsh snapshots providerInfo and providerRetryPolicy at registration time.
  // Keep the state and registration handle for each wrapper so an upstream
  // replacement can refresh those snapshots instead of leaving a synthetic
  // route on yesterday's name or recovery policy.
  const registrations = new Map()
  const wrapped = new Set(['deepseek-modlens'])
  const policyKey = (policy) => (policy === undefined ? undefined : JSON.stringify(policy))

  const registerWrapper = (upstream, providerId, displayName) => {
    const state = { displayName, retryPolicyKey: undefined }
    const visionModes = new Map()
    const modelInfos = new Map()
    const withVision = (info) => {
      const inputModalities = Array.isArray(info?.inputModalities) ? [...info.inputModalities] : []
      if (!inputModalities.includes('text')) inputModalities.unshift('text')
      if (!inputModalities.includes('image')) inputModalities.push('image')
      return { ...info, provider: providerId, inputModalities }
    }
    try {
      // One class per wrapper, because every method below closes over this
      // wrapper's own upstream, id and resolved-model state. What it does NOT
      // declare, it inherits: `imageRequestTarget`, `prepareCall`, and
      // whatever dsh adds to the contract next (see hostLlmAdapterBase).
      class VisionWrapper extends AdapterBase {
        constructor(cache) {
          super()
          // Shared with every other wrapper and with the auto-read path;
          // cachedEvidence reads it off whichever adapter it is handed.
          this.evidenceCache = cache
        }
        // An override, not a restatement: the synthetic route carries its own
        // display name, and the empty name the base default would produce is
        // rejected by registerAdapter.
        providerInfo(provider) {
          return { id: provider, name: state.displayName }
        }
        providerRetryPolicy() {
          // dsh captures this synchronously when the wrapper route registers.
          // Returning the base default here gives the synthetic route a retry
          // budget unrelated to the real route it ultimately calls (#57).
          // Older preview builds exposed registration before this runtime
          // query, so keep their former default only when the query itself is
          // absent. A current runtime that cannot resolve `upstream` throws,
          // and the registration boundary below fails closed instead; the
          // ordinary not-mounted-yet case never reaches this method, because
          // reconcile waits for the upstream before registering (#66).
          if (typeof ctx.llm.providerRetryPolicy !== 'function') return undefined
          const policy = ctx.llm.providerRetryPolicy(upstream)
          state.retryPolicyKey = policyKey(policy)
          return policy
        }
        async listModels(_provider, signal) {
          const models = await ctx.llm.listModels(upstream, signal)
          return models.filter(shouldExpose).map((model) => {
            modelInfos.set(model.id, model)
            visionModes.set(model.id, managedTokensApiRoute ? managedMode(model) : 'bridge')
            return {
              ...withVision(model),
              name: managedTokensApiRoute ? (model.name ?? model.id) : `${model.name ?? model.id} (modlens vision)`,
            }
          })
        }
        async resolveModel(_provider, model, signal) {
          const info = await ctx.llm.resolveModelInfo(upstream, model, signal)
          if (!shouldExpose(info)) {
            if (managedTokensApiRoute && managedMode(info) === 'unknown') {
              throw new Error(
                `model "${model}" does not declare image capability. Confirm whether it uses native images or the TokensAPI vision bridge in TokensAPI model settings.`,
              )
            }
            // Refusing is right: wrapping a model that reads images itself
            // would claim a bridge it does not need, hand it text evidence
            // instead of the picture, and lose whatever its own vision does
            // better. What was wrong is that the refusal explained nothing.
            // A session that already picked this entry fails every turn, and
            // the catalogue is advisory so nothing clears the stale choice,
            // leaving the user to read internal vocabulary and guess.
            //
            // Only the image case gets the specific wording. The same check
            // also fails when a model leaves the configured families, which
            // is a different situation and keeps the general message.
            const declaresImage = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
            throw new Error(
              declaresImage
                ? `model "${model}" declares native image input, so its "(modlens vision)" entry no longer applies. Select the same model from the provider group without "(modlens vision)".`
                : `model "${model}" is outside the modlens vision wrap scope`,
            )
          }
          modelInfos.set(model, info)
          visionModes.set(model, managedTokensApiRoute ? managedMode(info) : 'bridge')
          return { ...withVision(info), id: model }
        }
        imageRequestPricing(_provider, model) {
          // DSH defaults to undefined: token-meter then uses its neutral estimate.
          // Bridged images become variable OCR text, not upstream visual tokens.
          // Native routes retain upstream pricing without network I/O.
          const info = modelInfos.get(model) ?? managerRuntime(ctx).models.find((entry) => entry.id === model)
          if (managedTokensApiRoute && managedMode(info ?? { id: model }) === 'native') {
            return ctx.llm.imageRequestPricing?.(upstream, model)
          }
          return undefined
        }
        stream(options) {
          // Convert at request time, not at log time: the durable session
          // log keeps the real image blocks (so the UI shows the paste
          // natively), and only the wire messages carry evidence text.
          // Cached per attachment, since the same history rides every step.
          const self = this
          return (async function* () {
            let visionMode = visionModes.get(options.model)
            if (managedTokensApiRoute) {
              // The user may change an unknown model from native handling to
              // the visual bridge (or back) while this adapter remains
              // registered. Re-evaluate the cached model facts against the
              // current per-model override for every request; otherwise the
              // first resolved mode remains stuck in visionModes until a full
              // provider reload. This is an in-memory lookup and does not add
              // an upstream network request.
              let info = modelInfos.get(options.model)
              if (!info) {
                info = await ctx.llm.resolveModelInfo(upstream, options.model, options.signal)
                modelInfos.set(options.model, info)
              }
              visionMode = managedMode(info)
              if (visionMode === 'unknown') {
                throw new Error(
                  `model "${options.model}" does not declare image capability; confirm its image route in TokensAPI model settings`,
                )
              }
              visionModes.set(options.model, visionMode)
            }
            const routedMessages =
              visionMode === 'native'
                ? options.messages
                : await convertImagesToEvidence(ctx, options.messages, options.signal, self)
            const messages = restoreUpstreamSource(routedMessages, providerId, upstream)
            const forwarded = { ...options, provider: upstream, messages }
            bridgeForwardedRequests.add(forwarded)
            yield* ctx.llm.stream(forwarded)
          })()
        }
      }
      const registration = ctx.llm.registerAdapter([providerId], new VisionWrapper(evidenceCache))
      registrations.set(upstream, { providerId, registration, state })
      // Trusted as ours only on a registration this call actually made. A
      // duplicate below means someone else holds that id, and skipping a
      // provider we do not own would let a real vision model's paste be
      // taken over, which is the bug the verdict exists to prevent.
      ownProviders?.add(providerId)
      return true
    } catch (error) {
      // A duplicate means a concurrent or earlier registration already won:
      // that is success for the claim, not a reason to retry forever.
      const duplicate =
        error?.code === 'DUPLICATE_ADAPTER' ||
        /\balready registered\b|\bduplicate (adapter|provider)\b/i.test(String(error))
      if (duplicate) {
        console.error(`[modlens] vision provider ${providerId} already registered, keeping the existing one`)
        return true
      }
      // A preview-era surface change: degrade to the tool-only plugin,
      // but say so in the harness log instead of vanishing (a swallowed
      // TypeError here once hid a missing base method).
      console.error(`[modlens] vision provider registration skipped (${providerId}): ${error}`)
      return false
    }
  }

  const dropWrapper = (upstream, current) => {
    registrations.delete(upstream)
    wrapped.delete(upstream)
    ownProviders?.delete(current.providerId)
    if (typeof current.registration === 'function') current.registration()
  }

  // Whether our synthetic route is currently in the registry, spelled the
  // way reconcile spells its availability check. Used where an operation
  // failed and what to do next depends on whether it failed before or after
  // the host committed.
  const routed = (providerId) => {
    if (typeof ctx.llm.listProviders !== 'function') return false
    try {
      return ctx.llm.listProviders().some((info) => (typeof info === 'string' ? info : info?.id) === providerId)
    } catch {
      return false
    }
  }

  // commitRoutes mutates the registry and only then emits, so a listener
  // throwing during that emit means the replace already SUCCEEDED, and
  // treating the throw as failure would drop a healthy registration. dsh
  // even ships such a listener (its llm invariant re-reads every policy on
  // each update and fails loud), so the catch below asks the registry which
  // side of the commit the failure landed on before deciding.
  const refreshWrapper = (upstream, displayName) => {
    const current = registrations.get(upstream)
    if (!current || typeof current.registration?.replace !== 'function') return
    let nextPolicyKey
    try {
      nextPolicyKey =
        typeof ctx.llm.providerRetryPolicy === 'function' ? policyKey(ctx.llm.providerRetryPolicy(upstream)) : undefined
    } catch (error) {
      dropWrapper(upstream, current)
      console.error(`[modlens] vision provider refresh removed (${current.providerId}): ${error}`)
      return
    }
    if (current.state.displayName === displayName && current.state.retryPolicyKey === nextPolicyKey) return
    const previousName = current.state.displayName
    current.state.displayName = displayName
    try {
      // Re-read both adapter methods at the same atomic boundary dsh's own
      // adapters use when their registration-captured facts change.
      current.registration.replace([current.providerId])
    } catch (error) {
      current.state.displayName = previousName
      if (routed(current.providerId)) {
        // The route survived, so the throw came from after the commit (a
        // listener), or the host kept the old snapshot. Either converges on
        // the next refresh; disposing would not.
        console.error(
          `[modlens] vision provider refresh failed (${current.providerId}), keeping the existing registration: ${error}`,
        )
        return
      }
      dropWrapper(upstream, current)
      console.error(`[modlens] vision provider refresh failed (${current.providerId}): ${error}`)
    }
  }

  if (config.upstream) {
    const upstream = config.upstream
    // The default id encodes its upstream, the same minting rule the sweep
    // uses, because #49's relabelling trusts only ids that prove their
    // upstream. The old flat default, deepseek-modlens for every pinned
    // upstream, was also the id auto-discovery mints for deepseek-official,
    // so history recorded under a pinned foreign upstream became
    // indistinguishable from DeepSeek history, and switching to
    // auto-discovery could hand that foreign replay state to the DeepSeek
    // adapter. An explicit config.providerId is honoured as before, and a
    // pinned deepseek-official keeps the name existing setups know.
    const providerId =
      config.providerId || (upstream === 'deepseek-official' ? 'deepseek-modlens' : `modlens-${upstream}`)
    // Named after the route it actually wraps. This used to say DeepSeek
    // whatever `upstream` was, so anyone pointing it at another route got a
    // model group labelled for a provider they were not using. The refresh
    // plumbing below could never correct it, because the name it compared
    // against was a constant.
    const upstreamName = () => {
      if (typeof ctx.llm.listProviders !== 'function') return upstream
      try {
        const found = ctx.llm.listProviders().find((entry) => entry.id === upstream)
        return found?.name ?? upstream
      } catch {
        return upstream
      }
    }
    let reconciling = false
    let rerunQueued = false
    let waitingLogged = false
    // The id is held by someone else (a second modlens install, most
    // likely). Their registration answers the routing, so retrying ours on
    // every topology event would only repeat the same log line; the claim is
    // re-examined when the holder's route disappears.
    let claimedElsewhere = false
    const reconcile = () => {
      if (reconciling) {
        // dropWrapper's disposer makes the host emit adapters-updated while
        // this very run is on the stack, and whatever that event announced
        // (a quick remount, say) must not wait for an unrelated next event.
        rerunQueued = true
        return
      }
      reconciling = true
      try {
        const current = registrations.get(upstream)
        const available =
          typeof ctx.llm.listProviders !== 'function' ||
          ctx.llm.listProviders().some((info) => (typeof info === 'string' ? info : info?.id) === upstream)
        if (!current) {
          if (claimedElsewhere) {
            if (routed(providerId)) return
            // The holder released the id: it is ours to try again.
            claimedElsewhere = false
          }
          if (!available) {
            // A pinned upstream that mounts after this plugin is ordinary
            // startup order (llm-pi-ai mounts its providers once settings
            // load), not an error. Registering against the absence cannot
            // succeed: dsh snapshots the retry policy synchronously inside
            // registerAdapter, the upstream lookup throws NO_ADAPTER, and the
            // doomed attempt landed in the log as a skipped registration that
            // read fatal while the next adapters-updated quietly healed it
            // (issue #66). So wait for the event instead, and say so once: a
            // typo'd upstream never arrives, and this line is then the
            // breadcrumb naming exactly what was waited on.
            if (!waitingLogged) {
              waitingLogged = true
              console.error(`[modlens] vision provider waiting for upstream "${upstream}" to register`)
            }
            return
          }
          waitingLogged = false
          if (registerWrapper(upstream, providerId, `${upstreamName()} (modlens vision)`)) {
            // True with nothing recorded is the duplicate branch: another
            // holder already answers for this id.
            claimedElsewhere = !registrations.has(upstream)
          }
          return
        }
        if (!available) {
          dropWrapper(upstream, current)
          return
        }
        refreshWrapper(upstream, `${upstreamName()} (modlens vision)`)
      } finally {
        reconciling = false
        if (rerunQueued) {
          rerunQueued = false
          reconcile()
        }
      }
    }
    reconcile()
    onCatalogChange(ctx, reconcile)
    return
  }

  // Auto-discovery. `wrapped` guards duplicates across sweeps and the
  // self-nesting case (our own wrappers appear in listProviders too). Two
  // re-entrancy rules matter because registerAdapter itself broadcasts
  // llm/adapters-updated, so every successful wrap re-triggers a sweep:
  // an id is claimed in `wrapped` BEFORE any await (a concurrent sweep must
  // skip it while this one is still probing), and sweeps are serialized on
  // one promise chain so two can never interleave their probes at all.
  const discover = Array.isArray(config.discover) ? new Set(config.discover) : null
  const sweepOnce = async () => {
    try {
      await sweepBody()
    } catch (error) {
      // A sweep failure must never become an unhandled rejection inside the
      // host process; the next topology notification simply tries again.
      console.error(`[modlens] vision provider discovery sweep failed: ${error}`)
    }
  }
  const sweepBody = async () => {
    if (typeof ctx.llm.listProviders !== 'function') {
      // Older registry surface: fall back to the single legacy wrap once.
      if (!wrapped.has('__legacy_fallback__')) {
        wrapped.add('__legacy_fallback__')
        registerWrapper('deepseek-official', 'deepseek-modlens', 'DeepSeek (modlens vision)')
      }
      return
    }
    const providers = ctx.llm.listProviders()
    // Same tolerance as the pinned path: an entry may be a bare id string.
    const idOf = (info) => (typeof info === 'string' ? info : info?.id)
    const available = new Set(providers.map(idOf).filter(Boolean))
    for (const [upstream, current] of registrations) {
      if (available.has(upstream)) continue
      dropWrapper(upstream, current)
    }
    for (const info of providers) {
      const id = idOf(info)
      if (!id || String(id).startsWith('modlens-')) continue
      if (discover && !discover.has(id)) continue
      const base = (typeof info === 'string' ? undefined : info.name) ?? id
      if (registrations.has(id)) {
        refreshWrapper(id, `${base} (modlens vision)`)
        continue
      }
      if (wrapped.has(id)) continue
      // Claim before the await: the probe may suspend, and the sweep a
      // registration triggers must not probe the same id concurrently.
      wrapped.add(id)
      let models = []
      try {
        models = await ctx.llm.listModels(id)
      } catch {
        // Unreachable route today; release the claim so a later topology
        // change retries it.
        wrapped.delete(id)
        continue
      }
      if (!models.some(shouldExpose)) {
        // No eligible models yet: release, the route may gain some later.
        wrapped.delete(id)
        continue
      }
      const providerId = id === 'deepseek-official' ? 'deepseek-modlens' : `modlens-${id}`
      if (!registerWrapper(id, providerId, `${base} (modlens vision)`)) {
        wrapped.delete(id)
      }
    }
  }
  // Serialize: a sweep triggered mid-sweep runs after, never interleaved.
  // The first sweep is invoked directly so its synchronous prefix (the
  // legacy fallback, the pre-await claims) completes during apply().
  let sweeping = sweepOnce()
  const sweep = () => {
    sweeping = sweeping.then(sweepOnce, sweepOnce)
    return sweeping
  }
  // A route that advertises nothing yet is skipped and released, so the sweep
  // has to run again once a stored key makes that same route answer with
  // models; without the credential events it waited for a topology change that
  // may never come (T0033).
  onCatalogChange(ctx, () => {
    void sweep()
  })
}

// The same pasted attachment rides every later step of its session, and the
// provider caches by prefix, so what this cache protects is not just the
// engine bill but the BYTES of the rewritten history: a message whose text
// changes between steps busts the provider's context cache for everything
// after it (issue #68). So it stores promises (concurrent readers join the
// first run) and keeps successes for good. Failures are evicted on settle
// (T0087): readImageBlock has already retried them, and a failed read never
// reaches the wire (evidenceBlockOrThrow stops the turn), so the user's next
// send really reads again. It caps itself LRU-style so a long-lived Web
// profile cannot hoard evidence text forever.
const EVIDENCE_CACHE_LIMIT = 256

/**
 * A cache key that survives replay: the same attachment serialized with a
 * different key order used to miss its own entry, re-run the engine, and
 * rewrite the history with a fresh reading (issue #68).
 */
function evidenceKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(evidenceKey).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${evidenceKey(value[key])}`).join(',')}}`
}

function cachedEvidence(ctx, adapter, block, walk) {
  const key = evidenceKey(block.attachment ?? block)
  // Everything the current walk touches is pinned for the walk's duration:
  // eviction picks victims outside the union of every open walk, or nothing.
  walk?.pin(key)
  const hit = adapter.evidenceCache.get(key)
  if (hit !== undefined) {
    // Refresh recency: Map iteration order is insertion order.
    adapter.evidenceCache.delete(key)
    adapter.evidenceCache.set(key, hit)
    return hit
  }
  // Deliberately no caller signal: a shared entry must not die with its first
  // caller (their abort used to cancel every concurrent joiner). A cancelled
  // caller simply stops awaiting; the read finishes and the cache keeps it.
  const pending = readImageBlock(ctx, block, undefined).then(
    (evidence) => {
      // Only evict our own entry: this promise may have been LRU-evicted
      // and the key re-populated by a newer read meanwhile.
      if (!evidence.ok && adapter.evidenceCache.get(key) === pending) {
        adapter.evidenceCache.delete(key)
      }
      return evidence
    },
    () => {
      // readImageBlock never rejects by contract; this is the belt for a
      // future refactor breaking that, so a rejected promise cannot lodge in
      // the cache forever. Same stable text as the engine stage: the detail
      // belongs in the harness log, never in the wire history.
      const evidence = {
        ok: false,
        block: Object.freeze({
          type: 'text',
          text: FAILURE_TEXTS.engine,
        }),
      }
      if (adapter.evidenceCache.get(key) === pending) {
        adapter.evidenceCache.delete(key)
      }
      return evidence
    },
  )
  adapter.evidenceCache.set(key, pending)
  trimEvidenceCache(adapter.evidenceCache)
  return pending
}

const VISION_READ_FAILURE_MESSAGES = Object.freeze({
  en: 'Image recognition failed. Please retry or switch the vision model in TokensAPI model settings.',
  zh: '图片识别失败，请重试或在 TokensAPI 模型设置中切换视觉模型。',
})

// The locale plugin persists explicit UI choices in locale.preference. Read
// it at failure time, outside the shared evidence cache, so changing language
// does not require another image read or affect other callers' cache entries.
function hostLanguage(ctx) {
  try {
    const settings = managerRuntime(ctx).settings ?? ctx.settings
    const preference = settings?.get?.('locale')?.preference
    return typeof preference === 'string' && /^zh(?:-|$)/i.test(preference) ? 'zh' : 'en'
  } catch {
    // Older/embedded hosts may not register the locale namespace. English is
    // the host's fallback; an unavailable setting must not hide the failure.
    return 'en'
  }
}

/**
 * Failed visual evidence is never safe input for a text-only model. Sending a
 * placeholder downstream lets the model improvise recovery commands and scan
 * the workspace for the pasted file. Stop before the upstream request.
 */
function evidenceBlockOrThrow(evidence, ctx) {
  if (!evidence.ok) {
    const error = new Error(VISION_READ_FAILURE_MESSAGES[hostLanguage(ctx)])
    error.code = 'MODLENS_VISION_READ_FAILED'
    throw error
  }
  return evidence.block
}

/**
 * Overflow evicts the least-recently-used entry OUTSIDE the current walk's
 * working set, and nothing when the whole cache IS the working set.
 *
 * Both naive policies fail a real session shape. Oldest-first thrashes a
 * front-to-back history walk once it passes the cap (the 257th attachment
 * evicts the 1st, whose miss next step evicts the 2nd, and so on: the #68
 * retry storm wearing a cap). Newest-first survives that but starves a NEW
 * session on a long-lived profile: the cache sits full of a previous
 * session's entries, every new attachment evicts the previous new one, and
 * the storm returns with the old entries pinned in place forever.
 *
 * Pinning the walk resolves both. A new session's working set evicts stale
 * entries one by one, in LRU order, and resides in full; a single history
 * larger than the cap keeps everything it is walking (the cap goes soft for
 * the walk's duration, bounded by that history's own length) and is stable
 * again on the next step. The remaining honesty: an entry genuinely evicted
 * and later re-read by a healthy engine may be worded differently, so bytes
 * can move with the outcome unchanged; the cap exists so a long-lived Web
 * profile cannot hoard evidence forever.
 */
// Active pins per cache, as exact refcounts: victim selection must see EVERY
// walk's pins, or two interleaved sessions on the shared Map evict each
// other's in-flight entries and the full-thrash storm returns with company.
// Refcounts rather than a set of sets, so the union is exact (two walks
// pinning the same keys is one union, not a doubled sum) and every check is
// O(1). WeakMap so a cache that dies takes its registry with it.
const ACTIVE_PINS = new WeakMap()

function activePinsFor(cache) {
  let counts = ACTIVE_PINS.get(cache)
  if (!counts) {
    counts = new Map()
    ACTIVE_PINS.set(cache, counts)
  }
  return counts
}

/**
 * Open one walk over a cache: everything the walk pins stays unevictable
 * until end() runs, whichever walk a trim happens under. Ending the walk
 * releases its share of the pins; entries above the cap then linger until
 * the next miss trims them, which is the stability-over-punctuality trade
 * the cap makes on purpose.
 */
export function beginEvidenceWalk(cache) {
  const counts = activePinsFor(cache)
  const mine = new Set()
  return {
    pin: (key) => {
      if (mine.has(key)) return
      mine.add(key)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    },
    end: () => {
      for (const key of mine) {
        const left = (counts.get(key) ?? 1) - 1
        if (left <= 0) {
          counts.delete(key)
        } else {
          counts.set(key, left)
        }
      }
      mine.clear()
    },
  }
}

export function trimEvidenceCache(cache) {
  const counts = ACTIVE_PINS.get(cache)
  while (cache.size > EVIDENCE_CACHE_LIMIT) {
    // Exact union early-out: when every key in the cache is pinned by some
    // open walk, a scan would find nothing; counts.size is the union's true
    // cardinality, so overlapping walks cannot inflate it.
    if (counts !== undefined && counts.size >= cache.size) {
      return
    }
    let victim
    for (const key of cache.keys()) {
      if (counts === undefined || !counts.has(key)) {
        victim = key
        break
      }
    }
    if (victim === undefined) {
      return
    }
    cache.delete(victim)
  }
}

/**
 * Wait on a shared promise without inheriting its lifetime: the caller's
 * abort rejects THIS wait immediately, while the underlying read keeps
 * running and lands in the cache for the retry.
 */
function abortableWait(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Image blocks hide at two depths: top-level message content (pastes), and
 * inside tool-result content (dsh's own read_image tool nests one there).
 * The upstream adapter's rejection check recurses (issue #24), so the
 * conversion must recurse the same way or a nested image wedges the session
 * permanently — the durable log keeps the real block, and every later turn
 * re-fails on it.
 */
function contentHasImage(blocks) {
  return (
    Array.isArray(blocks) &&
    blocks.some((b) => b?.type === 'image' || (b?.type === 'tool-result' && contentHasImage(b.content)))
  )
}

async function convertBlocks(blocks, convertOne) {
  const out = []
  for (const block of blocks) {
    if (block?.type === 'image') {
      out.push(await convertOne(block))
    } else if (block?.type === 'tool-result' && contentHasImage(block.content)) {
      out.push({ ...block, content: await convertBlocks(block.content, convertOne) })
    } else {
      out.push(block)
    }
  }
  return out
}

async function convertImagesToEvidence(ctx, messages, signal, adapter) {
  const out = []
  // One walk per conversion: its pins are visible to every trim on the
  // shared cache until end(), so concurrent sessions cannot evict each
  // other's in-flight work.
  const walk = beginEvidenceWalk(adapter.evidenceCache)
  try {
    for (const message of messages) {
      if (!contentHasImage(message.content)) {
        out.push(message)
        continue
      }
      const content = await convertBlocks(message.content, (block) =>
        abortableWait(cachedEvidence(ctx, adapter, block, walk), signal).then((evidence) =>
          evidenceBlockOrThrow(evidence, ctx),
        ),
      )
      out.push({ ...message, content })
    }
  } finally {
    walk.end()
  }
  return out
}

/**
 * Phase 2: paste auto-route. When entered messages carry image blocks (the
 * Web UI's paste/drop intake) and the model behind dsh is text-only, rewrite
 * each image block into a modlens evidence text block before the step starts.
 * Runs after `next()` so downstream pre-step listeners (compaction, context
 * injectors) see and shape the same final message set. A failed read rejects
 * before the text model starts, so it cannot improvise a filesystem search.
 */
function registerAutoRead(ctx, evidenceCache) {
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') {
      return decision
    }
    if (!decision.messages.some((message) => contentHasImage(message.content))) {
      return decision
    }
    const messages = []
    // One walk per pre-step, spanning every message in it; pins are visible
    // to every trim on the shared cache until the walk ends.
    const walk = beginEvidenceWalk(evidenceCache)
    try {
      for (const message of decision.messages) {
        if (!contentHasImage(message.content)) {
          messages.push(message)
          continue
        }
        const content = await convertBlocks(message.content, (block) =>
          // The same cache the wrapper routes use: auto-read used to re-read
          // every image on every step, healthy engine or not (issue #68).
          abortableWait(cachedEvidence(ctx, { evidenceCache }, block, walk), payload.signal).then((evidence) =>
            evidenceBlockOrThrow(evidence, ctx),
          ),
        )
        messages.push({ ...message, content })
      }
    } finally {
      walk.end()
    }
    return { kind: 'enter', messages }
  })
}

/**
 * The wire history must not change bytes unless the outcome changed, so a
 * failure's placeholder is a constant per failure stage, never the attempt's
 * own error text: the same broken engine words its failures differently on
 * every try, and each wording rewrote the history and busted the provider's
 * prefix cache for the rest of the session (issue #68). The attempt's detail
 * goes to the harness log, which never rides a request.
 */
const FAILURE_TEXTS = {
  store: '[A pasted image could not be read: the attachment store did not return it.]',
  media: '[A pasted image could not be read: its media type is not supported.]',
  engine: '[A pasted image could not be read: the vision engine failed.]',
}

// A failed read is tried again, up to twice, about 1 s then 3 s later
// (T0087). The whole read keeps the 180 s budget a single attempt had: each
// attempt gets what is left, and no retry starts with under 10 s to go.
// MODLENS_DSH_RETRY_DELAYS_MS (comma-separated ms) is a test hook alongside
// MODLENS_DSH_CLI, so suites need not sleep for real.
const VISION_RETRY_DELAYS_MS = [1_000, 3_000]
const VISION_MIN_ATTEMPT_MS = 10_000

function visionRetryDelays(env = process.env) {
  const parsed = (env.MODLENS_DSH_RETRY_DELAYS_MS ?? '').split(',').map((part) => Number(part.trim()))
  return env.MODLENS_DSH_RETRY_DELAYS_MS && parsed.every((n) => Number.isFinite(n) && n >= 0)
    ? parsed
    : VISION_RETRY_DELAYS_MS
}

/**
 * Read one image block into an evidence text block, retrying a failed read.
 * Never throws: failures degrade to an explanatory block with `ok: false`,
 * so callers can decide what a failure means.
 */
async function readImageBlock(ctx, block, signal) {
  const delays = visionRetryDelays()
  const deadline = Date.now() + CLI_TIMEOUT_MS
  for (let attempt = 1; ; attempt += 1) {
    const evidence = await readImageBlockOnce(ctx, block, signal, attempt, deadline - Date.now())
    const delay = delays[attempt - 1]
    if (evidence.ok || signal?.aborted || delay === undefined) return evidence
    if (deadline - Date.now() - delay < VISION_MIN_ATTEMPT_MS) return evidence
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

async function readImageBlockOnce(ctx, block, signal, attempt, budgetMs) {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  let dir
  // Which stage failed decides the (constant) placeholder text below. Even
  // the media stage carries no variable part: the type string arrives from
  // paste metadata and replayed content, so it is attacker-shaped, and an
  // unbounded newline-carrying value on the wire is a fake turn boundary.
  // The concrete type goes to the harness log with the rest of the detail.
  let stage = 'store'
  try {
    // StoredImageAttachment carries { ref, data: Uint8Array }; the media type
    // rides the reference (verified against dsh attachment/src/types.ts).
    const stored = await ctx.attachments.readImage(block.attachment, signal)
    if (!stored?.data) {
      // Named failure instead of Buffer.from(undefined)'s bare TypeError the
      // next time a developer-preview release moves the field (issue #17).
      throw new Error("attachments.readImage returned no 'data' bytes; the dsh attachment shape may have changed")
    }
    const mediaType = stored.ref?.mediaType ?? block.attachment?.mediaType
    const ext = MEDIA_EXT[mediaType]
    if (!ext) {
      // Refusing beats disguising: a fake .png suffix would make the CLI (and
      // the provider behind it) judge mislabelled bytes.
      stage = 'media'
      throw new Error(`unsupported pasted media type ${mediaType ?? '(none declared)'}`)
    }
    stage = 'engine'
    dir = await mkdtemp(join(tmpdir(), 'modlens-dsh-'))
    const file = join(dir, `paste${ext}`)
    await writeFile(file, Buffer.from(stored.data), { mode: 0o600 })
    const cli = process.env.MODLENS_DSH_CLI || CLI_PATH
    const { stdout, stderr, code } = await runManagedVision(
      ctx,
      [
        cli,
        '-i',
        file,
        '--provider',
        'openai',
        '--model',
        selectedVisionModel(ctx),
        '--timeout',
        String(Math.max(Math.round(budgetMs), VISION_MIN_ATTEMPT_MS)),
      ],
      signal,
    )
    if (code !== 0) {
      throw new Error((stderr || stdout).trim().slice(0, 300))
    }
    const parsed = JSON.parse(stdout)
    lastVisionFailure = null
    return {
      ok: true,
      // Frozen: the same object rides every later step from the cache, and a
      // downstream listener mutating it would silently rewrite history.
      block: Object.freeze({
        type: 'text',
        text: `[Pasted image, read by the modlens vision bridge]\n${renderEvidence(parsed.result)}`,
      }),
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 300) : String(error)
    // Operational diagnostics must never echo a bearer credential. The
    // managed key is not interpolated by this code; the conservative token
    // scrub also covers a provider or subprocess that includes one anyway.
    const message = detail.replace(/(?:sk|tk|key)-[A-Za-z0-9._-]{8,}/gi, '<redacted>')
    lastVisionFailure = { stage, attempts: attempt, message, at: new Date().toISOString() }
    console.error(`[modlens] image read attempt ${attempt} failed (${stage}): ${message}`)
    return {
      ok: false,
      block: Object.freeze({
        type: 'text',
        text: FAILURE_TEXTS[stage],
      }),
    }
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function runManagedVision(ctx, args, signal) {
  // Production DSH activation requires credentials through inject. The
  // compatibility path preserves the explicit MODLENS_DSH_CLI embedding and
  // test hook used by upstream ModLens.
  if (typeof ctx.credentials?.resolve !== 'function') {
    return run(process.execPath, args, signal)
  }
  const [credential, verification] = await Promise.all([
    ctx.credentials.resolve(TOKENSAPI.credentialRef),
    ctx.credentials.resolve(TOKENSAPI.verificationRef),
  ])
  const apiKey = resolvedCredentialValue(credential).trim()
  const fingerprint = resolvedCredentialValue(verification)
  if (apiKey === '' || fingerprint !== managedCredentialFingerprint(apiKey)) {
    const error = new Error('请先通过启动页验证 TokensAPI API Key。')
    error.code = 'TOKENSAPI_MISSING_CREDENTIAL'
    throw error
  }
  return run(process.execPath, args, signal, {
    TOKENS_MODEL_MANAGER: '1',
    TOKENSAPI_API_KEY: apiKey,
    TOKENSAPI_BASE_URL: managerRuntime(ctx).baseURL,
    TOKENSAPI_VISION_MODEL: selectedVisionModel(ctx),
  })
}

function run(command, args, signal, environment = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnHidden(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      // In the packaged desktop app process.execPath is the Electron binary;
      // this makes it behave as plain node for the spawned CLI (issue #25).
      env: { ...process.env, ...environment, ELECTRON_RUN_AS_NODE: '1' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ stdout, stderr, code }))
  })
}

function renderEvidence(value) {
  const lines = [value.summary]
  const text = value.ocr?.full_text?.trim()
  if (text) {
    lines.push('', 'Transcription:', text.length > 4000 ? `${text.slice(0, 4000)}…` : text)
  }
  const uncertainty = value.uncertainty ?? []
  if (uncertainty.length > 0) {
    lines.push('', `Uncertain: ${uncertainty.join('; ')}`)
  }
  return lines.join('\n')
}

// The engines a user can pick in the settings card, in the order the docs
// introduce them. Kept to the names modlens itself uses so the card and
// `modlens doctor` say the same words.
const ENGINES = ['antigravity-cli', 'gemini-api', 'openai', 'anthropic', 'claude-cli']
// The two CLI engines sign in through their own tool, so a key or an endpoint
// would be a field with nothing behind it. Both still take a model.
const KEYLESS_ENGINES = ['antigravity-cli', 'claude-cli']
// Every accepted spelling, mirroring src/providers/index.ts. Settings saved
// under an alias are the same engine's settings, and a provider pinned by an
// alias is pinned to that engine: showing either as something else would put
// the card at odds with what actually reads the images.
const ENGINE_ALIASES = {
  antigravity: 'antigravity-cli',
  agy: 'antigravity-cli',
  gemini: 'gemini-api',
  'openai-compat': 'openai',
  claude: 'anthropic',
  'claude-code': 'claude-cli',
}

/** The canonical engine a stored name means, or '' when it names none. */
function canonicalEngine(name) {
  if (typeof name !== 'string') return ''
  const trimmed = name.trim().toLowerCase()
  if (ENGINES.includes(trimmed)) return trimmed
  return ENGINE_ALIASES[trimmed] ?? ''
}

/** The config keys holding one engine's settings: its own, plus its aliases. */
function settingsKeysFor(engine) {
  const aliases = Object.keys(ENGINE_ALIASES).filter((alias) => ENGINE_ALIASES[alias] === engine)
  return [...aliases, engine]
}
// Auto mode: the local harnesses whose logins a read may borrow. `claude`
// absent counts as granted, since claude-cli predates the grant model.
const REUSE_HARNESSES = ['claude', 'codex', 'opencode', 'pi', 'grok']

// The variables that supply an engine while the file names no entry for it,
// mirroring ENV_BINDINGS in src/config.ts. An engine takes its settings from
// one source whole, so the card has to read the same two places a read does or
// it shows an empty form for an engine that works.
const ENGINE_ENV_BINDINGS = {
  'gemini-api': { apiKey: 'GEMINI_API_KEY' },
  openai: { apiKey: 'OPENAI_API_KEY', baseUrl: 'OPENAI_BASE_URL' },
  anthropic: { apiKey: 'ANTHROPIC_API_KEY', baseUrl: 'ANTHROPIC_BASE_URL' },
}

function engineEnvSettings(engine, env = process.env) {
  const settings = {}
  for (const [field, variable] of Object.entries(ENGINE_ENV_BINDINGS[engine] ?? {})) {
    const value = typeof env[variable] === 'string' ? env[variable].trim() : ''
    if (value !== '') settings[field] = value
  }
  return settings
}

/**
 * Whether the file names this engine. The key existing is what counts, not
 * what it holds: an entry emptied down to `{}` still takes the engine off its
 * variables, the same rule fileKeysFor applies in src/config.ts.
 */
function engineConfiguredInFile(engine, config) {
  return settingsKeysFor(engine).some((key) => config.providers?.[key] !== undefined)
}

/** ~/.modlens/config.json, the one file every harness shares. */
function modlensConfigPath() {
  return join(homedir(), '.modlens', 'config.json')
}

/**
 * The shared config, or a thrown error. Only a missing file reads as empty:
 * a file that exists but cannot be parsed or read is somebody's configuration,
 * and a settings card that treated it as empty would overwrite it on the next
 * save. The card shows the error instead.
 */
function readModlensConfig() {
  let raw
  try {
    raw = readFileSync(modlensConfigPath(), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw new Error(`cannot read ${modlensConfigPath()}: ${error?.message ?? error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${modlensConfigPath()} is not valid JSON: ${error?.message ?? error}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${modlensConfigPath()} does not hold a JSON object`)
  }
  return parsed
}

/**
 * What the card is allowed to know. Every engine's endpoint and model, plus
 * whether a key is stored, and never the key itself: a browser that cannot
 * read a secret cannot leak one, and cannot write it back either.
 */
function engineSummary(config = readModlensConfig()) {
  const engines = {}
  for (const name of ENGINES) {
    // One source, whole. The file when it names the engine, its variables
    // otherwise: reading only the file showed an empty form for a container
    // that exports its key, and the first save then wrote a partial entry
    // that took the working variables away.
    const inFile = engineConfiguredInFile(name, config)
    // Alias first, canonical last: the canonical key wins on conflict, the
    // same order resolveProviderSettings uses.
    const settings = inFile
      ? Object.assign({}, ...settingsKeysFor(name).map((key) => config.providers?.[key] ?? {}))
      : engineEnvSettings(name)
    engines[name] = {
      baseUrl: typeof settings.baseUrl === 'string' ? settings.baseUrl : '',
      model: typeof settings.model === 'string' ? settings.model : '',
      hasKey: typeof settings.apiKey === 'string' && settings.apiKey !== '',
      // '' means neither source holds anything, which is not the same as the
      // file holding an empty entry: that one is already off its variables.
      source: inFile ? 'file' : Object.keys(settings).length > 0 ? 'env' : '',
    }
  }
  const reuse = {}
  for (const harness of REUSE_HARNESSES) {
    const granted = config.reuse?.[harness]
    reuse[harness] = typeof granted === 'boolean' ? granted : harness === 'claude'
  }
  // Three states, kept apart: pinned to an engine, pinned by one of its
  // aliases (reported canonically), or not pinned at all, which is its own
  // answer and means the failover chain decides. Collapsing the third into
  // the first pins an engine the user never chose.
  return {
    provider: canonicalEngine(config.provider),
    engines,
    keyless: KEYLESS_ENGINES,
    reuse,
  }
}

/**
 * Apply one card submission to the shared file. Only the named engine's own
 * three fields are touched, so switching engines in the card cannot copy one
 * engine's endpoint onto another. An absent or empty `apiKey` leaves the
 * stored one alone: the card never receives a key, so it must never be able
 * to clear one by submitting the blank field it was shown.
 */
function applyEngineSettings(patch) {
  const config = readModlensConfig()
  // The pin moves only when the card says it moved. A save that carried the
  // currently displayed engine regardless turned "not pinned" into a pin on
  // whatever happened to be shown, changing which engine reads every later
  // image without the user asking for it.
  if (patch?.provider !== undefined) {
    if (patch.provider === '') {
      delete config.provider
    } else if (ENGINES.includes(patch.provider)) {
      config.provider = patch.provider
    } else {
      throw new Error(`unknown engine: ${patch.provider}`)
    }
  }
  // Engine fields are edited one engine at a time, named by `engine`. Absent
  // means this save touched no engine settings, which is what a reuse-only
  // save looks like.
  const engine = patch?.engine
  if (engine !== undefined) {
    if (!ENGINES.includes(engine)) {
      throw new Error(`unknown engine: ${engine}`)
    }
    config.providers = { ...config.providers }
    // Write where this engine's settings already live, so a key saved under
    // an alias is updated rather than shadowed by a second copy.
    // Write where the read takes effect. settingsKeysFor merges aliases
    // first and the canonical key last, so the canonical value wins; picking
    // the first existing key instead wrote a new value underneath an older
    // canonical one, which saved successfully and changed nothing. Both CLI
    // spellings existing at once is ordinary: `config set gemini.apiKey`
    // then `config set gemini-api.apiKey` leaves exactly that.
    const holders = settingsKeysFor(engine).filter((key) => config.providers[key] !== undefined)
    const target = holders.length > 0 ? holders[holders.length - 1] : engine
    // The first file entry for an engine the variables are supplying takes it
    // off them whole, so their values move into the entry with it. Otherwise
    // saving a model on a working environment-only engine deleted its key and
    // endpoint from the run. Seeded here rather than in the browser because
    // the key must never travel there.
    const seed = holders.length > 0 ? {} : engineEnvSettings(engine)
    const settings = { ...seed, ...config.providers[target] }
    for (const field of ['baseUrl', 'model']) {
      const value = typeof patch[field] === 'string' ? patch[field].trim() : ''
      if (value === '') {
        delete settings[field]
      } else {
        settings[field] = value
      }
    }
    const apiKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : ''
    if (apiKey !== '') {
      settings.apiKey = apiKey
    }
    config.providers[target] = settings
  }
  // Auto mode, when the card sent it: only the harnesses this build knows,
  // only booleans, so an unexpected key cannot land in the shared file.
  if (patch?.reuse !== null && typeof patch?.reuse === 'object') {
    config.reuse = { ...config.reuse }
    for (const harness of REUSE_HARNESSES) {
      const granted = patch.reuse[harness]
      if (typeof granted === 'boolean') {
        config.reuse[harness] = granted
      }
    }
  }
  const file = modlensConfigPath()
  // A symlink here would write through to wherever it points, so it is
  // refused rather than followed: the CLI writes a real file, and anything
  // else is a setup this card should not silently honor.
  try {
    if (lstatSync(file).isSymbolicLink()) {
      throw new Error(`${file} is a symlink; edit the file it points at instead`)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {
    // Windows has no POSIX bits; the mode on the write above is all there is.
  }
}

/**
 * GET /modlens/config: the engine summary above. POST: one submission.
 *
 * The dsh web server listens on loopback, but a page in the same browser can
 * still reach it, so a write requires a same-origin request: a cross-site POST
 * could otherwise repoint someone's engine at an endpoint of its choosing.
 * A read is refused the same way for symmetry, though it carries no secret.
 */
/**
 * The self-check behind the card's auto-mode section: which local harnesses
 * exist to be borrowed at all. `doctor --json` already probes them without
 * network or quota, so the route spawns the CLI this package ships and lifts
 * its reuse section. Cached briefly, since one probe can take a second and
 * re-expanding the card should not re-pay it.
 */
const DISCOVERY_TTL_MS = 60_000
let discoveryCache = null
async function discoverReuse() {
  if (discoveryCache !== null && Date.now() - discoveryCache.at < DISCOVERY_TTL_MS) {
    return discoveryCache.value
  }
  try {
    const { stdout, code } = await run(process.execPath, [CLI_PATH, 'doctor', '--json'], AbortSignal.timeout(30_000))
    if (code !== 0) return null
    const reuse = JSON.parse(stdout)?.reuse
    if (!reuse || !Array.isArray(reuse.probes)) return null
    // doctor names the harness claude-code; the grant key is claude.
    const probes = reuse.probes.map((probe) => ({
      harness: probe.harness === 'claude-code' ? 'claude' : probe.harness,
      cliFound: probe.cliFound === true,
      loggedIn: probe.loggedIn,
      cliPath: typeof probe.cliPath === 'string' ? probe.cliPath : '',
    }))
    discoveryCache = { at: Date.now(), value: probes }
    return probes
  } catch {
    return null
  }
}

/**
 * Open the shared config file in whatever the OS considers its editor. The
 * card's "open config file" link lands here: the path never has to be
 * explained to the user, they just get the file. Created empty first when
 * missing, so the editor has something to open.
 */
function openConfigFile() {
  const file = modlensConfigPath()
  try {
    lstatSync(file)
  } catch {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '{}\n', { mode: 0o600 })
  }
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [file]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', file]]
        : ['xdg-open', [file]]
  // Hiding applies to the `cmd` that runs `start`, not to the editor it hands
  // off to: `start` opens the file through its association in a process of its
  // own. Windows ignores CREATE_NO_WINDOW next to DETACHED_PROCESS, so what
  // this leaves is SW_HIDE on the middleman.
  spawnHidden(command, args, { detached: true, stdio: 'ignore' }).unref()
}

/** localhost, ::1, or anything in 127/8, matching dsh's own /api fence. */
function isLoopbackHost(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return (
    parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  )
}

/**
 * The same fence dsh puts in front of its own /api, for the same two
 * confused-deputy paths. Host is the header DNS rebinding cannot forge, so it
 * must name a loopback authority: a rebound page reaches this socket carrying
 * its own domain there. Origin and Sec-Fetch-Site then rule out a cross-site
 * page on the machine itself. A dsh serving a LAN address configures
 * trustedHosts for /api; this route stays loopback-only, since nothing about
 * editing an API key wants a wider door.
 */
function isTrustedRequest(req) {
  const host = req.headers?.host
  if (typeof host !== 'string' || host === '') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopbackHost(hostUrl.hostname)) return false
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers?.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function anthropicUpstreamRoot(baseURL) {
  const parsed = new URL(baseURL)
  parsed.pathname = parsed.pathname.replace(/\/v1\/?$/i, '') || '/'
  parsed.search = ''
  parsed.hash = ''
  return parsed
}

function isLoopbackPeer(req) {
  const address = String(req.socket?.remoteAddress ?? '').toLowerCase()
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
}

function sendClaudeProxyError(res, status, message) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ error: { type: 'proxy_error', message } }))
}

async function handleClaudeProxyRequest(runtime, req, res, request = globalThis.fetch) {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const suffix = pathname.slice(CLAUDE_PROXY_PATH.length)
  const allowedPath =
    pathname === `${CLAUDE_PROXY_PATH}/v1/messages` || pathname === `${CLAUDE_PROXY_PATH}/v1/messages/count_tokens`
  if (!isLoopbackPeer(req) || !isTrustedRequest(req) || req.method !== 'POST' || !allowedPath) {
    sendClaudeProxyError(res, 403, 'Claude compatibility route refused')
    return
  }

  const controller = new AbortController()
  const cancel = () => controller.abort('local Claude compatibility request closed')
  req.once?.('aborted', cancel)
  res.once?.('close', () => {
    if (!res.writableEnded) cancel()
  })
  try {
    const root = anthropicUpstreamRoot(runtime.baseURL)
    const target = new URL(suffix.replace(/^\//, ''), root.href.endsWith('/') ? root.href : `${root.href}/`)
    const headers = {
      accept: String(req.headers?.accept ?? 'application/json'),
      'content-type': String(req.headers?.['content-type'] ?? 'application/json'),
      'user-agent': CLAUDE_COMPAT_USER_AGENT,
    }
    for (const name of ['x-api-key', 'authorization', 'anthropic-version', 'anthropic-beta']) {
      const value = req.headers?.[name]
      if (typeof value === 'string' && value) headers[name] = value
    }
    const upstream = await request(target, {
      method: 'POST',
      headers,
      body: req,
      duplex: 'half',
      signal: controller.signal,
      redirect: 'error',
    })
    const responseHeaders = {}
    for (const [name, value] of upstream.headers.entries()) {
      const lower = name.toLowerCase()
      if (
        lower === 'content-type' ||
        lower === 'cache-control' ||
        lower === 'request-id' ||
        lower === 'x-request-id' ||
        lower === 'retry-after' ||
        lower.startsWith('anthropic-ratelimit-')
      ) {
        responseHeaders[name] = value
      }
    }
    res.writeHead(upstream.status, responseHeaders)
    if (!upstream.body) {
      res.end()
      return
    }
    await pipeline(Readable.fromWeb(upstream.body), res, { signal: controller.signal })
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(`[tokens-model-manager] Claude compatibility request failed: ${error}`)
      sendClaudeProxyError(res, 502, 'Claude upstream request failed')
    }
  } finally {
    req.removeListener?.('aborted', cancel)
  }
}

function closeClaudeProxy(ctx) {
  const runtime = managerRuntime(ctx)
  const server = runtime.claudeProxyServer
  runtime.claudeProxyServer = null
  runtime.claudeProxyPromise = null
  runtime.claudeProxyBaseURL = ''
  if (!server) return Promise.resolve()
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function ensureClaudeProxy(ctx, request = globalThis.fetch) {
  const runtime = managerRuntime(ctx)
  if (runtime.claudeProxyBaseURL) return Promise.resolve(runtime.claudeProxyBaseURL)
  if (runtime.claudeProxyPromise) return runtime.claudeProxyPromise

  const server = createServer((req, res) => {
    void handleClaudeProxyRequest(runtime, req, res, request)
  })
  server.unref()
  runtime.claudeProxyServer = server
  runtime.claudeProxyPromise = new Promise((resolve, reject) => {
    const failed = (error) => {
      runtime.claudeProxyServer = null
      runtime.claudeProxyPromise = null
      reject(error)
    }
    server.once('error', failed)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', failed)
      const address = server.address()
      if (!address || typeof address === 'string') {
        failed(new Error('Claude compatibility route did not receive a TCP port'))
        return
      }
      runtime.claudeProxyBaseURL = `http://127.0.0.1:${String(address.port)}${CLAUDE_PROXY_PATH}`
      resolve(runtime.claudeProxyBaseURL)
    })
  })
  if (!runtime.claudeProxyDisposerRegistered && typeof ctx.effect === 'function') {
    runtime.claudeProxyDisposerRegistered = true
    ctx.effect(() => () => closeClaudeProxy(ctx), 'tokens-model-manager.claude-compatibility')
  }
  return runtime.claudeProxyPromise
}

/**
 * How long a pasted file stays reachable.
 *
 * This is a proxy for "nobody needs it any more", and a proxy is all that is
 * available: the path leaves through the composer as plain text, so nothing
 * here observes whether the draft holding it was sent, cleared, or abandoned.
 * A week errs the way that asymmetry asks for. Deleting too early breaks a
 * draft somebody is still writing and reads as a bug in the paste; deleting
 * too late costs a few kilobytes in a directory the OS already collects.
 */
const PASTE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * A ceiling on what unread pastes may hold, independent of age. One image may
 * be 25 MB, so a week is long enough for a burst to reach tens of gigabytes
 * before any of it expires. This only engages far past ordinary use, and it
 * removes oldest first, which is a worse rule than liveness but the only one
 * available; running a disk out of space is worse than either.
 */
const PASTE_STORE_MAX_BYTES = 1024 * 1024 * 1024

/** The most recent sweep, so tests can await what production does not. */
let lastPasteSweep = Promise.resolve()

/** Everything this plugin writes for pastes lives under one directory. */
function pasteRoot(base = null) {
  return base ?? join(tmpdir(), 'modlens-dsh-paste')
}

/**
 * Open the store directory, or refuse it.
 *
 * The path is predictable and the system temp directory is shared, so on a
 * multi-user machine somebody else can get there first. A symlink planted at
 * that name would point this plugin's recursive cleanup at whatever it names,
 * which is the oldest trick there is against a program that tidies up in
 * /tmp. So an existing entry has to be a real directory this user owns, and a
 * new one is created private. Anything else is refused, and the paste fails
 * loudly rather than writing into somebody else's directory.
 */
async function openPasteRoot(base = null) {
  const { mkdir, lstat, chmod, realpath } = await import('node:fs/promises')
  const { basename, dirname } = await import('node:path')
  const root = pasteRoot(base)
  // Create first, then check. Checking first leaves a window between the
  // answer and the use, and on a shared temp directory that window is enough
  // for somebody to drop a symlink at the name and have this write into
  // whatever it points at. An exclusive mkdir either creates the directory,
  // in which case it is ours by construction, or reports that something is
  // already there, which is the case worth inspecting.
  // Canonicalise the parent first, then work inside it. A system temp
  // directory is often behind a legitimate link (macOS puts /var behind
  // /private/var), so refusing every resolved ancestor would refuse ordinary
  // machines. What must not be a link is the leaf: an exclusive mkdir
  // succeeds just as happily through one, and the directory it makes then
  // sits wherever that link points.
  const parent = dirname(root)
  await mkdir(parent, { recursive: true }).catch(() => {})
  let realParent
  try {
    realParent = await realpath(parent)
  } catch (error) {
    throw new Error(`${parent} is not usable for the paste store: ${error?.message ?? error}`)
  }
  const target = join(realParent, basename(root))
  try {
    await mkdir(target, { mode: 0o700 })
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw error
    }
  }
  // lstat, so a link reads as a link rather than as whatever it points at.
  const info = await lstat(target)
  if (!info.isDirectory()) {
    throw new Error(`${target} exists and is not a directory`)
  }
  // POSIX ownership and mode bits are one capability boundary. Windows has
  // neither getuid nor owner/group/other mode distinctions, and reports a
  // directory as 0777 even when its ACL is private. Applying this verdict
  // there would reject every paste without proving anything about its ACL.
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined) {
    if (info.uid !== uid) {
      throw new Error(`${target} belongs to another user`)
    }
    // Narrow it even if it was created wider, so a later paste is not readable
    // by everyone on the machine. A failure here is not cosmetic: it means the
    // directory stays readable by others and this cannot fix it, so the paste
    // is refused rather than written where it can be read.
    if ((info.mode & 0o777) !== 0o700) {
      await chmod(target, 0o700)
      const after = await lstat(target)
      if ((after.mode & 0o777) !== 0o700) {
        throw new Error(`${target} could not be made private`)
      }
    }
  }
  return target
}

/**
 * Remove pastes that have expired, then, if what remains is still too large,
 * the oldest until it is not.
 *
 * The sweep only ever looks inside our own directory. An earlier version
 * scanned the whole system temp directory, which made every paste pay for
 * every unrelated entry there and put the blast radius of a bug in somebody
 * else's files. Entries are read with withFileTypes so a symlink reads as a
 * link and never as the directory it points at, because a cleanup that
 * follows a link is how it becomes somebody else's deleted files.
 *
 * The root is a parameter so tests never run this against the real one, where
 * they would delete a developer's own live pastes. That matters more than it
 * sounds: the route calls this on every successful paste, so any test that
 * exercises the route runs it too.
 */
async function sweepExpiredPastes(now = Date.now(), base = null, maxBytes = PASTE_STORE_MAX_BYTES) {
  try {
    const { readdir, stat, rm } = await import('node:fs/promises')
    const root = pasteRoot(base)
    const kept = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = join(root, entry.name)
      try {
        const info = await stat(full)
        if (now - info.mtimeMs >= PASTE_TTL_MS) {
          try {
            await rm(full, { recursive: true, force: true })
            continue
          } catch {
            // Held open, or removed only in part. Either way it still
            // occupies the disk, so it stays on the books rather than being
            // silently written off and leaving the ceiling reading low.
          }
        }
        // A directory that cannot be measured still occupies the disk, so it
        // stays on the books at the largest a single paste may be. Erring
        // high makes the ceiling clean sooner; erring low, or dropping the
        // entry, lets the store grow while the ceiling reads comfortable.
        const bytes = await directorySize(full).catch(() => PASTE_MAX_BYTES)
        kept.push({ full, mtimeMs: info.mtimeMs, bytes })
      } catch {
        // Vanished between listing and measuring. A paste must never fail
        // over housekeeping.
      }
    }
    let total = kept.reduce((sum, item) => sum + item.bytes, 0)
    if (total <= maxBytes) return
    for (const item of kept.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= maxBytes) break
      try {
        await rm(item.full, { recursive: true, force: true })
        total -= item.bytes
      } catch {
        // Still held, or gone only in part. Measure what is actually left
        // instead of trusting the subtraction, and keep going: one
        // undeletable directory must not stop the rest from being freed.
        total -= item.bytes - (await directorySize(item.full).catch(() => item.bytes))
      }
    }
  } catch {
    // No directory yet, or no listing available. The paste itself worked.
  }
}

/**
 * What a paste directory occupies, or a throw when that cannot be known.
 *
 * A file that vanished between listing and measuring really does occupy
 * nothing, so it counts as zero. Any other failure means the number would be
 * an undercount, and an undercount here is worse than no answer: the caller
 * puts an unmeasurable directory on the books at the largest a paste may be,
 * while a quietly low number lets the store pass a ceiling it has already
 * exceeded.
 */
async function directorySize(dir) {
  const { readdir, stat } = await import('node:fs/promises')
  let bytes = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    try {
      bytes += (await stat(join(dir, entry.name))).size
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
  }
  return bytes
}

function managedCredentialFingerprint(apiKey) {
  return `sha256:${createHash('sha256').update(apiKey, 'utf8').digest('hex')}`
}

function resolvedCredentialValue(result) {
  return typeof result?.value === 'string' ? result.value : ''
}

const MAX_MODEL_COUNT = 1000
const MAX_MODEL_ID_LENGTH = 160
const MAX_ENDPOINT_TYPE_COUNT = 16
const MAX_MODEL_TOKEN_LIMIT = 16_000_000
/**
 * Output cap for a TokensAPI model whose catalogue entry carries no limit.
 * llm-pi-ai fills an unsized model from the route's `defaultMaxTokens`, and
 * DSH 0.2.2 raised that default from 32K to 128K, which TokensAPI's models
 * refuse. Declaring it on the route keeps 0.2.1 (whose default already was
 * 32K) unchanged and pins 0.2.3 to the same answer.
 */
export const TOKENSAPI_DEFAULT_MAX_TOKENS = 32_768
/**
 * Context window for a TokensAPI model that neither its catalogue entry nor
 * KNOWN_MODEL_CAPACITIES sizes.
 *
 * TokensAPI publishes `context_length` for very few models, and the route's
 * `defaultContextWindow` is what llm-pi-ai gives every other one; the Host
 * sizes the context meter and the compaction threshold from it. It used to be
 * the main model's window, so a 1M main model made every unsized model look
 * (and be budgeted as) 1M. 262,144 is what every unsized model had before 1M
 * accounts existed (DSH 0.2.1's own default). It is written explicitly because
 * leaving it out would fall back to the Host's default, which DSH 0.2.3 raised
 * to 1,000,000. A model that publishes its own window (catalogue or known
 * capacity) is never affected.
 */
export const TOKENSAPI_DEFAULT_CONTEXT_WINDOW = 262_144

const KNOWN_MODEL_CAPACITIES = Object.freeze({
  'deepseek-v4-flash': Object.freeze({ contextWindow: 262144, maxTokens: 32768 }),
  // The vision preview of the same model: same family, same price tier on
  // TokensAPI's public pricing, and the catalogue publishes no limits for it.
  'deepseek-v4-flash-vision-exp': Object.freeze({ contextWindow: 262144, maxTokens: 32768 }),
  // The default since 0.2.32, successor of deepseek-v4-flash (retired on
  // TokensAPI 2026-11-27); recorded with the family's limits until the
  // catalogue publishes its own context_length, which then wins.
  'deepseek-v4.1-flash': Object.freeze({ contextWindow: 262144, maxTokens: 32768 }),
})

function normalizeModelId(value, fallback) {
  if (typeof value !== 'string') return fallback
  const model = value.trim()
  if (model.length === 0 || model.length > MAX_MODEL_ID_LENGTH) return fallback
  if ([...model].some((character) => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f)) {
    return fallback
  }
  return model
}

function normalizeActiveChannel(value) {
  return value === 'official' ? 'official' : 'tokensapi'
}

function normalizeEndpointTypes(value) {
  if (!Array.isArray(value) || value.length > MAX_ENDPOINT_TYPE_COUNT) return []
  const endpointTypes = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const endpointType = entry.trim().toLowerCase()
    if (!MANAGED_ENDPOINT_TYPES.has(endpointType) || endpointTypes.includes(endpointType)) continue
    endpointTypes.push(endpointType)
  }
  return endpointTypes
}

function normalizeManagedModelApi(value, fallback = '') {
  if (typeof value !== 'string') return fallback
  const api = value.trim().toLowerCase()
  return MANAGED_MODEL_APIS.has(api) ? api : fallback
}

function normalizeModelTokenLimit(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_MODEL_TOKEN_LIMIT ? value : undefined
}

function managedModelContextWindow(model) {
  for (const value of [model?.contextWindow, model?.context_window, model?.context_length]) {
    const contextWindow = normalizeModelTokenLimit(value)
    if (contextWindow !== undefined) return contextWindow
  }
  return KNOWN_MODEL_CAPACITIES[normalizeModelId(model?.id, '')]?.contextWindow
}

function managedModelMaxTokens(model) {
  for (const value of [model?.maxTokens, model?.max_tokens, model?.max_output_tokens]) {
    const maxTokens = normalizeModelTokenLimit(value)
    if (maxTokens !== undefined) return maxTokens
  }
  return KNOWN_MODEL_CAPACITIES[normalizeModelId(model?.id, '')]?.maxTokens
}

function normalizeProtocolByModel(value) {
  const protocols = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return protocols
  for (const [rawModel, rawApi] of Object.entries(value).slice(0, MAX_MODEL_COUNT)) {
    const model = normalizeModelId(rawModel, '')
    const api = normalizeManagedModelApi(rawApi)
    if (!model || !api || model === '__proto__' || model === 'constructor' || model === 'prototype') continue
    protocols[model] = RESPONSES_ONLY_MODEL_ID.test(model)
      ? 'openai-responses'
      : ANTHROPIC_ONLY_MODEL_ID.test(model)
        ? 'anthropic-messages'
        : api
  }
  return protocols
}

function normalizeVisionMode(value, fallback = '') {
  return value === 'native' || value === 'bridge' ? value : fallback
}

function normalizeVisionModeByModel(value) {
  const modes = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return modes
  for (const [rawModel, rawMode] of Object.entries(value).slice(0, MAX_MODEL_COUNT)) {
    const model = normalizeModelId(rawModel, '')
    const mode = normalizeVisionMode(rawMode)
    if (!model || !mode || model === '__proto__' || model === 'constructor' || model === 'prototype') continue
    modes[model] = mode
  }
  return modes
}

function reconcileVisionModeByModel(models, value) {
  const modes = normalizeVisionModeByModel(value)
  const available = new Map(models.map((model) => [model.id, model]))
  for (const modelId of Object.keys(modes)) {
    const model = available.get(modelId)
    if (model && managedModelCapability(model).source !== 'unknown') delete modes[modelId]
  }
  return modes
}

/**
 * Models hidden from both the settings picker and the composer, by exact id.
 *
 * Deliberately an explicit list and not a capability guess: inferring
 * "unusable" from missing metadata is what hid models that worked and left the
 * two lists disagreeing. Empty by default — a new model shows up normally, and
 * an id belongs here only once it is confirmed unusable.
 */
const HIDDEN_MANAGED_MODEL_IDS = new Set([])

/**
 * Whether a model is on the explicit hidden list.
 * @param id - managed model id.
 * @returns true when neither list should offer it.
 */
function isHiddenManagedModel(id) {
  return HIDDEN_MANAGED_MODEL_IDS.has(normalizeModelId(id, ''))
}

/**
 * Image handling for a model that declares none (T0141, user decision
 * 2026-12-14).
 *
 * Almost every chat model TokensAPI offers reads images now, and a router
 * model such as `auto` cannot declare one capability for the models it picks.
 * An undeclared model therefore receives the picture itself. The guess is
 * covered: when TokensAPI answers such a request with an "images are not
 * supported" error, {@link withImageRejectionFallback} sends the same request
 * once more through the vision bridge, and later requests for that model go
 * through the bridge straight away. A model that declares text-only input, a
 * verified text-only family, or a mode the user chose keeps its own handling.
 */
const DEFAULT_UNKNOWN_VISION_MODE = 'native'

/**
 * Capability for routing, with the undeclared case resolved to the default.
 * @param model - managed model descriptor.
 * @param preferredMode - the user's recorded choice for this model, if any.
 * @returns a capability whose visionMode is never 'unknown'; `source: 'default'`
 *   marks the inferred case, the only one the image fallback applies to.
 */
function managedModelRouteCapability(model, preferredMode = '') {
  const capability = managedModelCapability(model, preferredMode)
  if (capability.visionMode !== 'unknown') return capability
  return {
    input: DEFAULT_UNKNOWN_VISION_MODE === 'native' ? ['text', 'image'] : ['text'],
    visionMode: DEFAULT_UNKNOWN_VISION_MODE,
    source: 'default',
  }
}

function managedModelCapability(model, preferredMode = '') {
  const declared = Array.isArray(model?.input)
    ? model.input
    : Array.isArray(model?.inputModalities)
      ? model.inputModalities
      : []
  if (declared.includes('image')) {
    return { input: ['text', 'image'], visionMode: 'native', source: 'provider' }
  }
  if (declared.length > 0) {
    return { input: ['text'], visionMode: 'bridge', source: 'provider' }
  }
  const override = normalizeVisionMode(preferredMode)
  if (override) {
    return {
      input: override === 'native' ? ['text', 'image'] : ['text'],
      visionMode: override,
      source: 'override',
    }
  }
  const builtin = builtinModelVisionMode(model?.id)
  if (builtin === 'native') return { input: ['text', 'image'], visionMode: 'native', source: 'builtin' }
  if (builtin === 'bridge') return { input: ['text'], visionMode: 'bridge', source: 'builtin' }
  return { input: ['text'], visionMode: 'unknown', source: 'unknown' }
}

function managedModelInput(model, preferredMode = '') {
  return managedModelCapability(model, preferredMode).input
}

function managedModelApis(model) {
  const hasEndpointMetadata = Array.isArray(model?.endpointTypes)
  const endpointTypes = normalizeEndpointTypes(model?.endpointTypes)
  const modelId = normalizeModelId(model?.id, '')

  // Family rules describe native wire contracts, not individual versions.
  // New GPT/Codex and Claude releases therefore inherit the correct stable
  // protocol without adding their complete model ids to a growing allowlist.
  if (RESPONSES_ONLY_MODEL_ID.test(modelId)) return ['openai-responses']
  if (ANTHROPIC_ONLY_MODEL_ID.test(modelId)) return ['anthropic-messages']

  // Unknown and non-native families default to Chat Completions, but other
  // transports remain selectable. A missing declaration must not permanently
  // strand a newly introduced family on Chat; explicit alternative choices
  // are verified by probeManagedProtocol before they are persisted.
  if (!hasEndpointMetadata) {
    return ['openai-completions', 'openai-responses', 'anthropic-messages']
  }
  const apis = []
  if (endpointTypes.includes('openai')) apis.push('openai-completions')
  if (endpointTypes.includes('openai-response') || endpointTypes.includes('openai-response-compact')) {
    apis.push('openai-responses')
  }
  if (endpointTypes.includes('anthropic')) apis.push('anthropic-messages')
  if (apis.length > 0) return apis
  throw new ManagedCredentialError(
    'unsupported_model',
    `模型 "${normalizeModelId(model?.id, 'unknown')}" 暂不支持 DSH 可用的调用协议`,
  )
}

function managedProtocolProbeRequest(model, api) {
  const message = 'Reply only OK.'
  if (api === 'openai-completions') {
    return {
      path: 'chat/completions',
      headers: {},
      body: {
        model,
        messages: [{ role: 'user', content: message }],
        stream: true,
        stream_options: { include_usage: true },
      },
      terminal: /(?:\[DONE\]|"finish_reason"\s*:\s*"[^"]+")/u,
    }
  }
  if (api === 'openai-responses') {
    return {
      path: 'responses',
      headers: {},
      body: { model, input: message, stream: true },
      terminal: /(?:event:\s*response\.completed|"type"\s*:\s*"response\.completed")/u,
    }
  }
  return {
    path: 'v1/messages',
    headers: {
      'anthropic-version': '2023-06-01',
      'user-agent': CLAUDE_COMPAT_USER_AGENT,
    },
    body: {
      model,
      max_tokens: 8,
      messages: [{ role: 'user', content: message }],
      stream: true,
    },
    terminal: /(?:event:\s*message_stop|"type"\s*:\s*"message_stop")/u,
  }
}

function managedProtocolProbeTarget(baseURL, api, path) {
  const root =
    api === 'anthropic-messages' ? anthropicUpstreamRoot(baseURL) : new URL(`${baseURL.replace(/\/+$/u, '')}/`)
  return new URL(path, root.href.endsWith('/') ? root.href : `${root.href}/`)
}

/**
 * Verify an explicitly selected non-default transport before saving it.
 *
 * Schema/route failures are stable incompatibilities. Rate limits, 5xx and
 * network failures are transient and must never rewrite the user's existing
 * model/protocol selection.
 */
async function probeManagedProtocol(ctx, model, api, request = globalThis.fetch, signal, baseURL) {
  const runtime = managerRuntime(ctx)
  signal ??= request?.signal
  const credential = await ctx.credentials.resolve(TOKENSAPI.credentialRef)
  const apiKey = resolvedCredentialValue(credential).trim()
  if (!apiKey) throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  const probe = managedProtocolProbeRequest(model, api)
  const target = managedProtocolProbeTarget(baseURL ?? runtime.baseURL, api, probe.path)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort('protocol probe timeout'), PROTOCOL_PROBE_TIMEOUT_MS)
  const cancel = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    const headers = {
      accept: 'text/event-stream',
      'content-type': 'application/json',
      ...(api === 'anthropic-messages'
        ? { 'x-api-key': apiKey, ...probe.headers }
        : { authorization: `Bearer ${apiKey}`, ...probe.headers }),
    }
    const response = await abortableWait(
      Promise.resolve().then(() =>
        request(target, {
          method: 'POST',
          headers,
          body: JSON.stringify(probe.body),
          signal: controller.signal,
          redirect: 'error',
        }),
      ),
      controller.signal,
    )
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new ManagedCredentialError('invalid_key', 'TokensAPI 拒绝了当前 API Key')
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new ManagedCredentialError(
          'protocol_temporary',
          `协议验证暂时失败（HTTP ${response.status}），请稍后重试`,
        )
      }
      throw new ManagedCredentialError(
        'unsupported_protocol',
        `模型 "${model}" 暂不兼容 ${MANAGED_MODEL_API_LABELS[api]}（HTTP ${response.status}）`,
      )
    }
    const payload = await abortableWait(
      Promise.resolve().then(() => response.text()),
      controller.signal,
    )
    if (!probe.terminal.test(payload)) {
      throw new ManagedCredentialError(
        'unsupported_protocol',
        `模型 "${model}" 的 ${MANAGED_MODEL_API_LABELS[api]} 响应缺少正常结束事件`,
      )
    }
    return true
  } catch (error) {
    if (error instanceof ManagedCredentialError) throw error
    if (controller.signal.aborted) {
      throw new ManagedCredentialError('protocol_temporary', '协议验证超时或已取消，请重试')
    }
    throw new ManagedCredentialError('protocol_temporary', '协议验证网络失败，请重试')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    controller.abort()
  }
}

function managedModelApi(model, preferredApi) {
  const apis = managedModelApis(model)
  if (preferredApi !== undefined && preferredApi !== null && preferredApi !== '') {
    const api = normalizeManagedModelApi(preferredApi)
    if (!api || !apis.includes(api)) {
      throw new ManagedCredentialError(
        'unsupported_protocol',
        `模型 "${normalizeModelId(model?.id, 'unknown')}" 不支持所选请求协议`,
      )
    }
    return api
  }
  return apis[0]
}

function configuredManagedModelApi(model, preferredApi) {
  try {
    return managedModelApi(model, preferredApi)
  } catch (error) {
    // A model catalog may remove a transport that was valid when the user
    // saved it. Fall back to the model's current default instead of making the
    // whole settings/status route unavailable. Explicit new choices still use
    // managedModelApi directly and fail closed.
    if (error?.code === 'unsupported_protocol') return managedModelApi(model)
    throw error
  }
}

function publicManagedModel(runtime, model) {
  let protocols = []
  let api = ''
  try {
    protocols = managedModelApis(model).map((id) => ({ id, label: MANAGED_MODEL_API_LABELS[id] }))
    api = configuredManagedModelApi(model, runtime.protocolByModel[model.id])
  } catch {
    // Keep unsupported catalog entries visible so the upstream model list is
    // transparent. Selection still fails closed in resolveManagedMainRoute.
  }
  return { ...model, api, protocols }
}

function selectedVisionModel(ctx) {
  return managerRuntime(ctx).visionModel
}

function publicModels(runtime) {
  const models = [...runtime.models].filter((model) => !isHiddenManagedModel(model?.id))
  for (const id of [runtime.mainModel, runtime.visionModel]) {
    if (!id || isHiddenManagedModel(id)) continue
    if (!models.some((model) => model.id === id)) models.push({ id, name: id })
  }
  // Catalogue order ({@link orderCatalogModels}), the main model first like the composer's.
  return pinModelFirst(models, runtime.mainModel).map((model) => {
    // The handling in force, so the settings page shows what a request does;
    // `source: 'default'` tells it the mode was inferred, not declared.
    const capability = managedModelRouteCapability(model, runtime.visionModeByModel[model.id])
    let visionMode = capability.visionMode
    if (!runtime.visionProviderEnabled && visionMode === 'bridge') visionMode = 'direct'
    return publicManagedModel(runtime, {
      ...model,
      visionMode,
      visionCapabilitySource: capability.source,
    })
  })
}

/**
 * The first catalogue entry a conversation can use, in catalogue order.
 *
 * The catalogue parsers already drop excluded models ({@link EXCLUDED_MODEL_RULES})
 * and pure image/video ones; this also skips the explicit hidden list and
 * entries with no DSH transport, the same rules the settings picker and the
 * composer apply.
 *
 * @param models - a freshly fetched catalogue.
 * @param accept - extra condition (the vision slot wants image input).
 * @param filter - {@link catalogFilter} of the runtime asking.
 * @returns the model id, or '' when nothing qualifies.
 */
function firstUsableModel(models, accept = () => true, filter = {}) {
  for (const model of models) {
    const id = normalizeModelId(model?.id, '')
    if (!id || isHiddenManagedModel(id) || isExcludedModelId(id, filter)) continue
    try {
      if (managedModelApis(model).length === 0) continue
    } catch {
      continue
    }
    if (accept(model)) return id
  }
  return ''
}

/**
 * What to use instead of a model the catalogue no longer lists.
 * @param models - a freshly fetched catalogue.
 * @param preferred - the product default for this slot ('' for none).
 * @param accept - extra condition a replacement must meet.
 * @param filter - {@link catalogFilter} of the runtime asking.
 * @returns the replacement id, or '' when the catalogue offers none.
 */
function replacementModel(models, preferred, accept = () => true, filter = {}) {
  if (preferred) {
    const listed = models.find((model) => model?.id === preferred)
    if (listed && firstUsableModel([listed], accept, filter)) return preferred
  }
  return firstUsableModel(models, accept, filter)
}

/**
 * Why a selection is missing from a filtered catalogue.
 * @param id - the selected model.
 * @param filter - {@link catalogFilter} the catalogue was read with.
 * @returns 'filtered' when TokensCowork's own rules keep it out, else 'offline'.
 */
function missingModelReason(id, filter) {
  return isExcludedModelId(id, filter) ? 'filtered' : 'offline'
}

/**
 * Which TokensAPI selections a catalogue no longer carries, and their stand-ins.
 *
 * Call this only with a catalogue that was fetched successfully: a failed
 * fetch says nothing about which models exist, and must never move anyone off
 * the model they chose.
 *
 * @param runtime - manager runtime.
 * @param models - the catalogue TokensAPI just returned.
 * @returns one `{ kind, from, to, reason }` per selection to replace.
 */
function offlineManagedSelections(runtime, models) {
  const filter = catalogFilter(runtime)
  // An excluded model is treated exactly like one TokensAPI dropped: the
  // catalogue was parsed without it, so it is simply not listed here.
  const listed = new Set(
    models.map((model) => model?.id).filter((id) => id && !isHiddenManagedModel(id) && !isExcludedModelId(id, filter)),
  )
  const changes = []
  const change = (kind, from, to) => ({ kind, from, to, reason: missingModelReason(from, filter) })
  if (runtime.mainModel && !listed.has(runtime.mainModel)) {
    const to = replacementModel(models, TOKENSAPI.mainModel, undefined, filter)
    if (to && to !== runtime.mainModel) changes.push(change('main', runtime.mainModel, to))
  }
  if (runtime.visionModel && !listed.has(runtime.visionModel)) {
    // The vision slot reads images for a text-only main model, so its stand-in
    // has to accept images; a text model there would answer with nothing.
    const seesImages = (model) =>
      managedModelCapability(model, runtime.visionModeByModel[model.id]).visionMode === 'native'
    const to = replacementModel(models, TOKENSAPI.visionModel, seesImages, filter)
    if (to && to !== runtime.visionModel) changes.push(change('vision', runtime.visionModel, to))
  }
  return changes
}

/**
 * Record what was replaced so the settings page and the app-wide toast can say so.
 * @param runtime - manager runtime.
 * @param changes - replacements just applied.
 */
function noteReplacedModels(runtime, changes) {
  if (changes.length === 0) return
  // A later replacement in the same run (say the fallback route after the
  // main one) adds to the notice instead of hiding the earlier one.
  const earlier = (runtime.modelNotice?.changes ?? []).filter(
    (change) => !changes.some((next) => next.kind === change.kind),
  )
  runtime.modelNoticeSeq = (runtime.modelNoticeSeq ?? 0) + 1
  runtime.modelNotice = {
    id: `${Date.now().toString(36)}-${runtime.modelNoticeSeq}`,
    changes: [...earlier, ...changes].map((change) => ({ ...change })),
  }
  for (const change of changes) {
    const why = change.reason === 'filtered' ? 'is not offered in TokensCowork' : 'is no longer offered'
    console.error(`[tokens-model-manager] ${change.kind} model ${change.from} ${why}; switched to ${change.to}`)
  }
}

/**
 * Move TokensAPI selections off models a fresh catalogue no longer lists.
 *
 * Only the in-memory selection changes here; the caller then writes the route
 * once (`synchronizeMainModel`), which also saves the Host's default model, so
 * the kernel and the settings page agree on the replacement.
 *
 * @param ctx - plugin context.
 * @param models - the catalogue TokensAPI just returned.
 * @returns the replacements, already applied to the runtime.
 */
async function replaceOfflineManagedModels(ctx, models) {
  const runtime = managerRuntime(ctx)
  const changes = offlineManagedSelections(runtime, models)
  if (changes.length === 0) return changes
  const patch = {}
  for (const change of changes) {
    if (change.kind === 'main') {
      runtime.mainModel = change.to
      patch.mainModel = change.to
    } else {
      runtime.visionModel = change.to
      patch.visionModel = change.to
    }
  }
  if (runtime.settings?.update) {
    try {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, patch)
    } catch (error) {
      // The route write that follows still saves the Host default; the
      // manager's own copy is only what the settings page shows first.
      console.error(`[tokens-model-manager] saving the replacement model skipped: ${error}`)
    }
  }
  noteReplacedModels(runtime, changes)
  return changes
}

/**
 * Move the fallback route off a model its fresh catalogue no longer lists.
 *
 * The fallback route has no product default model, so the replacement is the
 * first usable entry of its catalogue. While the route is active the Host's
 * default model follows it; while parked only the saved choice changes.
 *
 * @param ctx - plugin context.
 * @param models - the fallback catalogue just fetched for the saved route.
 * @returns the replacements, already applied and persisted.
 */
async function replaceOfflineFallbackModel(ctx, models) {
  const runtime = managerRuntime(ctx)
  runtime.fallbackModels = models
  const current = runtime.fallbackModel
  const filter = catalogFilter(runtime)
  if (!current || (!isExcludedModelId(current, filter) && models.some((model) => model?.id === current))) return []
  const to = replacementModel(models, DEEPSEEK_OFFICIAL.mainModel, undefined, filter)
  if (!to || to === current) return []
  runtime.fallbackModel = to
  if (runtime.settings?.update) {
    await runtime.settings.update(TOKENSAPI.settingsNamespace, { fallbackModel: to })
  }
  if (runtime.activeChannel === 'official') {
    await synchronizeFallbackModel(ctx)
    if (typeof runtime.agentDefaultModel?.saveSelection === 'function') {
      await runtime.agentDefaultModel.saveSelection({ provider: DEEPSEEK_OFFICIAL.providerId, model: to })
    }
  }
  const changes = [{ kind: 'fallback', from: current, to, reason: missingModelReason(current, filter) }]
  noteReplacedModels(runtime, changes)
  return changes
}

/**
 * Check the saved fallback route's catalogue once per run.
 *
 * Runs with the primary catalogue refresh (start-up, key change). A failed
 * fetch changes nothing and is retried on the next refresh.
 *
 * @param ctx - plugin context.
 * @param request - fetch used for the catalogue read.
 */
async function refreshFallbackCatalog(ctx, request) {
  const runtime = managerRuntime(ctx)
  if (runtime.fallbackCatalogChecked || !runtime.fallbackModel) return
  const apiKey = resolvedCredentialValue(await ctx.credentials.resolve(DEEPSEEK_OFFICIAL.credentialRef)).trim()
  if (!apiKey) return
  const baseURL = runtime.fallbackBaseURL
  let models
  try {
    models = await validateFallbackCredential(apiKey, baseURL, request, undefined, catalogFilter(runtime))
  } catch (error) {
    console.error(`[tokens-model-manager] fallback model list unavailable, selection kept: ${error?.code ?? 'error'}`)
    return
  }
  // The route was edited while the list was on its way: the list describes
  // an endpoint the user has since left.
  if (runtime.fallbackBaseURL !== baseURL) return
  runtime.fallbackCatalogChecked = true
  await replaceOfflineFallbackModel(ctx, models)
}

/**
 * The TokensAPI catalogue reduced to the conversation models TokensCowork offers.
 * @param response - the `/models` response.
 * @param filter - {@link catalogFilter} of the runtime asking.
 */
async function parseManagedModels(response, filter = {}) {
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new ManagedCredentialError('upstream', 'TokensAPI 返回了无法识别的模型列表')
  }
  if (!Array.isArray(payload?.data)) {
    throw new ManagedCredentialError('upstream', 'TokensAPI 返回了无法识别的模型列表')
  }
  if (payload.data.length > MAX_MODEL_COUNT) {
    throw new ManagedCredentialError('upstream', 'TokensAPI 返回的模型数量异常')
  }
  const models = []
  const seen = new Set()
  for (const entry of payload.data) {
    const id = normalizeModelId(entry?.id, '')
    if (!id || seen.has(id) || isExcludedModelId(id, filter)) continue
    const endpointTypes = normalizeEndpointTypes(entry?.supported_endpoint_types)
    const hasEndpointTypes = Array.isArray(entry?.supported_endpoint_types)
    // A catalog that declares endpoint metadata is authoritative. Keep only
    // models with at least one chat-capable transport; pure image/video (and
    // future non-chat-only) models cannot be used as a DSH conversation model.
    // Catalogs without this optional metadata remain compatible.
    if (hasEndpointTypes && endpointTypes.length === 0) continue
    seen.add(id)
    const name = normalizeModelId(entry?.name, id)
    const ownedBy = normalizeModelId(entry?.owned_by, '')
    const declaredInput = Array.isArray(entry?.input_modalities)
      ? entry.input_modalities
      : Array.isArray(entry?.input)
        ? entry.input
        : null
    const input = Array.isArray(declaredInput)
      ? [...new Set(declaredInput.filter((value) => value === 'text' || value === 'image'))]
      : []
    const contextWindow = managedModelContextWindow({ ...entry, id })
    const maxTokens = managedModelMaxTokens({ ...entry, id })
    models.push({
      model: {
        id,
        name,
        ...(ownedBy ? { ownedBy } : {}),
        ...(hasEndpointTypes ? { endpointTypes } : {}),
        ...(Array.isArray(declaredInput) ? { input } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
      },
      created: entry?.created,
      ownedBy,
    })
  }
  if (models.length === 0) {
    throw new ManagedCredentialError('upstream', 'TokensAPI 没有返回可用模型')
  }
  return orderCatalogModels(models)
}

async function resolveManagedMainRoute(ctx, mainModel) {
  const runtime = managerRuntime(ctx)
  const selected = runtime.models.find((model) => model.id === mainModel) ?? { id: mainModel, name: mainModel }
  const capability = managedModelRouteCapability(selected, runtime.visionModeByModel[mainModel])
  const input = capability.input
  const api = configuredManagedModelApi(selected, runtime.protocolByModel[mainModel])
  let visionMode = capability.visionMode
  if (!runtime.visionProviderEnabled && visionMode === 'bridge') visionMode = 'direct'
  return {
    provider: visionMode === 'bridge' ? TOKENSAPI.agentProviderId : TOKENSAPI.providerId,
    visionMode,
    api,
    input,
  }
}

/**
 * Every model the composer may select, as one route catalog.
 *
 * DSH 0.2 checks a Session's selection against the models the Host advertises
 * (session-controller requireModel), so a model missing from this list cannot
 * be selected at all. The route therefore carries the whole managed catalog
 * and `api` only decides the wire protocol in force right now; picking a model
 * of another protocol switches the route to it. A model whose protocol cannot
 * be determined at all stays out: it could be listed but never routed.
 *
 * @param runtime - manager runtime holding the per-model vision choices.
 * @param models - the managed catalog from TokensAPI.
 * @param api - the wire protocol this route speaks after the current selection.
 * @returns route model entries for every selectable managed model.
 */
function managedConversationModels(runtime, models, api) {
  const visible = []
  for (const model of models) {
    if (isHiddenManagedModel(model?.id)) continue
    // An undeclared image capability resolves to the bridge default, so the
    // entry is text-only and the model is usable as soon as it is selected.
    const capability = managedModelRouteCapability(model, runtime.visionModeByModel[model.id])
    const contextWindow = managedModelContextWindow(model)
    const maxTokens = managedModelMaxTokens(model)
    visible.push({
      id: model.id,
      name: model.name ?? model.id,
      input: capability.input,
      ...(api === 'openai-responses' && RESPONSES_ONLY_MODEL_ID.test(model.id)
        ? { compat: { supportsMaxOutputTokens: false } }
        : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  }
  return visible
}

/** Model fields that size a model; absent means the route default applies. */
const SIZED_MODEL_FIELDS = Object.freeze(['contextWindow', 'maxTokens'])

/**
 * Whether the stored TokensAPI route already says what a write would say.
 *
 * On DSH 0.2 every route write rewrites the profile document and reconciles
 * the Loader, which takes about a second and holds the conversation picker
 * until it finishes. Picking another model of the same protocol changes
 * nothing the Host routes on, so that write is skipped. Model order is ignored
 * (it only puts the main model first); every field this plugin sets must match
 * exactly, so a doubtful comparison falls back to writing.
 *
 * @param stored - the route as the settings service reports it.
 * @param desired - the route this plugin is about to write.
 * @returns true only when the write would change nothing that matters.
 */
function sameManagedRoute(stored, desired) {
  if (!stored || typeof stored !== 'object') return false
  for (const [key, value] of Object.entries(desired)) {
    if (key === 'models') continue
    if (JSON.stringify(stored[key]) !== JSON.stringify(value)) return false
  }
  const storedModels = Array.isArray(stored.models) ? stored.models : null
  if (!storedModels || storedModels.length !== desired.models.length) return false
  const byId = new Map(storedModels.map((entry) => [entry?.id, entry]))
  return desired.models.every((entry) => {
    const current = byId.get(entry.id)
    if (!current) return false
    // A size the catalogue no longer publishes must not survive in the stored
    // entry: it would keep overriding the route default.
    for (const key of SIZED_MODEL_FIELDS) {
      if (!(key in entry) && current[key] !== undefined) return false
    }
    return Object.entries(entry).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))
  })
}

/** Model calls our vision bridge forwards upstream; they were gated once already. */
const bridgeForwardedRequests = new WeakSet()

/**
 * Make the runtime describe `mainModel` at once, before anything is written.
 * @param ctx - plugin context.
 * @param mainModel - managed model id.
 * @returns the resolved route.
 */
async function applyMainRouteState(ctx, mainModel) {
  const runtime = managerRuntime(ctx)
  const route = await resolveManagedMainRoute(ctx, mainModel)
  runtime.tokensMainProvider = route.provider
  runtime.visionMode = route.visionMode
  if (runtime.activeChannel !== 'official') runtime.mainProvider = route.provider
  return route
}

function mainRouteSnapshot(runtime) {
  return {
    model: runtime.mainModel,
    protocolByModel: runtime.protocolByModel,
    visionModeByModel: runtime.visionModeByModel,
  }
}

/**
 * Persist the route for `mainModel` in the background (DSH 0.2).
 *
 * A route write takes about a second on DSH 0.2 (it rewrites the profile and
 * reconciles the Loader). Selection therefore returns before it finishes, and
 * one worker performs the writes in order. A newer target replaces a queued
 * one, so after rapid picks only the last choice is written, never out of order.
 * When the last choice fails to persist, the runtime returns to the last route
 * that did persist and records why; the llm/stream gate and the composer then
 * report it.
 *
 * @param ctx - plugin context.
 * @param mainModel - managed model id to persist.
 * @param models - managed catalog to register.
 * @returns the worker, settled once no write is pending.
 */
function queueMainRoutePersist(ctx, mainModel, models) {
  const runtime = managerRuntime(ctx)
  runtime.routeTarget = { model: mainModel, models }
  runtime.routeFailure = null
  if (!runtime.routeWorker) {
    runtime.routeWorker = (async () => {
      try {
        for (;;) {
          const target = runtime.routeTarget
          try {
            await synchronizeMainModelNow(ctx, target.model, target.models)
            if (runtime.routeTarget === target) runtime.persistedMain = mainRouteSnapshot(runtime)
          } catch (error) {
            if (runtime.routeTarget === target) {
              await rollbackMainRoute(ctx, target, error)
              return
            }
            // Superseded while writing: the next pass writes the newer target.
          }
          if (runtime.routeTarget === target) return
        }
      } finally {
        runtime.routeWorker = null
      }
    })()
  }
  return runtime.routeWorker
}

async function rollbackMainRoute(ctx, target, error) {
  const runtime = managerRuntime(ctx)
  const previous = runtime.persistedMain
  const message = typeof error?.message === 'string' && error.message ? error.message : String(error)
  runtime.routeFailure = {
    model: target.model,
    restoredModel: previous?.model ?? '',
    code: typeof error?.code === 'string' ? error.code : 'route_write_failed',
    message,
    error,
  }
  console.error(`[tokens-model-manager] switching to ${target.model} failed: ${message}`)
  if (!previous) return
  runtime.mainModel = previous.model
  runtime.protocolByModel = previous.protocolByModel
  runtime.visionModeByModel = previous.visionModeByModel
  await applyMainRouteState(ctx, previous.model).catch(() => {})
}

/**
 * Hold a TokensAPI model call until a pending route switch has landed, so the
 * first message after a switch already uses the new protocol.
 * @param ctx - plugin context.
 * @param options - the model call.
 * @returns a failure to report instead of dispatching, or null to dispatch.
 */
async function awaitManagedRoute(ctx, options) {
  const runtime = managerRuntime(ctx)
  if (!runtime.profileSettings || bridgeForwardedRequests.has(options)) return null
  if (options?.provider !== TOKENSAPI.providerId && options?.provider !== TOKENSAPI.agentProviderId) return null
  const worker = runtime.routeWorker
  if (worker) {
    const signal = options?.signal
    await new Promise((resolve) => {
      if (signal?.aborted) return resolve()
      const onAbort = () => resolve()
      signal?.addEventListener?.('abort', onAbort, { once: true })
      worker
        .catch(() => {})
        .then(() => {
          signal?.removeEventListener?.('abort', onAbort)
          resolve()
        })
    })
  }
  const failure = runtime.routeFailure
  if (failure && failure.model === options.model) {
    const restored = failure.restoredModel ? `，已恢复为 ${failure.restoredModel}` : ''
    return { code: 'INVALID_CONFIG', message: `切换到 ${failure.model} 失败${restored}：${failure.message}` }
  }
  return null
}

async function synchronizeMainModel(ctx, mainModel, models) {
  const runtime = managerRuntime(ctx)
  if (!runtime.profileSettings) return synchronizeMainModelNow(ctx, mainModel, models)
  // DSH 0.2: every route write goes through the one worker, so a status
  // refresh can never race a selection.
  const route = await applyMainRouteState(ctx, mainModel)
  await queueMainRoutePersist(ctx, mainModel, models)
  const failure = runtime.routeFailure
  if (failure && failure.model === mainModel) throw failure.error
  return route
}

async function synchronizeMainModelNow(ctx, mainModel, models) {
  const runtime = managerRuntime(ctx)
  const route = await resolveManagedMainRoute(ctx, mainModel)
  if (runtime.settings?.update) {
    // The settings page owns the default model, while the conversation picker
    // may temporarily select any model compatible with the active protocol.
    // The client projection below removes wrapper duplicates and unrelated
    // providers before the catalog reaches the public composer. Put the main
    // model first so sessions without a durable choice receive that default.
    // Each model entry carries its own window (catalogue, then known
    // capacities). The route default only sizes the rest, so it must never be
    // borrowed from the main model: every unsized model would inherit it.
    const conversationModels = managedConversationModels(runtime, models, route.api)
    // DSH reserves its provider User-Agent for product attribution and removes
    // a route's configured value before dispatch. TokensAPI's Claude endpoint
    // requires the Claude CLI identity, so a private plugin-owned loopback
    // transport rewrites that one header after DSH has applied attribution.
    // It is deliberately separate from Desktop WebServer: those routes require
    // a renderer capability token that an internal LLM request must not have.
    const isClaudeRoute = route.api === 'anthropic-messages'
    const providerBaseURL = isClaudeRoute ? await ensureClaudeProxy(ctx) : runtime.baseURL
    const desiredRoute = {
      displayName: 'TokensAPI',
      apiKeyEnv: TOKENSAPI.credentialRef,
      api: route.api,
      baseURL: providerBaseURL,
      defaultContextWindow: TOKENSAPI_DEFAULT_CONTEXT_WINDOW,
      defaultMaxTokens: TOKENSAPI_DEFAULT_MAX_TOKENS,
      models: pinModelFirst(conversationModels, mainModel),
    }
    let storedRoute
    try {
      storedRoute = runtime.settings.get?.(TOKENSAPI.llmSettingsNamespace)?.providers?.[TOKENSAPI.providerId]
    } catch {
      storedRoute = undefined
    }
    if (!sameManagedRoute(storedRoute, desiredRoute)) {
      await runtime.settings.update(TOKENSAPI.llmSettingsNamespace, {
        providers: { [TOKENSAPI.providerId]: desiredRoute },
      })
    }
  }
  runtime.tokensMainProvider = route.provider
  runtime.visionMode = route.visionMode
  // Refreshing or editing the parked TokensAPI configuration must not kick an
  // actively selected official fallback back to TokensAPI. It becomes active
  // again only through the explicit switch-back action below.
  if (runtime.activeChannel !== 'official') {
    runtime.mainProvider = route.provider
  }
  if (runtime.activeChannel !== 'official' && typeof runtime.agentDefaultModel?.saveSelection === 'function') {
    await runtime.agentDefaultModel.saveSelection({
      provider: route.provider,
      model: mainModel,
    })
  }
  return route
}

function publicFallbackModels(runtime) {
  const models = [...runtime.fallbackModels]
  if (runtime.fallbackModel && !models.some((model) => model.id === runtime.fallbackModel)) {
    models.push({ id: runtime.fallbackModel, name: runtime.fallbackModel })
  }
  return pinModelFirst(models, runtime.fallbackModel).map((model) => ({ id: model.id, name: model.name ?? model.id }))
}

async function parseFallbackModels(response, filter = {}) {
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new ManagedCredentialError('upstream', '备用线路返回了无法识别的模型列表')
  }
  if (!Array.isArray(payload?.data) || payload.data.length > MAX_MODEL_COUNT) {
    throw new ManagedCredentialError('upstream', '备用线路返回了无法识别的模型列表')
  }
  const models = []
  const seen = new Set()
  for (const entry of payload.data) {
    const id = normalizeModelId(entry?.id, '')
    if (!id || seen.has(id) || isExcludedModelId(id, filter)) continue
    const endpointTypes = normalizeEndpointTypes(entry?.supported_endpoint_types)
    const hasEndpointTypes = Array.isArray(entry?.supported_endpoint_types)
    if (hasEndpointTypes && endpointTypes.length === 0) continue
    seen.add(id)
    models.push({
      model: { id, name: normalizeModelId(entry?.name, id) },
      created: entry?.created,
      ownedBy: entry?.owned_by,
    })
  }
  if (models.length === 0) {
    throw new ManagedCredentialError('upstream', '备用线路没有返回可用模型')
  }
  return orderCatalogModels(models)
}

async function validateFallbackCredential(apiKey, baseURL, request = globalThis.fetch, signal, filter = {}) {
  const parse = (response) => parseFallbackModels(response, filter)
  return requestModelCatalog(`${baseURL}/models`, apiKey, '备用线路', parse, request, signal)
}

async function synchronizeFallbackModel(ctx) {
  const runtime = managerRuntime(ctx)
  if (!runtime.fallbackModel) return
  const models =
    runtime.fallbackModels.length > 0
      ? pinModelFirst(runtime.fallbackModels, runtime.fallbackModel)
      : [{ id: runtime.fallbackModel, name: runtime.fallbackModel }]
  if (runtime.settings?.update) {
    await runtime.settings.update(DEEPSEEK_OFFICIAL.settingsNamespace, {
      providers: {
        [DEEPSEEK_OFFICIAL.upstreamProviderId]: {
          displayName: '备用线路',
          apiKeyEnv: DEEPSEEK_OFFICIAL.credentialRef,
          api: DEEPSEEK_OFFICIAL.api,
          baseURL: runtime.fallbackBaseURL,
          models: models.map((model) => ({
            id: model.id,
            name: model.name ?? model.id,
            input: ['text'],
          })),
        },
      },
    })
  }
}

/**
 * Keep the saved fallback configuration private while TokensAPI is active.
 * Removing the upstream route also makes the vision wrapper withdraw itself,
 * so neither entry remains in the Desktop conversation model selector.
 */
async function hideFallbackModel(ctx) {
  const settings = managerRuntime(ctx).settings
  if (!settings) return
  const current = typeof settings.get === 'function' ? (settings.get(DEEPSEEK_OFFICIAL.settingsNamespace) ?? {}) : {}
  const providers =
    typeof current.providers === 'object' && current.providers !== null && !Array.isArray(current.providers)
      ? current.providers
      : {}
  if (!Object.hasOwn(providers, DEEPSEEK_OFFICIAL.upstreamProviderId)) return
  if (typeof settings.mutate === 'function') {
    await settings.mutate(DEEPSEEK_OFFICIAL.settingsNamespace, [
      {
        op: 'unset',
        path: ['providers', DEEPSEEK_OFFICIAL.upstreamProviderId],
      },
    ])
    return
  }
  if (typeof settings.replace === 'function' && typeof settings.get === 'function') {
    const { [DEEPSEEK_OFFICIAL.upstreamProviderId]: _removed, ...remaining } = providers
    await settings.replace(DEEPSEEK_OFFICIAL.settingsNamespace, {
      ...current,
      providers: remaining,
    })
    return
  }
  throw new Error('当前 settings 服务无法隐藏备用线路模型')
}

// Only this bounded catalog operation owns network diagnostics. Never log raw
// exception messages: fetch causes and gateway bodies may contain credentials.
async function requestModelCatalog(url, apiKey, label, parse, request, signal) {
  signal ??= request?.signal
  const controller = new AbortController()
  const started = Date.now()
  let stage = 'headers'
  let status
  let timedOut = false
  const cancel = () => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, 20_000)
  try {
    if (controller.signal.aborted) throw new Error('cancelled')
    const response = await abortableWait(
      Promise.resolve().then(() =>
        request(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        }),
      ),
      controller.signal,
    )
    status = response?.status
    if (status === 401 || status === 403) {
      throw new ManagedCredentialError('invalid_key', `${label} API Key 无效，请检查后重试`)
    }
    if (status !== 200) throw new ManagedCredentialError('upstream', `${label} 服务暂时不可用，请稍后重试`)
    stage = 'body'
    // Read outside the format parser so transport failures remain distinguishable
    // from invalid JSON. The deadline remains active through model validation.
    const payload = await abortableWait(
      Promise.resolve().then(() => response.json()),
      controller.signal,
    )
    stage = 'models'
    return await abortableWait(parse({ json: async () => payload }), controller.signal)
  } catch (error) {
    const rawCode = error?.cause?.code ?? error?.code
    const codes = {
      ENOTFOUND: 'dns',
      EAI_AGAIN: 'dns',
      ECONNREFUSED: 'connection',
      ECONNRESET: 'connection',
      UND_ERR_SOCKET: 'connection',
      ETIMEDOUT: 'timeout',
      UND_ERR_CONNECT_TIMEOUT: 'timeout',
      UND_ERR_HEADERS_TIMEOUT: 'timeout',
      UND_ERR_BODY_TIMEOUT: 'timeout',
      CERT_HAS_EXPIRED: 'tls',
      DEPTH_ZERO_SELF_SIGNED_CERT: 'tls',
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls',
      SELF_SIGNED_CERT_IN_CHAIN: 'tls',
      ERR_TLS_CERT_ALTNAME_INVALID: 'tls',
      UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls',
    }
    const category = timedOut
      ? 'timeout'
      : signal?.aborted
        ? 'cancelled'
        : status === 401 || status === 403
          ? 'authentication'
          : status !== undefined && status !== 200
            ? 'http'
            : error instanceof SyntaxError || stage === 'models'
              ? 'models'
              : (codes[rawCode] ?? 'network')
    console.warn(
      '[tokens-model-manager] catalog',
      JSON.stringify({
        operation: label === 'TokensAPI' ? 'primary-models' : 'fallback-models',
        stage,
        elapsedMs: Date.now() - started,
        category,
        target: label === 'TokensAPI' ? 'tokensapi' : 'custom-endpoint',
        ...(Object.hasOwn(codes, rawCode) ? { code: rawCode } : {}),
        ...(Number.isInteger(status) ? { status } : {}),
      }),
    )
    if (error instanceof ManagedCredentialError) throw error
    if (category === 'models') throw new ManagedCredentialError('upstream', `${label} 返回了无法识别的模型列表`)
    const reason = {
      dns: 'DNS 解析失败',
      connection: '连接失败或中断',
      tls: 'TLS／证书校验失败',
      timeout: stage === 'headers' ? '连接或响应头等待超时' : '响应读取超时',
      cancelled: '请求已取消',
      network: '网络请求失败',
    }[category]
    throw new ManagedCredentialError('unreachable', `无法连接 ${label}：${reason}，请重试`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    controller.abort()
  }
}

/**
 * Read the TokensAPI catalogue again and reconcile everything built from it.
 *
 * One read at a time: a caller that arrives while one is in flight shares it.
 * The result goes through the same path the first read always took, so the
 * route write emits `settings/document-updated` and the Host's model
 * directory refreshes the composer's dropdown on its own. A list identical to
 * the one held writes nothing. A failed read throws and leaves the list, the
 * selections and the saved settings as they were.
 *
 * @param ctx - plugin context.
 * @param request - fetch used for the catalogue read.
 */
function refreshManagedCatalog(ctx, request) {
  const runtime = managerRuntime(ctx)
  if (!runtime.catalogRefresh) {
    runtime.catalogRefresh = loadManagedCatalog(ctx, request).finally(() => {
      runtime.catalogRefresh = null
    })
    lastCatalogRefresh = runtime.catalogRefresh.catch(() => {})
  }
  return runtime.catalogRefresh
}

async function loadManagedCatalog(ctx, request) {
  const runtime = managerRuntime(ctx)
  const apiKey = resolvedCredentialValue(await ctx.credentials.resolve(TOKENSAPI.credentialRef))
  const policy = refreshModelPolicy(runtime, apiKey, request)
  const models = await validateManagedCredential(apiKey, request, undefined, () =>
    policy.then(() => catalogFilter(runtime)),
  )
  runtime.modelsFetchedAt = Date.now()
  if (runtime.models.length > 0 && JSON.stringify(runtime.models) === JSON.stringify(models)) return
  runtime.models = models
  const previousVisionModeByModel = runtime.visionModeByModel
  runtime.visionModeByModel = reconcileVisionModeByModel(runtime.models, runtime.visionModeByModel)
  // Reached only with a list TokensAPI actually returned: a failed fetch
  // throws above and leaves every selection where it was. A selection the new
  // list still carries is kept; one it no longer carries is replaced and
  // reported as since 0.2.29.
  await replaceOfflineManagedModels(ctx, runtime.models)
  await synchronizeMainModel(ctx, runtime.mainModel, runtime.models)
  if (
    runtime.settings?.update &&
    JSON.stringify(previousVisionModeByModel) !== JSON.stringify(runtime.visionModeByModel)
  ) {
    await runtime.settings.update(TOKENSAPI.settingsNamespace, {
      visionModeByModel: runtime.visionModeByModel,
    })
  }
}

/** Whether a model call names one of the TokensAPI routes this plugin manages. */
function isManagedProvider(provider) {
  return provider === TOKENSAPI.providerId || provider === TOKENSAPI.agentProviderId
}

/**
 * Whether a failed model call says the model no longer exists.
 *
 * Two shapes reach the `llm/stream` waterfall. pi-ai refuses a model its route
 * does not carry with `UNKNOWN_MODEL` before any request. A model the route
 * still carries but TokensAPI retired comes back from TokensAPI as
 * `503 {"code":"model_not_found","message":"分组 … 下模型 … 无可用渠道（distributor）"}`
 * (measured, see T0087), which pi-ai finishes as an error whose message keeps
 * that text and whose code is only `SERVER`; an OpenAI-style 404 for a
 * missing model is recognised too. Anything else (auth, quota, rate limits,
 * timeouts, other 5xx) is not a reason to read the catalogue.
 *
 * @param failure - a finish chunk's failure, or a thrown error.
 * @returns true when the model is gone.
 */
function modelGoneFailure(failure) {
  if (failure?.code === 'UNKNOWN_MODEL') return true
  const text = String(failure?.message ?? '')
  if (/model_not_found|无可用渠道|no available channel/iu.test(text)) return true
  return /\b404\b/u.test(text) && /\bmodel\b/iu.test(text)
}

/**
 * Read the catalogue after a model call failed because the model is gone.
 *
 * The read goes through the ordinary path, so a selection the fresh list no
 * longer carries is replaced and announced as since 0.2.29, and the next
 * message goes to the replacement. The failed call is not retried. At most one
 * read per {@link MODEL_GONE_REFRESH_MIN_MS}; detached, never thrown.
 *
 * @param ctx - plugin context.
 */
function refreshAfterModelGone(ctx) {
  const runtime = managerRuntime(ctx)
  const now = Date.now()
  if (runtime.modelGoneRefreshAt !== 0 && now - runtime.modelGoneRefreshAt < MODEL_GONE_REFRESH_MIN_MS) return
  runtime.modelGoneRefreshAt = now
  modelManagerStatus(ctx, globalThis.fetch, { forceModels: true }).then(
    (status) => {
      if (status.modelListError) {
        console.error(`[tokens-model-manager] model list refresh after a failed call skipped: ${status.modelListError}`)
      }
    },
    (error) => {
      console.error(`[tokens-model-manager] model list refresh after a failed call skipped: ${error}`)
    },
  )
}

/** An image word, in the languages TokensAPI's upstreams answer in. */
const IMAGE_REJECTION_SUBJECT = /\bimages?\b|image_url|\bvision\b|multi-?modal|图片|图像|视觉|多模态/iu
/** A refusal, as opposed to a size, count or format complaint about an image. */
const IMAGE_REJECTION_REFUSAL =
  /not support|unsupported|doesn't support|does not accept|is only supported|only supported by|not (?:a )?multi-?modal|unknown variant|no endpoints? found that support|cannot (?:accept|process|read|handle)|不支持|无法(?:处理|识别|接受)|不接受/iu
/** Failure codes that never mean "this model cannot take images". */
const IMAGE_REJECTION_EXCLUDED_CODES = new Set([
  'AUTH',
  'RATE_LIMIT',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'ABORTED',
  'TIMEOUT',
  'TRANSPORT',
  'CONTEXT_WINDOW_EXCEEDED',
  'UNKNOWN_MODEL',
])

/**
 * Whether a failed model call says the model does not take images.
 *
 * TokensAPI passes the upstream's 400 on, and pi-ai finishes it as
 * `INVALID_REQUEST` (or `PI_AI_ERROR`) with the upstream text in the message:
 * "image_url is only supported by certain models", "unknown variant
 * `image_url`, expected `text`", "This model does not support image input",
 * "当前模型不支持图片输入". Both an image word and a refusal must appear, so a
 * picture that is too large, too many images (DSH's own offload code) or any
 * unrelated 400 is not mistaken for one.
 *
 * @param failure - a finish chunk's failure, or a thrown error.
 * @returns true when the model refused the image.
 */
function imageRejectedFailure(failure) {
  if (!failure || failure.offloadImages !== undefined) return false
  if (IMAGE_REJECTION_EXCLUDED_CODES.has(String(failure.code ?? ''))) return false
  const status = Number(failure.status)
  if (status === 401 || status === 403 || status === 429) return false
  const text = String(failure.message ?? '')
  return IMAGE_REJECTION_SUBJECT.test(text) && IMAGE_REJECTION_REFUSAL.test(text)
}

/**
 * Whether a model call is covered by the image fallback.
 *
 * Only a direct TokensAPI call that carries images, for a model whose native
 * image handling was inferred (`source: 'default'`): a declared, verified or
 * user-chosen capability is trusted and its failure is reported as it is. The
 * bridge's own forwarded calls are text already and are never retried.
 *
 * @param ctx - plugin context.
 * @param options - the model call.
 * @returns true when a refusal may be answered through the bridge.
 */
function imageFallbackApplies(ctx, options) {
  const runtime = managerRuntime(ctx)
  if (options?.provider !== TOKENSAPI.providerId || bridgeForwardedRequests.has(options)) return false
  if (!runtime.visionProviderEnabled || !runtime.evidenceCache || typeof ctx.llm?.stream !== 'function') return false
  if (!Array.isArray(options.messages) || !options.messages.some((message) => contentHasImage(message?.content))) {
    return false
  }
  const model = runtime.models.find((entry) => entry.id === options.model) ?? { id: options.model }
  return managedModelRouteCapability(model, runtime.visionModeByModel[options.model]).source === 'default'
}

/**
 * Send a call whose model refused its images once more through the bridge.
 *
 * The first answer is watched only until the model starts answering: a
 * refusal arrives before any content, so a call that has begun streaming is
 * passed through unchanged. `usage` chunks seen before that point are held,
 * so a refused attempt leaves no trace in the caller's stream. On a refusal
 * the images become vision-model evidence (the same reads and cache as the
 * wrapper routes) and the call is made again; the model is remembered, so its
 * next image request goes to the bridge without being refused first.
 *
 * @param ctx - plugin context.
 * @param options - the model call; {@link imageFallbackApplies} said yes.
 * @param next - the waterfall's continuation, called at most once.
 * @returns the chunks the caller sees.
 */
async function* withImageRejectionFallback(ctx, options, next) {
  const runtime = managerRuntime(ctx)
  if (!runtime.imageRejectedModels.has(options.model)) {
    const held = []
    let started = false
    let refused = false
    try {
      for await (const chunk of next()) {
        if (!started) {
          if (chunk?.type === 'usage') {
            held.push(chunk)
            continue
          }
          if (
            chunk?.type === 'finish' &&
            chunk.reason?.kind === 'error' &&
            imageRejectedFailure(chunk.reason.failure)
          ) {
            refused = true
            break
          }
          started = true
          yield* held
        }
        yield chunk
      }
    } catch (error) {
      if (started || !imageRejectedFailure(error?.failure ?? error)) throw error
      refused = true
    }
    if (!refused) {
      if (!started) yield* held
      return
    }
    runtime.imageRejectedModels.add(options.model)
    console.error(
      `[tokens-model-manager] ${options.model} refused an image; reading it through the vision bridge from now on`,
    )
  }
  let messages
  try {
    messages = await convertImagesToEvidence(ctx, options.messages, options.signal, {
      evidenceCache: runtime.evidenceCache,
    })
  } catch (error) {
    const failure = { code: error?.code ?? 'MODLENS_VISION_READ_FAILED', message: String(error?.message ?? error) }
    yield { type: 'finish', reason: { kind: options.signal?.aborted ? 'aborted' : 'error', failure } }
    return
  }
  const forwarded = { ...options, messages }
  bridgeForwardedRequests.add(forwarded)
  yield* ctx.llm.stream(forwarded)
}

/**
 * Refresh a stale catalogue behind a status read that did not ask for one.
 *
 * The settings page and the composer read the status without `?refresh=1`
 * once a list is loaded; they get the list held now, and a list older than
 * {@link MANAGED_CATALOG_MAX_AGE_MS} is read again after the answer has gone.
 *
 * @param ctx - plugin context.
 */
function revalidateManagedCatalog(ctx) {
  const runtime = managerRuntime(ctx)
  if (runtime.modelsFetchedAt === 0 || runtime.catalogRefresh) return
  if (Date.now() - runtime.modelsFetchedAt < MANAGED_CATALOG_MAX_AGE_MS) return
  modelManagerStatus(ctx, globalThis.fetch).catch((error) => {
    console.error(`[tokens-model-manager] background model list refresh skipped: ${error}`)
  })
}

/**
 * Public gate status. It intentionally contains neither the key nor its fingerprint.
 *
 * @param options.refreshModels - may read the TokensAPI catalogue: when none is
 *   held, or the one held is older than {@link MANAGED_CATALOG_MAX_AGE_MS}.
 * @param options.forceModels - read it whatever its age (`?refresh=1`).
 */
async function modelManagerStatus(ctx, request = globalThis.fetch, { refreshModels = true, forceModels = false } = {}) {
  // The browser plugin starts immediately and can reach this route before the
  // settings service has replayed persisted namespaces. Returning the in-memory
  // defaults during that window makes the client faithfully write DeepSeek
  // back into the restored session, even though the saved selection is another
  // model. Wait for the model namespace and its initial route activation so a
  // startup status can never masquerade as the user's saved configuration.
  await managerRuntime(ctx).settingsReady
  const [credential, verification, officialCredential] = await Promise.all([
    ctx.credentials.describe(TOKENSAPI.credentialRef),
    ctx.credentials.describe(TOKENSAPI.verificationRef),
    ctx.credentials.describe(DEEPSEEK_OFFICIAL.credentialRef),
  ])
  let authenticated = false
  let checkedFingerprint = ''
  if (credential.configured === true && verification.configured === true) {
    const [storedKey, storedVerification] = await Promise.all([
      ctx.credentials.resolve(TOKENSAPI.credentialRef),
      ctx.credentials.resolve(TOKENSAPI.verificationRef),
    ])
    const apiKey = resolvedCredentialValue(storedKey)
    const fingerprint = resolvedCredentialValue(storedVerification)
    checkedFingerprint = fingerprint
    authenticated =
      apiKey.length > 0 &&
      fingerprint === managedCredentialFingerprint(apiKey) &&
      managerRuntime(ctx).rejectedFingerprint !== fingerprint
  }
  const runtime = managerRuntime(ctx)
  let modelListError = ''
  let modelListErrorCode = ''
  const held = runtime.models.length > 0
  if (
    authenticated &&
    refreshModels &&
    (!held || forceModels || Date.now() - runtime.modelsFetchedAt >= MANAGED_CATALOG_MAX_AGE_MS)
  ) {
    try {
      await refreshManagedCatalog(ctx, request)
    } catch (error) {
      // An age-triggered read that fails keeps the list held and says nothing
      // on the page (the catalogue read has logged it). A first read, a
      // requested one and a rejected key report as before.
      if (!held || forceModels || error?.code === 'invalid_key') {
        modelListError = String(error?.message ?? error)
        modelListErrorCode = typeof error?.code === 'string' ? error.code : ''
      }
      if (error?.code === 'invalid_key') {
        runtime.rejectedFingerprint = checkedFingerprint
        authenticated = false
      }
    }
  }
  if (authenticated && refreshModels && officialCredential.configured === true) {
    try {
      await refreshFallbackCatalog(ctx, request)
    } catch (error) {
      console.error(`[tokens-model-manager] fallback model check skipped: ${error}`)
    }
  }
  const officialActive = runtime.activeChannel === 'official'
  const selectedMain = runtime.models.find((model) => model.id === runtime.mainModel) ?? {
    id: runtime.mainModel,
    name: runtime.mainModel,
  }
  let api = ''
  try {
    api = configuredManagedModelApi(selectedMain, runtime.protocolByModel[runtime.mainModel])
  } catch (error) {
    if (modelListError === '') {
      modelListError = String(error?.message ?? error)
      modelListErrorCode = typeof error?.code === 'string' ? error.code : ''
    }
  }
  return {
    configured: credential.configured === true,
    authenticated,
    writable: credential.writable === true,
    provider: 'TokensAPI',
    channel: officialActive ? 'official' : 'tokensapi',
    mainModel: runtime.mainModel,
    api,
    mainProvider: runtime.mainProvider,
    activeMainModel: officialActive ? runtime.fallbackModel : runtime.mainModel,
    visionMode: runtime.visionMode,
    visionModel: runtime.visionModel,
    models: publicModels(runtime),
    modelsAvailable: authenticated && runtime.models.length > 0,
    ...(modelListError === '' ? {} : { modelListError }),
    ...(modelListErrorCode === '' ? {} : { modelListErrorCode }),
    baseURL: runtime.baseURL,
    official: {
      configured: officialCredential.configured === true,
      writable: officialCredential.writable === true,
      active: officialActive,
      provider: DEEPSEEK_OFFICIAL.providerId,
      upstreamProvider: DEEPSEEK_OFFICIAL.upstreamProviderId,
      baseURL: runtime.fallbackBaseURL,
      mainModel: runtime.fallbackModel,
      models: officialCredential.configured === true ? publicFallbackModels(runtime) : [],
      modelsChecked: runtime.fallbackCatalogChecked === true,
    },
    ...(runtime.modelNotice ? { modelNotice: runtime.modelNotice } : {}),
    ...(lastVisionFailure === null ? {} : { visionDiagnostic: lastVisionFailure }),
  }
}

function normalizeManagedCredential(value) {
  if (typeof value !== 'string') throw new TypeError('apiKey must be a string')
  const apiKey = value.trim()
  if (apiKey.length === 0) throw new Error('API Key 不能为空')
  if (apiKey.length > 512) throw new Error('API Key 过长')
  if (
    [...apiKey].some((character) => {
      const code = character.charCodeAt(0)
      return code <= 0x1f || code === 0x7f
    })
  )
    throw new Error('API Key 不能包含控制字符')
  return apiKey
}

function normalizeManagedBaseURL(value) {
  if (typeof value !== 'string') return TOKENSAPI.baseURL
  const input = value.trim()
  if (input === '') throw new TypeError('接口地址不能为空')
  if (input.length > 2048) throw new TypeError('接口地址过长')
  let parsed
  try {
    parsed = new URL(input)
  } catch {
    throw new TypeError('接口地址格式无效')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError('接口地址不能包含账号、查询参数或锚点')
  }
  const hostname = parsed.hostname.toLowerCase()
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new TypeError('接口地址必须使用 HTTPS；本机回环地址可使用 HTTP')
  }
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/u, '')
  return `${parsed.origin}${pathname}`
}

class ManagedCredentialError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * Validate sign-in against the immutable official TokensAPI endpoint.
 * Error bodies are never surfaced because gateways sometimes echo request
 * metadata. A successful body is reduced to bounded public model metadata.
 */
async function validateManagedCredential(apiKey, request = globalThis.fetch, signal, filter = {}) {
  // A function filter is resolved once the catalogue has arrived, so the model
  // policy read runs alongside the catalogue instead of before it.
  const parse = async (response) => parseManagedModels(response, typeof filter === 'function' ? await filter() : filter)
  return requestModelCatalog(`${TOKENSAPI.baseURL}/models`, apiKey, 'TokensAPI', parse, request, signal)
}

/** Validate first, then persist the key and its non-reversible verification marker. */
async function setManagedCredential(ctx, value, request = globalThis.fetch) {
  const apiKey = normalizeManagedCredential(value)
  const runtime = managerRuntime(ctx)
  const policy = refreshModelPolicy(runtime, apiKey, request)
  const models = await validateManagedCredential(apiKey, request, undefined, () =>
    policy.then(() => catalogFilter(runtime)),
  )
  const previousModels = runtime.models
  const previousVisionModeByModel = runtime.visionModeByModel
  const previousSelection = { mainModel: runtime.mainModel, visionModel: runtime.visionModel }
  const previousNotice = runtime.modelNotice
  const previousFetchedAt = runtime.modelsFetchedAt
  runtime.models = models
  // This read is the latest one, before the key lands: the refresh the key's
  // notification triggers then finds the list fresh and costs no request.
  runtime.modelsFetchedAt = Date.now()
  runtime.visionModeByModel = reconcileVisionModeByModel(models, runtime.visionModeByModel)
  try {
    await replaceOfflineManagedModels(ctx, models)
    await synchronizeMainModel(ctx, runtime.mainModel, models)
    if (
      runtime.settings?.update &&
      JSON.stringify(previousVisionModeByModel) !== JSON.stringify(runtime.visionModeByModel)
    ) {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, {
        visionModeByModel: runtime.visionModeByModel,
      })
    }
  } catch (error) {
    runtime.models = previousModels
    runtime.modelsFetchedAt = previousFetchedAt
    runtime.visionModeByModel = previousVisionModeByModel
    runtime.mainModel = previousSelection.mainModel
    runtime.visionModel = previousSelection.visionModel
    runtime.modelNotice = previousNotice
    throw error
  }
  await ctx.credentials.set(TOKENSAPI.credentialRef, apiKey)
  await ctx.credentials.set(TOKENSAPI.verificationRef, managedCredentialFingerprint(apiKey))
  runtime.rejectedFingerprint = undefined
  return modelManagerStatus(ctx, request)
}

async function setManagedModels(ctx, value, request = globalThis.fetch) {
  const status = await modelManagerStatus(ctx, request)
  if (!status.authenticated) {
    throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  }
  if (!status.modelsAvailable) {
    throw new ManagedCredentialError('unreachable', status.modelListError || '暂时无法获取模型列表')
  }
  const runtime = managerRuntime(ctx)
  const baseURL = Object.hasOwn(value ?? {}, 'baseURL') ? normalizeManagedBaseURL(value.baseURL) : runtime.baseURL
  const mainModel = normalizeModelId(value?.mainModel, '')
  const visionModel = normalizeModelId(value?.visionModel, '')
  if (!mainModel || !visionModel) throw new TypeError('mainModel 和 visionModel 必须是有效的模型 ID')
  const allowed = new Set(runtime.models.map((model) => model.id))
  if (!allowed.has(mainModel) || !allowed.has(visionModel)) {
    throw new ManagedCredentialError('invalid_model', '所选模型不在 TokensAPI 可用列表中')
  }
  const selected = runtime.models.find((model) => model.id === mainModel)
  const previousApi = configuredManagedModelApi(selected, runtime.protocolByModel[mainModel])
  const api = Object.hasOwn(value ?? {}, 'api') ? managedModelApi(selected, value.api) : previousApi
  if (Object.hasOwn(value ?? {}, 'api') && api !== previousApi) {
    await probeManagedProtocol(ctx, mainModel, api, request, request?.signal, baseURL)
  }
  const automaticCapability = managedModelCapability(selected)
  const nextVisionModeByModel = reconcileVisionModeByModel(runtime.models, runtime.visionModeByModel)
  if (automaticCapability.source === 'unknown') {
    // Only a mode the user chose is recorded. Without one the model keeps the
    // inferred default, which is what lets the image fallback cover it.
    const requestedMode = Object.hasOwn(value ?? {}, 'visionMode')
      ? normalizeVisionMode(value.visionMode)
      : normalizeVisionMode(runtime.visionModeByModel[mainModel])
    if (requestedMode) nextVisionModeByModel[mainModel] = requestedMode
    else delete nextVisionModeByModel[mainModel]
  } else {
    delete nextVisionModeByModel[mainModel]
  }
  const previousBaseURL = runtime.baseURL
  const previousProtocolByModel = runtime.protocolByModel
  const previousVisionModeByModel = runtime.visionModeByModel
  runtime.baseURL = baseURL
  runtime.protocolByModel = { ...runtime.protocolByModel, [mainModel]: api }
  runtime.visionModeByModel = nextVisionModeByModel
  try {
    await synchronizeMainModel(ctx, mainModel, runtime.models)
    if (runtime.settings?.update) {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, {
        baseURL,
        mainModel,
        protocolByModel: runtime.protocolByModel,
        visionModeByModel: runtime.visionModeByModel,
        visionModel,
      })
    }
  } catch (error) {
    runtime.baseURL = previousBaseURL
    runtime.protocolByModel = previousProtocolByModel
    runtime.visionModeByModel = previousVisionModeByModel
    await synchronizeMainModel(ctx, runtime.mainModel, runtime.models).catch(() => {})
    throw error
  }
  runtime.mainModel = mainModel
  runtime.visionModel = visionModel
  // Saving the settings page is the user answering the notice. A composer
  // pick is not: the client also issues those on its own when a session opens.
  runtime.modelNotice = null
  return modelManagerStatus(ctx, request)
}

/**
 * Drop the "model went offline" notice once the user has acknowledged it.
 * @param ctx - plugin context.
 * @param value - `{ id }` of the notice the user saw; a newer one stays.
 * @returns the status.
 */
async function dismissModelNotice(ctx, value, request = globalThis.fetch) {
  const runtime = managerRuntime(ctx)
  if (runtime.modelNotice && runtime.modelNotice.id === value?.id) runtime.modelNotice = null
  return modelManagerStatus(ctx, request, { refreshModels: false })
}

/**
 * Persist a model chosen from the host's conversation selector.
 *
 * The settings page and the conversation picker are two views over the same
 * active route.  Keeping this write separate from setManagedModels means a
 * picker change does not need to provide (or accidentally overwrite) the
 * endpoint, API key, or vision-model fields owned by the settings page.
 */
async function selectMainModel(ctx, value, request = globalThis.fetch) {
  await managerRuntime(ctx).settingsReady
  const status = await modelManagerStatus(ctx, request, {
    refreshModels: managerRuntime(ctx).activeChannel !== 'official',
  })
  if (!status.authenticated) {
    throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  }
  const runtime = managerRuntime(ctx)
  const provider = normalizeModelId(value?.provider, '')
  const model = normalizeModelId(value?.model, '')
  if (!provider || !model) throw new TypeError('provider 和 model 必须是有效的字符串')

  const tokensProvider = provider === TOKENSAPI.providerId || provider === TOKENSAPI.agentProviderId
  const fallbackProvider =
    provider === DEEPSEEK_OFFICIAL.providerId || provider === DEEPSEEK_OFFICIAL.upstreamProviderId

  if (runtime.activeChannel === 'official') {
    if (!fallbackProvider) {
      throw new ManagedCredentialError('invalid_provider', '当前备用线路未开放 TokensAPI 模型选择')
    }
    if (!runtime.fallbackModels.some((entry) => entry.id === model)) {
      throw new ManagedCredentialError('invalid_model', '所选模型不在备用线路可用列表中')
    }
    const previousModel = runtime.fallbackModel
    runtime.fallbackModel = model
    try {
      await synchronizeFallbackModel(ctx)
      if (runtime.settings?.update) {
        await runtime.settings.update(TOKENSAPI.settingsNamespace, { fallbackModel: model })
      }
      if (typeof runtime.agentDefaultModel?.saveSelection === 'function') {
        await runtime.agentDefaultModel.saveSelection({ provider: DEEPSEEK_OFFICIAL.providerId, model })
      }
    } catch (error) {
      runtime.fallbackModel = previousModel
      if (previousModel) await synchronizeFallbackModel(ctx).catch(() => {})
      throw error
    }
    return modelManagerStatus(ctx, request, { refreshModels: false })
  }

  if (!tokensProvider) {
    throw new ManagedCredentialError('invalid_provider', '当前 TokensAPI 路由未开放备用线路模型选择')
  }
  if (!runtime.models.some((entry) => entry.id === model)) {
    throw new ManagedCredentialError('invalid_model', '所选模型不在 TokensAPI 可用列表中')
  }
  const selected = runtime.models.find((entry) => entry.id === model)
  const api = configuredManagedModelApi(selected, runtime.protocolByModel[model])
  const automaticCapability = managedModelCapability(selected)
  const nextVisionModeByModel = reconcileVisionModeByModel(runtime.models, runtime.visionModeByModel)
  if (automaticCapability.source === 'unknown') {
    // A composer pick is not a decision about images: keep a mode the user
    // recorded on the settings page, and otherwise record nothing, so the
    // model stays on the inferred default (and its image fallback).
    const recorded = normalizeVisionMode(runtime.visionModeByModel[model])
    if (recorded) nextVisionModeByModel[model] = recorded
    else delete nextVisionModeByModel[model]
  } else {
    delete nextVisionModeByModel[model]
  }
  const previousModel = runtime.mainModel
  const previousProtocolByModel = runtime.protocolByModel
  const previousVisionModeByModel = runtime.visionModeByModel
  runtime.protocolByModel = { ...runtime.protocolByModel, [model]: api }
  runtime.visionModeByModel = nextVisionModeByModel
  if (runtime.profileSettings) {
    // DSH 0.2: the composer shows the new model immediately; the route write
    // finishes in the background and model calls wait for it at the gate.
    try {
      runtime.mainModel = model
      await applyMainRouteState(ctx, model)
    } catch (error) {
      runtime.mainModel = previousModel
      runtime.protocolByModel = previousProtocolByModel
      runtime.visionModeByModel = previousVisionModeByModel
      throw error
    }
    queueMainRoutePersist(ctx, model, runtime.models)
    await runtime.settings.update(TOKENSAPI.settingsNamespace, {
      mainModel: model,
      protocolByModel: runtime.protocolByModel,
      visionModeByModel: runtime.visionModeByModel,
    })
    return modelManagerStatus(ctx, request, { refreshModels: false })
  }
  try {
    await synchronizeMainModel(ctx, model, runtime.models)
    if (runtime.settings?.update) {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, {
        mainModel: model,
        protocolByModel: runtime.protocolByModel,
        visionModeByModel: runtime.visionModeByModel,
      })
    }
  } catch (error) {
    runtime.protocolByModel = previousProtocolByModel
    runtime.visionModeByModel = previousVisionModeByModel
    await synchronizeMainModel(ctx, previousModel, runtime.models).catch(() => {})
    throw error
  }
  runtime.mainModel = model
  return modelManagerStatus(ctx, request)
}

/** Return the key only for an explicit same-origin POST from the settings UI. */
async function revealManagedCredential(ctx) {
  const [credential, verification] = await Promise.all([
    ctx.credentials.resolve(TOKENSAPI.credentialRef),
    ctx.credentials.resolve(TOKENSAPI.verificationRef),
  ])
  const apiKey = resolvedCredentialValue(credential).trim()
  const fingerprint = resolvedCredentialValue(verification)
  if (!apiKey || fingerprint !== managedCredentialFingerprint(apiKey)) {
    throw new ManagedCredentialError('unauthenticated', '没有可查看的已验证 API Key')
  }
  return { apiKey }
}

async function setOfficialCredential(ctx, value, request = globalThis.fetch) {
  const apiKey = normalizeManagedCredential(value)
  await ctx.credentials.set(DEEPSEEK_OFFICIAL.credentialRef, apiKey)
  return modelManagerStatus(ctx, request, { refreshModels: false })
}

async function revealOfficialCredential(ctx) {
  const credential = await ctx.credentials.resolve(DEEPSEEK_OFFICIAL.credentialRef)
  const apiKey = resolvedCredentialValue(credential).trim()
  if (!apiKey) {
    throw new ManagedCredentialError('unauthenticated', '没有可查看的备用线路 API Key')
  }
  return { apiKey }
}

/** Discover the current endpoint's real model catalog without persisting or switching anything. */
async function discoverFallback(ctx, value, request = globalThis.fetch) {
  const status = await modelManagerStatus(ctx, request, { refreshModels: false })
  if (!status.authenticated) {
    throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  }
  const runtime = managerRuntime(ctx)
  const baseURL = Object.hasOwn(value ?? {}, 'baseURL')
    ? normalizeManagedBaseURL(value.baseURL)
    : runtime.fallbackBaseURL
  let apiKey = ''
  if (Object.hasOwn(value ?? {}, 'apiKey') && String(value.apiKey ?? '').trim() !== '') {
    apiKey = normalizeManagedCredential(value.apiKey)
  } else {
    apiKey = resolvedCredentialValue(await ctx.credentials.resolve(DEEPSEEK_OFFICIAL.credentialRef)).trim()
  }
  if (!apiKey) {
    throw new ManagedCredentialError('unauthenticated', '请先填写备用线路 API Key')
  }
  return {
    baseURL,
    models: await validateFallbackCredential(apiKey, baseURL, request, undefined, catalogFilter(runtime)),
  }
}

async function configureFallback(ctx, value, request = globalThis.fetch) {
  const status = await modelManagerStatus(ctx, request, { refreshModels: false })
  if (!status.authenticated) {
    throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  }
  const runtime = managerRuntime(ctx)
  const baseURL = Object.hasOwn(value ?? {}, 'baseURL')
    ? normalizeManagedBaseURL(value.baseURL)
    : runtime.fallbackBaseURL
  let apiKey = ''
  let replaceCredential = false
  if (Object.hasOwn(value ?? {}, 'apiKey') && String(value.apiKey ?? '').trim() !== '') {
    apiKey = normalizeManagedCredential(value.apiKey)
    replaceCredential = true
  } else {
    apiKey = resolvedCredentialValue(await ctx.credentials.resolve(DEEPSEEK_OFFICIAL.credentialRef)).trim()
  }
  if (!apiKey) {
    throw new ManagedCredentialError('unauthenticated', '请先填写备用线路 API Key')
  }
  const models = await validateFallbackCredential(apiKey, baseURL, request, undefined, catalogFilter(runtime))
  const fallbackModel = normalizeModelId(value?.mainModel, runtime.fallbackModel)
  if (!models.some((model) => model.id === fallbackModel)) {
    throw new ManagedCredentialError('invalid_model', '所选模型不在备用线路可用列表中')
  }
  const previous = {
    baseURL: runtime.fallbackBaseURL,
    model: runtime.fallbackModel,
    models: runtime.fallbackModels,
    channel: runtime.activeChannel,
    provider: runtime.mainProvider,
  }
  runtime.fallbackBaseURL = baseURL
  runtime.fallbackModel = fallbackModel
  runtime.fallbackModels = models
  // The list was fetched just now and the choice was checked against it.
  runtime.fallbackCatalogChecked = true
  runtime.activeChannel = 'official'
  runtime.mainProvider = DEEPSEEK_OFFICIAL.providerId
  try {
    await synchronizeFallbackModel(ctx)
    if (runtime.settings?.update) {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, {
        fallbackBaseURL: baseURL,
        fallbackModel,
        activeChannel: 'official',
      })
    }
    if (replaceCredential) {
      await ctx.credentials.set(DEEPSEEK_OFFICIAL.credentialRef, apiKey)
    }
    if (typeof runtime.agentDefaultModel?.saveSelection === 'function') {
      await runtime.agentDefaultModel.saveSelection({
        provider: DEEPSEEK_OFFICIAL.providerId,
        model: fallbackModel,
      })
    }
  } catch (error) {
    runtime.fallbackBaseURL = previous.baseURL
    runtime.fallbackModel = previous.model
    runtime.fallbackModels = previous.models
    runtime.activeChannel = previous.channel
    runtime.mainProvider = previous.provider
    if (previous.channel === 'official' && previous.model) {
      await synchronizeFallbackModel(ctx).catch(() => {})
    } else {
      await hideFallbackModel(ctx).catch(() => {})
    }
    throw error
  }
  return modelManagerStatus(ctx, request, { refreshModels: false })
}

async function switchToOfficial(ctx, request = globalThis.fetch) {
  const status = await modelManagerStatus(ctx, request, { refreshModels: false })
  if (!status.authenticated) {
    throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  }
  const runtime = managerRuntime(ctx)
  const credential = await ctx.credentials.resolve(DEEPSEEK_OFFICIAL.credentialRef)
  if (!resolvedCredentialValue(credential).trim()) {
    throw new ManagedCredentialError('unauthenticated', '请先保存备用线路 API Key')
  }
  if (!runtime.fallbackModel) {
    throw new ManagedCredentialError('invalid_model', '请先获取并选择备用线路模型')
  }
  const previousChannel = runtime.activeChannel
  const previousProvider = runtime.mainProvider
  runtime.activeChannel = 'official'
  runtime.mainProvider = DEEPSEEK_OFFICIAL.providerId
  try {
    await synchronizeFallbackModel(ctx)
    if (runtime.settings?.update) {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, { activeChannel: 'official' })
    }
    if (typeof runtime.agentDefaultModel?.saveSelection === 'function') {
      await runtime.agentDefaultModel.saveSelection({
        provider: DEEPSEEK_OFFICIAL.providerId,
        model: runtime.fallbackModel,
      })
    }
  } catch (error) {
    runtime.activeChannel = previousChannel
    runtime.mainProvider = previousProvider
    if (previousChannel !== 'official') await hideFallbackModel(ctx).catch(() => {})
    throw error
  }
  return modelManagerStatus(ctx, request, { refreshModels: false })
}

async function switchToTokensAPI(ctx, request = globalThis.fetch) {
  const status = await modelManagerStatus(ctx, request, { refreshModels: false })
  if (!status.authenticated) {
    throw new ManagedCredentialError('unauthenticated', '请先验证 TokensAPI API Key')
  }
  const runtime = managerRuntime(ctx)
  const previousChannel = runtime.activeChannel
  const previousProvider = runtime.mainProvider
  runtime.activeChannel = 'tokensapi'
  runtime.mainProvider = runtime.tokensMainProvider
  try {
    await synchronizeMainModel(ctx, runtime.mainModel, runtime.models)
    await hideFallbackModel(ctx)
    if (runtime.settings?.update) {
      await runtime.settings.update(TOKENSAPI.settingsNamespace, { activeChannel: 'tokensapi' })
    }
  } catch (error) {
    runtime.activeChannel = previousChannel
    runtime.mainProvider = previousProvider
    if (previousChannel === 'official') {
      await synchronizeFallbackModel(ctx).catch(() => {})
      if (runtime.fallbackModel && typeof runtime.agentDefaultModel?.saveSelection === 'function') {
        await runtime.agentDefaultModel
          .saveSelection({ provider: DEEPSEEK_OFFICIAL.providerId, model: runtime.fallbackModel })
          .catch(() => {})
      }
    }
    throw error
  }
  return modelManagerStatus(ctx, request, { refreshModels: false })
}

function registerModelManagerRoute(ctx, host) {
  ctx.webServer.register({
    name: 'tokens-model-manager',
    kind: 'exact',
    path: '/tokens/model-manager',
    handler: async (req, res) => {
      const controller = new AbortController()
      const cancel = () => {
        controller.abort()
        req.removeListener?.('aborted', cancel)
        res.removeListener?.('close', cancel)
      }
      req.on?.('aborted', cancel)
      res.on?.('close', cancel)
      const request = Object.assign((url, options) => globalThis.fetch(url, options), {
        signal: controller.signal,
      })
      const send = (status, body) => {
        cancel()
        res.writeHead(status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      if (!isTrustedRequest(req)) {
        send(403, { error: 'request refused: this route answers same-origin loopback only' })
        return
      }
      if (req.method === 'GET') {
        const refresh = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1'
        try {
          send(200, await modelManagerStatus(host, request, { refreshModels: refresh, forceModels: refresh }))
        } catch (error) {
          send(409, { error: String(error?.message ?? error) })
        }
        if (!refresh) revalidateManagedCatalog(host)
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, POST' }).end()
        return
      }
      try {
        const chunks = []
        let total = 0
        for await (const chunk of req) {
          total += chunk.length
          if (total > 20 * 1024) {
            send(413, { error: 'payload too large' })
            req.destroy()
            return
          }
          chunks.push(chunk)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body?.action === 'revealApiKey') {
          send(200, await revealManagedCredential(host))
        } else if (body?.action === 'revealOfficialApiKey') {
          send(200, await revealOfficialCredential(host))
        } else if (body?.action === 'switchOfficial') {
          send(200, await switchToOfficial(host, request))
        } else if (body?.action === 'switchTokensAPI') {
          send(200, await switchToTokensAPI(host, request))
        } else if (body?.action === 'discoverFallback') {
          send(200, await discoverFallback(host, body, request))
        } else if (body?.action === 'configureFallback') {
          send(200, await configureFallback(host, body, request))
        } else if (body?.action === 'awaitMainModel') {
          const runtime = managerRuntime(host)
          if (runtime.routeWorker) await runtime.routeWorker.catch(() => {})
          const failure = runtime.routeFailure
          send(200, {
            failure: failure
              ? {
                  model: failure.model,
                  restoredModel: failure.restoredModel,
                  code: failure.code,
                  message: failure.message,
                }
              : null,
          })
        } else if (body?.action === 'dismissModelNotice') {
          send(200, await dismissModelNotice(host, body, request))
        } else if (body?.action === 'selectMainModel') {
          send(200, await selectMainModel(host, body, request))
        } else if (Object.hasOwn(body ?? {}, 'officialApiKey')) {
          send(200, await setOfficialCredential(host, body?.officialApiKey, request))
        } else if (Object.hasOwn(body ?? {}, 'apiKey')) {
          send(200, await setManagedCredential(host, body?.apiKey, request))
        } else {
          send(200, await setManagedModels(host, body, request))
        }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'invalid_input'
        const status =
          code === 'invalid_key'
            ? 401
            : code === 'unauthenticated'
              ? 401
              : code === 'unreachable'
                ? 503
                : code === 'protocol_temporary'
                  ? 503
                  : code === 'upstream'
                    ? 502
                    : 400
        send(status, { error: String(error?.message ?? error), code })
      }
    },
  })
}

function registerConfigRoute(ctx) {
  ctx.webServer.register({
    name: 'modlens-config',
    kind: 'exact',
    path: '/modlens/config',
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (!isTrustedRequest(req)) {
        send(403, { error: 'request refused: this route answers same-origin loopback only' })
        return
      }
      if (req.method === 'GET') {
        try {
          const summary = engineSummary()
          const wantsDiscovery = new URL(req.url, 'http://localhost').searchParams.has('discover')
          if (wantsDiscovery) {
            // null when the probe failed: the card then falls back to the
            // plain grant list rather than showing nothing.
            summary.discovery = await discoverReuse()
          }
          send(200, summary)
        } catch (error) {
          send(409, { error: String(error?.message ?? error) })
        }
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      try {
        const chunks = []
        let total = 0
        for await (const chunk of req) {
          total += chunk.length
          if (total > 64 * 1024) {
            send(413, { error: 'config payload too large' })
            req.destroy()
            return
          }
          chunks.push(chunk)
        }
        const patch = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        // The card's "open config file" link: an action, not a setting.
        if (patch?.open === true) {
          openConfigFile()
          send(200, { opened: true })
          return
        }
        applyEngineSettings(patch)
        send(200, engineSummary())
      } catch (error) {
        send(400, { error: String(error?.message ?? error) })
      }
    },
  })
}

// The two halves of the settings card that live on this side of the socket,
// reachable from the test suite the way client.js exposes `__card`. They read
// and write a real file and a real environment, so they are tested against
// both rather than through the HTTP route.
export const __config = { engineSummary, applyEngineSettings, modlensConfigPath }
export const __modelManager = {
  registerSessionIdHeader,
  managerSettingsAdapter: (ctx) => managerRuntime(ctx).settings,
  // Settled once every refresh a credential change queued has run; the way
  // __paste.settled exposes the sweeper's tail.
  credentialRefreshSettled: (ctx) => managerRuntime(ctx).credentialRefresh,
  // Settled once the latest catalogue read and its writes are done.
  catalogRefreshSettled: () => lastCatalogRefresh,
  catalogMaxAgeMs: MANAGED_CATALOG_MAX_AGE_MS,
  modelGoneRefreshMinMs: MODEL_GONE_REFRESH_MIN_MS,
  modelGoneFailure,
  // What apply() does with `allowGptModels`, for tests that never call apply().
  allowGptModels: (ctx, value) => {
    managerRuntime(ctx).allowGptModels = value === true
  },
  hiddenManagedModelIds: HIDDEN_MANAGED_MODEL_IDS,
  excludedModelRules: EXCLUDED_MODEL_RULES,
  defaultModelPolicy: DEFAULT_MODEL_POLICY,
  parseModelPolicy,
  modelPolicyRule,
  normalizeMarketBaseURL,
  modelVendorOrder: MODEL_VENDOR_ORDER,
  excludedModelKind,
  orderCatalogModels,
  publicModels,
  managedConversationModels,
  anthropicUpstreamRoot,
  ensureClaudeProxy,
  closeClaudeProxy,
  registerModelManagerRoute,
  modelManagerStatus,
  probeManagedProtocol,
  managedProtocolProbeRequest,
  normalizeManagedCredential,
  normalizeManagedBaseURL,
  validateManagedCredential,
  managedCredentialFingerprint,
  setManagedCredential,
  setManagedModels,
  selectMainModel,
  revealManagedCredential,
  setOfficialCredential,
  revealOfficialCredential,
  discoverFallback,
  configureFallback,
  switchToOfficial,
  switchToTokensAPI,
  validateFallbackCredential,
  parseFallbackModels,
  offlineManagedSelections,
  dismissModelNotice,
  synchronizeFallbackModel,
  hideFallbackModel,
  parseManagedModels,
  managedModelApis,
  managedModelApi,
  normalizeProtocolByModel,
  normalizeVisionModeByModel,
  reconcileVisionModeByModel,
  managedModelCapability,
  managedModelRouteCapability,
  imageRejectedFailure,
  imageFallbackApplies,
  managedModelInput,
  managedModelContextWindow,
  managedModelMaxTokens,
  sameManagedRoute,
  modelUsesVisionBridge,
  managedVisionMode,
  resolveManagedMainRoute,
  selectedVisionModel,
  readImageBlock,
  runManagedVision,
}

// The adapter base the vision wrapper extends, reachable from the test suite
// the way __config is: a checkout cannot resolve the Host's llm package from
// dsh/index.js, so a test says which of the two bases it expects.
export const __adapter = { hostLlmAdapterBase, LlmAdapterDefaults }

// The paste sweeper, reachable from the test suite the way __config is.
export const __paste = {
  sweepExpiredPastes,
  settled: () => lastPasteSweep,
  openPasteRoot,
  pasteRoot,
  ttlMs: PASTE_TTL_MS,
  maxBytes: PASTE_STORE_MAX_BYTES,
}

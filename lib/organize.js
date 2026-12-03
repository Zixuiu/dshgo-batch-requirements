/**
 * Model-backed organizing for 「批量需求」.
 *
 * The button turns one pasted requirement text into the items it opens
 * conversations for, and that decision is a reading task. Whether a line begins
 * a new requirement, continues the one above it, or frames the whole batch
 * cannot be answered by a keyword table: the table only knows the spellings
 * someone thought of, so 第一、第二、第三 — or prose with no markers at all —
 * arrived as one giant requirement. The rule pass in `client.js` stays, but only
 * as the instant draft the dialog shows while this answer is on its way.
 *
 * Everything here is plain Node: the prompt, the tolerant reader for the answer
 * the model returns, route resolution, the call, and the HTTP helpers both routes
 * share. `index.js` only wires it to the web server, so this file can be
 * exercised by importing it (see `test-organize.mjs`).
 *
 * One principle is inherited from the plugin and shapes every rule below: a
 * false split is worse than a merged one. Two requirements in one conversation
 * can be separated later, but one requirement cut in two starts two
 * conversations that each miss half the work and then contradict each other.
 * That is why an input with no separable structure must come back as exactly one
 * item, and why an answer that cannot be verified is retried once and then
 * refused instead of being guessed at.
 *
 * @module @local/dsh-batch-requirements/organize
 */

/** Where the browser half posts one text to be organized. */
export const ORGANIZE_PATH = '/dsh-batch-requirements/organize'

/** Where the browser half asks whether a model can be reached at all. */
export const STATUS_PATH = '/dsh-batch-requirements/status'

/**
 * The largest request body the organize route reads.
 *
 * The body carries one pasted requirement text, and a person pastes prose, not
 * files. 256 KiB is far past the largest useful paste and still small enough
 * that a careless or hostile caller cannot make the process hold an unbounded
 * string it will then hand to a model.
 */
export const MAX_BODY_BYTES = 256 * 1024

/**
 * How long one organize request may take before it is reported as timed out.
 *
 * The dialog shows the rule draft immediately, so a slow model never makes the
 * button feel dead — but a call that never returns would hold the dialog's
 * request open forever. A minute covers a long text on a reasoning model; past
 * it the person is told what happened and the rule draft stands.
 *
 * The bound is read per request so a test can reach it quickly, the same way the
 * shipped reload plugin lets its own bound be shortened.
 */
export function modelTimeoutMs() {
  const set = Number(process.env.DSH_BATCH_REQUIREMENTS_TIMEOUT_MS ?? '')
  return Number.isFinite(set) && set > 0 ? set : 60_000
}

/**
 * The output cap for one organizing call.
 *
 * The answer restates the input (split) or rewrites it (format), so the cap has
 * to cover a long paste. It stays finite because a model that runs away must
 * cost one bounded call rather than an unbounded bill; an answer cut off by this
 * cap fails the shape check and is reported, never half-used.
 */
const MAX_OUTPUT_TOKENS = 8192

/** A body that opens and never ends must not hold the route past this. */
const READ_BODY_TIMEOUT_MS = 10_000

/**
 * How many `{` positions one answer is probed at.
 *
 * The reader walks candidate objects from the outermost one inward, which is how
 * a fenced or prose-wrapped answer is still read. Answers contain few braces, so
 * the bound only exists to keep a pathological answer from turning the walk into
 * quadratic work on a string the model already made big.
 */
const MAX_JSON_CANDIDATES = 64

/**
 * The rules both modes share.
 *
 * The output shape matters more than the prose: this route parses the answer
 * instead of trusting it, so the instruction names the exact object and forbids
 * everything around it. "Never invent" is stated for both modes because an item
 * the input does not contain becomes a conversation about work nobody asked for.
 */
const SHARED_RULES = [
  'You prepare requirement text for a tool that gives every requirement its own coding conversation.',
  'Answer with exactly one JSON object and nothing else: no prose, no code fence, no explanation.',
  'The object is {"background": string, "items": string[]}.',
  'items are the requirement statements, in the order they appear in the input.',
  'background is the prose that comes before the first requirement: the overall goal or shared context. It is "" when the input has none. Background is context only — never repeat it as an item.',
  'Write every item in the language of the input.',
  'Start each item at the requirement itself: drop the list marker that introduced it (1. / (2) / 第一，/ 2、 / - / # ), and keep the rest of the wording.',
  'Every item must come from the input. Never add, complete, merge away, or reinterpret a requirement the input does not contain.',
  'Several sentences that belong to one requirement stay in one item.',
]

/** What only `mode: 'split'` adds: find the boundaries, change nothing else. */
const SPLIT_RULES = [
  'Your only job is to find the boundaries the input already contains: ordinals (第一, 第二, 第三), numbers (1., (2), 一、二、), headings, bullet points, blank lines, or paragraph breaks.',
  'An ordinal only opens a new requirement when it introduces a separate task you could hand to a person on its own. When the ordinal enumerates parts of one task ("登录改造，第一要兼容老账号，第二要支持验证码，这样才能上线"), the whole sentence is ONE item.',
  'If the input has no separable structure, answer with exactly one item holding the whole input and "background": "".',
  'A false split is worse than a merged one: two requirements in one item can be separated later, but one requirement cut in two starts two conversations that contradict each other.',
]

/** What only `mode: 'format'` adds: same boundaries, each item made executable. */
const FORMAT_RULES = [
  'Find those same boundaries, then rewrite each requirement as one self-contained requirement statement an agent can execute without asking: the context it belongs to, the object it changes, and the expected result.',
  'Keep every fact the person gave; make the requirement explicit, not bigger.',
  'Put the overall goal the requirements serve into background as a short paragraph.',
  'Do not number the items — the tool adds its own numbering.',
]

/**
 * The system prompt for one mode.
 *
 * @param mode - 'split' or 'format'.
 * @returns the instruction text the model is called with.
 */
export function organizeSystemPrompt(mode) {
  const modeRules = mode === 'format' ? FORMAT_RULES : SPLIT_RULES
  return [...SHARED_RULES, ...modeRules].join('\n')
}

/**
 * The user turn for one organizing call.
 *
 * The text is embedded as a JSON string rather than between markers: a person's
 * own paste must not be able to close a delimiter and become instruction text,
 * and JSON escaping is the one framing the model already reads fluently.
 *
 * @param text - the pasted requirement text.
 * @param correction - why the previous answer was rejected, empty on the first call.
 * @returns the user message body.
 */
export function organizeUserPrompt(text, correction = '') {
  const parts = [
    `The requirement text, as a JSON string:\n${JSON.stringify(text)}`,
    'Answer with that JSON object only.',
  ]
  if (correction !== '') {
    parts.push(`Your previous answer was rejected: ${correction}. Answer again with the JSON object only.`)
  }
  return parts.join('\n\n')
}

/**
 * Pull the outermost balanced JSON object out of an answer.
 *
 * A model that was told "JSON only" still wraps its answer in a code fence or
 * puts a sentence around it often enough that refusing those would fail calls
 * that carry a perfectly good payload. Brace matching skips string contents and
 * escapes, so an item whose text contains `{` or `"` does not end the object
 * early.
 *
 * @param text - the raw model answer.
 * @returns the object's source text, or null when the answer holds no balanced object.
 */
export function extractJsonObject(text) {
  const source = typeof text === 'string' ? text : ''
  const start = source.indexOf('{')
  if (start === -1) return null
  const end = balancedEnd(source, start)
  return end === -1 ? null : source.slice(start, end + 1)
}

/**
 * Read one model answer into the shape the routes answer with.
 *
 * Candidates are tried from the outermost `{` inward and the first one that
 * parses into the required shape wins, so an answer that nests the payload one
 * level deeper than asked, or wraps it in prose or a code fence, is still read
 * rather than refused. An answer with no usable object answers null, which the
 * caller turns into one corrective retry and then a reported failure.
 *
 * @param text - the raw model answer.
 * @returns `{ background, items }`, or null when the answer cannot be used.
 */
export function parseOrganizedAnswer(text) {
  const source = typeof text === 'string' ? text : ''
  let cursor = 0
  for (let probed = 0; probed < MAX_JSON_CANDIDATES; probed += 1) {
    const start = source.indexOf('{', cursor)
    if (start === -1) return null
    const end = balancedEnd(source, start)
    if (end !== -1) {
      const parsed = parsePayload(source.slice(start, end + 1))
      if (parsed !== null) return parsed
    }
    cursor = start + 1
  }
  return null
}

/**
 * Validate one decoded answer against the wire shape.
 *
 * A non-string item rejects the whole answer instead of being dropped: silently
 * losing one requirement is exactly the failure this feature exists to prevent,
 * and a rejection is retried with the complaint spelled out. Empty strings are
 * dropped, because a marker with nothing after it is not a requirement.
 *
 * @param value - the decoded JSON value.
 * @returns `{ background, items }` with non-empty items, or null.
 */
export function normalizePayload(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value.items
  if (!Array.isArray(raw)) return null
  const items = []
  for (const entry of raw) {
    if (typeof entry !== 'string') return null
    const trimmed = entry.trim()
    if (trimmed.length > 0) items.push(trimmed)
  }
  if (items.length === 0) return null
  const background = typeof value.background === 'string' ? value.background.trim() : ''
  return { background, items }
}

/**
 * Validate one untrusted organize request body.
 *
 * `provider` and `model` travel together or not at all, because a route is a
 * pair: honouring half of it would silently organize with a model the person did
 * not choose. An effort is only meaningful on a pinned route, so it is refused on
 * its own instead of being applied to whatever the default happens to be.
 *
 * @param body - the decoded request body.
 * @returns `{ mode, text, wanted }`, or `{ error }` describing what to fix.
 */
export function normalizeOrganizeRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { error: 'the body must be a JSON object' }
  const mode = body.mode
  if (mode !== 'split' && mode !== 'format') return { error: 'mode must be "split" or "format"' }
  if (typeof body.text !== 'string') return { error: 'text must be a string' }
  const text = body.text.trim()
  if (text.length === 0) return { error: 'text is empty' }

  const wanted = {}
  if (body.provider !== undefined || body.model !== undefined) {
    if (typeof body.provider !== 'string' || body.provider.trim() === '') return { error: 'provider must be a non-empty string when a model is pinned' }
    if (typeof body.model !== 'string' || body.model.trim() === '') return { error: 'model must be a non-empty string when a model is pinned' }
    wanted.provider = body.provider.trim()
    wanted.model = body.model.trim()
  }
  if (body.reasoningEffort !== undefined) {
    if (typeof body.reasoningEffort !== 'string' || body.reasoningEffort.trim() === '') return { error: 'reasoningEffort must be a non-empty string when given' }
    if (wanted.provider === undefined) return { error: 'reasoningEffort needs a pinned provider and model' }
    wanted.reasoningEffort = body.reasoningEffort.trim()
  }
  return { mode, text, wanted }
}

/**
 * The route to call when the body pins none: the first provider that offers a
 * model at all.
 *
 * `listProviders()[0]` alone is not enough, because a provider can be registered
 * and still offer nothing to call — the pi-ai adapter reports a missing
 * credential as an empty catalog — and routing there would fail a request the
 * person never chose to pin. A provider whose catalog throws is skipped for the
 * same reason: the default is a convenience, and one broken route must not hide
 * a working one.
 *
 * @param llm - the host's LLM service.
 * @returns `{ provider, model }`, or null when no route can be called.
 */
export async function resolveDefaultRoute(llm) {
  let providers
  try {
    providers = llm.listProviders()
  } catch {
    return null
  }
  if (!Array.isArray(providers)) return null
  for (const provider of providers) {
    const providerId = provider?.id
    if (typeof providerId !== 'string' || providerId === '') continue
    let models
    try {
      models = await llm.listModels(providerId)
    } catch {
      continue
    }
    if (!Array.isArray(models)) continue
    for (const model of models) {
      const modelId = model?.id
      if (typeof modelId === 'string' && modelId !== '') return { provider: providerId, model: modelId }
    }
  }
  return null
}

/**
 * Whether the organize route can work right now.
 *
 * This is the answer behind `GET /status`, and it is the same resolution the
 * route itself uses, so the dialog is never told "a model is available" by a
 * check that the real call would then fail.
 *
 * @param llm - the host's LLM service.
 * @returns true when some provider offers a model to call.
 */
export async function hasUsableModel(llm) {
  return (await resolveDefaultRoute(llm)) !== null
}

/**
 * Whether one provider id names a route the LLM service can dispatch to.
 *
 * A pinned route is only checked here, never against a model catalog: core
 * routing accepts unlisted model ids on purpose, and a catalog can be empty for
 * a reason that does not stop a call (a route whose credential arrives later).
 * A missing provider is different — that can only be a stale pick — so it is
 * reported as the caller's mistake instead of being passed down.
 *
 * @param llm - the host's LLM service.
 * @param provider - the pinned provider id.
 * @returns true when the provider has a registered adapter.
 */
export function providerIsRegistered(llm, provider) {
  try {
    const providers = llm.listProviders()
    return Array.isArray(providers) && providers.some((entry) => entry?.id === provider)
  } catch {
    return false
  }
}

/**
 * Organize one text with a model.
 *
 * A model failure is reported as it came: only the code and message the stream
 * already carries, because routing on message text is what breaks the day a
 * provider rewords an error. An unusable answer is retried once with the
 * complaint in the prompt, and then refused — never answered as a guessed split.
 *
 * The whole call — both attempts — shares one deadline. A retry that starts after
 * the person has already waited a minute would report a timeout long after the
 * draft became their answer, so a deadline that fires stops the second attempt
 * from being made at all.
 *
 * @param llm - the host's LLM service.
 * @param request - `{ mode, text, wanted, callerSignal }` as validated for the route.
 * @returns `{ ok: true, items, background, model }` or `{ ok: false, status, error }`.
 */
export async function organizeText(llm, request) {
  if (request.wanted.provider !== undefined && !providerIsRegistered(llm, request.wanted.provider)) {
    return { ok: false, status: 400, error: `the pinned provider "${request.wanted.provider}" is not registered on this host` }
  }
  const route = request.wanted.provider === undefined
    ? await resolveDefaultRoute(llm)
    : { provider: request.wanted.provider, model: request.wanted.model }
  if (route === null) return { ok: false, status: 503, error: 'no model route is available: no provider offers a model to call' }

  const deadline = new AbortController()
  const timeoutMs = modelTimeoutMs()
  let timedOut = false
  // Deliberately not unref'd: while a call is in flight the route is doing work
  // for a request, and a process that exits under it would answer nothing.
  const timer = setTimeout(() => {
    timedOut = true
    deadline.abort()
  }, timeoutMs)
  // The dialog aborts its fetch when it closes or the input changes; cancelling
  // the model call then stops spending tokens on an answer nobody will read.
  const stop = () => deadline.abort()
  const callerSignal = request.callerSignal
  if (callerSignal !== undefined) {
    if (callerSignal.aborted === true) deadline.abort()
    else callerSignal.addEventListener('abort', stop, { once: true })
  }

  /**
   * The outcome of a call cut short. A timeout is the route's own fault and is
   * reported; a caller abort is not — the dialog stopped listening, so there is
   * nobody to tell and the answer says only that it was cancelled.
   */
  const stopped = () => (timedOut
    ? { ok: false, status: 504, error: `the model did not answer within ${Math.round(timeoutMs / 1000)} s` }
    : { ok: false, aborted: true })

  /** One attempt; a deadline or caller abort is reported before the answer is read. */
  const call = async (prompt) => {
    // A request whose caller already left must not spend a call at all.
    if (deadline.signal.aborted === true) return { text: '', truncated: false, failure: null, aborted: true }
    return collectAnswer(llm, callOptions(route, request, organizeSystemPrompt(request.mode), prompt, deadline.signal))
  }

  try {
    const first = await call(organizeUserPrompt(request.text))
    if (first.aborted) return stopped()
    if (first.failure !== null) return { ok: false, status: 502, error: first.failure }
    const firstAnswer = parseOrganizedAnswer(first.text)
    if (firstAnswer !== null) return answerOf(firstAnswer, route)

    const second = await call(organizeUserPrompt(request.text, rejectionOf(first)))
    if (second.aborted) return stopped()
    if (second.failure !== null) return { ok: false, status: 502, error: second.failure }
    const secondAnswer = parseOrganizedAnswer(second.text)
    if (secondAnswer !== null) return answerOf(secondAnswer, route)

    return { ok: false, status: 502, error: `the model did not answer with usable JSON: ${rejectionOf(second)}` }
  } finally {
    clearTimeout(timer)
    if (callerSignal !== undefined) callerSignal.removeEventListener('abort', stop)
  }
}

/**
 * Whether a browser request came from this machine's own page.
 *
 * A request with no Origin header is not a browser navigation of another site,
 * and is accepted exactly as the shipped pool plugin accepts it. Anything else
 * must name a loopback host, so a page on another origin cannot spend the user's
 * model quota through this route.
 *
 * @param req - the Node request.
 * @returns true when the request may act for the dialog.
 */
export function loopbackOrigin(req) {
  const origin = req?.headers?.origin
  if (origin === undefined) return true
  try {
    const { hostname } = new URL(origin)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
  } catch {
    // An opaque origin ("null") and an unparsable one both land here: neither is
    // a page this machine opened, and neither can be judged.
    return false
  }
}

/**
 * Write one JSON answer.
 *
 * A response the client already dropped must not throw into the handler: the
 * dialog aborts its fetch on close and on every edit of the input, so a late
 * answer to a gone socket is the normal case, not an error.
 *
 * @param res - the Node response.
 * @param status - HTTP status to answer with.
 * @param payload - the JSON body.
 */
export function sendJson(res, status, payload) {
  try {
    if (res?.writableEnded === true || res?.destroyed === true) return
    const body = JSON.stringify(payload)
    if (res.headersSent === true) {
      res.end()
      return
    }
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  } catch {
    try {
      if (res?.writableEnded !== true && res?.destroyed !== true) res.end()
    } catch {
      /* the socket is already gone; there is nothing left to tell anyone */
    }
  }
}

/**
 * Read one JSON request body under a size bound.
 *
 * The outcome is named rather than thrown so the handler can answer 400 with a
 * message that says which of the three failures happened — a body that is too
 * large, unreadable, or never finished.
 *
 * A body that breaks the bound or the clock is paused rather than destroyed:
 * destroying the request would take the response down with it, and the caller is
 * owed the 400 that says why. Pausing stops it from growing while the answer is
 * written; the server then closes the connection because the body was not read.
 *
 * @param req - the Node request.
 * @param limit - largest accepted body in bytes.
 * @returns `{ status: 'ok', value }` or `{ status: 'too-large' | 'invalid' | 'timeout' }`.
 */
export function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    const parts = []
    let size = 0
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    // A request that opens a body and never finishes it would hold the route forever.
    const timer = setTimeout(() => {
      finish({ status: 'timeout' })
      req.pause?.()
    }, READ_BODY_TIMEOUT_MS)
    timer.unref?.()
    try {
      req.on('data', (chunk) => {
        if (settled === true) return
        size += chunk.length
        if (size > limit) {
          finish({ status: 'too-large' })
          req.pause?.()
          return
        }
        parts.push(chunk)
      })
      req.on('end', () => {
        if (settled === true) return
        try {
          finish({ status: 'ok', value: JSON.parse(Buffer.concat(parts).toString('utf8')) })
        } catch {
          finish({ status: 'invalid' })
        }
      })
      req.on('error', () => finish({ status: 'invalid' }))
      req.on('aborted', () => finish({ status: 'invalid' }))
    } catch {
      finish({ status: 'invalid' })
    }
  })
}

/** Find the `}` that closes the object opened at `start`, skipping string contents. */
function balancedEnd(source, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** Decode one candidate object; anything unparsable or off-shape answers null. */
function parsePayload(candidate) {
  let value
  try {
    value = JSON.parse(candidate)
  } catch {
    return null
  }
  return normalizePayload(value)
}

/** The successful answer in the shape the route writes. */
function answerOf(parsed, route) {
  return {
    ok: true,
    items: parsed.items,
    background: parsed.background,
    model: { provider: route.provider, model: route.model },
  }
}

/**
 * Why an unusable answer was rejected, in the words the retry carries.
 *
 * Naming truncation separately matters: a cut-off answer needs a shorter one,
 * while a wrong-shaped answer needs the schema repeated.
 */
function rejectionOf(result) {
  return result.truncated
    ? 'the answer was cut off at the output limit before the JSON object ended'
    : 'the answer was not a JSON object of the shape {"background": string, "items": string[]} with at least one non-empty item'
}

/** The full option object for one model call. */
function callOptions(route, request, system, prompt, signal) {
  const options = {
    provider: route.provider,
    model: route.model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens: MAX_OUTPUT_TOKENS,
    signal,
  }
  if (request.wanted.reasoningEffort !== undefined) options.reasoningEffort = request.wanted.reasoningEffort
  return options
}

/**
 * Drive one stream to its answer text.
 *
 * Only `text-delta` carries the answer; reasoning deltas are the model thinking,
 * and block boundaries and usage describe framing rather than content. The
 * stream always ends with one terminal `finish`, and only `stop` and
 * `max-tokens` describe a call that produced output — everything else is a
 * failure the route reports instead of parsing.
 *
 * @returns `{ text, truncated, failure, aborted }`: `failure` is a readable
 *   string or null, and `aborted` means the call was cancelled rather than failed.
 */
async function collectAnswer(llm, options) {
  let text = ''
  let truncated = false
  try {
    for await (const chunk of llm.stream(options)) {
      const type = chunk?.type
      if (type === 'text-delta') {
        if (typeof chunk.text === 'string') text += chunk.text
        continue
      }
      if (type !== 'finish') continue
      const kind = chunk.reason?.kind
      if (kind === 'stop') return { text, truncated, failure: null, aborted: false }
      if (kind === 'max-tokens') {
        truncated = true
        return { text, truncated, failure: null, aborted: false }
      }
      // An aborted stream ends here rather than throwing, so the cancellation is
      // carried out with the outcome instead of being guessed from the failure code.
      return { text: '', truncated: false, failure: failureText(chunk.reason), aborted: kind === 'aborted' }
    }
  } catch (error) {
    return { text: '', truncated: false, failure: failureText(error), aborted: options.signal?.aborted === true }
  }
  // A stream that ended without its terminal chunk still delivered its text;
  // the answer check, not the framing, decides whether that text is usable.
  return { text, truncated, failure: null, aborted: false }
}

/**
 * The one-line failure a caller reads.
 *
 * The stable code comes first so a support question can be matched to it, the
 * message follows because it usually names the fix (a key, a quota, a context
 * window). Neither is interpreted: the route never routes on message text.
 */
function failureText(reason) {
  const failure = reason?.failure
  const code = typeof failure?.code === 'string' && failure.code !== '' ? failure.code : ''
  const message = typeof failure?.message === 'string' && failure.message !== '' ? failure.message : ''
  if (code !== '' && message !== '') return `${code}: ${message}`
  if (message !== '') return message
  if (code !== '') return code
  if (typeof reason?.kind === 'string' && reason.kind !== '') return `the model stream ended as ${reason.kind}`
  if (typeof reason?.message === 'string' && reason.message !== '') return reason.message
  return 'the model call failed'
}

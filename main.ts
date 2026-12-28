/**
 * alma-connect-doubao-plus — exposes the locally signed-in Doubao CLI
 * (`doubao acp serve`, package `@bytedance/doubao-cli`) as an Alma model
 * provider.
 *
 * The Alma counterpart of the DeepSeek Harness plugin
 * `dsh-connect-doubao-plus`: same zero-cookie ACP transport, same model roster
 * (read live from the CLI), same reasoning-effort axis, same per-conversation
 * CLI session reuse — re-shaped for Alma's provider contract.
 *
 * How a chat request travels:
 *
 *   Alma → provider `plugin:alma-connect-doubao-plus:doubao`
 *        → getSDKConfig() returns baseURL + a custom `fetch`
 *        → the fetch flattens the OpenAI transcript and drives one ACP turn
 *          (`session/prompt`) on a `doubao acp serve` subprocess
 *        → `session/update` chunks are re-emitted as OpenAI SSE deltas
 *          (agent text → `content`, thoughts and CLI tool steps →
 *          `reasoning_content`).
 *
 * The plugin never asks for an API key and never touches Doubao's web cookies.
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { AcpClient, AcpError, cliVersion, findCli } from './acp'
import { DoubaoTurnRunner, type ConversationState } from './chat'
import { readCliAuth } from './cli-status'
import { conversationKeyOf, effortFromBody, type ChatMessage } from './prompt'

const PROVIDER_ID = 'doubao'
const PROVIDER_NAME = 'Doubao (local CLI login)'
const STATE_STORAGE_KEY = 'conversation-sessions'

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000
const AUTH_CACHE_TTL_MS = 60 * 1000
const DEFAULT_MODEL_ID = '9'
const CONTEXT_WINDOW = 256_000
const MAX_OUTPUT_TOKENS = 8_192

interface DoubaoModel {
  id: string
  name: string
}

export async function activate(context: any): Promise<{ dispose(): void }> {
  const log = context.logger
  // The CLI's own tools (Read / Write / Bash) run in its session cwd, and the
  // plugin confines the paths it asks for to that root. Alma's plugin context
  // reports the server's launch directory (the install dir), which is not a
  // sensible place for the agent to work — the user's home directory is.
  // Override with DOUBAO_ACP_WORKDIR (or ALMA_DOUBAO_WORKDIR) if wanted.
  const cwd: string = (process.env.DOUBAO_ACP_WORKDIR ?? process.env.ALMA_DOUBAO_WORKDIR ?? '').trim() || homedir()

  const client = new AcpClient({
    workspaceRoot: cwd,
    logger: (message) => log.info(message),
  })

  const runner = new DoubaoTurnRunner(client, {
    load: async (): Promise<Record<string, ConversationState>> => {
      const stored = await context.storage.local.get(STATE_STORAGE_KEY, {})
      return stored !== null && typeof stored === 'object' ? stored : {}
    },
    save: async (state: Record<string, ConversationState>): Promise<void> => {
      await context.storage.local.set(STATE_STORAGE_KEY, state)
    },
  }, (message) => log.info(message))

  // -------------------------------------------------------------------------
  // model catalog (live from the CLI's `session/new` config options)
  // -------------------------------------------------------------------------

  let modelCache: { at: number; models: DoubaoModel[] } | undefined
  let modelsInflight: Promise<DoubaoModel[]> | undefined

  async function readCatalogFromCli(): Promise<DoubaoModel[]> {
    await client.ensureStarted()
    const session = await client.newSession(cwd)
    const configOptions = Array.isArray(session.configOptions) ? session.configOptions as Array<Record<string, unknown>> : []
    const modelOption = configOptions.find((option) => option.id === 'model')
    const rawOptions = Array.isArray(modelOption?.options) ? modelOption?.options as Array<Record<string, unknown>> : []
    const models: DoubaoModel[] = []
    for (const option of rawOptions) {
      const id = typeof option.value === 'string' ? option.value : undefined
      if (id === undefined || id === '') continue
      const name = typeof option.name === 'string' && option.name.trim() !== '' ? option.name.trim() : id
      models.push({ id, name })
    }
    if (models.length === 0) {
      // Older CLI builds publish the roster under `models.availableModels` only.
      const available = ((session.models as Record<string, unknown> | undefined)?.availableModels ?? []) as Array<Record<string, unknown>>
      for (const item of available) {
        const id = typeof item.modelId === 'string' ? item.modelId : undefined
        if (id === undefined || id === '') continue
        models.push({ id, name: typeof item.name === 'string' && item.name !== '' ? item.name : id })
      }
    }
    if (models.length === 0) throw new Error('豆包 CLI 没有返回任何模型')
    return models
  }

  async function loadModels(force: boolean): Promise<DoubaoModel[]> {
    if (!force && modelCache !== undefined && Date.now() - modelCache.at < MODEL_CACHE_TTL_MS) return modelCache.models
    if (modelsInflight !== undefined) return modelsInflight
    modelsInflight = (async () => {
      const models = await readCatalogFromCli()
      modelCache = { at: Date.now(), models }
      return models
    })()
    try {
      return await modelsInflight
    } finally {
      modelsInflight = undefined
    }
  }

  function toAlmaModel(model: DoubaoModel): Record<string, unknown> {
    return {
      id: model.id,
      name: model.name,
      description: `通过豆包 CLI（ACP）· 模型 ID ${model.id}`,
      contextWindow: CONTEXT_WINDOW,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      capabilities: {
        streaming: true,
        functionCalling: false,
        vision: true,
        reasoning: true,
      },
    }
  }

  async function listModels(force: boolean): Promise<Record<string, unknown>[]> {
    let models: DoubaoModel[] = []
    try {
      models = await loadModels(force)
    } catch (error) {
      log.warn(`Doubao model list unavailable: ${describe(error)}`)
      models = modelCache?.models ?? []
    }
    return models.map(toAlmaModel)
  }

  // -------------------------------------------------------------------------
  // login status (the CLI owns its own login)
  // -------------------------------------------------------------------------

  let authCache: { at: number; status: Awaited<ReturnType<typeof readCliAuth>> } | undefined
  let authInflight: Promise<Awaited<ReturnType<typeof readCliAuth>>> | undefined

  async function cliAuth(force = false): Promise<Awaited<ReturnType<typeof readCliAuth>>> {
    if (!force && authCache !== undefined && Date.now() - authCache.at < AUTH_CACHE_TTL_MS) return authCache.status
    if (authInflight !== undefined) return authInflight
    authInflight = readCliAuth().then((status) => {
      authCache = { at: Date.now(), status }
      return status
    }).finally(() => { authInflight = undefined })
    return authInflight
  }

  // -------------------------------------------------------------------------
  // the `fetch` the openai-compatible client will use
  // -------------------------------------------------------------------------

  async function doubaoFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (!url.includes('/chat/completions')) {
      // Nothing else is expected from the openai-compatible client; forward so
      // an unexpected call fails with its own real error rather than ours.
      return fetch(input as any, init)
    }

    let body: Record<string, unknown>
    try {
      const raw = await readBodyText(input, init)
      body = JSON.parse(raw) as Record<string, unknown>
    } catch (error) {
      return openAiError(400, 'invalid_request', `could not parse the chat request: ${describe(error)}`)
    }

    const messages = Array.isArray(body.messages) ? body.messages as ChatMessage[] : []
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : ''
    const modelId = requestedModel === '' ? DEFAULT_MODEL_ID : requestedModel
    const stream = body.stream !== false
    const effort = effortFromBody(body.reasoning_effort)
    const convKey = conversationKeyOf(body, messages)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined

    const runOptions = {
      convKey,
      messages,
      modelId,
      effort,
      cwd,
      signal,
    }

    if (!stream) {
      try {
        const result = await runner.run(runOptions)
        return new Response(JSON.stringify({
          id: `chatcmpl-${randomUUID().replace(/-/g, '')}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: result.text,
              ...(result.reasoning === '' ? {} : { reasoning_content: result.reasoning }),
            },
            finish_reason: 'stop',
          }],
          usage: usageOf(result.promptTokens, result.completionTokens),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      } catch (error) {
        return errorResponse(error)
      }
    }

    return streamResponse(runOptions, modelId)
  }

  async function streamResponse(runOptions: Parameters<DoubaoTurnRunner['run']>[0], modelId: string): Promise<Response> {
    const encoder = new TextEncoder()
    const id = `chatcmpl-${randomUUID().replace(/-/g, '')}`
    const created = Math.floor(Date.now() / 1000)
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}): string => (
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelId,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra,
      })}\n\n`
    )

    const channel = new EventChannel()
    let settled = false
    let failure: unknown = null
    const turn = runner.run({
      ...runOptions,
      callbacks: {
        onText: (text) => channel.push(chunk({ content: text })),
        onThinking: (text) => channel.push(chunk({ reasoning_content: text })),
        onEvent: (message) => log.info(message),
      },
    }).then(
      (result) => { settled = true; return result },
      (error) => { settled = true; failure = error; return undefined },
    ).finally(() => channel.signal())

    // Hold the HTTP response until the turn shows its first output, completes,
    // or fails — so a failure that happens before any token is emitted is a
    // real HTTP error Alma can show, not a mysterious broken stream.
    while (!settled && !channel.hasPending()) {
      await channel.waitForItem()
    }
    if (failure !== null) {
      void turn.catch(() => {})
      return errorResponse(failure)
    }

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(chunk({ role: 'assistant' })))
        channel.attach((line) => {
          try { controller.enqueue(encoder.encode(line)) } catch { /* stream already closed */ }
        })
        void turn.then((result) => {
          if (result !== undefined) {
            controller.enqueue(encoder.encode(chunk({}, 'stop', {
              usage: usageOf(result.promptTokens, result.completionTokens),
            })))
          } else {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: {
              message: describe(failure),
              type: 'doubao_error',
              code: errorCodeOf(failure),
            } })}\n\n`))
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          try { controller.close() } catch { /* already closed */ }
        })
      },
    })

    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  }

  // -------------------------------------------------------------------------
  // provider registration
  // -------------------------------------------------------------------------

  const registration = context.providers.register({
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    authType: 'none',
    sdkType: 'openai-compatible',
    description: 'Models from the Doubao CLI signed in on this machine (ACP transport). No API key needed.',

    async isAuthenticated(): Promise<boolean> {
      try {
        const status = await cliAuth()
        return status.loggedIn
      } catch {
        return false
      }
    },

    /**
     * "Sign in" here means: the CLI's own login is valid right now. Logging the
     * CLI in is done by the user with `doubao login` — this plugin never starts
     * a login flow and never logs the CLI out.
     */
    async authenticate(): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
      modelCache = undefined
      const status = await cliAuth(true)
      if (!status.installed) {
        return {
          success: false,
          error: '未找到豆包 CLI（@bytedance/doubao-cli）。请在终端执行 `npm i -g @bytedance/doubao-cli && doubao login` 后再试。',
        }
      }
      if (!status.loggedIn) {
        return { success: false, error: `豆包 CLI 尚未登录（${status.detail}）。请在终端执行 \`doubao login\` 扫码后再试。` }
      }
      try {
        const models = await loadModels(true)
        context.ui?.showNotification?.(`Doubao connected: ${models.length} models available`, { type: 'success' })
        return { success: true }
      } catch (error) {
        return { success: false, error: describe(error) }
      }
    },

    /** Only this plugin's own caches are dropped — the CLI login is not touched. */
    async logout(): Promise<void> {
      modelCache = undefined
      authCache = undefined
    },

    getModels(): Promise<Record<string, unknown>[]> {
      return listModels(false)
    },

    fetchModels(): Promise<Record<string, unknown>[]> {
      modelCache = undefined
      return listModels(true)
    },

    async getSDKConfig(): Promise<unknown> {
      return {
        apiKey: 'doubao-cli',
        baseURL: 'http://127.0.0.1/doubao-cli/v1',
        headers: {},
        fetch: doubaoFetch,
      }
    },
  })

  // -------------------------------------------------------------------------
  // commands
  // -------------------------------------------------------------------------

  const statusCommand = context.commands.register('status', {
    title: 'Doubao: connection status',
    description: 'Show how the plugin finds the Doubao CLI, its login state, the model roster and remembered sessions',
    handler: async () => {
      const exe = findCli()
      const status = await cliAuth(true)
      let models: string
      try {
        const list = await loadModels(true)
        models = `OK — ${list.length} models`;
      } catch (error) {
        models = `FAILED — ${describe(error)}`
      }
      const sessions = await runner.size().catch(() => -1)
      const report = [
        `cli: ${exe ?? '(not found)'}${exe === undefined ? '' : ` (${cliVersion() ?? 'version unknown'})`}`,
        `login: ${status.loggedIn ? 'OK' : 'NOT LOGGED IN'} — ${status.detail}`,
        `transport: ACP (doubao acp serve, zero cookies)`,
        `workspace: ${cwd}`,
        `models: ${models}`,
        `remembered CLI sessions: ${sessions < 0 ? '-' : sessions}`,
        `agent info: ${JSON.stringify(client.agent ?? null)}`,
      ].join('\n')
      log.info(`Doubao status:\n${report}`)
      context.ui?.showNotification?.(`Doubao\n${report}`, {
        type: status.loggedIn && models.startsWith('OK') ? 'success' : 'warning',
        duration: 15_000,
      })
      return report
    },
  })

  const enableCommand = context.commands.register('enableModels', {
    title: 'Doubao: fetch models and enable them in Alma',
    description: 'Refresh the Doubao CLI model list and tick every model in Alma so it appears in the model chooser',
    handler: async () => {
      const models = await loadModels(true)
      const modelStrings = models.map((model) => model.id)
      const base = await almaApiBase()
      try {
        const response = await fetch(`${base}/api/providers/plugin:${context.id}:${PROVIDER_ID}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ models: modelStrings }),
        })
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          throw new Error(`HTTP ${response.status} ${text.slice(0, 200)}`)
        }
      } catch (error) {
        const message = `Fetched ${models.length} models, but enabling them through ${base} failed: ${describe(error)}`
        log.warn(message)
        context.ui?.showNotification?.(message, { type: 'warning', duration: 12_000 })
        return { models: modelStrings, enabled: false, error: describe(error) }
      }
      context.ui?.showNotification?.(`Enabled ${models.length} Doubao models in Alma`, { type: 'success' })
      return { models: modelStrings, enabled: true }
    },
  })

  const resetCommand = context.commands.register('resetSessions', {
    title: 'Doubao: forget remembered CLI sessions',
    description: 'Drop the conversation → Doubao CLI session map; the next message of each conversation starts a fresh CLI session',
    handler: async () => {
      const cleared = await runner.resetAll()
      context.ui?.showNotification?.(`Cleared ${cleared} Doubao CLI session mapping(s)`, { type: 'info' })
      return { cleared }
    },
  })

  log.info(`alma-connect-doubao-plus ready (provider id: plugin:${context.id}:${PROVIDER_ID})`)

  return {
    dispose() {
      try {
        registration.dispose()
      } catch (error) {
        log.warn(`provider dispose failed: ${describe(error)}`)
      }
      statusCommand.dispose()
      enableCommand.dispose()
      resetCommand.dispose()
      client.stop()
    },
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error: unknown): string {
  if (error instanceof AcpError) return error.code
  return 'doubao_error'
}

function errorStatusOf(error: unknown): number {
  if (error instanceof AcpError) {
    if (error.status >= 400 && error.status < 600) return error.status
  }
  return 502
}

function errorResponse(error: unknown): Response {
  return openAiError(errorStatusOf(error), errorCodeOf(error), describe(error))
}

function openAiError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: 'doubao_error', code } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function usageOf(promptTokens: number, completionTokens: number): Record<string, number> {
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}

async function readBodyText(input: string | URL | Request, init?: RequestInit): Promise<string> {
  const body = init?.body
  if (body !== undefined && body !== null) {
    if (typeof body === 'string') return body
    if (body instanceof Uint8Array) return new TextDecoder().decode(body)
    if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
    if (typeof (body as { text?: unknown }).text === 'function') return await (body as { text(): Promise<string> }).text()
    return String(body)
  }
  if (typeof Request !== 'undefined' && input instanceof Request) return await input.text()
  return ''
}

/**
 * Small ordered buffer between the ACP turn and the HTTP stream: lets the
 * handler hold the response until the first event (or completion / failure),
 * then replay what arrived and forward everything after it.
 */
class EventChannel {
  private buffer: string[] = []
  private listener: ((line: string) => void) | null = null
  private wake: (() => void) | null = null

  push(line: string): void {
    if (this.listener !== null) this.listener(line)
    else this.buffer.push(line)
    this.signal()
  }

  hasPending(): boolean {
    return this.buffer.length > 0
  }

  attach(listener: (line: string) => void): void {
    this.listener = listener
    const pending = this.buffer
    this.buffer = []
    for (const line of pending) listener(line)
  }

  signal(): void {
    if (this.wake !== null) {
      const wake = this.wake
      this.wake = null
      wake()
    }
  }

  waitForItem(): Promise<void> {
    return new Promise((resolve) => { this.wake = resolve })
  }
}

/** Where Alma's own HTTP API is listening, so a command can enable models directly. */
async function almaApiBase(): Promise<string> {
  const candidates = [process.env.ALMA_PORT, process.env.ALMA_SERVER_PORT, '23001'].filter(
    (port): port is string => typeof port === 'string' && port.trim() !== '',
  )
  for (const port of candidates) {
    const base = `http://127.0.0.1:${port.trim()}`
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) })
      if (response.ok) return base
    } catch {}
  }
  return `http://127.0.0.1:${candidates[0].trim()}`
}

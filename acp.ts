/**
 * Native ACP (Agent Client Protocol) client for alma-connect-doubao-plus.
 *
 * Speaks JSON-RPC 2.0 over stdio to ByteDance's official Doubao CLI
 * (`doubao acp serve`, package `@bytedance/doubao-cli`). This is the
 * zero-cookie transport: turns never touch web cookies, device fingerprints or
 * the `/chat/completion` reverse-proxy wire, which is the main source of the
 * `710022004` risk-control rejection. The CLI owns its own login
 * (`doubao login`), its own session history, and executes its tools locally.
 *
 * Ported (trimmed) from `dsh-connect-doubao-plus`'s `doubao-acp.ts`
 * (MIT, © 2026 Wahwayhale / Chsw-CC), keeping the same hardening:
 * monotonic-deadline idle reclaim, continuous stderr drain, workspace-root
 * path sandbox, concurrent-start merge, per-process session open tracking.
 *
 * Line protocol (newline-delimited JSON):
 *   request        {jsonrpc:"2.0", id, method, params}
 *   response       {jsonrpc:"2.0", id, result} | {jsonrpc:"2.0", id, error}
 *   notification   {jsonrpc:"2.0", method, params}            (no id)
 *   server request {jsonrpc:"2.0", id, method, params}         (needs our reply)
 */
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'

/** Default idle reclaim window for the CLI subprocess (ms). */
export const ACP_IDLE_EXIT_MS = 30 * 60 * 1000
/** Single-request default timeout (ms); prompt turns carry their own. */
export const ACP_DEFAULT_TIMEOUT_MS = 120_000
/** spawn → initialize handshake budget (ms). */
export const ACP_START_TIMEOUT_MS = 30_000
/** Hard ceiling for one prompt turn (ms). */
export const ACP_TURN_HARD_MS = 12 * 60 * 60 * 1000

export type AcpErrorCode =
  | 'acp_cli_missing'
  | 'acp_unavailable'
  | 'acp_exit'
  | 'acp_timeout'
  | 'acp_login_required'
  | 'acp_invalid_params'
  | 'acp_runtime_gone'
  | 'acp_error'
  | 'acp_stopped'

export class AcpError extends Error {
  readonly code: AcpErrorCode
  readonly status: number
  readonly acpCode?: number | undefined

  constructor(message: string, code: AcpErrorCode = 'acp_error', status = 502, acpCode?: number) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.status = status
    this.acpCode = acpCode
  }
}

/**
 * Locate the official Doubao CLI executable.
 *
 * Probed in order: explicit override → `DOUBAO_CLI_PATH` → the runtime
 * downloader's app-support dir (`doubao_cli/app/current/…`) → the npm global
 * bin → a PATH scan. The first existing match wins.
 */
export function findCli(explicit?: string): string | undefined {
  const candidates: string[] = []
  if (explicit !== undefined && explicit !== '') candidates.push(explicit)
  const env = (process.env.DOUBAO_CLI_PATH ?? '').trim()
  if (env !== '') candidates.push(env)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    if (local !== undefined && local !== '') candidates.push(join(local, 'doubao_cli', 'app', 'current', 'doubao.exe'))
    const appData = process.env.APPDATA
    if (appData !== undefined && appData !== '') candidates.push(join(appData, 'npm', 'doubao.exe'), join(appData, 'npm', 'doubao.cmd'))
    candidates.push(...pathScanCandidates(['doubao.exe', 'doubao.cmd']))
  } else if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'doubao_cli', 'app', 'current', 'doubao'))
    candidates.push(join(home, '.npm-global', 'bin', 'doubao'), '/usr/local/bin/doubao', '/opt/homebrew/bin/doubao')
    candidates.push(...pathScanCandidates(['doubao']))
  } else {
    const data = process.env.XDG_DATA_HOME ?? join(home, '.local', 'share')
    candidates.push(join(data, 'doubao_cli', 'app', 'current', 'doubao'))
    candidates.push(join(home, '.npm-global', 'bin', 'doubao'), '/usr/local/bin/doubao', join(home, '.local', 'bin', 'doubao'))
    candidates.push(...pathScanCandidates(['doubao']))
  }
  for (const path of candidates) {
    if (path !== '' && existsSync(path)) return path
  }
  return undefined
}

/** Scan each directory on PATH for any of `names` (absolute paths only). */
function pathScanCandidates(names: readonly string[]): string[] {
  const pathVar = process.env.PATH ?? ''
  const dirs = pathVar.split(process.platform === 'win32' ? ';' : ':').filter((d) => d !== '')
  const out: string[] = []
  for (const dir of dirs) {
    for (const name of names) out.push(join(dir, name))
  }
  return out
}

export function cliAvailable(explicit?: string): boolean {
  return findCli(explicit) !== undefined
}

/** `doubao --version` first line, or undefined. */
export function cliVersion(explicit?: string): string | undefined {
  const exe = findCli(explicit)
  if (exe === undefined) return undefined
  try {
    const out = execFileSync(exe, ['--version'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      ...(isBatchFile(exe) ? { shell: true } : {}),
    })
    const line = out.trim().split('\n')[0]
    return line === undefined || line.trim() === '' ? undefined : line.trim()
  } catch {
    return undefined
  }
}

function isBatchFile(exe: string): boolean {
  return /\.(cmd|bat)$/i.test(exe)
}

/** Map a JSON-RPC error object onto an AcpError with a stable code. */
export function translateAcpError(error: { code?: number; message?: string } | undefined | null): AcpError {
  const message = String(error?.message ?? 'unknown ACP error')
  const code = error?.code
  const low = message.toLowerCase()
  if (low.includes('authentication required') || low.includes('not logged in') || message.includes('登录')) {
    return new AcpError(
      '豆包 CLI 尚未登录：请在终端执行 `doubao login` 扫码后再试（CLI 登录与网页 Cookie 是两套身份）。',
      'acp_login_required',
      401,
      code,
    )
  }
  if (code === -32602) {
    return new AcpError(`豆包 CLI 拒绝了参数：${message}`, 'acp_invalid_params', 400, code)
  }
  if (low.includes('auth_unavailable') || message.includes('运行时与共享服务') || message.includes('共享服务断开')) {
    return new AcpError(`豆包 CLI 共享运行时断开：${message}`, 'acp_runtime_gone', 502, code)
  }
  return new AcpError(`豆包 CLI 报错：${message}${code === undefined ? '' : `（${code}）`}`, 'acp_error', 502, code)
}

interface PendingEntry {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout | null
}

export interface AcpClientOptions {
  exe?: string
  idleMs?: number
  permission?: 'allow_once' | 'deny'
  workspaceRoot?: string
  logger?: (message: string) => void
  /** Override the spawn args (tests substitute a fake agent). */
  args?: string[]
  /** Extra environment for the subprocess (merged over process.env). */
  env?: Record<string, string>
}

type UpdateListener = (params: Record<string, unknown>) => void
type ActivityListener = (sessionId: string | null) => void

const UNHANDLED = Symbol('unhandled')

export class AcpClient {
  readonly exe: string | undefined
  private readonly args: string[]
  private readonly idleMs: number
  private readonly permission: 'allow_once' | 'deny'
  private readonly workspaceRoot: string
  private readonly logger: (message: string) => void
  private readonly env: Record<string, string> | undefined

  private child: ChildProcessWithoutNullStreams | null = null
  private starting: Promise<void> | null = null
  private initialized = false
  private agentInfo: Record<string, unknown> | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingEntry>()
  private readonly updateListeners = new Set<UpdateListener>()
  private readonly activityListeners = new Set<ActivityListener>()
  private readonly openSessions = new Set<string>()
  private buffer = ''
  private lastStderr = ''
  private idleDeadline: number | null = null
  private watchdog: NodeJS.Timeout | null = null

  constructor(options: AcpClientOptions = {}) {
    this.exe = options.exe ?? findCli()
    this.args = options.args ?? ['acp', 'serve']
    this.idleMs = options.idleMs ?? ACP_IDLE_EXIT_MS
    this.permission = options.permission ?? 'allow_once'
    this.workspaceRoot = options.workspaceRoot ?? process.cwd()
    this.logger = options.logger ?? (() => {})
    this.env = options.env
  }

  get agent(): Record<string, unknown> | null {
    return this.agentInfo
  }

  get running(): boolean {
    return this.child !== null && this.initialized
  }

  async ensureStarted(): Promise<this> {
    if (this.child !== null && this.initialized) {
      this.touch()
      return this
    }
    if (this.exe === undefined) {
      throw new AcpError(
        '未找到豆包 CLI（@bytedance/doubao-cli）。执行 `npm i -g @bytedance/doubao-cli && doubao login`，或设置 DOUBAO_CLI_PATH。',
        'acp_cli_missing',
        503,
      )
    }
    if (this.starting !== null) {
      await this.starting
      return this
    }
    const start = this.#start().finally(() => {
      if (this.starting === start) this.starting = null
    })
    this.starting = start
    await start
    return this
  }

  async #start(): Promise<void> {
    const exe = this.exe as string
    const child = spawn(exe, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(isBatchFile(exe) ? { shell: true } : {}),
      ...(this.env === undefined ? {} : { env: { ...process.env, ...this.env } }),
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(child, chunk))
    child.stdout.on('end', () => this.onGone(child, 'stdout end'))
    child.stderr.setEncoding('utf8')
    // Drain stderr continuously so a chatty CLI never blocks on a full pipe.
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim()
      if (text !== '' && !text.includes('正在拉取')) this.lastStderr = text.slice(0, 500)
    })
    child.on('error', (error) => this.onGone(child, `spawn error: ${error.message}`))
    child.on('exit', (code) => this.onGone(child, `exit code ${code}`))
    try {
      const res = await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'alma-connect-doubao-plus', version: '1.0.0' },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      }, ACP_START_TIMEOUT_MS)
      this.initialized = true
      this.agentInfo = (res.agentInfo as Record<string, unknown>) ?? null
      this.logger(`[acp] initialized ${JSON.stringify(this.agentInfo)}`)
      this.touch()
    } catch (error) {
      if (this.child === child) this.stop()
      throw error
    }
  }

  private onStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    this.buffer += chunk
    let boundary = this.buffer.indexOf('\n')
    while (boundary !== -1) {
      const line = this.buffer.slice(0, boundary).trim()
      this.buffer = this.buffer.slice(boundary + 1)
      if (line !== '') this.dispatch(line)
      boundary = this.buffer.indexOf('\n')
    }
  }

  private onGone(child: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.child !== child) return
    const pending = [...this.pending.values()]
    this.pending.clear()
    this.child = null
    this.initialized = false
    this.openSessions.clear()
    for (const entry of pending) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(new AcpError(
        `豆包 CLI 进程退出（${reason}）${this.lastStderr === '' ? '' : `: ${this.lastStderr}`}`,
        'acp_exit',
        502,
      ))
    }
  }

  private dispatch(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const method = msg.method as string | undefined
    const id = msg.id as number | undefined
    if (method !== undefined && id !== undefined && id !== null) {
      // Server → client request: must reply.
      this.activity((msg.params as Record<string, unknown> | undefined)?.sessionId as string ?? null)
      void this.serveRequest(method, (msg.params as Record<string, unknown>) ?? {}).then(
        (result) => this.send({ jsonrpc: '2.0', id, result: result === UNHANDLED ? null : result }),
        (error) => this.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: (error as Error).message ?? String(error) },
        }),
      )
      return
    }
    if (method !== undefined) {
      this.activity((msg.params as Record<string, unknown> | undefined)?.sessionId as string ?? null)
      for (const listener of [...this.updateListeners]) {
        try {
          listener((msg.params as Record<string, unknown>) ?? {})
        } catch { /* listener errors must not break the protocol */ }
      }
      return
    }
    // Client → server response.
    if (id === undefined || id === null) return
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    if (entry.timer !== null) clearTimeout(entry.timer)
    this.activity(null)
    const err = msg.error as { code?: number; message?: string } | undefined
    if (err !== undefined && err !== null) entry.reject(translateAcpError(err))
    else entry.resolve((msg.result as Record<string, unknown>) ?? {})
  }

  private async serveRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'session/request_permission') {
      if (this.permission === 'deny') return { outcome: { outcome: 'cancelled' } }
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
    }
    if (method === 'fs/read_text_file') {
      const raw = String(params.path ?? '')
      if (raw === '') throw new Error('fs/read_text_file missing path')
      const path = this.sandboxPath(raw)
      let text = readFileSync(path, 'utf8')
      const line = params.line
      const limit = params.limit
      const hasLine = typeof line === 'number' && line > 1
      const hasLimit = typeof limit === 'number' && limit > 0
      if (hasLine || hasLimit) {
        const lines = text.split('\n')
        const start = hasLine ? Math.max(0, (line as number) - 1) : 0
        const end = hasLimit ? start + (limit as number) : undefined
        text = lines.slice(start, end).join('\n')
      }
      return { content: text }
    }
    if (method === 'fs/write_text_file') {
      const raw = String(params.path ?? '')
      if (raw === '') throw new Error('fs/write_text_file missing path')
      const target = this.sandboxPath(raw)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, String(params.content ?? ''), 'utf8')
      return null
    }
    return UNHANDLED
  }

  /**
   * Confine a CLI-requested path inside the workspace root: lexical boundary
   * check first, then a realpath check so a symlink cannot smuggle a read or
   * write outside.
   */
  private sandboxPath(raw: string): string {
    const root = resolve(this.workspaceRoot)
    const resolved = resolve(isAbsolute(raw) ? raw : join(root, raw))
    const rootWithSep = root.endsWith(sep) ? root : root + sep
    if (resolved !== root && !resolved.startsWith(rootWithSep)) {
      throw new Error(`path ${raw} is outside the workspace root ${root}`)
    }
    let rootReal: string
    try {
      rootReal = realpathSync(root)
    } catch {
      return resolved
    }
    const rootRealWithSep = rootReal.endsWith(sep) ? rootReal : rootReal + sep
    let candidate = resolved
    while (!existsSync(candidate)) {
      const parent = resolve(candidate, '..')
      if (parent === candidate) break
      candidate = parent
    }
    let candidateReal: string
    try {
      candidateReal = realpathSync(candidate)
    } catch {
      throw new Error(`path ${raw} could not be resolved inside the workspace root ${root}`)
    }
    if (candidateReal !== rootReal && !candidateReal.startsWith(rootRealWithSep)) {
      throw new Error(`path ${raw} resolves outside the workspace root ${root} (symlink escape)`)
    }
    return resolved
  }

  private send(obj: Record<string, unknown>): boolean {
    const child = this.child
    if (child === null || child.stdin.writable === false) return false
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`)
      return true
    } catch {
      return false
    }
  }

  private activity(sessionId: string | null): void {
    this.touch()
    for (const listener of [...this.activityListeners]) {
      try {
        listener(sessionId)
      } catch { /* ignore */ }
    }
  }

  /** Monotonic-deadline idle watchdog (no per-chunk Timer leak). */
  private touch(): void {
    this.idleDeadline = Date.now() + this.idleMs
    if (this.watchdog === null) {
      this.watchdog = setInterval(() => this.checkIdle(), 5_000)
      this.watchdog.unref?.()
    }
  }

  private checkIdle(): void {
    if (this.idleDeadline === null) {
      if (this.watchdog !== null) {
        clearInterval(this.watchdog)
        this.watchdog = null
      }
      return
    }
    if (Date.now() < this.idleDeadline) return
    // An in-flight RPC owns its own timeout — never reclaim a running turn.
    if (this.pending.size > 0) return
    this.stop()
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = ACP_DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const child = this.child
    if (child === null || child.stdin.writable === false) {
      return Promise.reject(new AcpError('豆包 CLI 进程不可用', 'acp_unavailable', 502))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id)
        reject(new AcpError(`豆包 CLI 在 ${Math.round(timeoutMs / 1000)} 秒内没有完成 ${method}`, 'acp_timeout', 504))
      }, timeoutMs) : null
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      const sent = this.send({ jsonrpc: '2.0', id, method, params })
      if (!sent) {
        this.pending.delete(id)
        if (timer !== null) clearTimeout(timer)
        reject(new AcpError('豆包 CLI 进程不可用', 'acp_unavailable', 502))
        return
      }
      this.touch()
    })
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  onUpdate(listener: UpdateListener): () => void {
    this.updateListeners.add(listener)
    return () => this.updateListeners.delete(listener)
  }

  /** Activity listeners receive the originating sessionId (or null for protocol-level). */
  onActivity(listener: ActivityListener): () => void {
    this.activityListeners.add(listener)
    return () => this.activityListeners.delete(listener)
  }

  async newSession(cwd: string): Promise<Record<string, unknown>> {
    await this.ensureStarted()
    const res = await this.request('session/new', { cwd: cwd || process.cwd(), mcpServers: [] }, 60_000)
    const sid = res.sessionId
    if (typeof sid === 'string' && sid !== '') this.openSessions.add(sid)
    return res
  }

  /**
   * Revive an existing session across processes. The CLI refuses to
   * `session/load` a session already open in this process (`-32901 busy`), so
   * a session in openSessions is treated as already live.
   *
   * NOTE: the CLI replays the session's history as `session/update`
   * notifications while loading — callers must ignore updates until they have
   * sent their own prompt.
   */
  async loadSession(sessionId: string, cwd: string): Promise<Record<string, unknown>> {
    await this.ensureStarted()
    if (this.openSessions.has(sessionId)) {
      this.touch()
      return { sessionId, alreadyOpen: true }
    }
    const res = await this.request('session/load', { sessionId, cwd: cwd || process.cwd(), mcpServers: [] }, 60_000)
    this.openSessions.add(sessionId)
    return res
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<Record<string, unknown>> {
    return this.request('session/set_config_option', { sessionId, configId, value })
  }

  async prompt(sessionId: string, text: string, timeoutMs = ACP_TURN_HARD_MS): Promise<Record<string, unknown>> {
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs)
  }

  /** `session/cancel` is a notification, not a request. */
  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId })
  }

  stop(): void {
    this.idleDeadline = null
    if (this.watchdog !== null) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
    const child = this.child
    this.child = null
    this.initialized = false
    this.openSessions.clear()
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(new AcpError('豆包 CLI 已停止', 'acp_stopped', 502))
    }
    if (child !== null) {
      try { child.stdin.end() } catch { /* already gone */ }
      try { child.kill() } catch { /* already gone */ }
    }
  }
}

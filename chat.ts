/**
 * One Doubao chat turn over the ACP client, plus the per-conversation session
 * bookkeeping that makes turns of the same Alma thread continue each other.
 *
 * Design (adapted from `dsh-connect-doubao-plus`'s `doubao-acp-chat.ts`):
 *
 *   - Each Alma conversation (identified by `prompt_cache_key` when Alma sends
 *     one, otherwise by a hash of system prompt + opening user message) gets
 *     ONE Doubao CLI session, so the CLI keeps the history on its side.
 *   - A turn that continues that session sends only the NEW messages (the
 *     delta); a turn that cannot continue it (first turn, edited/compacted
 *     transcript, a session the CLI refused to reload) opens a fresh session
 *     and sends the whole flattened transcript.
 *   - Turns of one conversation are serialised: the CLI must never receive two
 *     overlapping prompts on the same session.
 *   - The CLI's own agentic steps (`tool_call` / `plan` updates) are surfaced
 *     as reasoning text — they are never OpenAI `tool_calls`, because the
 *     outer model cannot choose or parameterise the CLI's tools.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AcpError, type AcpClient } from './acp'
import {
  buildPrompt, estimateTokens, fitTranscript, lastUserImages,
  type ChatMessage, type InboundImage,
} from './prompt'

/** How many messages the CLI session has seen (assistant reply included). */
export interface ConversationState {
  sessionId: string
  count: number
}

export interface StatePersistence {
  load(): Promise<Record<string, ConversationState>>
  save(state: Record<string, ConversationState>): Promise<void>
}

export interface TurnCallbacks {
  onText?: (text: string) => void
  onThinking?: (text: string) => void
  onEvent?: (message: string) => void
}

export interface RunTurnArgs {
  convKey: string
  messages: ChatMessage[]
  modelId: string
  effort?: string
  cwd: string
  signal?: AbortSignal
  callbacks?: TurnCallbacks
}

export interface RunTurnResult {
  text: string
  reasoning: string
  promptTokens: number
  completionTokens: number
}

/** Map `session/update` notifications into concise step lines for reasoning. */
export function createAcpStepFormatter(): (update: Record<string, unknown>) => string | null {
  const names = new Map<string, string>()
  const lastState = new Map<string, 'pending' | 'in_progress' | 'completed' | 'failed'>()
  return (update: Record<string, unknown>): string | null => {
    if (update === null || typeof update !== 'object') return null
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
      const title = typeof update.title === 'string' ? update.title.trim() : ''
      const toolKind = typeof update.kind === 'string' ? update.kind.trim() : ''
      if (title !== '') names.set(callId, title)
      else if (toolKind !== '' && !names.has(callId)) names.set(callId, toolKind)
      const name = names.get(callId) ?? ''
      if (name === '') return null
      const statusRaw = typeof update.status === 'string' ? update.status : undefined
      const state = statusRaw === 'failed' ? 'failed'
        : statusRaw === 'completed' ? 'completed'
          : statusRaw === 'pending' ? 'pending'
            : statusRaw === undefined ? lastState.get(callId)
              : 'in_progress'
      if (state === undefined) return null
      if (lastState.get(callId) === state) return null
      lastState.set(callId, state)
      const mark = state === 'failed' ? '❌' : state === 'completed' ? '✅' : state === 'pending' ? '⏳' : '🔧'
      const label = state === 'failed' ? '失败' : state === 'completed' ? '完成' : state === 'pending' ? '等待执行' : '执行中'
      return `${mark} 工具${label}：${name}\n`
    }
    if (kind === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : []
      if (entries.length === 0) return null
      const lines = entries.slice(0, 8).map((entry) => {
        const row = (entry ?? {}) as Record<string, unknown>
        const content = typeof row.content === 'string' ? row.content : ''
        const done = row.status === 'completed'
        return `- [${done ? 'x' : ' '}] ${content}`
      })
      const more = entries.length > 8 ? `\n- …等共 ${entries.length} 项` : ''
      return `📋 计划更新（${entries.length} 项）：\n${lines.join('\n')}${more}\n`
    }
    return null
  }
}

/**
 * Write attached images into the CLI's workspace so its own Read tool can open
 * them, and return the prompt hint naming the files.
 */
export function stageImages(
  images: readonly InboundImage[],
  cwd: string,
  logger: (message: string) => void,
): { hint: string; cleanup: () => void } {
  if (images.length === 0) return { hint: '', cleanup: () => {} }
  const dir = join(cwd, '.alma-doubao-inbound')
  const paths: string[] = []
  try {
    mkdirSync(dir, { recursive: true })
    for (const image of images) {
      const file = join(dir, `${randomUUID()}.${image.ext || 'png'}`)
      writeFileSync(file, image.bytes)
      paths.push(file)
    }
  } catch (error) {
    logger(`could not stage ${images.length} image(s): ${(error as Error).message}`)
    for (const p of paths) { try { rmSync(p, { force: true }) } catch { /* best effort */ } }
    return { hint: '', cleanup: () => {} }
  }
  const hint = '\n\n[用户附带了以下图片，请先用 Read 工具逐一读取并分析，再回答：'
    + paths.map((p) => `\n- ${p}`).join('') + ']'
  return {
    hint,
    cleanup: () => {
      for (const p of paths) {
        try { rmSync(p, { force: true }) } catch { /* best effort */ }
      }
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    },
  }
}

export class DoubaoTurnRunner {
  private states: Record<string, ConversationState> | null = null
  private readonly locks = new Map<string, Promise<void>>()

  constructor(
    private readonly client: AcpClient,
    private readonly persistence: StatePersistence,
    private readonly logger: (message: string) => void,
  ) {}

  private async stateMap(): Promise<Record<string, ConversationState>> {
    if (this.states === null) {
      try {
        const loaded = await this.persistence.load()
        this.states = loaded !== null && typeof loaded === 'object' ? loaded : {}
      } catch (error) {
        this.logger(`could not load the conversation map: ${(error as Error).message}`)
        this.states = {}
      }
    }
    return this.states
  }

  private async persist(): Promise<void> {
    if (this.states === null) return
    try {
      await this.persistence.save(this.states)
    } catch (error) {
      this.logger(`could not persist the conversation map: ${(error as Error).message}`)
    }
  }

  /** Drop a conversation's mapping (e.g. thread deleted). */
  async forget(convKey: string): Promise<void> {
    const states = await this.stateMap()
    if (states[convKey] === undefined) return
    delete states[convKey]
    await this.persist()
  }

  /** Drop every conversation's mapping; returns how many were remembered. */
  async resetAll(): Promise<number> {
    const states = await this.stateMap()
    const count = Object.keys(states).length
    this.states = {}
    await this.persist()
    return count
  }

  /** Number of CLI sessions currently remembered. */
  async size(): Promise<number> {
    return Object.keys(await this.stateMap()).length
  }

  /** Serialise turns per conversation key. */
  private async serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.then(() => gate)
    this.locks.set(key, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }

  run(args: RunTurnArgs): Promise<RunTurnResult> {
    return this.serialize(args.convKey, () => this.runInner(args))
  }

  private async runInner(args: RunTurnArgs): Promise<RunTurnResult> {
    const client = this.client
    const messages = args.messages
    const states = await this.stateMap()
    const state = states[args.convKey]

    let sessionId: string | undefined
    let promptText = ''
    let continuing = false

    if (state !== undefined && messages.length > state.count) {
      try {
        await client.loadSession(state.sessionId, args.cwd)
        const delta = buildPrompt(messages.slice(state.count))
        if (delta.trim() !== '') {
          sessionId = state.sessionId
          promptText = delta
          continuing = true
        }
      } catch (error) {
        this.logger(`[acp] session/load failed (${(error as Error).message}); starting a fresh session`)
      }
    }

    if (!continuing) {
      const fitted = fitTranscript(messages)
      if (fitted.dropped > 0) this.logger(`[fit] dropped the ${fitted.dropped} oldest message(s) to fit the prompt budget`)
      promptText = buildPrompt(fitted.messages)
      if (promptText.trim() === '') {
        throw new AcpError('请求里没有可发送的文本内容', 'acp_invalid_params', 400)
      }
      const created = await client.newSession(args.cwd)
      const sid = created.sessionId
      if (typeof sid !== 'string' || sid === '') {
        throw new AcpError('豆包 CLI 没有返回 sessionId', 'acp_unavailable', 502)
      }
      sessionId = sid
    }

    // A rejected model must surface, never silently fall back to the CLI's
    // current model — that would answer with the wrong one.
    try {
      await client.setConfigOption(sessionId, 'model', args.modelId)
    } catch (error) {
      await this.dropState(args.convKey, sessionId)
      throw new AcpError(`豆包 CLI 拒绝了模型 ${args.modelId}：${(error as Error).message}`, 'acp_invalid_params', 400)
    }
    if (args.effort !== undefined) {
      try {
        await client.setConfigOption(sessionId, 'effort', args.effort)
      } catch (error) {
        this.logger(`[acp] effort set_config_option(${args.effort}) failed (non-fatal): ${(error as Error).message}`)
      }
    }

    const staged = stageImages(lastUserImages(messages), args.cwd, this.logger)

    let text = ''
    let reasoning = ''
    let collecting = false
    let cancelled = false
    const formatStep = createAcpStepFormatter()

    const abort = (): void => {
      cancelled = true
      try { client.cancel(sessionId as string) } catch { /* best effort */ }
    }
    if (args.signal !== undefined) {
      if (args.signal.aborted) cancelled = true
      else args.signal.addEventListener('abort', abort, { once: true })
    }

    const offUpdate = client.onUpdate((params) => {
      if (!collecting) return
      const paramsSession = params.sessionId
      if (typeof paramsSession === 'string' && paramsSession !== sessionId) return
      const update = (params.update as Record<string, unknown>) ?? {}
      const kind = update.sessionUpdate
      const content0 = (update.content as Record<string, unknown>) ?? {}
      if (kind === 'agent_message_chunk') {
        const piece = String(content0.text ?? '')
        if (piece !== '') {
          text += piece
          args.callbacks?.onText?.(piece)
        }
      } else if (kind === 'agent_thought_chunk') {
        const piece = String(content0.text ?? '')
        if (piece !== '') {
          reasoning += piece
          args.callbacks?.onThinking?.(piece)
        }
      } else {
        const step = formatStep(update)
        if (step !== null) {
          reasoning += step
          args.callbacks?.onThinking?.(step)
        }
      }
    })

    let completed = false
    try {
      if (cancelled) throw new AcpError('请求已取消', 'acp_stopped', 499)
      collecting = true
      const result = await client.prompt(sessionId, promptText + staged.hint)
      const stopReason = result.stopReason
      if (stopReason === 'cancelled' || cancelled) {
        throw new AcpError('本轮生成已取消', 'acp_stopped', 499)
      }
      if (text === '' && reasoning === '') {
        throw new AcpError(
          stopReason === 'max_tokens'
            ? '豆包 CLI 本轮因长度上限被截断，没有产生任何内容'
            : '豆包 CLI 返回了空回复',
          'acp_error',
          502,
        )
      }
      completed = true
      states[args.convKey] = { sessionId, count: messages.length + 1 }
      await this.persist()
      return {
        text,
        reasoning,
        promptTokens: estimateTokens(promptText),
        completionTokens: estimateTokens(text + reasoning),
      }
    } catch (error) {
      // Never leave a half-finished turn attached to the session: forget the
      // mapping so the next attempt starts from a full transcript again.
      await this.dropState(args.convKey, sessionId)
      if (!completed) {
        try { client.cancel(sessionId) } catch { /* best effort */ }
      }
      throw error
    } finally {
      collecting = false
      offUpdate()
      staged.cleanup()
      if (args.signal !== undefined) {
        try { args.signal.removeEventListener('abort', abort) } catch { /* ignore */ }
      }
    }
  }

  private async dropState(convKey: string, sessionId: string): Promise<void> {
    const states = await this.stateMap()
    if (states[convKey]?.sessionId === sessionId) {
      delete states[convKey]
      await this.persist()
    }
  }
}

/**
 * Turning an OpenAI-shaped chat transcript into the single text prompt an ACP
 * turn carries, plus the small helpers around it.
 *
 * Doubao's CLI has no OpenAI `messages` array: `session/prompt` takes one
 * prompt. Everything the model should know about the transcript is flattened
 * into that text the same way `dsh-connect-doubao-plus` does it for its
 * non-ACP transports.
 */
import { createHash } from 'node:crypto'

/** Same byte ceiling the upstream plugin fits its prompts under. */
export const PROMPT_BUDGET_BYTES = 220_000
const BODY_SAFETY_BYTES = 8_192
const TURN_SEPARATOR = '\n\n'

export interface ChatMessage {
  role?: string
  content?: unknown
  name?: string
}

/** Pull the textual blocks out of a content string / OpenAI parts array. */
export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block !== null && typeof block === 'object') {
      const record = block as { type?: string; text?: unknown; content?: unknown }
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
    }
  }
  return parts.join('\n')
}

function renderTurn(message: ChatMessage): string | undefined {
  const text = flattenContent(message.content)
  const role = message.role ?? 'user'
  if (role === 'system' || role === 'developer') return text ? `[system]\n${text}` : undefined
  if (role === 'assistant') return text ? `[assistant]\n${text}` : undefined
  if (role === 'tool') return text ? `[tool result]\n${text}` : undefined
  return text
}

/** Flatten a transcript (or a slice of it) into one prompt. */
export function buildPrompt(messages: readonly ChatMessage[]): string {
  const turns: string[] = []
  for (const message of messages) {
    const turn = renderTurn(message)
    if (turn !== undefined && turn.trim() !== '') turns.push(turn)
  }
  return turns.join(TURN_SEPARATOR)
}

/** Byte size of one rendered message, used to trim the oldest turns. */
function renderBytes(message: ChatMessage): number {
  const turn = renderTurn(message)
  return turn === undefined ? 0 : Buffer.byteLength(turn, 'utf8') + TURN_SEPARATOR.length
}

/**
 * Keep the newest suffix of `messages` that fits in the prompt budget.
 * Used only for a fresh (full-transcript) turn: an over-long prompt would be
 * rejected by the CLI, so dropping the oldest history is the lesser evil and
 * is reported to the log.
 */
export function fitTranscript(messages: readonly ChatMessage[]): { messages: ChatMessage[]; dropped: number } {
  const budget = PROMPT_BUDGET_BYTES - BODY_SAFETY_BYTES
  let used = 0
  let keepFrom = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const bytes = renderBytes(messages[index]!)
    // Always keep the newest message, even if it alone is over budget.
    if (keepFrom !== messages.length && used + bytes > budget) break
    used += bytes
    keepFrom = index
  }
  return { messages: messages.slice(keepFrom), dropped: keepFrom }
}

/**
 * Conversation identity: the branch id Alma sets as `prompt_cache_key` when it
 * has one, otherwise a hash of the system prompt plus the opening user message.
 * Stable across the turns of one conversation, different between conversations.
 */
export function conversationKeyOf(body: Record<string, unknown>, messages: readonly ChatMessage[]): string {
  const cacheKey = body.prompt_cache_key
  if (typeof cacheKey === 'string' && cacheKey.trim() !== '') {
    return `pk:${createHash('sha256').update(cacheKey).digest('hex').slice(0, 24)}`
  }
  const system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => flattenContent(m.content)).join('\n')
  const opening = messages.find((m) => m !== null && m.role === 'user')
  const openingText = opening === undefined ? '' : flattenContent(opening.content)
  return `h:${createHash('sha256').update(`${system}\u0000${openingText}`).digest('hex').slice(0, 24)}`
}

/** Map Alma's `reasoning_effort` onto the ACP `effort` option (low/medium/high). */
export function effortFromBody(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  if (v === '') return undefined
  if (v === 'low' || v === 'minimal' || v === 'none') return 'low'
  if (v === 'medium' || v === 'mid') return 'medium'
  if (v === 'high' || v === 'xhigh' || v === 'max') return 'high'
  return undefined
}

/** Rough token estimate so Alma's context gauge sees it. */
export function estimateTokens(text: string): number {
  let tokens = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') tokens += 0.25
    else if (code > 0x7f) tokens += 1
    else tokens += 0.25
  }
  return Math.max(1, Math.round(tokens))
}

export interface InboundImage {
  mediaType: string
  bytes: Uint8Array
  ext: string
}

function parseDataUrl(url: string): InboundImage | undefined {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url)
  if (match === null) return undefined
  const mediaType = (match[1] ?? 'image/png').toLowerCase()
  if (!mediaType.startsWith('image/')) return undefined
  const payload = match[3] ?? ''
  let bytes: Uint8Array
  try {
    bytes = match[2] === ';base64'
      ? new Uint8Array(Buffer.from(payload, 'base64'))
      : new Uint8Array(Buffer.from(decodeURIComponent(payload), 'utf8'))
  } catch {
    return undefined
  }
  const ext = mediaType.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'png'
  return { mediaType, bytes, ext }
}

/**
 * Images attached to the newest user message, as raw bytes.
 *
 * The Doubao CLI has no image block in `session/prompt`; the upstream plugin's
 * verified workaround is to write the bytes into the CLI's workspace and name
 * the files in the prompt so the CLI's own Read tool opens them. That is what
 * `stageImages` prepares here. Only inline `data:` URLs can be staged — this
 * plugin never fetches remote images.
 */
export function lastUserImages(messages: readonly ChatMessage[]): InboundImage[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message === null || message.role !== 'user') continue
    const content = message.content
    if (!Array.isArray(content)) return []
    const images: InboundImage[] = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const record = block as { type?: string; image_url?: { url?: unknown } | string; url?: unknown }
      let url: string | undefined
      if (record.type === 'image_url' && record.image_url !== undefined) {
        url = typeof record.image_url === 'string' ? record.image_url : typeof record.image_url?.url === 'string' ? record.image_url.url : undefined
      } else if (record.type === 'image' && typeof record.url === 'string') {
        url = record.url
      }
      if (url === undefined || !url.startsWith('data:')) continue
      const parsed = parseDataUrl(url)
      if (parsed !== undefined) images.push(parsed)
    }
    return images
  }
  return []
}

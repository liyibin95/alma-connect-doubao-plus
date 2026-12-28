/**
 * Local harness: activate the plugin against a mock Alma context and drive one
 * chat turn straight through the provider's fetch — no Alma server involved.
 *
 *   bun test-harness.ts            # non-streaming turn
 *   bun test-harness.ts stream     # streaming turn
 */
import { activate } from './main'

const logs: string[] = []
const storage = new Map<string, unknown>()
let providerDef: any
const commands: Record<string, any> = {}

const context = {
  id: 'alma-connect-doubao-plus',
  logger: {
    info: (m: string) => { logs.push(`[info] ${m}`); console.log(`[info] ${m}`) },
    warn: (m: string) => { logs.push(`[warn] ${m}`); console.log(`[warn] ${m}`) },
    error: (m: string) => { logs.push(`[error] ${m}`); console.log(`[error] ${m}`) },
    debug: () => {},
  },
  storage: {
    local: {
      get: async (key: string, fallback: unknown) => storage.has(key) ? storage.get(key) : fallback,
      set: async (key: string, value: unknown) => { storage.set(key, value) },
    },
  },
  providers: {
    register: (def: any) => { providerDef = def; return { dispose: () => {} } },
  },
  commands: {
    register: (id: string, def: any) => { commands[id] = def; return { dispose: () => {} } },
  },
  ui: { showNotification: (m: string) => console.log(`[notify] ${m}`) },
}

const mode = process.argv[2] ?? 'nonstream'
const modelArg = process.argv[3] ?? '9'

const handle = await activate(context)
console.log('provider id:', providerDef?.id, 'authType:', providerDef?.authType)

const authed = await providerDef.isAuthenticated()
console.log('isAuthenticated:', authed)
const models = await providerDef.getModels()
console.log('getModels:', models.length, models.slice(0, 4).map((m: any) => `${m.id}=${m.name}`).join(' | '))

const cfg = await providerDef.getSDKConfig()
console.log('sdk config keys:', Object.keys(cfg).join(','))

const body = {
  model: modelArg,
  stream: mode === 'stream',
  reasoning_effort: 'low',
  prompt_cache_key: `harness-${Date.now()}`,
  messages: [
    { role: 'system', content: '你是一个简洁的中文助手。' },
    { role: 'user', content: '请只回答四个字：连接成功' },
  ],
}

const t0 = Date.now()
const res = await cfg.fetch('http://127.0.0.1/doubao-cli/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})
console.log('HTTP', res.status, res.headers.get('content-type'), `+${Date.now() - t0}ms`)

if (mode === 'stream') {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let text = ''
  let frames = 0
  let reasoning = 0
  let raw = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    const chunk = dec.decode(value, { stream: true })
    raw += chunk
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data: ')) continue
      const payload = line.slice(6).trim()
      if (payload === '[DONE]') { console.log('SSE [DONE]'); continue }
      try {
        const j = JSON.parse(payload)
        if (j.error) { console.log('SSE ERROR FRAME:', JSON.stringify(j.error)); continue }
        frames += 1
        const d = j.choices?.[0]?.delta ?? {}
        if (typeof d.content === 'string') text += d.content
        if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content.length
      } catch { /* partial frame across chunks; raw kept for debug */ }
    }
  }
  console.log('frames:', frames, 'reasoningChars:', reasoning)
  console.log('TEXT:', JSON.stringify(text))
  if (frames === 0) console.log('RAW TAIL:', raw.slice(-800))
} else {
  const raw = await res.text()
  try {
    const j = JSON.parse(raw)
    console.log('finish:', j.choices?.[0]?.finish_reason, 'usage:', JSON.stringify(j.usage))
    console.log('TEXT:', JSON.stringify(j.choices?.[0]?.message?.content))
    if (j.choices?.[0]?.message?.reasoning_content) console.log('REASONING chars:', j.choices[0].message.reasoning_content.length)
    if (j.error) console.log('ERROR:', JSON.stringify(j.error))
  } catch {
    console.log('RAW:', raw.slice(0, 1000))
  }
}

if (process.argv.includes('--status')) {
  const report = await commands.status.handler()
  console.log('STATUS:\n' + report)
}

handle.dispose()
process.exit(0)
/**
 * Reading the Doubao CLI's own login status (`doubao auth status`).
 *
 * Read-only: the plugin never logs the CLI out and never touches its
 * credentials. `doubao login` is run by the user in a terminal when needed.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { findCli } from './acp'

export interface CliAuthStatus {
  installed: boolean
  exe?: string
  loggedIn: boolean
  /** Human-readable detail: the CLI's own output, trimmed. */
  detail: string
}

function runCli(exe: string, args: string[], timeoutMs = 20_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const options = {
      encoding: 'utf8' as const,
      timeout: timeoutMs,
      windowsHide: true,
      ...(/\.(cmd|bat)$/i.test(exe) ? { shell: true } : {}),
    }
    execFile(exe, args, options, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export async function readCliAuth(): Promise<CliAuthStatus> {
  const exe = findCli()
  if (exe === undefined || !existsSync(exe)) {
    return { installed: false, loggedIn: false, detail: '未找到豆包 CLI（@bytedance/doubao-cli）' }
  }
  const { code, stdout, stderr } = await runCli(exe, ['auth', 'status'])
  const text = `${stdout}\n${stderr}`.trim()
  const firstLines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(0, 4).join(' · ')
  const low = text.toLowerCase()
  const loggedOut = text.includes('未登录') || text.includes('登录已失效') || low.includes('not logged in') || low.includes('not authenticated')
  const loggedIn = code === 0 && !loggedOut && (text.includes('登录') || low.includes('logged in') || low.includes('verified'))
  return {
    installed: true,
    exe,
    loggedIn,
    detail: firstLines === '' ? `exit ${code}` : firstLines.slice(0, 300),
  }
}

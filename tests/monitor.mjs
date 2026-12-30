import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

// Keep only the Chrome subtree of this isolated host, including known descendants
// after an injected root crash. RSS is a process sum and counts shared pages again.
export async function monitor() {
  const history = []
  const known = new Set()
  let child,
    stopped = false,
    error
  function record(rows) {
    const owned = new Set([process.pid, ...known])
    for (let i = 0; i < 5; i++) for (const [pid, parent] of rows) if (owned.has(parent)) owned.add(pid)
    const chrome = rows.filter(([pid]) => owned.has(pid))
    for (const [pid] of chrome) known.add(pid)
    history.push({
      at: Date.now(),
      host: process.memoryUsage.rss(),
      browser: chrome.reduce((a, row) => a + row[2], 0),
      count: chrome.length,
      ...(process.platform === 'win32'
        ? {
            threads: chrome.reduce((sum, row) => sum + row[3], 0),
            cpuSeconds: chrome.map(([pid, , , , user, kernel]) => [pid, (user + kernel) / 1e7])
          }
        : {}),
      roots: chrome.filter(([, parent]) => parent === process.pid).map(([pid]) => pid)
    })
  }
  let finish
  if (process.platform === 'win32') {
    const ps = `$ErrorActionPreference='Stop'
    while ($true) {
      $rows = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='chrome.exe' OR Name='chrome-headless-shell.exe'" -Property ProcessId,ParentProcessId,WorkingSetSize,ThreadCount,UserModeTime,KernelModeTime | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize) $($_.ThreadCount) $($_.UserModeTime) $($_.KernelModeTime)" })
      [Console]::WriteLine(($rows -join ','))
      Start-Sleep -Milliseconds 110
    }`
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit']
    })
    finish = new Promise((resolve) => child.once('exit', resolve))
    createInterface({ input: child.stdout }).on('line', (line) =>
      record(line ? line.split(',').map((s) => s.split(' ').map(Number)) : [])
    )
  } else {
    finish = (async () => {
      while (!stopped) {
        const { stdout } = await promisify(execFile)('ps', ['-e', '-o', 'pid=,ppid=,rss=,comm='])
        record(
          stdout
            .trim()
            .split('\n')
            .map((row) => row.trim().split(/\s+/))
            .filter((row) => /^(chrome|chromium|headless)/.test(row[3]) && +row[2] > 0)
            .map(([pid, parent, rss]) => [+pid, +parent, +rss * 1024])
        )
        await delay(100)
      }
    })().catch((e) => {
      error = e
    })
  }
  async function sample(check = () => true, timeout = 6000) {
    const since = Date.now()
    while (Date.now() - since < timeout) {
      if (error) throw error
      const row = history.at(-1)
      if (row && row.at >= since && check(row)) return row
      await delay(30)
    }
    assert.fail('process sample deadline: ' + JSON.stringify(history.at(-1)))
  }
  return {
    history,
    sample,
    async close() {
      stopped = true
      child?.kill()
      await finish
    }
  }
}

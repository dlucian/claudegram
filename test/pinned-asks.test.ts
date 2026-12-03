import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { GrammyError, HttpError } from 'grammy'
import {
  ASK_EXPIRY_INTERVAL_MS, ASK_TTL_MS, createPinnedAsks, evictAsks, findAskByMessage, isDefinitiveRejection, isNotPinnedError,
  type AskRef, type LedgerEntry, type PinApi,
} from '../pinned-asks.ts'

// Every test works in a temporary directory with a stub Telegram API. Nothing
// here touches the live state directory or the live bot.

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pinned-asks-test-'))
  dirs.push(dir)
  return { dir, path: join(dir, 'pinned-asks.json'), corruptPath: join(dir, 'pinned-asks.corrupt.json') }
}

function readRaw(path: string): LedgerEntry[] | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function ids(path: string): number[] {
  return (readRaw(path) ?? []).map(e => e.message_id)
}

function tgError(code: number, description: string): GrammyError {
  return new GrammyError('Call failed!', { ok: false, error_code: code, description }, 'pinChatMessage', {})
}

function networkError(): HttpError {
  return new HttpError('Network request failed!', new Error('ETIMEDOUT'))
}

type Call = { op: 'pin' | 'unpin' | 'clear'; chat_id: string; message_id: number; ledgerAtCall: number[] }
type Step = () => Promise<unknown>

/** A stub API that records each call and the ledger at call time, and plays queued outcomes. */
function stubApi(path: string) {
  const calls: Call[] = []
  const pinSteps: Step[] = []
  const unpinSteps: Step[] = []
  const clearSteps: Step[] = []
  const api: PinApi = {
    pin(chat_id, message_id) {
      calls.push({ op: 'pin', chat_id, message_id, ledgerAtCall: ids(path) })
      return (pinSteps.shift() ?? (() => Promise.resolve(true)))()
    },
    unpin(chat_id, message_id) {
      calls.push({ op: 'unpin', chat_id, message_id, ledgerAtCall: ids(path) })
      return (unpinSteps.shift() ?? (() => Promise.resolve(true)))()
    },
    clearButtons(chat_id, message_id) {
      calls.push({ op: 'clear', chat_id, message_id, ledgerAtCall: ids(path) })
      return (clearSteps.shift() ?? (() => Promise.resolve(true)))()
    },
  }
  return { api, calls, pinSteps, unpinSteps, clearSteps }
}

function deferred() {
  let resolve!: (v?: unknown) => void
  let reject!: (e: unknown) => void
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function make(path: string, now = () => 1_000_000) {
  const stub = stubApi(path)
  const logs: string[] = []
  const pa = createPinnedAsks({ path, api: stub.api, log: l => logs.push(l), now })
  return { ...stub, logs, pa }
}

describe('error classification', () => {
  test('only a GrammyError with code 400 is a definitive rejection', () => {
    expect(isDefinitiveRejection(tgError(400, 'Bad Request: not enough rights'))).toBe(true)
    expect(isDefinitiveRejection(tgError(429, 'Too Many Requests'))).toBe(false)
    expect(isDefinitiveRejection(networkError())).toBe(false)
    expect(isDefinitiveRejection(new Error('timeout'))).toBe(false)
    expect(isDefinitiveRejection({ error_code: 400 })).toBe(false)
  })

  test('a not-pinned or not-found 400 counts as already unpinned', () => {
    expect(isNotPinnedError(tgError(400, 'Bad Request: message to unpin not found'))).toBe(true)
    expect(isNotPinnedError(tgError(400, 'Bad Request: message not found'))).toBe(true)
    expect(isNotPinnedError(tgError(400, 'Bad Request: MESSAGE_ID_INVALID'))).toBe(true)
    expect(isNotPinnedError(tgError(400, 'Bad Request: message is not pinned'))).toBe(true)
    expect(isNotPinnedError(tgError(400, 'Bad Request: chat not found'))).toBe(false)
    expect(isNotPinnedError(tgError(400, 'Bad Request: user not found'))).toBe(false)
    expect(isNotPinnedError(tgError(400, 'Bad Request: not enough rights to manage pinned messages'))).toBe(false)
    expect(isNotPinnedError(tgError(429, 'Too Many Requests: message not found'))).toBe(false)
  })
})

describe('onAskSent', () => {
  test('writes the ledger entry before the pin call starts and pins once', async () => {
    const { path } = setup()
    const { pa, calls } = make(path)
    await pa.onAskSent('42', 7)
    expect(calls).toEqual([{ op: 'pin', chat_id: '42', message_id: 7, ledgerAtCall: [7] }])
    expect(readRaw(path)).toEqual([{ chat_id: '42', message_id: 7, createdAt: 1_000_000 }])
  })

  test('the ledger file and its temporary files use mode 0600, and no temporary file stays', async () => {
    const { dir, path } = setup()
    const { pa } = make(path)
    await pa.onAskSent('42', 7)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['pinned-asks.json'])
  })

  test('a 400 rejection logs one line, clears the entry, and resolves', async () => {
    const { path } = setup()
    const { pa, pinSteps, logs } = make(path)
    pinSteps.push(() => Promise.reject(tgError(400, 'Bad Request: not enough rights to pin a message')))
    await expect(pa.onAskSent('42', 7)).resolves.toBeUndefined()
    expect(logs).toEqual(['ask pin failed: Bad Request: not enough rights to pin a message'])
    expect(readRaw(path)).toEqual([])
  })

  test('a network error, a timeout, or a 429 keeps the entry', async () => {
    const { path } = setup()
    const { pa, pinSteps } = make(path)
    pinSteps.push(() => Promise.reject(networkError()))
    pinSteps.push(() => Promise.reject(new Error('Request timed out')))
    pinSteps.push(() => Promise.reject(tgError(429, 'Too Many Requests: retry after 5')))
    await pa.onAskSent('42', 7)
    await pa.onAskSent('42', 8)
    await pa.onAskSent('42', 9)
    expect(ids(path)).toEqual([7, 8, 9])
  })

  test('a pin that throws synchronously still resolves', async () => {
    const { path } = setup()
    const logs: string[] = []
    const pa = createPinnedAsks({
      path,
      api: { pin: () => { throw new Error('boom') }, unpin: () => Promise.resolve(true) },
      log: l => logs.push(l),
    })
    await expect(pa.onAskSent('42', 7)).resolves.toBeUndefined()
    expect(ids(path)).toEqual([7])
  })

  test('a ledger folder that cannot be written logs the failure, skips the pin, and resolves', async () => {
    const { dir } = setup()
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, 'x')
    const path = join(blocker, 'pinned-asks.json')
    const { pa, calls, logs } = make(path)
    await expect(pa.onAskSent('42', 7)).resolves.toBeUndefined()
    expect(calls).toEqual([])
    expect(logs.some(l => l.startsWith('pinned-asks ledger write failed:'))).toBe(true)
    expect(logs).toContain('ask pin skipped: the ledger cannot record message 7')
  })

  test('an entry already in the ledger counts as recorded, so the pin goes out', async () => {
    const { path } = setup()
    writeFileSync(path, JSON.stringify([{ chat_id: '42', message_id: 7, createdAt: 1 }]))
    const { pa, calls } = make(path)
    await pa.onAskSent('42', 7)
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['pin', 7]])
    expect(readRaw(path)).toEqual([{ chat_id: '42', message_id: 7, createdAt: 1 }])
  })

  test('a non-integer message_id makes no pin call', async () => {
    const { path } = setup()
    const { pa, calls } = make(path)
    await pa.onAskSent('42', NaN)
    await pa.onAskSent('42', undefined as unknown as number)
    expect(calls).toEqual([])
    expect(existsSync(path)).toBe(false)
  })
})

describe('one chain per message', () => {
  test('an unpin that starts while the pin is in flight waits for the pin to settle', async () => {
    const { path } = setup()
    const { pa, calls, pinSteps } = make(path)
    const pin = deferred()
    pinSteps.push(() => pin.promise)
    const sent = pa.onAskSent('42', 7)
    await Promise.resolve()
    const unpinned = pa.unpinAsk('42', 7)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(calls.map(c => c.op)).toEqual(['pin'])
    pin.resolve(true)
    await sent
    expect(await unpinned).toBe('done')
    expect(calls.map(c => c.op)).toEqual(['pin', 'unpin'])
    expect(readRaw(path)).toEqual([])
  })

  test('an unpin queued behind a pin that fails with a network error still runs', async () => {
    const { path } = setup()
    const { pa, calls, pinSteps } = make(path)
    const pin = deferred()
    pinSteps.push(() => pin.promise)
    void pa.onAskSent('42', 7)
    const unpinned = pa.unpinAsk('42', 7)
    pin.reject(networkError())
    expect(await unpinned).toBe('done')
    expect(calls.map(c => c.op)).toEqual(['pin', 'unpin'])
    expect(readRaw(path)).toEqual([])
  })

  test('operations on different messages do not wait for each other', async () => {
    const { path } = setup()
    const { pa, calls, pinSteps } = make(path)
    const pin = deferred()
    pinSteps.push(() => pin.promise)
    void pa.onAskSent('42', 7)
    expect(await pa.unpinAsk('42', 8)).toBe('done')
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['pin', 7], ['unpin', 8]])
    pin.resolve(true)
    await pa.settled()
  })
})

describe('unpinAsk', () => {
  test('unpins the exact message on a tap or a quote-reply and clears the entry', async () => {
    const { path } = setup()
    const { pa, calls } = make(path)
    await pa.onAskSent('42', 7)
    await pa.onAskSent('42', 8)
    expect(await pa.unpinAsk('42', 7)).toBe('done')
    expect(calls.filter(c => c.op === 'unpin')).toEqual([{ op: 'unpin', chat_id: '42', message_id: 7, ledgerAtCall: [7, 8] }])
    expect(ids(path)).toEqual([8])
  })

  test('a "message to unpin not found" error clears the entry', async () => {
    const { path } = setup()
    const { pa, unpinSteps } = make(path)
    await pa.onAskSent('42', 7)
    unpinSteps.push(() => Promise.reject(tgError(400, 'Bad Request: message to unpin not found')))
    expect(await pa.unpinAsk('42', 7)).toBe('done')
    expect(readRaw(path)).toEqual([])
  })

  test('a "chat not found" error keeps the entry', async () => {
    const { path } = setup()
    const { pa, unpinSteps } = make(path)
    await pa.onAskSent('42', 7)
    unpinSteps.push(() => Promise.reject(tgError(400, 'Bad Request: chat not found')))
    expect(await pa.unpinAsk('42', 7)).toBe('kept')
    expect(ids(path)).toEqual([7])
  })

  test('a network error or a 429 keeps the entry', async () => {
    const { path } = setup()
    const { pa, unpinSteps, logs } = make(path)
    await pa.onAskSent('42', 7)
    unpinSteps.push(() => Promise.reject(networkError()))
    unpinSteps.push(() => Promise.reject(tgError(429, 'Too Many Requests: retry after 3')))
    expect(await pa.unpinAsk('42', 7)).toBe('kept')
    expect(await pa.unpinAsk('42', 7)).toBe('kept')
    expect(ids(path)).toEqual([7])
    expect(logs.filter(l => l.startsWith('ask unpin failed, kept in the ledger:'))).toHaveLength(2)
  })

  test('a missing or non-integer message_id makes no unpin call at all', async () => {
    const { path } = setup()
    const { pa, calls } = make(path)
    for (const bad of [undefined, null, NaN, Infinity, 1.5, '7', {}]) {
      expect(await pa.unpinAsk('42', bad)).toBe('skipped')
    }
    expect(calls).toEqual([])
  })
})

describe('quote-reply lookup', () => {
  test('finds an ask only by the same chat and the same integer message ID', () => {
    const map = new Map<string, AskRef>([
      ['a', { chat_id: '42', message_id: 7, createdAt: 1 }],
      ['b', { chat_id: '43', message_id: 8, createdAt: 2 }],
    ])
    expect(findAskByMessage(map, '42', 7)).toEqual({ chat_id: '42', message_id: 7, createdAt: 1 })
    expect(findAskByMessage(map, '43', 7)).toBeUndefined()
    expect(findAskByMessage(map, '42', '7')).toBeUndefined()
    expect(findAskByMessage(map, '42', undefined)).toBeUndefined()
  })
})

describe('eviction', () => {
  function asks(n: number, createdAt = (i: number) => 1_000_000 + i) {
    const map = new Map<string, AskRef>()
    for (let i = 1; i <= n; i++) map.set(`k${i}`, { chat_id: '42', message_id: i, createdAt: createdAt(i) })
    return map
  }

  test('evictAsks removes expired asks, then the oldest over the cap, and returns them', () => {
    const map = asks(5, i => (i === 3 ? 10 : 1_000_000 + i))
    const evicted = evictAsks(map, 100, 3)
    expect(evicted.map(e => e.message_id)).toEqual([3, 1])
    expect([...map.values()].map(e => e.message_id)).toEqual([2, 4, 5])
  })

  test('evictAsks leaves a map at the cap alone', () => {
    const map = asks(3)
    expect(evictAsks(map, 0, 3)).toEqual([])
    expect(map.size).toBe(3)
  })

  test('registerAsk enforces the cap after the new ask is set and unpins each evicted ask', async () => {
    const { path } = setup()
    const now = 1_000_000 + ASK_TTL_MS
    const { pa, calls } = make(path, () => now)
    const map = asks(3, i => now - 1000 + i)
    const entry = { chat_id: '42', message_id: 4, createdAt: now }
    const evicted = pa.registerAsk(map, 'k4', entry, 3)
    await pa.settled()
    expect(evicted.map(e => e.message_id)).toEqual([1])
    expect([...map.keys()]).toEqual(['k2', 'k3', 'k4'])
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['pin', 4], ['unpin', 1]])
  })

  test('registerAsk unpins asks older than the 24-hour cutoff', async () => {
    const { path } = setup()
    const now = 10 * ASK_TTL_MS
    const { pa, calls } = make(path, () => now)
    const map = new Map<string, AskRef>([['old', { chat_id: '42', message_id: 1, createdAt: now - ASK_TTL_MS - 1 }]])
    pa.registerAsk(map, 'new', { chat_id: '42', message_id: 2, createdAt: now }, 100)
    await pa.settled()
    expect([...map.keys()]).toEqual(['new'])
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['pin', 2], ['unpin', 1]])
  })
})

describe('expiry timer', () => {
  test('evicts and unpins an expired ask with no later ask, and leaves a fresh one', async () => {
    const { path } = setup()
    const now = 10 * ASK_TTL_MS
    const { pa, calls, logs } = make(path, () => now)
    const map = new Map<string, AskRef>([
      ['old', { chat_id: '42', message_id: 1, createdAt: now - ASK_TTL_MS - 1 }],
      ['fresh', { chat_id: '42', message_id: 2, createdAt: now - 1000 }],
    ])
    const stop = pa.startExpiryTimer(map, 100, 5)
    try {
      for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise(r => setTimeout(r, 5))
      await pa.settled()
    } finally {
      stop()
    }
    expect([...map.keys()]).toEqual(['fresh'])
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['unpin', 1]])
    expect(logs).toContain('ask expiry: evicted 1 ask(s), unpins queued')
  })

  test('retries an unpin that failed until Telegram confirms it, then stops', async () => {
    const { path } = setup()
    const { pa, calls, logs, unpinSteps } = make(path)
    await pa.onAskSent('42', 7)
    calls.length = 0
    unpinSteps.push(() => Promise.reject(networkError()))
    expect(await pa.unpinAsk('42', 7)).toBe('kept')
    expect(ids(path)).toEqual([7])

    unpinSteps.push(() => Promise.reject(tgError(429, 'Too Many Requests')))
    expect(await pa.retryUnpins()).toEqual({ done: 0, kept: 1 })
    expect(await pa.retryUnpins()).toEqual({ done: 1, kept: 0 })
    expect(ids(path)).toEqual([])
    expect(await pa.retryUnpins()).toEqual({ done: 0, kept: 0 })
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['unpin', 7], ['unpin', 7], ['unpin', 7]])
    expect(logs).toContain('ask unpin retry: 1 unpinned, 0 kept for the next retry')
  })

  test('the timer retries a failed startup-sweep unpin, and never other ledger entries', async () => {
    const { path } = setup()
    writeFileSync(path, JSON.stringify([{ chat_id: '42', message_id: 1, createdAt: 1 }]))
    const { pa, calls, unpinSteps } = make(path)
    unpinSteps.push(() => Promise.reject(networkError()))
    await pa.sweep(pa.snapshotForSweep())
    // An entry a newer process recorded after this one's snapshot.
    writeFileSync(path, JSON.stringify([
      { chat_id: '42', message_id: 1, createdAt: 1 },
      { chat_id: '42', message_id: 2, createdAt: 2 },
    ]))
    calls.length = 0
    const stop = pa.startExpiryTimer(new Map<string, AskRef>(), 100, 5)
    try {
      for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise(r => setTimeout(r, 5))
      await pa.settled()
    } finally {
      stop()
    }
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['unpin', 1]])
    expect(ids(path)).toEqual([2])
  })

  test('a retry that is still running makes the next one return without calls', async () => {
    const { path } = setup()
    const { pa, calls, unpinSteps } = make(path)
    unpinSteps.push(() => Promise.reject(networkError()))
    await pa.unpinAsk('42', 7)
    const gate = deferred()
    unpinSteps.push(() => gate.promise)
    calls.length = 0
    const first = pa.retryUnpins()
    expect(await pa.retryUnpins()).toEqual({ done: 0, kept: 0 })
    gate.resolve(true)
    expect(await first).toEqual({ done: 1, kept: 0 })
    expect(calls.map(c => c.message_id)).toEqual([7])
  })

  test('the timer does not keep the process alive, and runs every 15 minutes by default', () => {
    const { path } = setup()
    const { pa } = make(path)
    const realSetInterval = globalThis.setInterval
    let handle: ReturnType<typeof setInterval> | undefined
    let interval: number | undefined
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      interval = ms
      handle = realSetInterval(fn, ms)
      return handle
    }) as typeof setInterval
    let stop: () => void = () => {}
    try {
      stop = pa.startExpiryTimer(new Map<string, AskRef>(), 100)
    } finally {
      globalThis.setInterval = realSetInterval
    }
    try {
      expect(interval).toBe(ASK_EXPIRY_INTERVAL_MS)
      expect(ASK_EXPIRY_INTERVAL_MS).toBe(15 * 60 * 1000)
      expect(handle!.hasRef()).toBe(false)
    } finally {
      stop()
    }
  })
})

describe('expired tap', () => {
  test('unpins the exact tapped message, clears its ledger entry, and removes its buttons', async () => {
    const { path } = setup()
    const { pa, calls } = make(path)
    await pa.onAskSent('42', 7)
    await pa.onAskSent('42', 8)
    calls.length = 0
    expect(await pa.onExpiredTap(new Map<string, AskRef>(), 42, 7)).toBe('cleared')
    expect(calls.map(c => [c.op, c.chat_id, c.message_id])).toEqual([['unpin', '42', 7], ['clear', '42', 7]])
    expect(ids(path)).toEqual([8])
  })

  test('a chat or message ID that is missing or not an integer makes no API call', async () => {
    const { path } = setup()
    const { pa, calls, logs } = make(path)
    const map = new Map<string, AskRef>()
    for (const [chat, msg] of [[42, undefined], [undefined, 7], ['42', 7], [42, '7'], [42, 7.5], [Number.NaN, 7]] as const) {
      expect(await pa.onExpiredTap(map, chat, msg)).toBe('skipped')
    }
    expect(calls).toEqual([])
    expect(logs).toHaveLength(6)
  })

  test('a message that a pending ask still owns is left alone', async () => {
    const { path } = setup()
    const { pa, calls } = make(path)
    const map = new Map<string, AskRef>([['live', { chat_id: '42', message_id: 7, createdAt: 1 }]])
    expect(await pa.onExpiredTap(map, 42, 7)).toBe('live')
    expect(calls).toEqual([])
  })

  test('an unpin that fails keeps the entry and still removes the buttons', async () => {
    const { path } = setup()
    const { pa, calls, unpinSteps } = make(path)
    await pa.onAskSent('42', 7)
    calls.length = 0
    unpinSteps.push(() => Promise.reject(networkError()))
    expect(await pa.onExpiredTap(new Map<string, AskRef>(), 42, 7)).toBe('cleared')
    expect(calls.map(c => c.op)).toEqual(['unpin', 'clear'])
    expect(ids(path)).toEqual([7])
  })

  test('a button removal that fails is logged and resolves', async () => {
    const { path } = setup()
    const { pa, logs, clearSteps } = make(path)
    clearSteps.push(() => Promise.reject(tgError(400, 'Bad Request: message is not modified')))
    expect(await pa.onExpiredTap(new Map<string, AskRef>(), 42, 7)).toBe('cleared')
    expect(logs).toEqual(['expired ask buttons not removed: Bad Request: message is not modified'])
  })
})

describe('startup sweep', () => {
  function seed(path: string, msgIds: number[]) {
    writeFileSync(path, JSON.stringify(msgIds.map(message_id => ({ chat_id: '42', message_id, createdAt: 1 }))))
  }

  test('unpins each snapshot entry, clears the successes, and a second sweep retries only the failure', async () => {
    const { path } = setup()
    seed(path, [1, 2, 3])
    const { pa, calls, unpinSteps } = make(path)
    unpinSteps.push(() => Promise.resolve(true))
    unpinSteps.push(() => Promise.reject(networkError()))
    unpinSteps.push(() => Promise.reject(tgError(400, 'Bad Request: message to unpin not found')))
    expect(await pa.sweep(pa.snapshotForSweep())).toEqual({ done: 2, kept: 1 })
    expect(calls.map(c => c.message_id)).toEqual([1, 2, 3])
    expect(ids(path)).toEqual([2])

    calls.length = 0
    expect(await pa.sweep(pa.snapshotForSweep())).toEqual({ done: 1, kept: 0 })
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['unpin', 2]])
    expect(readRaw(path)).toEqual([])
  })

  test('an ask recorded after the snapshot is not swept', async () => {
    const { path } = setup()
    seed(path, [1])
    const { pa, calls } = make(path)
    const snapshot = pa.snapshotForSweep()
    await pa.onAskSent('42', 9)
    await pa.sweep(snapshot)
    expect(calls.map(c => [c.op, c.message_id])).toEqual([['pin', 9], ['unpin', 1]])
    expect(ids(path)).toEqual([9])
  })

  test('a missing ledger sweeps nothing', async () => {
    const { path } = setup()
    const { pa, calls, logs } = make(path)
    expect(await pa.sweep(pa.snapshotForSweep())).toEqual({ done: 0, kept: 0 })
    expect(calls).toEqual([])
    expect(logs).toEqual([])
  })
})

describe('corrupt ledger', () => {
  for (const [name, content] of [
    ['text that does not parse', '{not json'],
    ['an array of the wrong shape', JSON.stringify([{ chat_id: 42, message_id: '7' }])],
    ['an object instead of an array', JSON.stringify({ chat_id: '42', message_id: 7, createdAt: 1 })],
  ] as const) {
    test(`${name} moves aside, reads as empty, and the next pin writes a fresh ledger`, async () => {
      const { path, corruptPath } = setup()
      writeFileSync(path, content)
      const { pa, calls, logs } = make(path)
      expect(pa.snapshotForSweep()).toEqual([])
      expect(readFileSync(corruptPath, 'utf8')).toBe(content)
      expect(logs).toEqual([`pinned-asks ledger is corrupt, moved to ${corruptPath}`])
      await pa.onAskSent('42', 7)
      expect(calls.map(c => c.op)).toEqual(['pin'])
      expect(ids(path)).toEqual([7])
      expect(logs).toHaveLength(1)
    })
  }
})

describe('source guards', () => {
  test('no source unpins every message in a chat', () => {
    for (const file of ['../pinned-asks.ts', '../server.ts']) {
      const src = readFileSync(join(import.meta.dir, file), 'utf8')
      expect(src).not.toContain('unpinAllChatMessages')
    }
  })

  test('server.ts starts the expiry timer and handles an expired tap by the tapped IDs', () => {
    const src = readFileSync(join(import.meta.dir, '../server.ts'), 'utf8')
    expect(src).toContain('pinnedAsks.startExpiryTimer(pendingAsks, MAX_PENDING_ASKS)')
    expect(src).toContain('pinnedAsks.onExpiredTap(pendingAsks, ctx.chat?.id, ctx.callbackQuery.message?.message_id)')
  })
})

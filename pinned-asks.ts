// Pins each open `ask` question in its chat until it is answered or expires.
//
// A pure module: it imports only Node built-ins, takes its file path, a
// Telegram API object, and a logger as arguments, and never reads
// `process.env`, so tests can import it without starting the bot. server.ts
// wires it to the live state directory and to `bot.api`.
//
// The ledger, `pinned-asks.json`, records every pin before the pin call goes
// out (write-ahead). An entry leaves the ledger only when Telegram proves the
// message is not pinned: a 400 rejection of the pin, or an unpin that succeeds
// or reports the message as not pinned. Anything less certain keeps the entry,
// and the startup sweep of the next process settles it.
//
// An ask also expires on its own: a timer evicts asks older than 24 hours
// without waiting for a later ask, and a tap on an ask that this process no
// longer holds unpins that message and removes its dead buttons. The same
// timer retries every unpin that this process tried and could not confirm.
//
// Every unpin names one message ID that came from a caller or from the ledger.
// grammy's `unpinChatMessage` unpins the most recent pin when the ID is
// missing, which would remove a message the user pinned, so a call without a
// finite integer ID never reaches the API.

import { randomUUID } from 'crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { basename, dirname, join } from 'path'

/** How long an unanswered ask stays open before an eviction removes it. */
export const ASK_TTL_MS = 24 * 60 * 60 * 1000

/** How often the expiry timer evicts asks older than `ASK_TTL_MS`. */
export const ASK_EXPIRY_INTERVAL_MS = 15 * 60 * 1000

export type LedgerEntry = { chat_id: string; message_id: number; createdAt: number }

/** The Telegram calls the module makes. Each must pass `message_id` through unchanged. */
export type PinApi = {
  pin(chat_id: string, message_id: number): Promise<unknown>
  unpin(chat_id: string, message_id: number): Promise<unknown>
  /** Replaces the message's inline keyboard with an empty one. */
  clearButtons(chat_id: string, message_id: number): Promise<unknown>
}

export type Log = (line: string) => void

/** The fields of a pending ask that the module reads. */
export type AskRef = { chat_id: string; message_id: number; createdAt: number }

export type UnpinResult = 'done' | 'kept' | 'skipped'

/** What `onExpiredTap` did: `live` means the message still belongs to a pending ask, so it was left alone. */
export type ExpiredTapResult = 'cleared' | 'live' | 'skipped'

function describe(err: unknown): string {
  if (err && typeof err === 'object' && typeof (err as { description?: unknown }).description === 'string') {
    return (err as { description: string }).description
  }
  return err instanceof Error ? err.message : String(err)
}

function errorCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined
  if ((err as { name?: unknown }).name !== 'GrammyError') return undefined
  const code = (err as { error_code?: unknown }).error_code
  return typeof code === 'number' ? code : undefined
}

/**
 * True for a `GrammyError` with `error_code` 400. Telegram rejected the call
 * outright, so it applied nothing. A timeout, a network error, or a 429 is not
 * definitive: Telegram might have applied the call.
 */
export function isDefinitiveRejection(err: unknown): boolean {
  return errorCode(err) === 400
}

/**
 * Descriptions that prove the message itself is not pinned or no longer
 * exists. A broader match such as "not found" would also accept
 * "chat not found", which says nothing about the pin.
 */
const NOT_PINNED_RE = /message to unpin not found|message not found|message_id_invalid|message is not pinned|not pinned/i

/** True when Telegram rejected an unpin because the message is not pinned or no longer exists. */
export function isNotPinnedError(err: unknown): boolean {
  if (!isDefinitiveRejection(err)) return false
  return NOT_PINNED_RE.test(describe(err))
}

function isMessageId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v)
}

function isLedgerEntry(v: unknown): v is LedgerEntry {
  if (!v || typeof v !== 'object') return false
  const e = v as Record<string, unknown>
  return typeof e.chat_id === 'string' && isMessageId(e.message_id) &&
    typeof e.createdAt === 'number' && Number.isFinite(e.createdAt)
}

/** The path a corrupt ledger moves to: `pinned-asks.json` becomes `pinned-asks.corrupt.json`. */
export function corruptPathFor(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  const corrupt = dot > 0 ? `${name.slice(0, dot)}.corrupt${name.slice(dot)}` : `${name}.corrupt`
  return join(dirname(path), corrupt)
}

/**
 * Reads the ledger. A missing file reads as empty. A file that doesn't parse,
 * or isn't an array of ledger entries, moves to the corrupt path, logs one
 * line, and reads as empty, so one bad write can't stop asks from sending.
 * Throws only when the file exists and can't be read.
 */
export function readLedger(path: string, log: Log): LedgerEntry[] {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { parsed = undefined }
  if (Array.isArray(parsed) && parsed.every(isLedgerEntry)) return parsed
  const corrupt = corruptPathFor(path)
  try {
    renameSync(path, corrupt)
    log(`pinned-asks ledger is corrupt, moved to ${corrupt}`)
  } catch (err) {
    log(`pinned-asks ledger is corrupt and cannot be moved aside: ${err}`)
  }
  return []
}

/**
 * Writes the ledger through a temporary file with a unique name and mode 0600
 * in the same folder, then renames it into place, so a reader never sees a
 * partial file and two writers never share a temporary file.
 */
export function writeLedger(path: string, entries: LedgerEntry[]): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, JSON.stringify(entries) + '\n', { mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw err
  }
}

/**
 * Removes asks older than `cutoffMs`, then the oldest asks while the map holds
 * more than `cap`, and returns what it removed. The map keeps insertion order,
 * so the first key is the oldest ask.
 */
export function evictAsks<V extends AskRef>(map: Map<string, V>, cutoffMs: number, cap: number): V[] {
  const evicted: V[] = []
  for (const [k, v] of map) {
    if (v.createdAt < cutoffMs) {
      map.delete(k)
      evicted.push(v)
    }
  }
  while (map.size > cap) {
    const oldest = map.keys().next().value as string | undefined
    if (oldest === undefined) break
    evicted.push(map.get(oldest)!)
    map.delete(oldest)
  }
  return evicted
}

/** Returns the pending ask sent as `message_id` in `chat_id`, or undefined. */
export function findAskByMessage<V extends AskRef>(
  map: Map<string, V>,
  chat_id: string,
  message_id: unknown,
): V | undefined {
  if (!isMessageId(message_id)) return undefined
  for (const v of map.values()) {
    if (v.chat_id === chat_id && v.message_id === message_id) return v
  }
  return undefined
}

export type PinnedAsksOptions = {
  /** The ledger file, for example `<STATE_DIR>/pinned-asks.json`. */
  path: string
  api: PinApi
  log: Log
  now?: () => number
}

export function createPinnedAsks(opts: PinnedAsksOptions) {
  const { path, api, log } = opts
  const now = opts.now ?? Date.now
  // One promise chain per message, so an unpin that arrives while the pin is
  // in flight runs after the pin settles. The map stores each link with its
  // rejection caught, so one failed step never skips the steps behind it.
  const chains = new Map<string, Promise<void>>()
  // Unpins this process tried that ended 'kept', keyed like `chains`. The
  // expiry timer retries them. Only this process's own attempts are retried,
  // never other ledger entries, so a process that overlaps a newer one during
  // a rotation can't unpin the newer process's open asks.
  const retries = new Map<string, { chat_id: string; message_id: number }>()
  let retrying = false

  function onChain<T>(chat_id: string, message_id: number, fn: () => Promise<T>): Promise<T> {
    const key = `${chat_id}:${message_id}`
    const prev = chains.get(key) ?? Promise.resolve()
    const run = prev.then(fn)
    const link = run.then(() => {}, () => {})
    chains.set(key, link)
    void link.then(() => { if (chains.get(key) === link) chains.delete(key) })
    return run
  }

  /** Returns true when the ledger holds the entry, whether this call wrote it or an earlier one did. */
  function addEntry(entry: LedgerEntry): boolean {
    try {
      const entries = readLedger(path, log)
      if (entries.some(e => e.chat_id === entry.chat_id && e.message_id === entry.message_id)) return true
      entries.push(entry)
      writeLedger(path, entries)
      return true
    } catch (err) {
      log(`pinned-asks ledger write failed: ${err}`)
      return false
    }
  }

  function removeEntry(chat_id: string, message_id: number): void {
    try {
      const entries = readLedger(path, log)
      const kept = entries.filter(e => !(e.chat_id === chat_id && e.message_id === message_id))
      if (kept.length !== entries.length) writeLedger(path, kept)
    } catch (err) {
      log(`pinned-asks ledger write failed: ${err}`)
    }
  }

  /**
   * Records the ask in the ledger, then pins it. When the ledger write fails,
   * the ask stays unpinned, because a pin that no ledger records survives a
   * restart. A pin or ledger failure is logged and never rejects, so it can't
   * fail the `ask` tool call.
   */
  function onAskSent(chat_id: string, message_id: number): Promise<void> {
    if (!isMessageId(message_id)) {
      log(`ask pin skipped: message_id ${String(message_id)} is not an integer`)
      return Promise.resolve()
    }
    if (!addEntry({ chat_id, message_id, createdAt: now() })) {
      log(`ask pin skipped: the ledger cannot record message ${message_id}`)
      return Promise.resolve()
    }
    return onChain(chat_id, message_id, async () => {
      try {
        await api.pin(chat_id, message_id)
      } catch (err) {
        if (isDefinitiveRejection(err)) {
          log(`ask pin failed: ${describe(err)}`)
          removeEntry(chat_id, message_id)
        } else {
          log(`ask pin uncertain, kept in the ledger for the next unpin: ${describe(err)}`)
        }
      }
    }).catch(err => { log(`ask pin failed: ${err}`) })
  }

  /**
   * Unpins one ask by its exact message ID and clears its ledger entry once
   * Telegram confirms the message is not pinned. Any other failure keeps the
   * entry for the startup sweep. Never rejects.
   */
  function unpinAsk(chat_id: string, message_id: unknown): Promise<UnpinResult> {
    if (!isMessageId(message_id)) return Promise.resolve('skipped')
    return onChain(chat_id, message_id, async (): Promise<UnpinResult> => {
      try {
        await api.unpin(chat_id, message_id)
      } catch (err) {
        if (!isNotPinnedError(err)) {
          log(`ask unpin failed, kept in the ledger: ${describe(err)}`)
          return 'kept'
        }
      }
      removeEntry(chat_id, message_id)
      return 'done'
    }).catch((err): UnpinResult => {
      log(`ask unpin failed: ${err}`)
      return 'kept'
    }).then(result => {
      const key = `${chat_id}:${message_id}`
      if (result === 'kept') retries.set(key, { chat_id, message_id })
      else retries.delete(key)
      return result
    })
  }

  /**
   * Retries, one at a time, each unpin that this process tried and kept.
   * A retry that is still running when the next one starts makes the next
   * one return without calls.
   */
  async function retryUnpins(): Promise<{ done: number; kept: number }> {
    if (retrying || retries.size === 0) return { done: 0, kept: 0 }
    retrying = true
    let done = 0
    let kept = 0
    try {
      for (const r of [...retries.values()]) {
        if ((await unpinAsk(r.chat_id, r.message_id)) === 'done') done++
        else kept++
      }
    } finally {
      retrying = false
    }
    log(`ask unpin retry: ${done} unpinned, ${kept} kept for the next retry`)
    return { done, kept }
  }

  /**
   * Reads the ledger synchronously. Take the snapshot before the `ask` tool can
   * run, so it holds only asks that earlier processes recorded.
   */
  function snapshotForSweep(): LedgerEntry[] {
    try {
      return readLedger(path, log)
    } catch (err) {
      log(`pinned-asks ledger read failed, startup sweep skipped: ${err}`)
      return []
    }
  }

  /** Unpins each snapshot entry, one at a time. Entries that fail stay for the next start. */
  async function sweep(snapshot: LedgerEntry[]): Promise<{ done: number; kept: number }> {
    let done = 0
    let kept = 0
    for (const e of snapshot) {
      const result = await unpinAsk(e.chat_id, e.message_id)
      if (result === 'done') done++
      else if (result === 'kept') kept++
    }
    if (snapshot.length > 0) log(`ask pin sweep: ${done} unpinned, ${kept} kept for the next start`)
    return { done, kept }
  }

  /**
   * Evicts asks older than `ASK_TTL_MS` and the oldest asks over `cap`,
   * unpins each one it evicts, and returns them.
   */
  function expireAsks<V extends AskRef>(map: Map<string, V>, cap: number): V[] {
    const evicted = evictAsks(map, now() - ASK_TTL_MS, cap)
    for (const e of evicted) void unpinAsk(e.chat_id, e.message_id)
    return evicted
  }

  /**
   * Registers a sent ask, pins it, and then evicts expired asks and the oldest
   * asks over `cap`, unpinning each one it evicts. The eviction runs after the
   * registration, so concurrent sends can't push the map past the cap.
   * Returns the evicted asks.
   */
  function registerAsk<V extends AskRef>(map: Map<string, V>, askId: string, entry: V, cap: number): V[] {
    map.set(askId, entry)
    void onAskSent(entry.chat_id, entry.message_id)
    return expireAsks(map, cap)
  }

  /**
   * Runs `expireAsks` and `retryUnpins` every `intervalMs`, so an ask expires
   * after 24 hours even when no later ask registers, and an unpin that failed
   * gets another try. The timer is unref'd, so it never keeps the process
   * alive. Returns a function that stops the timer.
   */
  function startExpiryTimer<V extends AskRef>(
    map: Map<string, V>,
    cap: number,
    intervalMs: number = ASK_EXPIRY_INTERVAL_MS,
  ): () => void {
    const timer = setInterval(() => {
      try {
        void retryUnpins()
        const evicted = expireAsks(map, cap)
        if (evicted.length > 0) log(`ask expiry: evicted ${evicted.length} ask(s), unpins queued`)
      } catch (err) {
        log(`ask expiry failed: ${err}`)
      }
    }, intervalMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  /**
   * Handles a tap on an ask button that `map` no longer holds, for example
   * after a restart or an eviction: unpins the tapped message by its exact ID,
   * clears its ledger entry, and removes its dead buttons. Both IDs come from
   * the callback query and must be integers, or the call makes no API call.
   * A message that still belongs to a pending ask is left alone. Failures are
   * logged and never reject.
   */
  async function onExpiredTap<V extends AskRef>(
    map: Map<string, V>,
    chat_id: unknown,
    message_id: unknown,
  ): Promise<ExpiredTapResult> {
    if (!isMessageId(chat_id) || !isMessageId(message_id)) {
      log(`expired ask tap skipped: chat ${String(chat_id)} or message ${String(message_id)} is not an integer`)
      return 'skipped'
    }
    const chat = String(chat_id)
    if (findAskByMessage(map, chat, message_id)) return 'live'
    await unpinAsk(chat, message_id)
    try {
      await api.clearButtons(chat, message_id)
    } catch (err) {
      log(`expired ask buttons not removed: ${describe(err)}`)
    }
    return 'cleared'
  }

  /** Resolves once every queued pin and unpin has settled. */
  async function settled(): Promise<void> {
    while (chains.size > 0) await Promise.all(chains.values())
  }

  return { onAskSent, unpinAsk, snapshotForSweep, sweep, registerAsk, expireAsks, retryUnpins, startExpiryTimer, onExpiredTap, settled }
}

export type PinnedAsks = ReturnType<typeof createPinnedAsks>

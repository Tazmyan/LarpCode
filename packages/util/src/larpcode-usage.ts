// Local usage aggregation over OpenCode's own SQLite history (read-only).
// The server runs inside Bun, so `bun:sqlite` is imported lazily with a
// variable specifier: a host without it gets an `{ ok: false, error }`
// payload instead of failing startup. Queries stay within SQLite 3.39.4 so
// macOS system SQLite keeps working (no `->`/`->>`, no `unixepoch()`).

import { readdir, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { roots } from "#global-roots"

export const USAGE_DEFAULT_DAYS = 30
export const USAGE_MAX_DAYS = 366

type Env = Record<string, string | undefined>

export type UsageTotals = {
  requests: number
  tokens: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export type UsageModel = UsageTotals & {
  model: string
  provider: string
}

export type UsageDay = UsageTotals & {
  date: string
  ts: number
  models: UsageModel[]
}

export type UsagePayload =
  | {
      ok: true
      from: number
      to: number
      days: number
      generatedAt: number
      totals: UsageTotals
      daily: UsageDay[]
      models: UsageModel[]
    }
  | { ok: false; error: string; generatedAt: number }

type RawUsageRow = {
  day: string
  model: string
  provider: string
  requests: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

const DB_FILE = "opencode.db"

function zeroTotals(): UsageTotals {
  return { requests: 0, tokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

function finiteNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

export function clampUsageDays(raw: unknown): number {
  const n = Math.trunc(finiteNumber(raw))
  if (n === 0) return USAGE_DEFAULT_DAYS
  return Math.min(USAGE_MAX_DAYS, Math.max(1, n))
}

export function opencodeDataDir(env: Env = process.env): string {
  const base = env.XDG_DATA_HOME?.trim()
  if (base) return join(base, "opencode")
  try {
    return roots("opencode").data
  } catch {
    return join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".local", "share", "opencode")
  }
}

export async function resolveUsageDatabase(env: Env = process.env): Promise<string | null> {
  const dataDir = opencodeDataDir(env)
  const explicit = env.OPENCODE_DB?.trim()
  if (explicit && explicit !== ":memory:") {
    const path = resolve(dataDir, explicit)
    return (await isFile(path)) ? path : null
  }
  const direct = resolve(dataDir, DB_FILE)
  if (await isFile(direct)) return direct
  let names: string[] = []
  try {
    names = await readdir(dataDir)
  } catch {
    return null
  }
  let best: { path: string; mtime: number } | null = null
  for (const name of names) {
    if (!/^opencode-[A-Za-z0-9._-]+\.db$/.test(name)) continue
    const path = resolve(dataDir, name)
    try {
      const info = await stat(path)
      if (!info.isFile()) continue
      if (!best || info.mtimeMs > best.mtime) best = { path, mtime: info.mtimeMs }
    } catch {
      /* vanished or unreadable */
    }
  }
  return best ? best.path : null
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

function localDayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

type Window = { from: number; to: number; dates: Array<{ date: string; ts: number }> }

function usageWindow(days: number, now: Date): Window {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1))
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const dates: Array<{ date: string; ts: number }> = []
  for (let i = 0; i < days; i += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    dates.push({ date: localDayKey(day), ts: day.getTime() })
  }
  return { from: start.getTime(), to: end.getTime(), dates }
}

function addInto(target: UsageTotals, source: UsageTotals): void {
  target.requests += source.requests
  target.tokens += source.tokens
  target.input += source.input
  target.output += source.output
  target.reasoning += source.reasoning
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
}

function sortModels(list: UsageModel[]): UsageModel[] {
  return list.sort(
    (a, b) =>
      b.tokens - a.tokens ||
      b.requests - a.requests ||
      a.model.localeCompare(b.model) ||
      a.provider.localeCompare(b.provider),
  )
}

const QUERY = `
SELECT
  date(CAST(time_created / 1000 AS INTEGER), 'unixepoch', 'localtime') AS day,
  COALESCE(json_extract(data, '$.model.id'), '') AS model,
  COALESCE(json_extract(data, '$.model.providerID'), '') AS provider,
  COUNT(*) AS requests,
  COALESCE(SUM(CAST(json_extract(data, '$.tokens.input') AS INTEGER)), 0) AS input,
  COALESCE(SUM(CAST(json_extract(data, '$.tokens.output') AS INTEGER)), 0) AS output,
  COALESCE(SUM(CAST(json_extract(data, '$.tokens.reasoning') AS INTEGER)), 0) AS reasoning,
  COALESCE(SUM(CAST(json_extract(data, '$.tokens.cache.read') AS INTEGER)), 0) AS cacheRead,
  COALESCE(SUM(CAST(json_extract(data, '$.tokens.cache.write') AS INTEGER)), 0) AS cacheWrite
FROM session_message
WHERE type = 'assistant'
  AND time_created >= ?
  AND time_created < ?
  AND json_extract(data, '$.tokens') IS NOT NULL
GROUP BY day, model, provider
ORDER BY day, model, provider
`

type SqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): { all(...params: unknown[]): unknown[] }
  close(): void
}

async function openReadOnly(path: string): Promise<SqliteDatabase> {
  const specifier = ["bun", "sqlite"].join(":")
  const sqlite = (await import(specifier)) as {
    Database?: new (path: string, opts?: { readonly?: boolean }) => SqliteDatabase
  }
  if (!sqlite || typeof sqlite.Database !== "function") throw new Error("bun:sqlite is not available in this runtime")
  return new sqlite.Database(path, { readonly: true })
}

export type CollectUsageOptions = {
  days?: unknown
  now?: Date
  env?: Env
  dbPath?: string | null
}

export async function collectUsage(options: CollectUsageOptions = {}): Promise<UsagePayload> {
  const generatedAt = Date.now()
  const days = clampUsageDays(options.days)
  const now = options.now ?? new Date(generatedAt)
  const window = usageWindow(days, now)
  let dbPath = options.dbPath
  if (dbPath === undefined) dbPath = await resolveUsageDatabase(options.env ?? process.env)
  if (!dbPath) {
    return { ok: false, error: "OpenCode session database (opencode.db) was not found.", generatedAt }
  }
  let db: SqliteDatabase | null = null
  try {
    db = await openReadOnly(dbPath)
    db.exec("PRAGMA busy_timeout = 2000")
    const rows = db.prepare(QUERY).all(window.from, window.to) as RawUsageRow[]
    return buildPayload(rows, window, days, generatedAt)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `Could not read session usage: ${message}`, generatedAt }
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        /* already closed */
      }
    }
  }
}

function buildPayload(rows: RawUsageRow[], window: Window, days: number, generatedAt: number): UsagePayload {
  const daily: UsageDay[] = window.dates.map(({ date, ts }) => ({ date, ts, ...zeroTotals(), models: [] }))
  const byDate = new Map(daily.map((day) => [day.date, day]))
  for (const row of rows) {
    const day = byDate.get(row.day)
    if (!day) continue
    const input = finiteNumber(row.input)
    const output = finiteNumber(row.output)
    const reasoning = finiteNumber(row.reasoning)
    const cacheRead = finiteNumber(row.cacheRead)
    const cacheWrite = finiteNumber(row.cacheWrite)
    const model: UsageModel = {
      model: typeof row.model === "string" && row.model ? row.model : "unknown",
      provider: typeof row.provider === "string" ? row.provider : "",
      requests: finiteNumber(row.requests),
      tokens: input + output + reasoning + cacheRead + cacheWrite,
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
    }
    day.models.push(model)
    addInto(day, model)
  }
  const totals = zeroTotals()
  const modelsByKey = new Map<string, UsageModel>()
  for (const day of daily) {
    day.models = sortModels(day.models)
    addInto(totals, day)
    for (const model of day.models) {
      const key = `${model.provider}\u0000${model.model}`
      const existing = modelsByKey.get(key)
      if (existing) addInto(existing, model)
      else modelsByKey.set(key, { ...model })
    }
  }
  const models = sortModels([...modelsByKey.values()])
  return { ok: true, from: window.from, to: window.to, days, generatedAt, totals, daily, models }
}

import { Buffer } from "node:buffer"
import type { Stats } from "node:fs"
import { open, readFile, stat, type FileHandle } from "../fs/resilient"
import { fsErrorCode } from "../fs/retry"

import type { TranscriptEntry } from "./entries"

export function isTranscriptEntry(value: unknown): value is TranscriptEntry {
  if (!value || typeof value !== "object") return false
  const row = value as Record<string, unknown>
  if (
    typeof row.kind !== "string" ||
    typeof row.captured_at !== "string" ||
    typeof row.source_line_id !== "string" ||
    typeof row.source_message_id !== "string"
  )
    return false
  if (row.kind === "tool_call") return true
  return (
    (row.kind === "user" || row.kind === "assistant" || row.kind === "reasoning" || row.kind === "error") &&
    typeof row.text === "string"
  )
}

function parseTranscriptRows(raw: string): TranscriptEntry[] {
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line)
      if (!isTranscriptEntry(parsed)) throw new Error("Invalid transcript journal row")
      return parsed
    })
}

// Rows end with their ids, so these bytes tell one last row from another.
const PREFIX_END_BYTES = 256

interface Tail {
  readonly byteOffset: number
  readonly mtimeMs: number
  readonly file: string
  /** The bytes right before `byteOffset`: growth is an append only if they are still there. */
  readonly prefixEnd: Buffer
  readonly entries: TranscriptEntry[]
}

function fileId(stats: Pick<Stats, "dev" | "ino">): string {
  return `${stats.dev}:${stats.ino}`
}

/**
 * The parsed rows of one transcript.jsonl, kept so steady-state settles (the mass-wake hot path,
 * omo#14351) pay no read. Every row of the session is held, so the owner decides how long a cache
 * stays resident and drops it with `release()` (code-yeongyu/senpi#8168); the next read reloads
 * from disk.
 */
export class TranscriptTailCache {
  private tail?: Tail

  constructor(private readonly transcriptPath: string) {}

  release(): void {
    this.tail = undefined
  }

  async record(entries: TranscriptEntry[]): Promise<void> {
    const stats = await stat(this.transcriptPath)
    const prefixEnd = await this.readRange(Math.max(0, stats.size - PREFIX_END_BYTES), stats.size)
    this.tail =
      prefixEnd === undefined
        ? undefined
        : { byteOffset: stats.size, mtimeMs: stats.mtimeMs, file: fileId(stats), prefixEnd, entries }
  }

  async read(): Promise<TranscriptEntry[]> {
    let size: number
    let mtimeMs: number
    let file: string
    try {
      const stats = await stat(this.transcriptPath)
      size = stats.size
      mtimeMs = stats.mtimeMs
      file = fileId(stats)
    } catch (error) {
      if (fsErrorCode(error) !== "ENOENT") throw error
      this.tail = undefined
      return []
    }
    // Growth reads the appended tail alone; a shrink or another file (prune, rewrite, foreign writer) falls back
    // to the full load. Same size is only "unchanged" with the same mtime: a prune that regrows to
    // the old size is a new file, and one that regrows past it does not hold the cached rows' last bytes.
    const cached = this.tail?.file === file ? this.tail : undefined
    if (cached !== undefined && size === cached.byteOffset && mtimeMs === cached.mtimeMs) return cached.entries
    if (cached !== undefined && size > cached.byteOffset) {
      const appended = await this.readAppended(size, cached)
      if (appended !== undefined) {
        const entries = [...cached.entries, ...appended.rows]
        this.tail = { byteOffset: size, mtimeMs, file, prefixEnd: appended.prefixEnd, entries }
        return entries
      }
    }
    let raw: string
    try {
      raw = await readFile(this.transcriptPath, "utf8")
    } catch (error) {
      if (fsErrorCode(error) !== "ENOENT") throw error
      this.tail = undefined
      return []
    }
    const entries = parseTranscriptRows(raw)
    // One character more than needed: the cut may split a surrogate pair.
    const prefixEnd = Buffer.from(raw.slice(-PREFIX_END_BYTES - 1), "utf8").subarray(-PREFIX_END_BYTES)
    this.tail = { byteOffset: size, mtimeMs, file, prefixEnd, entries }
    return entries
  }

  private async readAppended(
    size: number,
    { byteOffset, prefixEnd }: Tail,
  ): Promise<{ readonly rows: readonly TranscriptEntry[]; readonly prefixEnd: Buffer } | undefined> {
    const bytes = await this.readRange(byteOffset - prefixEnd.length, size)
    if (bytes === undefined || !bytes.subarray(0, prefixEnd.length).equals(prefixEnd)) return undefined
    try {
      const rows = parseTranscriptRows(bytes.subarray(prefixEnd.length).toString("utf8"))
      return { rows, prefixEnd: Buffer.from(bytes.subarray(-PREFIX_END_BYTES)) }
    } catch {
      return undefined
    }
  }

  private async readRange(start: number, end: number): Promise<Buffer | undefined> {
    let handle: FileHandle | undefined
    try {
      handle = await open(this.transcriptPath, "r")
      const buffer = Buffer.alloc(end - start)
      let filled = 0
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled)
        if (bytesRead === 0) return undefined
        filled += bytesRead
      }
      return buffer
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}

// Reads facts queue entries from one directory (the hot queue dir or parked/). A conversation filter
// matches the hash the file name carries, so unrelated payloads are never opened.
import { open, readFile, readdir } from "../fs/resilient"
import { join } from "node:path"

import { parseQueueEntry, queueConversationHash, type FactsQueueEntry } from "./schema"

const LEDGER_FILES = new Set(["consumed.json", "failures.json", "claims.json"])

export type ScannedQueueEntry = FactsQueueEntry & { readonly filePath: string }

async function queueNames(dir: string, conversationId?: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    // Only an absent directory means "no entries"; any other error must surface, or a caller that needs every
    // retained endpoint (the enqueue anchor) would silently move backward.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
  const conversationPart = conversationId === undefined ? undefined : `-${queueConversationHash(conversationId)}-`
  return names.filter((name) => {
    if (!name.endsWith(".json") || LEDGER_FILES.has(name)) return false
    return conversationPart === undefined || name.includes(conversationPart)
  })
}

async function readEntry(filePath: string): Promise<FactsQueueEntry | undefined> {
  const raw = await readFile(filePath, "utf8").catch(() => undefined)
  return raw === undefined ? undefined : parseQueueEntry(raw)
}

export interface RetainedEndpoints {
  /** One per retained file of the conversation, as a scan that reads every file would find them. */
  readonly endpoints: readonly string[]
  /** The same ends by file name and fingerprint, to pass to the next call. */
  readonly remembered: ReadonlyMap<string, string>
}

/**
 * Parking renames a file and keeps its bytes, so an end that was read once holds while the name, device, inode,
 * size and mtime stay the same. Every file is still opened for reading: one that can no longer be read does not
 * count, exactly as when nothing is remembered.
 */
export async function retainedEndpoints(
  dirs: readonly string[],
  conversationId: string,
  previous?: ReadonlyMap<string, string>,
): Promise<RetainedEndpoints> {
  const endpoints: string[] = []
  const remembered = new Map<string, string>()
  for (const dir of dirs) {
    for (const name of await queueNames(dir, conversationId)) {
      const handle = await open(join(dir, name), "r").catch(() => undefined)
      if (handle === undefined) continue
      try {
        const stats = await handle.stat().catch(() => undefined)
        const key = stats && `${name}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`
        let endpoint = key === undefined ? undefined : previous?.get(key)
        if (endpoint === undefined) {
          const raw = await handle.readFile("utf8").catch(() => undefined)
          const entry = raw === undefined ? undefined : parseQueueEntry(raw)
          if (entry?.conversationId !== conversationId) continue
          endpoint = entry.range.end_message_id
        }
        endpoints.push(endpoint)
        if (key !== undefined) remembered.set(key, endpoint)
      } finally {
        await handle.close().catch(() => {})
      }
    }
  }
  return { endpoints, remembered }
}

export async function scanQueueEntries(dir: string, conversationId?: string): Promise<ScannedQueueEntry[]> {
  const entries: ScannedQueueEntry[] = []
  for (const name of (await queueNames(dir, conversationId)).sort()) {
    const filePath = join(dir, name)
    const parsed = await readEntry(filePath)
    if (parsed === undefined) continue
    entries.push({ ...parsed, filePath })
  }
  return entries
}

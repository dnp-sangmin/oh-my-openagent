// Reads facts queue entries from one directory (the hot queue dir or parked/). A conversation filter
// matches the hash the file name carries, so unrelated payloads are never opened.
import { readFile, readdir, stat } from "../fs/resilient"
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

export interface RetainedEndpoint {
  readonly endMessageId: string
  readonly file: string
}

/** Parking renames a file and keeps its bytes, so an endpoint read once holds until the file itself changes. */
export async function retainedEndpoints(
  dirs: readonly string[],
  conversationId: string,
  previous?: ReadonlyMap<string, RetainedEndpoint>,
): Promise<Map<string, RetainedEndpoint>> {
  const retained = new Map<string, RetainedEndpoint>()
  for (const dir of dirs) {
    for (const name of await queueNames(dir, conversationId)) {
      const filePath = join(dir, name)
      const stats = await stat(filePath).catch(() => undefined)
      if (stats === undefined) continue
      const file = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`
      const cached = previous?.get(name)
      if (cached?.file === file) {
        retained.set(name, cached)
        continue
      }
      const entry = await readEntry(filePath)
      if (entry?.conversationId === conversationId) retained.set(name, { endMessageId: entry.range.end_message_id, file })
    }
  }
  return retained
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

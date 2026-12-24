import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as resilient from "../fs/resilient"
import { landsIn } from "../fs/spy-scope.test-support"
import { TranscriptJournal } from "./store"

const roots: string[] = []
let readSpy: Mock<typeof resilient.readFile>
beforeEach(() => {
  readSpy = spyOn(resilient, "readFile")
})
afterEach(() => {
  readSpy.mockRestore()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function journal(): { readonly store: TranscriptJournal; readonly transcriptReads: () => number } {
  const root = mkdtempSync(join(tmpdir(), "omo-transcript-cache-"))
  roots.push(root)
  const store = new TranscriptJournal({ journalDir: join(root, "conversation-a") })
  return {
    store,
    transcriptReads: () =>
      readSpy.mock.calls.filter(([path]) => landsIn(root, path) && path === store.transcriptPath).length,
  }
}

function userTurns(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user" as const,
    messageId: `m${index}`,
    text: `turn ${index}`,
  }))
}

describe("TranscriptJournal cache residency (code-yeongyu/senpi#8168)", () => {
  test("#given a journal whose rows are cached #when a settle reconciles without releasing #then the transcript is not read again", async () => {
    // given
    const { store, transcriptReads } = journal()
    await store.reconcile(userTurns(12))
    const readsBefore = transcriptReads()

    // when
    const result = await store.reconcile(userTurns(12))

    // then
    expect(result).toEqual({ appended: 0, skipped: 12 })
    expect(transcriptReads()).toBe(readsBefore)
  })

  test("#given a journal whose cache was released #when the next settle reconciles #then it reloads every row from disk once and still deduplicates", async () => {
    // given
    const { store, transcriptReads } = journal()
    await store.reconcile(userTurns(12))
    const rows = await store.readEntries()
    const readsBefore = transcriptReads()

    // when
    store.releaseCache()
    const result = await store.reconcile(userTurns(13))

    // then
    expect(transcriptReads()).toBe(readsBefore + 1)
    expect(result).toEqual({ appended: 1, skipped: 12 })
    expect((await store.readEntries()).slice(0, 12)).toEqual(rows)
  })
})

describe("TranscriptJournal cache and a replaced transcript", () => {
  const lines = (rows: readonly unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("")

  test.each(["a new file", "the same file, rewritten in place"])(
    "#given cached rows #when %s holds a longer transcript whose first row has the old length #then the new rows are read",
    async (how) => {
      // given
      const { store } = journal()
      await store.reconcile(userTurns(1))
      const [cached] = await store.readEntries()
      if (cached === undefined) throw new Error("expected one cached row")
      const first = { ...cached, text: "TURN 0", source_message_id: "x0", source_line_id: cached.source_line_id.replace("m0", "x0") }
      const second = { ...first, source_message_id: "x1", source_line_id: first.source_line_id.replace("x0", "x1") }
      expect(lines([first])).toHaveLength(lines([cached]).length)

      // when
      if (how === "a new file") rmSync(store.transcriptPath)
      writeFileSync(store.transcriptPath, lines([first, second]))

      // then
      expect(await store.readEntries()).toEqual([first, second])
    },
  )

  test("#given a file handle that returns fewer bytes than asked #when rows were appended by another process #then no row is missed", async () => {
    // given
    const { store } = journal()
    await store.reconcile(userTurns(1))
    const [cached] = await store.readEntries()
    if (cached === undefined) throw new Error("expected one cached row")
    const row = (id: string) => ({ ...cached, source_message_id: id, source_line_id: cached.source_line_id.replace("m0", id) })
    writeFileSync(store.transcriptPath, lines([row("m1"), row("m2")]), { flag: "a" })
    const open = resilient.open
    const chunk = lines([row("m1")]).length
    const openSpy = spyOn(resilient, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>
      Object.defineProperty(handle, "read", {
        configurable: true,
        value: (buffer: Buffer, offset: number, length: number, position: number) => read(buffer, offset, Math.min(length, chunk), position),
      })
      return handle
    })

    // when
    try {
      const rows = await store.readEntries()

      // then
      expect(rows.map((entry) => entry.source_message_id)).toEqual(["m0", "m1", "m2"])
    } finally {
      openSpy.mockRestore()
    }
  })
})

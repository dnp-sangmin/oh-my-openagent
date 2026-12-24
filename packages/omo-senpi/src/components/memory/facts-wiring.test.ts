import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  TranscriptJournal,
  buildIdentityPaths,
  type MemoryIdentityPaths,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"
import * as resilient from "@oh-my-opencode/memory-core/fs"

import { createMemoryIdentityContext } from "./context"
import { createMemoryFactsWiring } from "./facts-wiring"
import { loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { createMemoryRuntimeWiring } from "./wiring-runtime"
import { realpathSync } from "node:fs"
import { rmEfaultTolerant } from "./teardown.test-support"
import { remainingTestTime, useTestTimeout } from "../../../../../test-support/test-deadline"

const IDENTITY = "facts-wiring-agent"
const SESSION = "session-alpha"
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rmEfaultTolerant(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })),
  )
})

async function fixture(): Promise<MemoryIdentityPaths> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-facts-wiring-")))
  tempDirs.push(dir)
  const paths = buildIdentityPaths(join(dir, "memory"), IDENTITY)
  await mkdir(paths.locks, { recursive: true })
  await mkdir(paths.factsQueue, { recursive: true })
  return paths
}

function entry(kind: "user" | "assistant", messageId: string): TranscriptEntry {
  return {
    kind,
    text: `${kind} ${messageId}`,
    captured_at: "2026-01-01T00:00:00.000Z",
    source_line_id: `${messageId}:${kind}`,
    source_message_id: messageId,
  }
}

/** Seeds the real journal so the wiring reads entries through TranscriptJournal. */
async function seedJournal(paths: MemoryIdentityPaths, count: number): Promise<void> {
  const journal = new TranscriptJournal({ journalDir: join(paths.transcripts, SESSION) })
  const entries: TranscriptEntry[] = []
  for (let index = 1; index <= count; index += 1) {
    entries.push(entry("user", `m${index}`), entry("assistant", `m${index}`))
  }
  await journal.append(entries)
}

async function queueFileCount(paths: MemoryIdentityPaths): Promise<number> {
  const names = await readdir(paths.factsQueue).catch(() => [] as string[])
  return names.filter((name) => name.endsWith(".json") && name !== "consumed.json" && name !== "claims.json").length
}

function wiringFor(paths: MemoryIdentityPaths, enabled: boolean) {
  return createMemoryFactsWiring({
    identity: IDENTITY,
    identityPaths: paths,
    factsEnabled: () => enabled,
  })
}

function runtimeFor(paths: MemoryIdentityPaths) {
  const identity = createMemoryIdentityContext({
    identity: IDENTITY,
    identityPaths: paths,
    binding: { identity: IDENTITY, repoPathHash: "hash", boundAt: 1 },
  })
  const runtime = createMemoryRuntimeWiring(
    {
      sessions: new Map(),
      loadConfig: () => loadedMemoryConfig(memorySettings()),
      cwd: () => paths.transcripts,
      env: {},
      createFactsExtractor: () => ({
        launchPending: async () => ({ status: "empty" }),
        reconcilePending: async () => ({ status: "empty" }),
      }),
    },
    {},
  )
  return { facts: runtime.factsWiringFor(identity), journals: runtime.journalWiringFor(identity) }
}

describe("facts wiring settle enqueue", () => {
  test("#given a resident journal #when facts settle twice #then the transcript is read in full once", async () => {
    const paths = await fixture()
    await seedJournal(paths, 1)
    const { facts, journals } = runtimeFor(paths)
    const journal = journals.journalFor(SESSION)
    const reads = spyOn(resilient, "readFile")
    try {
      expect((await facts.onSettled(SESSION)).enqueued).toBe(true)
      await journal.append([entry("user", "grown")])
      expect(await facts.onSettled(SESSION)).toMatchObject({ enqueued: true, entry: { entries: [entry("user", "grown")] } })
      expect(reads.mock.calls.filter(([path]) => path === journal.transcriptPath)).toHaveLength(1)
    } finally {
      reads.mockRestore()
    }
  })

  test("#given a growing transcript #when resident or fresh #then facts publish the same range, entries and lead", async () => {
    async function delta(resident: boolean) {
      const paths = await fixture()
      const { facts, journals } = runtimeFor(paths)
      const journal = journals.journalFor(SESSION)
      await journal.append([entry("assistant", "proposal")])
      if (!resident) journals.release(SESSION)
      expect((await facts.enqueueSettled(SESSION)).enqueued).toBe(true)
      await journal.append([entry("user", "reply"), entry("assistant", "answer")])
      const result = await facts.enqueueSettled(SESSION)
      if (!result.enqueued) throw new Error("expected the reply delta")
      const { range, entries, lead } = result.entry
      return { range, entries, lead }
    }

    const fresh = await delta(false)
    expect(fresh).toEqual({
      range: { start_message_id: "reply", end_message_id: "answer", start_line: 1, end_snapshot_line: 3 },
      entries: [entry("user", "reply"), entry("assistant", "answer")],
      lead: entry("assistant", "proposal"),
    })
    expect(await delta(true)).toEqual(fresh)
  })

  test("#given a resident journal #when another process rebuilds a longer transcript #then facts publish what a cold read publishes", async () => {
    async function afterRebuild(resident: boolean) {
      const paths = await fixture()
      const { facts, journals } = runtimeFor(paths)
      const journal = journals.journalFor(SESSION)
      await journal.append([entry("user", "first")])
      expect((await facts.enqueueSettled(SESSION)).enqueued).toBe(true)
      const rebuilt = [entry("user", "other"), entry("assistant", "third")]
      await rm(journal.transcriptPath)
      await writeFile(journal.transcriptPath, rebuilt.map((row) => `${JSON.stringify(row)}\n`).join(""))
      if (!resident) journals.release(SESSION)
      const result = await facts.enqueueSettled(SESSION)
      if (!result.enqueued) throw new Error("expected the rebuilt rows")
      const { range, entries, lead } = result.entry
      return { range, entries, lead }
    }

    const cold = await afterRebuild(false)
    expect(cold.entries).toEqual([entry("user", "other"), entry("assistant", "third")])
    expect(await afterRebuild(true)).toEqual(cold)
  })

  test("#given a released session #when facts settle late #then its journal stays nonresident", async () => {
    const paths = await fixture()
    const { facts, journals } = runtimeFor(paths)
    await journals.journalFor(SESSION).append([entry("user", "late")])
    journals.release(SESSION)

    expect((await facts.enqueueSettled(SESSION)).enqueued).toBe(true)
    expect(journals.residentJournal(SESSION)).toBeUndefined()
  })

  test("#given debounce four #when four settles complete #then exactly one all-pending extractor launch fires", async () => {
    useTestTimeout(30_000)
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    let launches = 0
    let signalLaunch: (() => void) | undefined
    const launched = new Promise<void>((resolve) => {
      signalLaunch = resolve
    })
    const wiring = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      debounceSettles: () => 4,
      extractor: {
        launchPending: async () => {
          launches += 1
          signalLaunch?.()
        },
        reconcilePending: async () => undefined,
      },
    })

    // when
    await wiring.onSettled(SESSION)
    await wiring.onSettled(SESSION)
    await wiring.onSettled(SESSION)
    expect(launches).toBe(0)
    await wiring.onSettled(SESSION)
    await Promise.race([
      launched,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("facts launch did not fire")), remainingTestTime()),
      ),
    ])

    // then
    expect(launches).toBe(1)
    expect(await queueFileCount(paths)).toBe(1)
  }, 30_000)

  test("#given facts enabled and a new journal delta #when settle runs #then one queue file is published", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, true)

    // when
    const result = await wiring.enqueueSettled(SESSION)

    // then
    expect(result.enqueued).toBe(true)
    expect(await queueFileCount(paths)).toBe(1)
  }, 30_000)

  test("#given the same cursor #when settle runs twice #then no duplicate entry is published", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, true)
    await wiring.enqueueSettled(SESSION)

    // when
    const duplicate = await wiring.enqueueSettled(SESSION)

    // then
    expect(duplicate.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(1)
  }, 30_000)

  test("#given facts disabled #when settle runs #then nothing is enqueued", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, false)

    // when
    const result = await wiring.enqueueSettled(SESSION)

    // then
    expect(result.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)

  test("#given an empty journal #when settle runs #then nothing is enqueued", async () => {
    // given
    const paths = await fixture()
    const wiring = wiringFor(paths, true)

    // when
    const result = await wiring.enqueueSettled(SESSION)

    // then
    expect(result.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)

  test("#given a pre-aborted drain signal #when final-delta enqueue is requested #then no journal read or queue mutation starts", async () => {
    const paths = await fixture()
    const controller = new AbortController()
    controller.abort()
    let journalReads = 0
    const wiring = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      createJournal: () =>
        ({
          readEntries: async () => {
            journalReads += 1
            return [entry("user", "m1")]
          },
        }) as unknown as TranscriptJournal,
    })

    const result = await wiring.enqueueSettled(SESSION, controller.signal)

    expect(result.enqueued).toBe(false)
    expect(journalReads).toBe(0)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)

  test("#given abort arrives while the final journal delta is being read #when enqueue reaches the queue boundary #then no queue mutation starts", async () => {
    const paths = await fixture()
    const controller = new AbortController()
    const wiring = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      createJournal: () =>
        ({
          readEntries: async () => {
            controller.abort()
            return [entry("user", "m1")]
          },
        }) as unknown as TranscriptJournal,
    })

    const result = await wiring.enqueueSettled(SESSION, controller.signal)

    expect(result.enqueued).toBe(false)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)
})

describe("facts wiring session_start reconcile", () => {
  test("#given an inherited queue and default debounce #when the first settled turn arrives #then the backlog launches immediately", async () => {
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)
    let launches = 0
    const recovered = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      extractor: {
        launchPending: async () => {
          launches += 1
        },
        reconcilePending: async () => undefined,
      },
    })
    recovered.reconcileExtractor(SESSION)
    expect(launches).toBe(0)

    await recovered.onSettled(SESSION)

    expect(launches).toBe(1)
    await recovered.onSettled(SESSION)
    expect(launches).toBe(1)
  }, 30_000)

  test("#given backlog remains after a first-turn launch #when the same session rebinds and its next real turn settles #then backlog launches again", async () => {
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)
    let launches = 0
    const recovered = createMemoryFactsWiring({
      identity: IDENTITY,
      identityPaths: paths,
      factsEnabled: () => true,
      extractor: {
        launchPending: async () => {
          launches += 1
        },
        reconcilePending: async () => undefined,
      },
    })
    await recovered.onSettled(SESSION)
    expect(launches).toBe(1)

    recovered.reconcileExtractor(SESSION)
    expect(launches).toBe(1)
    await recovered.onSettled(SESSION)

    expect(launches).toBe(2)
  }, 30_000)

  test("#given a leftover queue file from a crashed run #when reconcile runs #then it is reported launchable", async () => {
    // given: a settle published an entry that no extractor ever consumed
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)

    // when: a fresh session starts and reconciles the durable queue
    const recovered = wiringFor(paths, true)
    const launchable = await recovered.reconcilePending()

    // then
    expect(launchable).toHaveLength(1)
    expect(launchable[0]?.conversationId).toBe(SESSION)
    expect(launchable[0]?.range.end_message_id).toBe("m2")
  }, 30_000)

  test("#given facts disabled #when reconcile runs #then no leftover work is reported", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    await wiringFor(paths, true).enqueueSettled(SESSION)

    // when
    const launchable = await wiringFor(paths, false).reconcilePending()

    // then
    expect(launchable).toHaveLength(0)
  }, 30_000)

  test("#given a consumed batch #when reconcile runs #then nothing is left to relaunch", async () => {
    // given
    const paths = await fixture()
    await seedJournal(paths, 2)
    const wiring = wiringFor(paths, true)
    await wiring.enqueueSettled(SESSION)

    // when
    await wiring.markConsumed(await wiring.reconcilePending())

    // then
    expect(await wiring.reconcilePending()).toHaveLength(0)
    expect(await queueFileCount(paths)).toBe(0)
  }, 30_000)
})

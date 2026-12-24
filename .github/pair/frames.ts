// CPU of the per-frame record check: the real task store and manager, a quiet running background child, 90 ms frames
// driven back to back. `list` is not called on these frames, so the only store work is the check itself.
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

const root = process.argv[2]!
const P = `${root}/packages`
const { createTaskRecordStore } = await import(`${P}/senpi-task/src/store/index.ts`)
const { createTaskManager } = await import(`${P}/senpi-task/src/manager/manager.ts`)
const { FakeRunner, categoryPlanner, settings } = await import(`${P}/senpi-task/src/manager/__fixtures__/manager-fakes.ts`)
const { createTaskStatusUi } = await import(`${P}/omo-senpi/src/components/task/${process.argv[4]}`)

const { loadPiTui } = await import(`${P}/senpi-task/src/lazy/pi-tui.ts`)
await loadPiTui()

const record = (id: string, background: boolean, status: string) => ({
  task_id: id,
  status,
  residency_state: "resident",
  parent_session_id: "s",
  root_session_id: "s",
  depth: 1,
  execution_mode: "in-process",
  model: "test/model",
  name: id,
  notify_on_terminal: background,
  created_at: "2026-07-20T00:00:00.000Z",
  updated_at: "2026-07-20T00:00:00.000Z",
  notification: { run_epoch: 0, notified_epoch: -1 },
})

const FRAMES = 4000
for (const finished of [0, 10, 50])
  for (let round = 0; round < 3; round += 1) {
    const dir = mkdtempSync(join(process.argv[3]!, "cpu7-"))
    try {
      const store = createTaskRecordStore({ project_dir: dir, task: { state_dir: join(dir, "state") } })
      store.save(record("st_00000001", true, "running"))
      for (let i = 0; i < finished; i += 1)
        store.save(record(`st_${(i + 16).toString(16).padStart(8, "0")}`, true, "completed"))
      const manager = createTaskManager({
        store,
        runners: { "in-process": new FakeRunner(), process: new FakeRunner() },
        planner: categoryPlanner(),
        config: settings({ default_concurrency: 5, max_depth: 1 }),
        cwd: dir,
      })
      let reads = 0
      const original = manager.wasBackground.bind(manager)
      manager.wasBackground = (id: string) => {
        reads += 1
        return original(id)
      }
      let next: (() => void) | undefined
      let last = ""
      const ui = createTaskStatusUi({
        manager,
        runtime: {
          ui: () => ({ setWidget: (_k: string, rows?: string[]) => (last = rows?.join("|") ?? "none"), setStatus() {}, notify() {} }),
          sessionId: () => "s",
          mode: () => "tui",
        },
        timers: { set: (callback: () => void) => ((next = callback), 1), clear() {} },
        now: () => 1_800_000_000_000,
        terminalWidth: () => 120,
        logger: { warn: (m: string, d: unknown) => console.log("WARN", m, JSON.stringify(d)) },
      })
      ui.syncNow()
      if (next === undefined) throw new Error(`no live frame was scheduled; listed=${JSON.stringify(manager.list({ scope: "parent-session", session_id: "s" })).slice(0, 300)} stored=${JSON.stringify(store.list()).slice(0, 300)}`)
      reads = 0
      const cpu = process.cpuUsage()
      for (let i = 0; i < FRAMES; i += 1) next?.()
      const used = process.cpuUsage(cpu)
      if (!last.includes("st_00000001")) throw new Error(`the running child is not on screen: ${last}`)
      console.log(
        JSON.stringify({ finished, round, readsPerFrame: reads / FRAMES, cpuUsPerFrame: +((used.user + used.system) / FRAMES).toFixed(1), row: last.slice(0, 60) }),
      )
      ui.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
process.exit(0)

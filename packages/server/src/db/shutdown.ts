type ShutdownHook = () => void | Promise<void>

const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"]

const isTestRuntime =
  process.env.VITEST !== undefined || process.env.NODE_ENV === "test"

const hooks: ShutdownHook[] = []
let listening = false

// One listener per signal runs every hook, then re-raises the signal once so the default exit
// still happens when nothing else listens for it.
const listen = () => {
  if (listening || isTestRuntime) return
  listening = true
  for (const signal of SIGNALS) {
    process.once(signal, () => {
      void Promise.allSettled(hooks.map(async (hook) => hook())).then(() => {
        if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
      })
    })
  }
}

export const onShutdown = (...hooksToAdd: ShutdownHook[]) => {
  hooks.push(...hooksToAdd)
  listen()
}

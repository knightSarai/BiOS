type ShutdownHook = () => void | Promise<void>

export type ShutdownSignalTarget = {
  once: (signal: NodeJS.Signals, listener: () => void) => void
  listenerCount: (signal: NodeJS.Signals) => number
  kill: (signal: NodeJS.Signals) => void
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000

const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"]

const processTarget: ShutdownSignalTarget = {
  once: (signal, listener) => {
    process.once(signal, listener)
  },
  listenerCount: (signal) => process.listenerCount(signal),
  kill: (signal) => {
    process.kill(process.pid, signal)
  },
}

const isTestRuntime =
  process.env.VITEST !== undefined || process.env.NODE_ENV === "test"

// The first signal runs every hook once, bounded so a hung remote close cannot hold the
// process until SIGKILL, then re-raises that signal so the default exit still happens when
// nothing else listens for it. A later SIGINT/SIGTERM joins the same shutdown.
export const createShutdownCoordinator = ({
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  target = processTarget,
}: { timeoutMs?: number; target?: ShutdownSignalTarget } = {}) => {
  const hooks: ShutdownHook[] = []
  let listening = false
  let shuttingDown: Promise<void> | null = null

  const runHooks = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
      timer.unref()
    })
    try {
      await Promise.race([Promise.allSettled(hooks.map(async (hook) => hook())), timedOut])
    } finally {
      clearTimeout(timer)
    }
  }

  const shutdown = (signal: NodeJS.Signals) => {
    shuttingDown ??= runHooks().then(() => {
      if (target.listenerCount(signal) === 0) target.kill(signal)
    })
    return shuttingDown
  }

  const add = (...hooksToAdd: ShutdownHook[]) => {
    hooks.push(...hooksToAdd)
    if (listening) return
    listening = true
    for (const signal of SIGNALS) {
      target.once(signal, () => {
        void shutdown(signal)
      })
    }
  }

  return { add, shutdown }
}

const coordinator = createShutdownCoordinator()

export const onShutdown = (...hooksToAdd: ShutdownHook[]) => {
  if (isTestRuntime) return
  coordinator.add(...hooksToAdd)
}

type ShutdownHook = () => void | Promise<void>

export type ShutdownSignalTarget = {
  on: (signal: NodeJS.Signals, listener: () => void) => void
  off: (signal: NodeJS.Signals, listener: () => void) => void
  listenerCount: (signal: NodeJS.Signals) => number
  kill: (signal: NodeJS.Signals) => void
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000

const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"]

const processTarget: ShutdownSignalTarget = {
  on: (signal, listener) => {
    process.on(signal, listener)
  },
  off: (signal, listener) => {
    process.off(signal, listener)
  },
  listenerCount: (signal) => process.listenerCount(signal),
  kill: (signal) => {
    process.kill(process.pid, signal)
  },
}

const isTestRuntime =
  process.env.VITEST !== undefined || process.env.NODE_ENV === "test"

// The first signal runs every hook once, bounded well inside Docker's 10s SIGKILL grace so a
// hung remote close cannot hold the process until SIGKILL, then re-raises that signal so the
// default exit still happens when nothing else listens for it. Listeners stay installed until
// the hooks settle, so a repeated SIGINT/SIGTERM joins the same shutdown instead of killing
// the process mid-close.
export const createShutdownCoordinator = ({
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  target = processTarget,
}: { timeoutMs?: number; target?: ShutdownSignalTarget } = {}) => {
  const hooks: ShutdownHook[] = []
  const listeners = new Map<NodeJS.Signals, () => void>()
  let shuttingDown: Promise<void> | null = null

  const removeListeners = () => {
    for (const [signal, listener] of listeners) target.off(signal, listener)
    listeners.clear()
  }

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
      removeListeners()
      if (target.listenerCount(signal) === 0) target.kill(signal)
    })
    return shuttingDown
  }

  const add = (...hooksToAdd: ShutdownHook[]) => {
    hooks.push(...hooksToAdd)
    if (listeners.size > 0 || shuttingDown) return
    for (const signal of SIGNALS) {
      const listener = () => {
        void shutdown(signal)
      }
      listeners.set(signal, listener)
      target.on(signal, listener)
    }
  }

  return { add, shutdown }
}

const coordinator = createShutdownCoordinator()

export const onShutdown = (...hooksToAdd: ShutdownHook[]) => {
  if (isTestRuntime) return
  coordinator.add(...hooksToAdd)
}

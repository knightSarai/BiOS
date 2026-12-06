import { now, parseUtc, type UtcDatetime } from "@knight-os/core/datetime"
import { toSeconds } from "@knight-os/data/domain"

// Routine instants are written on the server's clock, so the browser's own clock is read
// shifted by how far it was off the last time the server said what time it was.
let offsetSeconds = 0

const serverSecondsAt = (instant: UtcDatetime) =>
  toSeconds(instant) + offsetSeconds

const serverNowSeconds = () => serverSecondsAt(parseUtc(now()))

const calibrateServerClock = (serverSeconds: number) => {
  offsetSeconds = serverSeconds - toSeconds(parseUtc(now()))
}

export { calibrateServerClock, serverNowSeconds, serverSecondsAt }

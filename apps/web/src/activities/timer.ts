export {
  DEFAULT_TIMER,
  InvalidTimerError,
  MAX_TIMER_SECONDS,
  TIMER_MODES,
  TIMER_SOUNDS,
  formatClock,
  parseClock,
  parseTimerConfig,
  resolveTimer,
  timerConfigSchema,
  timerModeLabels,
  timerSoundLabels,
  withMode,
} from "@knight-os/data/domain"
export type {
  TimerConfig,
  TimerCue,
  TimerMode,
  TimerSound,
} from "@knight-os/data/domain"

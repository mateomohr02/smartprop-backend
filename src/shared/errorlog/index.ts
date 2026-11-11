export { systemClock, type Clock } from "./clock.js";
export {
  createErrorLogService,
  decideAlert,
  DEFAULT_ALERT_INTERVAL_MS,
  type AlertDecisionInput,
  type ErrorLogServiceOptions,
  type ErrorRecorder,
  type RecordErrorInput,
  type RecordErrorResult,
} from "./errorlog.service.js";
export {
  cleanFrame,
  clipStackForFingerprint,
  computeFingerprint,
  normalizeRoute,
} from "./fingerprint.js";
export { scrubStack, scrubText } from "./scrubber.js";

/**
 * Reference: docs/FLEET_DOMAIN_RULES.md - Rule 5 (TSRF Cutoff Time Flagging)
 * TSRF requests submitted after the department's cutoff time must be flagged,
 * not silently accepted.
 */

export interface TsrfCutoffConfig {
  cutoffHour: number; // 24-hour format, e.g. 16 for 4:00 PM
  cutoffMinute: number;
  /** IANA zone the cutoff is defined in; the device or server zone never matters. */
  timeZone?: string;
}

export const DEFAULT_TSRF_TIME_ZONE = "Asia/Manila";

// Default standard daily cutoff: 4:00 PM (16:00) Asia/Manila
export const DEFAULT_TSRF_CUTOFF: TsrfCutoffConfig = {
  cutoffHour: 16,
  cutoffMinute: 0,
  timeZone: DEFAULT_TSRF_TIME_ZONE,
};

export interface TsrfSubmissionEvaluation {
  isFlaggedAfterCutoff: boolean;
  submissionTime: Date;
  cutoffTime: string;
  reason?: string;
}

/** Wall-clock hour and minute of an instant in the given zone. */
export function zonedHourMinute(
  date: Date,
  timeZone: string,
): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return {
    hour: Number(parts.find((part) => part.type === "hour")?.value),
    minute: Number(parts.find((part) => part.type === "minute")?.value),
  };
}

export function evaluateTsrfSubmissionTime(
  submissionDate: Date,
  config: TsrfCutoffConfig = DEFAULT_TSRF_CUTOFF,
): TsrfSubmissionEvaluation {
  const timeZone = config.timeZone ?? DEFAULT_TSRF_TIME_ZONE;
  const { hour, minute } = zonedHourMinute(submissionDate, timeZone);

  const isAfterCutoff =
    hour > config.cutoffHour ||
    (hour === config.cutoffHour && minute > config.cutoffMinute);

  const formattedCutoff = `${String(config.cutoffHour).padStart(2, "0")}:${String(
    config.cutoffMinute,
  ).padStart(2, "0")}`;
  const localTime = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  return {
    isFlaggedAfterCutoff: isAfterCutoff,
    submissionTime: submissionDate,
    cutoffTime: formattedCutoff,
    reason: isAfterCutoff
      ? `Request submitted at ${localTime} (${timeZone}) which is after the daily cut-off time (${formattedCutoff}). Flagged for supervisory exception review.`
      : undefined,
  };
}

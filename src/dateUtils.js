const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Validates that year, month (1-12), and day (1-31) form a real Gregorian date.
 */
function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parses a strict YYYY-MM-DD string, returning normalized "YYYY-MM-DD" or null.
 */
function parseIsoDateOnly(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return trimmed;
}

/**
 * Normalizes progress log dates which appear in both YYYY-MM-DD and DD/MM/YYYY.
 */
function normalizeProgressDate(value) {
  const iso = parseIsoDateOnly(value);
  if (iso) return iso;
  if (typeof value !== "string") return null;
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  if (!dmy) return null;
  const day = Number(dmy[1]);
  const month = Number(dmy[2]);
  const year = Number(dmy[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Formats an epoch timestamp (ms) into an ISO-8601 string in Asia/Kolkata (+05:30).
 */
function formatIstIso(ms) {
  const ist = new Date(ms + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const day = String(ist.getUTCDate()).padStart(2, "0");
  const hour = String(ist.getUTCHours()).padStart(2, "0");
  const minute = String(ist.getUTCMinutes()).padStart(2, "0");
  const second = String(ist.getUTCSeconds()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}+05:30`;
}

/**
 * Returns the YYYY-MM-DD date string in IST (+05:30) for an epoch timestamp.
 */
function toIstDateString(ms) {
  return formatIstIso(ms).slice(0, 10);
}

/**
 * Parses an ISO-8601 datetime string that must include both time and explicit timezone
 * (Z or ±HH:MM). Distinguishes ambiguous formats (needs_clarification) from invalid ones.
 *
 * @returns {{ ok: true, ms: number, istIso: string, istDate: string, istYearMonth: string } |
 *           { ok: false, code: "invalid_request" | "needs_clarification", message: string }}
 */
function parseStrictDatetime(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return {
      ok: false,
      code: "invalid_request",
      message: "new_datetime must be a non-empty ISO-8601 datetime string with timezone (e.g., 2026-12-28T17:30:00+05:30)."
    };
  }

  const trimmed = value.trim();

  // Date-only or ISO datetime without timezone offset is ambiguous.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return {
      ok: false,
      code: "needs_clarification",
      message: "new_datetime is missing a time and timezone offset. Please provide a full ISO-8601 datetime such as 2026-12-28T17:30:00+05:30."
    };
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed)) {
    return {
      ok: false,
      code: "needs_clarification",
      message: "new_datetime is missing a timezone offset (e.g., +05:30 or Z). Please specify the timezone explicitly."
    };
  }

  const isoRegex = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  const match = isoRegex.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      code: "needs_clarification",
      message: "Could not parse new_datetime unambiguously. Please provide an ISO-8601 datetime with timezone (e.g., 2026-12-28T17:30:00+05:30)."
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const tz = match[7];

  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    return {
      ok: false,
      code: "invalid_request",
      message: `Invalid calendar date or time in new_datetime: "${trimmed}".`
    };
  }

  let offsetMinutes = 0;
  if (tz !== "Z") {
    const sign = tz[0] === "+" ? 1 : -1;
    const tzH = Number(tz.slice(1, 3));
    const tzM = Number(tz.slice(4, 6));
    if (tzH > 23 || tzM > 59) {
      return {
        ok: false,
        code: "invalid_request",
        message: `Invalid timezone offset in new_datetime: "${tz}".`
      };
    }
    offsetMinutes = sign * (tzH * 60 + tzM);
  }

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60 * 1000;
  const istIso = formatIstIso(utcMs);
  const istDate = istIso.slice(0, 10);
  const istYearMonth = istDate.slice(0, 7);

  return { ok: true, ms: utcMs, istIso, istDate, istYearMonth };
}

/**
 * Checks whether an IST YYYY-MM-DD date falls in the winter break (30 December to 3 January, FAQ F016).
 */
function isWinterBreakIst(istDate) {
  const mmdd = istDate.slice(5); // "MM-DD"
  return mmdd === "12-30" || mmdd === "12-31" || mmdd === "01-01" || mmdd === "01-02" || mmdd === "01-03";
}

module.exports = {
  parseIsoDateOnly,
  normalizeProgressDate,
  formatIstIso,
  toIstDateString,
  parseStrictDatetime,
  isWinterBreakIst
};

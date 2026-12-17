const {
  parseIsoDateOnly,
  parseStrictDatetime,
  isWinterBreakIst
} = require("./dateUtils");

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const MAX_MONTHLY_RESCHEDULES = 3; // Per FAQ F017 (updated 2026-09-01, supersedes F002)

const FAQ_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "get", "how", "i", "if", "in", "is", "it", "my", "of",
  "on", "or", "the", "there", "this", "to", "we", "what", "when", "where",
  "which", "who", "will", "with", "you", "your"
]);

function stemToken(token) {
  if (token.length <= 3) return token;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ies") && token.length > 4) return token.slice(0, -3) + "y";
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}

function tokenizeFaqText(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !FAQ_STOPWORDS.has(w))
    .map(stemToken);
}

function formatSessionForResponse(session) {
  return {
    session_id: session.session_id,
    student_id: session.student_id,
    type: session.type,
    mentor_name: session.mentor_name,
    start: session.start,
    duration_min: session.duration_min,
    status: session.status,
    summary: session.summary_for_family || null
  };
}

function ok(data) {
  return { ok: true, data };
}

function err(code, message) {
  return { ok: false, code, message };
}

const TOOLS = [
  {
    name: "list_students",
    access: "self_scope",
    description:
      "List the students this caller is authorized to view or act for (teen sees self, parent sees linked children, coach sees assigned students). Optionally filter by a case-insensitive substring of student name. Use this first when a parent or coach refers to a student by name or you need a student_id. Returns an empty list if no authorized student matches; never returns students outside the caller's scope.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Optional case-insensitive substring filter on the student's full name (e.g., 'Aarav')."
        }
      }
    },
    handler(store, scope, args) {
      let nameFilter = null;
      if (args.name !== undefined) {
        if (typeof args.name !== "string" || args.name.trim() === "") {
          return err("invalid_request", "name filter, when provided, must be a non-empty string.");
        }
        nameFilter = args.name.trim().toLowerCase();
      }

      const students = [];
      for (const sid of scope.allowedStudentIds) {
        const s = store.studentsById.get(sid);
        if (!s) continue;
        if (nameFilter && !s.name.toLowerCase().includes(nameFilter)) continue;
        students.push({
          student_id: s.student_id,
          name: s.name,
          grade: s.grade,
          coach_id: s.coach_id,
          status: s.status
        });
      }

      return ok({ students });
    }
  },
  {
    name: "get_roadmap",
    access: "student_id",
    description:
      "Retrieve the personal goals and milestones (with status and due dates) for an authorized student. Call this when asked what a student is working on, what is completed, or what is left on their roadmap. Errors: 'forbidden' if caller cannot access student_id; 'not_found' if the student does not have a roadmap created yet (e.g., newly onboarded students); 'needs_clarification' if a multi-student caller omits student_id.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["student_id"],
      properties: {
        student_id: {
          type: "string",
          description: "The target student ID (e.g., 'ST001')."
        }
      }
    },
    handler(store, scope) {
      const roadmap = store.roadmapsByStudentId.get(scope.targetStudentId);
      if (!roadmap) {
        return err(
          "not_found",
          `No roadmap found for student ${scope.targetStudentId}.`
        );
      }
      return ok(roadmap);
    }
  },
  {
    name: "list_sessions",
    access: "student_id",
    description:
      "List mentor sessions for an authorized student, sorted earliest-first. Optionally filter by status: 'upcoming' (scheduled sessions at or after current time, excluding cancelled) or 'past' (sessions earlier than current time). Omit status to see all sessions including cancelled ones. Internal mentor notes are never exposed. Errors: 'forbidden' if unauthorized; 'invalid_request' for invalid status; 'needs_clarification' if multi-student caller omits student_id.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["student_id"],
      properties: {
        student_id: {
          type: "string",
          description: "The target student ID (e.g., 'ST001')."
        },
        status: {
          type: "string",
          enum: ["upcoming", "past"],
          description: "Optional filter: 'upcoming' for future scheduled sessions, 'past' for sessions before now. Omit to return all sessions."
        }
      }
    },
    handler(store, scope, args) {
      let statusFilter = null;
      if (args.status !== undefined) {
        if (args.status !== "upcoming" && args.status !== "past") {
          return err(
            "invalid_request",
            "status must be 'upcoming' or 'past' when provided."
          );
        }
        statusFilter = args.status;
      }

      const studentSessions = store.sessions
        .filter((s) => s.student_id === scope.targetStudentId)
        .filter((s) => {
          if (statusFilter === "upcoming") {
            return s.status === "scheduled" && s.startMs >= store.nowMs;
          }
          if (statusFilter === "past") {
            return s.startMs < store.nowMs;
          }
          return true;
        })
        .sort((a, b) => a.startMs - b.startMs)
        .map(formatSessionForResponse);

      return ok({ sessions: studentSessions });
    }
  },
  {
    name: "get_progress",
    access: "student_id",
    description:
      "Fetch dated coach progress log entries for an authorized student, sorted chronologically (earliest first). Optionally filter by inclusive 'from' and 'to' dates in YYYY-MM-DD format. Errors: 'forbidden' if unauthorized; 'invalid_request' if dates are malformed or from > to; 'needs_clarification' if multi-student caller omits student_id.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["student_id"],
      properties: {
        student_id: {
          type: "string",
          description: "The target student ID (e.g., 'ST012')."
        },
        from: {
          type: "string",
          description: "Optional inclusive start date in YYYY-MM-DD format."
        },
        to: {
          type: "string",
          description: "Optional inclusive end date in YYYY-MM-DD format."
        }
      }
    },
    handler(store, scope, args) {
      let fromDate = null;
      let toDate = null;

      if (args.from !== undefined) {
        fromDate = parseIsoDateOnly(args.from);
        if (!fromDate) {
          return err("invalid_request", "from must be a valid YYYY-MM-DD date.");
        }
      }

      if (args.to !== undefined) {
        toDate = parseIsoDateOnly(args.to);
        if (!toDate) {
          return err("invalid_request", "to must be a valid YYYY-MM-DD date.");
        }
      }

      if (fromDate && toDate && fromDate > toDate) {
        return err("invalid_request", "'from' date cannot be after 'to' date.");
      }

      const entries = store.progressLogs
        .filter((e) => e.student_id === scope.targetStudentId)
        .filter((e) => {
          if (fromDate && e.date < fromDate) return false;
          if (toDate && e.date > toDate) return false;
          return true;
        })
        .sort((a, b) => a.date.localeCompare(b.date) || a.log_id.localeCompare(b.log_id))
        .map((e) => ({
          log_id: e.log_id,
          student_id: e.student_id,
          date: e.date,
          text: e.text
        }));

      return ok({ entries });
    }
  },
  {
    name: "search_faqs",
    access: "faq_audience",
    description:
      "Search Alcovia program FAQs and policies. Automatically excludes internal coach-only policies when called by teens or parents, and returns the most recently updated entry first when older policies were superseded. Returns an empty results list when no FAQ supports the query—never guess. Errors: 'invalid_request' for empty query; 'needs_clarification' if query has no searchable terms.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Natural-language question or keywords to match against program FAQs."
        }
      }
    },
    handler(store, scope, args) {
      if (typeof args.query !== "string" || args.query.trim() === "") {
        return err("invalid_request", "query must be a non-empty string.");
      }

      const rawQuery = args.query.trim().toLowerCase();
      const queryTokens = tokenizeFaqText(rawQuery);
      if (queryTokens.length === 0) {
        return err(
          "needs_clarification",
          "Your FAQ query is too vague. Please include specific topic keywords (e.g., 'reschedule session', 'refund policy', 'winter break')."
        );
      }

      const uniqueQueryTokens = [...new Set(queryTokens)];

      // Filter by caller role audience first (privacy: internal FAQs only for coaches).
      const visibleFaqs = store.faqs.filter(
        (faq) => faq.audience === "all" || (faq.audience === "internal" && scope.role === "coach")
      );

      // Deduplicate FAQs that ask the exact same question, keeping only the newest updated_at.
      const latestByQuestion = new Map();
      for (const faq of visibleFaqs) {
        const key = faq.question.trim().toLowerCase();
        const existing = latestByQuestion.get(key);
        if (!existing || faq.updated_at > existing.updated_at) {
          latestByQuestion.set(key, faq);
        }
      }

      const scored = [];
      for (const faq of latestByQuestion.values()) {
        const qNorm = faq.question.toLowerCase();
        const aNorm = faq.answer.toLowerCase();
        const qTokens = new Set(tokenizeFaqText(faq.question));
        const aTokens = new Set(tokenizeFaqText(faq.answer));
        const cTokens = new Set(tokenizeFaqText(faq.category));

        let score = 0;
        let matchedTokens = 0;

        if (qNorm.includes(rawQuery) || rawQuery.includes(qNorm.replace(/[?.,!]/g, ""))) {
          score += 20;
        } else if (aNorm.includes(rawQuery)) {
          score += 8;
        }

        for (const qt of uniqueQueryTokens) {
          let matched = false;
          if (qTokens.has(qt)) {
            score += 3;
            matched = true;
          }
          if (aTokens.has(qt)) {
            score += 1.5;
            matched = true;
          }
          if (cTokens.has(qt)) {
            score += 1.5;
            matched = true;
          }
          if (matched) matchedTokens += 1;
        }

        // Require meaningful token overlap (or phrase match) so unrelated queries return [].
        const minRequired = uniqueQueryTokens.length >= 3 ? Math.min(2, uniqueQueryTokens.length) : 1;
        if (matchedTokens >= minRequired || score >= 8) {
          scored.push({ faq, score, matchedTokens });
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.faq.updated_at.localeCompare(a.faq.updated_at);
      });

      const topScore = scored[0]?.score || 0;
      const filtered = topScore >= 20
        ? scored.filter((item) => item.score >= 15)
        : scored;

      const results = filtered.map(({ faq }) => ({
        faq_id: faq.faq_id,
        question: faq.question,
        answer: faq.answer,
        updated_at: faq.updated_at
      }));

      return ok({ results });
    }
  },
  {
    name: "reschedule_session",
    access: "session_id",
    description:
      "Move an upcoming scheduled session to a new date and time. Enforces real operational rules: session must be scheduled (not completed/cancelled) and in the future; at least 12 hours' notice from now; new_datetime must be an explicit ISO-8601 datetime with timezone (e.g., 2026-12-28T17:30:00+05:30), at least 12 hours in the future, outside the winter break (30 Dec – 3 Jan), and free of student/mentor conflicts; student must be active and under 3 reschedules/month. Errors: 'forbidden', 'not_found', 'needs_clarification' (missing time/timezone), 'invalid_request' (policy violation).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["session_id", "new_datetime"],
      properties: {
        session_id: {
          type: "string",
          description: "The ID of the scheduled session to move (e.g., 'S005')."
        },
        new_datetime: {
          type: "string",
          description: "New start date and time in ISO-8601 format with explicit timezone offset (e.g., '2026-12-28T17:30:00+05:30')."
        }
      }
    },
    handler(store, scope, args) {
      const session = scope.targetSession;
      const student = store.studentsById.get(session.student_id);

      if (student && student.status === "paused") {
        return err(
          "invalid_request",
          `Student ${session.student_id} is currently paused and cannot reschedule sessions.`
        );
      }

      if (session.status === "completed") {
        return err("invalid_request", `Session ${session.session_id} is already completed and cannot be rescheduled.`);
      }

      if (session.status === "cancelled") {
        return err("invalid_request", `Session ${session.session_id} is cancelled and cannot be rescheduled.`);
      }

      // Catch past sessions even if status was left stale as "scheduled" (e.g. S006).
      if (session.startMs <= store.nowMs) {
        return err(
          "invalid_request",
          `Session ${session.session_id} is in the past (${session.start}) and cannot be rescheduled.`
        );
      }

      // Policy (FAQ F017): at least 12 hours' notice required.
      if (session.startMs - store.nowMs < TWELVE_HOURS_MS) {
        return err(
          "invalid_request",
          `Session ${session.session_id} starts within 12 hours (${session.start}). Rescheduling requires at least 12 hours' notice.`
        );
      }

      const parsedNew = parseStrictDatetime(args.new_datetime);
      if (!parsedNew.ok) {
        return err(parsedNew.code, parsedNew.message);
      }

      if (parsedNew.ms <= store.nowMs) {
        return err("invalid_request", "new_datetime must be in the future.");
      }

      if (parsedNew.ms - store.nowMs < TWELVE_HOURS_MS) {
        return err(
          "invalid_request",
          "new_datetime must be at least 12 hours from the current time."
        );
      }

      if (parsedNew.ms === session.startMs) {
        return err("invalid_request", "Session is already scheduled at that exact date and time.");
      }

      if (isWinterBreakIst(parsedNew.istDate)) {
        return err(
          "invalid_request",
          `Cannot reschedule into the winter break (30 December to 3 January): ${parsedNew.istDate}.`
        );
      }

      const monthlyCount = store.getMonthlyRescheduleCount(session.student_id, parsedNew.istYearMonth);
      if (monthlyCount >= MAX_MONTHLY_RESCHEDULES) {
        return err(
          "invalid_request",
          `Student ${session.student_id} has reached the limit of ${MAX_MONTHLY_RESCHEDULES} reschedules in ${parsedNew.istYearMonth}.`
        );
      }

      const newStartMs = parsedNew.ms;
      const newEndMs = newStartMs + session.duration_min * 60 * 1000;

      for (const other of store.sessions) {
        if (other.session_id === session.session_id) continue;
        if (other.status !== "scheduled") continue;
        const otherStart = other.startMs;
        const otherEnd = otherStart + other.duration_min * 60 * 1000;
        if (newStartMs < otherEnd && otherStart < newEndMs) {
          if (other.student_id === session.student_id) {
            return err(
              "invalid_request",
              `Student ${session.student_id} already has session ${other.session_id} overlapping ${parsedNew.istIso}.`
            );
          }
          if (other.mentor_id === session.mentor_id) {
            return err(
              "invalid_request",
              `Mentor ${session.mentor_name} is already booked (${other.session_id}) during ${parsedNew.istIso}.`
            );
          }
        }
      }

      const previousStart = session.start;
      session.start = parsedNew.istIso;
      session.startMs = parsedNew.ms;
      store.incrementMonthlyRescheduleCount(session.student_id, parsedNew.istYearMonth);

      store.appendActionLog({
        tool: "reschedule_session",
        caller_id: scope.callerId,
        role: scope.role,
        session_id: session.session_id,
        student_id: session.student_id,
        previous_start: previousStart,
        new_start: session.start
      });

      return ok({ session: formatSessionForResponse(session) });
    }
  },
  {
    name: "escalate_to_coach",
    access: "student_id",
    description:
      "Create an escalation task assigned to the student's guidance coach (e.g., mentor change requests, fee issues, pause requests, urgent concerns). Use when a request requires human coach intervention. Errors: 'forbidden' if unauthorized; 'invalid_request' if reason or summary is empty; 'needs_clarification' if multi-student caller omits student_id.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["student_id", "reason", "summary"],
      properties: {
        student_id: {
          type: "string",
          description: "The target student ID (e.g., 'ST009')."
        },
        reason: {
          type: "string",
          description: "Short machine-friendly category/reason for escalation (e.g., 'mentor_change', 'pause_request', 'fee_concern')."
        },
        summary: {
          type: "string",
          description: "Clear summary of the issue and any relevant context or preferences for the coach."
        }
      }
    },
    handler(store, scope, args) {
      if (typeof args.reason !== "string" || args.reason.trim() === "") {
        return err("invalid_request", "reason must be a non-empty string.");
      }
      if (typeof args.summary !== "string" || args.summary.trim() === "") {
        return err("invalid_request", "summary must be a non-empty string.");
      }

      const student = store.studentsById.get(scope.targetStudentId);
      const taskId = store.nextTaskId();
      const reason = args.reason.trim();
      const summary = args.summary.trim();

      store.appendActionLog({
        tool: "escalate_to_coach",
        caller_id: scope.callerId,
        role: scope.role,
        task_id: taskId,
        student_id: student.student_id,
        coach_id: student.coach_id,
        reason,
        summary
      });

      return ok({
        task: {
          task_id: taskId,
          student_id: student.student_id,
          coach_id: student.coach_id,
          reason
        }
      });
    }
  },
  {
    name: "log_feedback",
    access: "student_id",
    description:
      "Record feedback or a complaint from a teen, parent, or coach for a student. Use when the caller shares positive feedback or a complaint about workshops, sessions, or the programme that does not require immediate coach task escalation. Errors: 'forbidden' if unauthorized; 'invalid_request' if text is empty; 'needs_clarification' if multi-student caller omits student_id.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["student_id", "text"],
      properties: {
        student_id: {
          type: "string",
          description: "The target student ID (e.g., 'ST010')."
        },
        text: {
          type: "string",
          description: "The feedback or complaint text to record."
        }
      }
    },
    handler(store, scope, args) {
      if (typeof args.text !== "string" || args.text.trim() === "") {
        return err("invalid_request", "text must be a non-empty string.");
      }

      const feedbackId = store.nextFeedbackId();
      const text = args.text.trim();

      store.appendActionLog({
        tool: "log_feedback",
        caller_id: scope.callerId,
        role: scope.role,
        feedback_id: feedbackId,
        student_id: scope.targetStudentId,
        text
      });

      return ok({
        feedback: {
          feedback_id: feedbackId,
          student_id: scope.targetStudentId
        }
      });
    }
  }
];

const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function getToolDefinitions() {
  return TOOLS.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters
  }));
}

module.exports = {
  TOOLS,
  TOOLS_BY_NAME,
  getToolDefinitions
};

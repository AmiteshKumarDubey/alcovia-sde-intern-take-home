const fs = require("fs");
const path = require("path");
const { parseStrictDatetime, normalizeProgressDate } = require("./dateUtils");

const DEFAULT_DATA_DIR = path.resolve(__dirname, "..", "data");
const DEFAULT_LOG_PATH = path.resolve(__dirname, "..", "actions_log.jsonl");

function readJson(dataDir, filename) {
  const raw = fs.readFileSync(path.join(dataDir, filename), "utf8");
  return JSON.parse(raw);
}

class DataStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || DEFAULT_DATA_DIR;
    this.actionsLogPath = options.actionsLogPath || DEFAULT_LOG_PATH;
    this.load();
  }

  load() {
    const meta = readJson(this.dataDir, "meta.json");
    const nowParsed = parseStrictDatetime(meta.now);
    if (!nowParsed.ok) {
      throw new Error(`Invalid meta.json 'now': ${meta.now}`);
    }
    this.nowIso = nowParsed.istIso;
    this.nowMs = nowParsed.ms;
    this.timezone = meta.timezone || "Asia/Kolkata";

    const rawStudents = readJson(this.dataDir, "students.json");
    this.students = rawStudents.map((s) => ({
      ...s,
      student_id: String(s.student_id).trim().toUpperCase(),
      name: String(s.name).trim(),
      coach_id: String(s.coach_id).trim().toUpperCase(),
      parent_ids: (s.parent_ids || []).map((id) => String(id).trim().toUpperCase())
    }));
    this.studentsById = new Map(this.students.map((s) => [s.student_id, s]));

    const rawParents = readJson(this.dataDir, "parents.json");
    this.parents = rawParents.map((p) => ({
      ...p,
      parent_id: String(p.parent_id).trim().toUpperCase(),
      name: String(p.name).trim(),
      student_ids: (p.student_ids || []).map((id) => String(id).trim().toUpperCase())
    }));
    this.parentsById = new Map(this.parents.map((p) => [p.parent_id, p]));

    const rawCoaches = readJson(this.dataDir, "coaches.json");
    this.coaches = rawCoaches.map((c) => ({
      ...c,
      coach_id: String(c.coach_id).trim().toUpperCase(),
      name: String(c.name).trim(),
      student_ids: (c.student_ids || []).map((id) => String(id).trim().toUpperCase())
    }));
    this.coachesById = new Map(this.coaches.map((c) => [c.coach_id, c]));

    const rawRoadmaps = readJson(this.dataDir, "roadmaps.json");
    this.roadmapsByStudentId = new Map();
    for (const rm of rawRoadmaps) {
      const sid = String(rm.student_id).trim().toUpperCase();
      this.roadmapsByStudentId.set(sid, { ...rm, student_id: sid });
    }

    // Deduplicate sessions by session_id (e.g. S057 appears twice in sessions.json)
    // and normalize start timestamps to Asia/Kolkata (+05:30).
    const rawSessions = readJson(this.dataDir, "sessions.json");
    this.sessions = [];
    this.sessionsById = new Map();
    for (const sess of rawSessions) {
      const sid = String(sess.session_id).trim().toUpperCase();
      if (this.sessionsById.has(sid)) continue;
      const parsedStart = parseStrictDatetime(sess.start);
      if (!parsedStart.ok) {
        throw new Error(`Invalid session start for ${sid}: ${sess.start}`);
      }
      const normalized = {
        session_id: sid,
        student_id: String(sess.student_id).trim().toUpperCase(),
        mentor_id: String(sess.mentor_id).trim().toUpperCase(),
        mentor_name: String(sess.mentor_name).trim(),
        type: sess.type,
        start: parsedStart.istIso,
        startMs: parsedStart.ms,
        duration_min: sess.duration_min,
        status: sess.status,
        internal_note: sess.internal_note ?? null,
        summary_for_family: sess.summary_for_family ? String(sess.summary_for_family).trim() : null
      };
      this.sessions.push(normalized);
      this.sessionsById.set(sid, normalized);
    }

    // Normalize progress_logs: uppercase student_id (fixes "st003" in L010)
    // and parse mixed YYYY-MM-DD / DD/MM/YYYY dates into ISO YYYY-MM-DD.
    const rawLogs = readJson(this.dataDir, "progress_logs.json");
    this.progressLogs = rawLogs.map((entry) => {
      const normalizedDate = normalizeProgressDate(entry.date);
      if (!normalizedDate) {
        throw new Error(`Invalid progress log date for ${entry.log_id}: ${entry.date}`);
      }
      return {
        log_id: String(entry.log_id).trim().toUpperCase(),
        student_id: String(entry.student_id).trim().toUpperCase(),
        date: normalizedDate,
        text: String(entry.text),
        logged_by: entry.logged_by
      };
    });

    this.faqs = readJson(this.dataDir, "faqs.json");

    this.taskSeq = 0;
    this.feedbackSeq = 0;
    this.reschedulesByStudentMonth = new Map();
  }

  reset() {
    this.load();
    fs.writeFileSync(this.actionsLogPath, "", "utf8");
  }

  appendActionLog(record) {
    const line = JSON.stringify({
      logged_at: this.nowIso,
      ...record
    });
    fs.appendFileSync(this.actionsLogPath, `${line}\n`, "utf8");
  }

  nextTaskId() {
    this.taskSeq += 1;
    return `T-${String(this.taskSeq).padStart(4, "0")}`;
  }

  nextFeedbackId() {
    this.feedbackSeq += 1;
    return `FB-${String(this.feedbackSeq).padStart(4, "0")}`;
  }

  getMonthlyRescheduleCount(studentId, yearMonth) {
    return this.reschedulesByStudentMonth.get(`${studentId}:${yearMonth}`) || 0;
  }

  incrementMonthlyRescheduleCount(studentId, yearMonth) {
    const key = `${studentId}:${yearMonth}`;
    this.reschedulesByStudentMonth.set(key, this.getMonthlyRescheduleCount(studentId, yearMonth) + 1);
  }
}

module.exports = { DataStore };

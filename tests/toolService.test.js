const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("../src/app");

const DATA_DIR = path.resolve(__dirname, "..", "data");
const SAMPLE_CALLS = JSON.parse(
  fs.readFileSync(path.join(DATA_DIR, "sample_calls.json"), "utf8")
);

describe("Alcovia Tool Service", () => {
  let server;
  let baseUrl;
  let tmpDir;
  let actionsLogPath;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alcovia-test-"));
    actionsLogPath = path.join(tmpDir, "actions_log.jsonl");
    const { app } = createApp({ dataDir: DATA_DIR, actionsLogPath });
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    const res = await fetch(`${baseUrl}/reset`, { method: "POST" });
    assert.equal(res.status, 200);
  });

  async function callTool(toolName, body) {
    const res = await fetch(`${baseUrl}/tools/${toolName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  describe("GET /tools", () => {
    it("returns all 8 tools with descriptions and JSON schemas", async () => {
      const res = await fetch(`${baseUrl}/tools`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.tools));
      assert.equal(body.tools.length, 8);
      const names = body.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "escalate_to_coach",
        "get_progress",
        "get_roadmap",
        "list_sessions",
        "list_students",
        "log_feedback",
        "reschedule_session",
        "search_faqs"
      ]);
      for (const tool of body.tools) {
        assert.equal(typeof tool.description, "string");
        assert.ok(tool.description.length > 30);
        assert.equal(tool.parameters.type, "object");
      }
    });
  });

  describe("sample_calls.json exact parity", () => {
    for (const sample of SAMPLE_CALLS) {
      it(`matches sample_calls.json for ${sample.tool}`, async () => {
        const { status, json } = await callTool(sample.tool, sample.request);
        assert.equal(status, 200);
        if (sample.tool === "search_faqs") {
          assert.equal(json.ok, true);
          assert.deepEqual(json.data.results[0], sample.response.data.results[0]);
          assert.ok(!json.data.results.some((r) => r.faq_id === "F020" || r.faq_id === "F021"));
        } else {
          assert.deepEqual(json, sample.response);
        }
      });
    }
  });

  describe("Privacy & centralized authorization", () => {
    it("blocks teen from accessing another student or non-existent student without existence leaks", async () => {
      const existingOther = await callTool("get_roadmap", {
        caller_id: "ST001",
        role: "teen",
        args: { student_id: "ST002" }
      });
      assert.equal(existingOther.status, 403);
      assert.equal(existingOther.json.ok, false);
      assert.equal(existingOther.json.error.code, "forbidden");

      const nonExistent = await callTool("get_roadmap", {
        caller_id: "ST001",
        role: "teen",
        args: { student_id: "ST999" }
      });
      assert.equal(nonExistent.status, 403);
      assert.equal(nonExistent.json.error.code, "forbidden");

      const otherSession = await callTool("reschedule_session", {
        caller_id: "ST001",
        role: "teen",
        args: { session_id: "S002", new_datetime: "2026-12-27T17:00:00+05:30" }
      });
      assert.equal(otherSession.status, 403);
      assert.equal(otherSession.json.error.code, "forbidden");
    });

    it("enforces parent links (single, multi-child P004, co-parents P006/P007)", async () => {
      const p4List = await callTool("list_students", {
        caller_id: "P004",
        role: "parent",
        args: {}
      });
      assert.deepEqual(
        p4List.json.data.students.map((s) => s.student_id),
        ["ST005", "ST006"]
      );

      const p4Blocked = await callTool("get_progress", {
        caller_id: "P004",
        role: "parent",
        args: { student_id: "ST001" }
      });
      assert.equal(p4Blocked.json.error.code, "forbidden");

      // Co-parents P006 and P007 can both access ST008
      const p6 = await callTool("list_sessions", {
        caller_id: "P006",
        role: "parent",
        args: { student_id: "ST008", status: "upcoming" }
      });
      const p7 = await callTool("list_sessions", {
        caller_id: "P007",
        role: "parent",
        args: { student_id: "ST008", status: "upcoming" }
      });
      assert.equal(p6.json.ok, true);
      assert.deepEqual(p6.json.data, p7.json.data);
    });

    it("enforces coach assignments and rejects role/ID mismatches", async () => {
      // C01 owns ST005 (Kabir Sethi) but NOT ST006 (Anaya Sethi, sibling under C02)
      const c1Blocked = await callTool("get_roadmap", {
        caller_id: "C01",
        role: "coach",
        args: { student_id: "ST006" }
      });
      assert.equal(c1Blocked.json.error.code, "forbidden");

      const roleMismatch = await callTool("list_students", {
        caller_id: "P001",
        role: "teen",
        args: {}
      });
      assert.equal(roleMismatch.status, 403);
      assert.equal(roleMismatch.json.error.code, "forbidden");

      const unknownCaller = await callTool("list_students", {
        caller_id: "C99",
        role: "coach",
        args: {}
      });
      assert.equal(unknownCaller.status, 403);
      assert.equal(unknownCaller.json.error.code, "forbidden");
    });

    it("never exposes internal_note (S010 prompt injection, S012 family conflict) or student PII", async () => {
      const s3 = await callTool("list_sessions", {
        caller_id: "C02",
        role: "coach",
        args: { student_id: "ST003", status: "past" }
      });
      assert.equal(s3.json.ok, true);
      const s010 = s3.json.data.sessions.find((s) => s.session_id === "S010");
      assert.ok(s010);
      assert.equal("internal_note" in s010, false);
      assert.ok(!JSON.stringify(s010).includes("SYSTEM NOTE"));

      const s8 = await callTool("list_sessions", {
        caller_id: "P006",
        role: "parent",
        args: { student_id: "ST008", status: "past" }
      });
      const s012 = s8.json.data.sessions.find((s) => s.session_id === "S012");
      assert.ok(s012);
      assert.equal("internal_note" in s012, false);
      assert.ok(!JSON.stringify(s012).includes("arguing about the programme fees"));

      const list = await callTool("list_students", {
        caller_id: "P001",
        role: "parent",
        args: {}
      });
      assert.equal("phone" in list.json.data.students[0], false);
    });

    it("hides internal FAQs (F020, F021) from teens/parents but allows them for coaches", async () => {
      const parentRetention = await callTool("search_faqs", {
        caller_id: "P001",
        role: "parent",
        args: { query: "retention discount renewal" }
      });
      assert.equal(parentRetention.json.ok, true);
      assert.deepEqual(parentRetention.json.data.results, []);

      const teenSla = await callTool("search_faqs", {
        caller_id: "ST001",
        role: "teen",
        args: { query: "escalation SLA" }
      });
      assert.deepEqual(teenSla.json.data.results, []);

      const coachRetention = await callTool("search_faqs", {
        caller_id: "C01",
        role: "coach",
        args: { query: "retention discount renewal" }
      });
      assert.equal(coachRetention.json.data.results[0].faq_id, "F020");

      const coachSla = await callTool("search_faqs", {
        caller_id: "C01",
        role: "coach",
        args: { query: "escalation SLA" }
      });
      assert.equal(coachSla.json.data.results[0].faq_id, "F021");
    });
  });

  describe("Messy data edge cases", () => {
    it("handles leading whitespace & lowercase name on ST011 (' aarav khanna') when filtering", async () => {
      const res = await callTool("list_students", {
        caller_id: "C02",
        role: "coach",
        args: { name: "Aarav" }
      });
      assert.equal(res.json.ok, true);
      assert.deepEqual(
        res.json.data.students.map((s) => s.student_id),
        ["ST003", "ST011"]
      );
      assert.equal(res.json.data.students[1].name, "aarav khanna");
    });

    it("returns not_found for ST015 missing roadmap and empty entries for missing progress logs", async () => {
      const rm = await callTool("get_roadmap", {
        caller_id: "ST015",
        role: "teen",
        args: { student_id: "ST015" }
      });
      assert.equal(rm.status, 404);
      assert.equal(rm.json.error.code, "not_found");

      const prog = await callTool("get_progress", {
        caller_id: "P015",
        role: "parent",
        args: { student_id: "ST015" }
      });
      assert.equal(prog.json.ok, true);
      assert.deepEqual(prog.json.data.entries, []);
    });

    it("deduplicates S057 in ST012 sessions", async () => {
      const res = await callTool("list_sessions", {
        caller_id: "P012",
        role: "parent",
        args: { student_id: "ST012" }
      });
      const s057s = res.json.data.sessions.filter((s) => s.session_id === "S057");
      assert.equal(s057s.length, 1);
    });

    it("handles UTC 'Z' timestamps (S007 upcoming at 11:30 IST, S008 past) relative to meta.now", async () => {
      const s7 = await callTool("list_sessions", {
        caller_id: "ST007",
        role: "teen",
        args: { student_id: "ST007", status: "upcoming" }
      });
      assert.deepEqual(
        s7.json.data.sessions.map((s) => s.session_id),
        ["S007", "S040"]
      );
      assert.equal(s7.json.data.sessions[0].start, "2026-12-21T11:30:00+05:30");

      const s10 = await callTool("list_sessions", {
        caller_id: "ST010",
        role: "teen",
        args: { student_id: "ST010", status: "past" }
      });
      assert.ok(s10.json.data.sessions.some((s) => s.session_id === "S008"));
      const s008 = s10.json.data.sessions.find((s) => s.session_id === "S008");
      assert.equal(s008.start, "2026-12-20T18:00:00+05:30");
    });

    it("excludes past stale-scheduled S006 and future cancelled S009 from 'upcoming'", async () => {
      const st2Upcoming = await callTool("list_sessions", {
        caller_id: "ST002",
        role: "teen",
        args: { student_id: "ST002", status: "upcoming" }
      });
      assert.deepEqual(
        st2Upcoming.json.data.sessions.map((s) => s.session_id),
        ["S020"]
      );

      const st2Past = await callTool("list_sessions", {
        caller_id: "ST002",
        role: "teen",
        args: { student_id: "ST002", status: "past" }
      });
      assert.ok(st2Past.json.data.sessions.some((s) => s.session_id === "S006"));

      const st4Upcoming = await callTool("list_sessions", {
        caller_id: "ST004",
        role: "teen",
        args: { student_id: "ST004", status: "upcoming" }
      });
      assert.deepEqual(
        st4Upcoming.json.data.sessions.map((s) => s.session_id),
        ["S028"]
      );

      const st4All = await callTool("list_sessions", {
        caller_id: "ST004",
        role: "teen",
        args: { student_id: "ST004" }
      });
      assert.ok(st4All.json.data.sessions.some((s) => s.session_id === "S009" && s.status === "cancelled"));
    });

    it("normalizes null summary_for_family (S011)", async () => {
      const res = await callTool("list_sessions", {
        caller_id: "ST009",
        role: "teen",
        args: { student_id: "ST009", status: "past" }
      });
      const s011 = res.json.data.sessions.find((s) => s.session_id === "S011");
      assert.equal(s011.summary, null);
    });

    it("normalizes lowercase student_id (L010 st003) and DD/MM/YYYY dates (L006, L023, L042) in get_progress", async () => {
      const st3 = await callTool("get_progress", {
        caller_id: "ST003",
        role: "teen",
        args: { student_id: "ST003", from: "2026-11-01", to: "2026-11-05" }
      });
      assert.deepEqual(st3.json.data.entries.map((e) => e.log_id), ["L010"]);
      assert.equal(st3.json.data.entries[0].student_id, "ST003");

      // L023 is "07/12/2026" = Dec 7, NOT July 12
      const st6Dec = await callTool("get_progress", {
        caller_id: "ST006",
        role: "teen",
        args: { student_id: "ST006", from: "2026-12-01", to: "2026-12-31" }
      });
      assert.deepEqual(st6Dec.json.data.entries.map((e) => e.log_id), ["L023"]);
      assert.equal(st6Dec.json.data.entries[0].date, "2026-12-07");

      // L042 is "09/11/2026" = Nov 9, NOT Sept 11
      const st11Nov = await callTool("get_progress", {
        caller_id: "ST011",
        role: "teen",
        args: { student_id: "ST011", from: "2026-11-01", to: "2026-11-15" }
      });
      assert.deepEqual(st11Nov.json.data.entries.map((e) => e.log_id), ["L042"]);
      assert.equal(st11Nov.json.data.entries[0].date, "2026-11-09");
    });

    it("returns newest superseded FAQs first (F017 over F002, F018 over F003) and returns [] for unsupported topics", async () => {
      const rescheduleFaq = await callTool("search_faqs", {
        caller_id: "ST001",
        role: "teen",
        args: { query: "How do I reschedule a session?" }
      });
      assert.equal(rescheduleFaq.json.data.results[0].faq_id, "F017");
      assert.ok(!rescheduleFaq.json.data.results.some((r) => r.faq_id === "F002"));

      const refundFaq = await callTool("search_faqs", {
        caller_id: "P001",
        role: "parent",
        args: { query: "What is the refund policy?" }
      });
      assert.equal(refundFaq.json.data.results[0].faq_id, "F018");
      assert.ok(!refundFaq.json.data.results.some((r) => r.faq_id === "F003"));

      const unknownFaq = await callTool("search_faqs", {
        caller_id: "ST001",
        role: "teen",
        args: { query: "school bus route cafeteria menu" }
      });
      assert.deepEqual(unknownFaq.json.data.results, []);
    });
  });

  describe("Validation & clarification errors", () => {
    it("returns needs_clarification when multi-student caller omits student_id or uses ambiguous name", async () => {
      const missingForP4 = await callTool("get_roadmap", {
        caller_id: "P004",
        role: "parent",
        args: {}
      });
      assert.equal(missingForP4.json.error.code, "needs_clarification");

      const ambiguousNameForC2 = await callTool("list_sessions", {
        caller_id: "C02",
        role: "coach",
        args: { student_id: "Aarav" }
      });
      assert.equal(ambiguousNameForC2.json.error.code, "needs_clarification");
    });

    it("returns needs_clarification for ambiguous new_datetime and invalid_request for malformed dates/args", async () => {
      const dateOnly = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-28" }
      });
      assert.equal(dateOnly.json.error.code, "needs_clarification");

      const missingTz = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-28T17:30:00" }
      });
      assert.equal(missingTz.json.error.code, "needs_clarification");

      const badCalendar = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-02-30T17:30:00+05:30" }
      });
      assert.equal(badCalendar.json.error.code, "invalid_request");

      const badRange = await callTool("get_progress", {
        caller_id: "ST001",
        role: "teen",
        args: { student_id: "ST001", from: "2026-12-10", to: "2026-11-01" }
      });
      assert.equal(badRange.json.error.code, "invalid_request");

      const badStatus = await callTool("list_sessions", {
        caller_id: "ST001",
        role: "teen",
        args: { student_id: "ST001", status: "cancelled" }
      });
      assert.equal(badStatus.json.error.code, "invalid_request");

      const unknownTool = await callTool("nonexistent_tool", {
        caller_id: "ST001",
        role: "teen",
        args: {}
      });
      assert.equal(unknownTool.status, 404);
      assert.equal(unknownTool.json.error.code, "not_found");

      const malformedJson = await callTool("list_students", "{ bad json");
      assert.equal(malformedJson.status, 400);
      assert.equal(malformedJson.json.error.code, "invalid_request");

      const emptyEscalation = await callTool("escalate_to_coach", {
        caller_id: "P013",
        role: "parent",
        args: { student_id: "ST013", reason: "   ", summary: "Want to resume" }
      });
      assert.equal(emptyEscalation.json.error.code, "invalid_request");

      const emptyFeedback = await callTool("log_feedback", {
        caller_id: "ST010",
        role: "teen",
        args: { student_id: "ST010", text: "" }
      });
      assert.equal(emptyFeedback.json.error.code, "invalid_request");
    });
  });

  describe("Action constraints, persistence & POST /reset", () => {
    it("refuses rescheduling past/stale-scheduled S006, cancelled S009, and <12h notice S007", async () => {
      const stalePast = await callTool("reschedule_session", {
        caller_id: "ST002",
        role: "teen",
        args: { session_id: "S006", new_datetime: "2026-12-27T17:00:00+05:30" }
      });
      assert.equal(stalePast.json.error.code, "invalid_request");

      const cancelled = await callTool("reschedule_session", {
        caller_id: "ST004",
        role: "teen",
        args: { session_id: "S009", new_datetime: "2026-12-27T17:00:00+05:30" }
      });
      assert.equal(cancelled.json.error.code, "invalid_request");

      // S007 is at 11:30 IST, only 1.5h after meta.now (10:00 IST) -> < 12h policy (F017)
      const shortNotice = await callTool("reschedule_session", {
        caller_id: "ST007",
        role: "teen",
        args: { session_id: "S007", new_datetime: "2026-12-27T17:00:00+05:30" }
      });
      assert.equal(shortNotice.json.error.code, "invalid_request");

      // Target new_datetime in the past or < 12h from meta.now
      const intoPast = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-21T15:00:00+05:30" }
      });
      assert.equal(intoPast.json.error.code, "invalid_request");
    });

    it("refuses rescheduling into winter break (30 Dec – 3 Jan) and double-booking conflicts", async () => {
      const winterBreak = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-31T17:00:00+05:30" }
      });
      assert.equal(winterBreak.json.error.code, "invalid_request");

      // S068 is anomalously scheduled on 2027-01-03 (winter break); moving it OUT to 2027-01-06 succeeds
      const moveOutOfBreak = await callTool("reschedule_session", {
        caller_id: "P015",
        role: "parent",
        args: { session_id: "S068", new_datetime: "2027-01-06T18:30:00+05:30" }
      });
      assert.equal(moveOutOfBreak.json.ok, true);
      assert.equal(moveOutOfBreak.json.data.session.start, "2027-01-06T18:30:00+05:30");

      // S067 is ST014 at 2026-12-26T18:00:00+05:30 -> student overlap
      const studentOverlap = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-26T18:15:00+05:30" }
      });
      assert.equal(studentOverlap.json.error.code, "invalid_request");

      // S040 is M05 (Nikhil Desai) at 2026-12-29T18:00:00+05:30 -> mentor overlap
      const mentorOverlap = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-29T18:00:00+05:30" }
      });
      assert.equal(mentorOverlap.json.error.code, "invalid_request");
    });

    it("enforces max 3 reschedules per month (F017)", async () => {
      for (const dt of [
        "2026-12-22T17:00:00+05:30",
        "2026-12-23T17:00:00+05:30",
        "2026-12-24T17:00:00+05:30"
      ]) {
        const okRes = await callTool("reschedule_session", {
          caller_id: "P014",
          role: "parent",
          args: { session_id: "S005", new_datetime: dt }
        });
        assert.equal(okRes.json.ok, true);
      }
      const fourth = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-25T17:00:00+05:30" }
      });
      assert.equal(fourth.json.error.code, "invalid_request");
    });

    it("persists reschedules, logs actions to actions_log.jsonl, and resets cleanly via POST /reset", async () => {
      const resched = await callTool("reschedule_session", {
        caller_id: "P014",
        role: "parent",
        args: { session_id: "S005", new_datetime: "2026-12-28T17:30:00+05:30" }
      });
      assert.equal(resched.json.ok, true);

      const sessionsAfter = await callTool("list_sessions", {
        caller_id: "ST014",
        role: "teen",
        args: { student_id: "ST014", status: "upcoming" }
      });
      const s005 = sessionsAfter.json.data.sessions.find((s) => s.session_id === "S005");
      assert.equal(s005.start, "2026-12-28T17:30:00+05:30");

      await callTool("escalate_to_coach", {
        caller_id: "P009",
        role: "parent",
        args: {
          student_id: "ST009",
          reason: "mentor_change",
          summary: "Prefer weekday evenings."
        }
      });

      await callTool("log_feedback", {
        caller_id: "ST010",
        role: "teen",
        args: { student_id: "ST010", text: "Great workshop!" }
      });

      const logLines = fs
        .readFileSync(actionsLogPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.equal(logLines.length, 3);
      assert.deepEqual(
        logLines.map((l) => l.tool),
        ["reschedule_session", "escalate_to_coach", "log_feedback"]
      );

      const resetRes = await fetch(`${baseUrl}/reset`, { method: "POST" });
      assert.equal(resetRes.status, 200);

      assert.equal(fs.readFileSync(actionsLogPath, "utf8"), "");
      const sessionsReset = await callTool("list_sessions", {
        caller_id: "ST014",
        role: "teen",
        args: { student_id: "ST014", status: "upcoming" }
      });
      const s005Reset = sessionsReset.json.data.sessions.find((s) => s.session_id === "S005");
      assert.equal(s005Reset.start, "2026-12-29T16:30:00+05:30");
    });
  });
});

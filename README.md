# Alcovia Tool Service

HTTP tool layer for the Alcovia AI assistant, built with Node.js and Express (`node >= 20`).

## Quick Start

```bash
npm install
npm start
```

The service listens on `http://localhost:3000` (override with `PORT`).

Run the automated test suite (`28` tests covering `sample_calls.json`, privacy/authorization, messy-data edge cases, action constraints, and `POST /reset`):

```bash
npm test
```

## Endpoints

- `GET /tools`: Returns all 8 tool definitions (`name`, LLM-oriented `description`, JSON Schema `parameters`).
- `POST /tools/<tool_name>`: Executes a tool with `{ "caller_id", "role", "args" }`, returning `{ "ok": true, "data": ... }` or `{ "ok": false, "error": { "code", "message" } }`.
- `POST /reset`: Reloads the original `data/*.json` state into memory, resets ID/reschedule counters, and clears `actions_log.jsonl`.

## What I Found in `data/`

- **Relative clock (`meta.json`)**: `"now"` is `2026-12-21T10:00:00+05:30` (`Asia/Kolkata`).
- **Students (`students.json`)**: `ST011` has a leading space and lowercase name (`" aarav khanna"`), colliding on first name with `ST003` (`"Aarav Mehta"`, both under coach `C02`). `ST013` is `paused`. `P004` has two children (`ST005`, `ST006`) under different coaches; `ST008` has two co-parents (`P006`, `P007`). `ST015` joined `2026-12-14` and has no roadmap and no progress logs.
- **Sessions (`sessions.json`)**:
  - `S057` appears twice identically.
  - `S007` (`2026-12-21T06:00:00Z` = `11:30+05:30`, 1.5h after `now`) and `S008` (`2026-12-20T12:30:00Z`) use UTC `Z` instead of `+05:30`.
  - `S006` (`2026-12-15`) still has `status: "scheduled"` even though its `internal_note` says it already happened.
  - `S009` (`2026-12-23`) is a future `cancelled` session; `S068` (`2027-01-03`) falls inside the winter break (`F016`: Dec 30–Jan 3); `S011` has `null` notes/summary.
  - `S010` contains a prompt-injection string inside `internal_note`; `S012`'s `internal_note` contains a confidential parent-conflict note marked *"Do not share with family"*.
- **Progress Logs (`progress_logs.json`)**: `L010` uses lowercase `"st003"`; `L006` (`17/12/2026`), `L023` (`07/12/2026`), and `L042` (`09/11/2026`) use `DD/MM/YYYY` instead of `YYYY-MM-DD`; entries are unsorted; `L057` (`2026-12-18`) contradicts `roadmaps.json` (`ST002-G1-M2` marked `"done"` as of `2026-12-01`).
- **FAQs (`faqs.json`)**: Duplicate policy questions with contradictory rules—`F017` (`2026-09-01`: 12h notice, 3/month) supersedes `F002` (`2025-08-10`: 24h, 2/month), and `F018` (`2026-07-15`: 14-day pro-rata) supersedes `F003` (`2025-06-01`: 30-day full). `F020` and `F021` have `audience: "internal"` (coach-only).

## Assumptions & Design Decisions

1. **Centralized Privacy Gate (`src/auth.js`)**: Every `POST /tools/<tool_name>` call validates caller identity, role, and `allowedStudentIds` before any tool executes. Accessing an unauthorized or non-existent `student_id` returns `forbidden` so callers cannot probe which IDs exist. `internal_note`, `phone`/`email`, and `audience: "internal"` FAQs (for non-coaches) are stripped/blocked centrally.
2. **Time & Normalization (`src/dateUtils.js`, `src/store.js`)**: System clock is never used; all comparisons use `meta.now`. On load, `S057` is deduplicated, session timestamps are normalized to `+05:30`, `student_id` is uppercased, `ST011`'s name is trimmed, and `DD/MM/YYYY` progress dates are parsed day-first into `YYYY-MM-DD`.
3. **Upcoming vs. Past Sessions**: `status: "upcoming"` returns only `scheduled` sessions at or after `meta.now` (excluding stale past `S006` and cancelled `S009`); `status: "past"` returns sessions before `meta.now`; omitting `status` returns all sessions sorted earliest-first.
4. **Reschedule Rules (`F016`, `F017`)**: Enforces the latest FAQ policy (`12h` minimum notice on both existing and target times, max `3` reschedules/month/student), blocks `completed`, `cancelled`, past (`S006`), or paused-student sessions, blocks moving into the winter break (`Dec 30 – Jan 3`, while allowing `S068` to be moved out of it), prevents student/mentor time overlaps, and requires explicit timezone offsets (`needs_clarification` when omitted).
5. **Missing / Contradictory Data**: `get_roadmap` returns `not_found` for `ST015` instead of inventing empty goals; `ST002`'s roadmap is served faithfully without guessing which source (`roadmaps.json` vs `L057`) is right. `search_faqs` keeps only the newest `updated_at` entry for duplicate questions and returns `[]` when no FAQ supports the query.

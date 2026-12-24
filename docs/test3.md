# Dry-Run Test Report — Dual-Transcript & Question Palette Architecture (`test3`)

## Scope / assumptions
- Executed against the refactored backend code on `2026-12-22`:
  - `backend/src/controller/InterviewController.js`
  - `backend/src/services/transcriptService.js`
  - `backend/src/agents/QuestionAgent.js`
  - `backend/src/agents/NextQuestionAgent.js` (reused as `FollowupAgent`)
  - `backend/src/agents/FeedbackAgent.js`
  - `backend/src/models/InterviewSession.js` & `backend/src/models/Report.js`
- **What was executed with real code**: dual-transcript recording, chronological `seq` ordering, FIFO concurrency queue, ambiguity detection, Question Palette state transitions, duplicate `utterance_id` rejection, `TranscriptService` double-flush guard, `QuestionAgent` heuristics (`isClearlyNonQuestion` / `isQuestionHeuristic`), `FollowupAgent` heuristic (`isAnswerSubstantive`), and `FeedbackAgent` empty/unanswered/orphan-only integrity paths.
- **What was stubbed (not live)**: Gemini LLM API calls inside `QuestionAgent` and `FollowupAgent` were simulated with deterministic stubs that still invoked the **real** heuristic gates first. Live MongoDB, live Deepgram WebSocket audio streaming, live Gemini responses, and multi-browser Socket.IO/LiveKit rooms were **not** exercised in this dry run.
- **Removed agents**: `EvaluationAgent.js`, `PerformanceAnalysisAgent.js`, and `prompts/evaluationPrompt.js` are deleted from the repository (confirmed via `rg`: 0 references).

---

## Agent wiring (current)
- `QuestionAgent`: consumes finalized `interviewer_transcript` utterances only (serialized through a FIFO queue). Heuristics-first: obvious greetings/acknowledgements/small talk return without calling Gemini; question-like/ambiguous utterances proceed to LLM classification and `replacesActive` detection.
- `FollowupAgent` (`NextQuestionAgent.js`): runs **asynchronously** only after a finalized interviewee utterance is linked to an active question (or on manual refresh). Uses `isAnswerSubstantive` heuristic + duplicate `(questionId, utterance_id)` guard. Appends `suggested` follow-ups to the palette **without** replacing the active question.
- `FeedbackAgent`: **post-interview only** (`GET /interview/feedback/:roomName`, with per-room in-flight deduplication lock). Evaluates `interviewer_transcript`, `interviewee_transcript`, `questions` (with linked `answers` and `followUps`), and `orphanUtterances`. Returns `null` scores when evidence is insufficient or missing.
- `EvaluationAgent` / `PerformanceAnalysisAgent`: **deleted** (0 triggers).

---

## Part A: Turn-by-turn dry run (same 10-dialogue interview as `docs/test2.md`)

Executed via `node` dry-run script against `InterviewController` + real heuristic gates.

| # | Speaker | Dialogue (summary) | `QuestionAgent` (LLM) | `FollowupAgent` (LLM) | Result / Transcript Stream | Notes |
|---|---|---|---:|---:|---|---|
| 1 | Interviewer | `"hello arin."` | 0 *(heuristic)* | 0 | `interviewer_transcript` (`IGNORE`, `smalltalk`) | Filtered by `isClearlyNonQuestion`; raw utterance still preserved in `interviewer_transcript`. |
| 2 | Interviewee | `"hello sir good morning."` | 0 | 0 | `interviewee_transcript` (`orphan`) | Stored raw in both `interviewee_transcript` and `orphanUtterances`; no active question, no follow-up call. |
| 3 | Interviewer | `"how are you"` | 1 | 0 | `interviewer_transcript` (`IGNORE`, `smalltalk` via LLM) | Still passes `isQuestionHeuristic` (starts with `"how"`) => hits LLM. Active question remains `null`. |
| 4 | Interviewee | `"i am fine sir thank you for having me today."` | 0 | 0 | `interviewee_transcript` (`orphan`) | Stored raw as orphan; no follow-up call. |
| 5 | Interviewer | `"so lets start. can you please introduce yourself"` | 1 | 0 | `interviewer_transcript` (`QUESTION`, `behavioral`) | Sets active question: `"Can you please introduce yourself?"`. Preserves `speaker_id`, `utterance_id`, `timestamp`, `seq`. |
| 6 | Interviewee | self-introduction (22 words) | 0 | 1 | `interviewee_transcript` (`captured` → Q5) | Linked to Q5. Substantive answer triggers `FollowupAgent` => **2** follow-ups appended as `suggested` (**active Q5 unchanged**). |
| 7 | Interviewer | `"ok arin please describe your experience in cybersec"` | 1 | 0 | `interviewer_transcript` (`QUESTION`, `technical`) | Closes Q5 (`completed`) and activates Q7: `"Please describe your experience in cybersecurity."`. |
| 8 | Interviewee | internship / OWASP / JWT answer (19 words) | 0 | 1 | `interviewee_transcript` (`captured` → Q7) | Linked to Q7. Triggers `FollowupAgent` => **2** follow-ups appended as `suggested` (Q7 remains active). |
| 9 | Interviewer | `"great arin we will connect with you soon thank you for your time"` | 0 *(heuristic)* | 0 | `interviewer_transcript` (`IGNORE`, `smalltalk`) | Filtered heuristically (0 LLM calls). Does **not** close Q7. |
| 10 | Interviewee | `"sure sir I am looking forward to hearing from you."` | 0 | 1 | `interviewee_transcript` (`captured` → Q7) | Q7 was still open and turn 10 is 49 chars / 9 words (`isAnswerSubstantive === true`), so it attaches to Q7 and triggers 1 extra follow-up call (2 follow-ups appended). |

### Exact `finalizeSession("dryrun-10")` output summary
- `interviewerUtterances`: **5** (all 5 preserved chronologically)
- `intervieweeUtterances`: **5** (all 5 preserved raw)
- `questions`: **2** (both `origin: "interviewer"`, `status: "completed"`)
- `answeredQuestions`: **2** (Q5: `answerCount=1`, `followUpCount=2`; Q7: `answerCount=2`, `followUpCount=4`)
- `orphanUtterances`: **2** (turns 2, 4)
- `followUpsGenerated`: **6** (appended as `suggested`, never replaced active question)

---

## Totals comparison (`docs/test2.md` vs `docs/test3.md`)

| Metric | `test2` (previous) | `test3` (current) |
|---|---:|---:|
| `QuestionAgent` LLM calls | 3 (turns 3, 5, 7) | **3** (turns 3, 5, 7) |
| `FollowupAgent` / `NextQuestionAgent` LLM calls | 3 (turns 6, 8, 10) | **3** (turns 6, 8, 10) |
| `EvaluationAgent` LLM calls | 0 (file still present) | **0 (deleted)** |
| `PerformanceAnalysisAgent` calls | 0 (file still present) | **0 (deleted)** |
| `FeedbackAgent` calls (live) | 0 | **0** |
| `FeedbackAgent` calls (post-interview) | 1 | **1** |
| **Total live LLM calls** | **6** | **6** |
| **Total including final report** | **7** | **7** |
| Dual transcript streams persisted | No (interviewer dropped) | **Yes (`interviewer_transcript` + `interviewee_transcript` + `timeline`)** |
| Follow-up overwrites active? | Separate 3-slot list | **No (appends `suggested` to palette)** |
| Concurrent interviewer ambiguity | No (`.pop()` dropped older) | **Yes (FIFO queue + `AMBIGUOUS` state)** |

---

## Part B: `QuestionAgent` heuristic probe (real code)

| Input utterance | `isClearlyNonQuestion` | `isQuestionHeuristic` | Hits LLM? |
|---|---:|---:|---:|
| `"hello arin."` | `true` | `false` | **No** |
| `"how are you"` | `false` | `true` | **Yes** *(small-talk gap)* |
| `"how are you doing today?"` | `false` | `true` | **Yes** *(small-talk gap)* |
| `"ok thanks, got it"` | `false` | `false` | **No** |
| `"can you hear me?"` | `false` | `true` | **Yes** *(regex bug: trailing `?` not stripped)* |
| `"so lets start. can you please introduce yourself"` | `false` | `true` | **Yes** |
| `"ok arin please describe your experience in cybersec"` | `false` | `true` | **Yes** |
| `"great arin we will connect with you soon thank you for your time"` | `false` | `false` | **No** |
| `"what is the difference between TCP and UDP?"` | `false` | `true` | **Yes** |
| `"good answer, nice job"` | `false` | `false` | **No** |

## Part C: `FollowupAgent` (`isAnswerSubstantive`) heuristic probe (real code)

| Candidate utterance | `substantive` |
|---|---:|
| `"ok"` | `false` *(skipped)* |
| `"sure sir"` | `false` *(skipped)* |
| `"let me think"` | `false` *(skipped)* |
| `"sure sir I am looking forward to hearing from you."` | `true` *(closing chatter gap)* |
| `"I implemented JWT rotation with short-lived access tokens and HttpOnly refresh cookies."` | `true` |

---

## Part D: Architecture & edge-case tests

**Result: 7/7 passed** (`dry_run_test3.mjs`, exit code `0`).

| Test scenario | Result | Duration | Verified behavior |
|---|---|---:|---|
| Multi-interviewer dual transcript separation + strict `seq` ordering | **PASS** | 0ms | 3 interviewer utterances (`int-A`, `int-A`, `int-B`) + 1 interviewee utterance; merged `timeline` strictly ordered `seq: [1, 2, 3, 4]`; Q1 marked `completed` when Q2 activated. |
| Concurrent interviewer speech → FIFO preserved + ambiguity detected | **PASS** | 31ms | Both concurrent utterances preserved in `interviewer_transcript`; 1st sets `active`, 2nd returns `AMBIGUOUS` without overwriting `active`; `ambiguity.candidates.length === 2`; manual `selectQuestion` resolves cleanly and clears ambiguity. |
| `QuestionAgent` error preserves raw utterance & active question | **PASS** | 1ms | Failed utterance retained in `interviewer_transcript` with `status: "classification_failed"`, warning recorded, prior active question untouched. |
| Palette statuses (`suggested`/`active`/`completed`/`dismissed`) + follow-up non-replacement + dedupe | **PASS** | 0ms | Initial AI questions start `suggested`; dismiss transitions to `dismissed`; duplicate follow-up within batch filtered; duplicate `utterance_id` answer skipped (`reason: "duplicate_answer"`, LLM called once); active question never overwritten by follow-up; complete clears `activeQuestion`. |
| Duplicate `utterance_id` & `TranscriptService` concurrent double-flush guard | **PASS** | 11ms | Re-submitted `utterance_id` returns `DUPLICATE` (1 transcript row); two concurrent `flushSpeaker` calls execute handler exactly once. |
| `FeedbackAgent` `no_data` + unanswered question integrity | **PASS** | 0ms | Empty doc returns `status: "no_data"`, all metrics `null` (including `depthOfUnderstanding` & `problemSolving`); unanswered question forced to `status: "skipped"`, `score: null`. |
| `FeedbackAgent` orphan-only transcript returns `partial` with `null` scores | **PASS** | 0ms | Preserves warning and returns `status: "partial"`, `overallScore: null`, `questions: []`. |

### Additional build & static checks
- `node --check` on all 10 modified backend files: **PASS**
- ESM dynamic import check (`backend/src/routes/interviewRoutes.js`): **PASS** (`generateAndPersistFeedbackReport` exported)
- Frontend typecheck + production bundle (`cd frontend && npm run build`): **PASS** (`tsc -b && vite build`, 0 errors)
- Obsolete agent reference scan (`rg EvaluationAgent|PerformanceAnalysisAgent|evaluationPrompt`): **0 matches**

---

## What improved since `docs/test2.md`
1. **Dual transcript architecture implemented:** every finalized interviewer utterance (including small talk and failed classifications) is now preserved in `interviewer_transcript`, separate from raw `interviewee_transcript`, with strict chronological `seq` ordering.
2. **Concurrent interviewer collision handling:** replaced the destructive `.pop()` ("latest wins") queue with a FIFO queue that preserves all utterances and surfaces `AMBIGUOUS` candidates for human selection.
3. **Full Question Palette state machine:** supports `ai_initial`, `interviewer`, and `ai_followup` origins with `suggested` / `active` / `completed` / `dismissed` statuses; follow-ups append without replacing `activeQuestion`.
4. **Follow-up deduplication & small-talk gate:** `isAnswerSubstantive` + `(questionId, utterance_id)` guard + normalized text deduplication prevent redundant follow-up LLM calls.
5. **Removed obsolete agents & consolidated feedback:** `EvaluationAgent`, `PerformanceAnalysisAgent`, and `evaluationPrompt` are deleted; `FeedbackAgent` evaluates all 6 metrics post-interview with strict no-fabrication guards.
6. **Persistence & reconnection sync:** `InterviewSession` schema stores dual transcripts, participants, palette, and `reportId`; `joinMeeting` emits `transcript:sync` and `palette:state`; `pcm-data` pins room/role to socket session; `endInterview` is idempotent and restricted to interviewer/owner.
7. **Frontend Question Palette & Feedback UI:** upgraded `InterviewRoom.tsx`, `Interviewee.tsx`, and `Feedback.tsx` with palette controls, ambiguity resolution, reconnect re-join, new metrics, and `null`-safe `N/A` rendering.

---

## Remaining technical instabilities (found in this dry run)
1. **Small-talk regex bug in `QuestionAgent.isClearlyNonQuestion`:** stripping regex removes `[!.,]+$` but **not** `?`, so `"can you hear me?"` slips past `FILLER_PATTERN` and hits Gemini (`hitsLlm: true`).
2. **Conversational greeting questions still hit LLM:** `"how are you"` and `"how are you doing today?"` pass `isQuestionHeuristic` because they start with `"how"`.
3. **Turn-10 closing chatter misattribution still occurs:** turn 9 (`"great arin we will connect with you soon..."`) does not close Q7, and turn 10 (`"sure sir I am looking forward to hearing from you."`, 9 words / 49 chars) passes `isAnswerSubstantive`, so it attaches to Q7 and triggers a wasted `FollowupAgent` LLM call.
4. **In-memory active room recovery on hard crash:** checkpoints are debounced (800ms) to MongoDB, and mid-interview reconnects into a freshly restarted server do not auto-rehydrate in-memory room state (only post-interview report generation falls back to MongoDB `InterviewSession`).
5. **Single-process scaling:** session state and Socket.IO broadcasts are single-node in-memory (no Redis adapter / distributed lock).
6. **Interviewer route vs socket JWT mismatch (pre-existing):** `/room/:roomName` is public in React Router while Socket.IO `io.use` requires a JWT token.

---

## Updated security / risk status

| Severity | Issue | Status vs `test2` |
|---|---|---|
| High | Unauthenticated legacy REST mutation endpoints (`POST /interview/question/room`, `/question/save`, `/answer`, `/select-question`) | **Still open** — routes kept for compatibility without `auth` middleware. |
| High | `joinMeeting` room admission & role verification | **Partially improved** (`pcm-data`, `interviewer:transcript`, `question:*`, `refresh-suggestions`, `endInterview` now enforce pinned `socket.role`/`socket.roomName`), but `joinMeeting` itself still trusts client-supplied `roomName`/`role` without checking room password or LiveKit admission token. |
| Medium | Wide-open CORS (`origin: *`) on Express and Socket.IO | **Still open**. |
| Medium | No rate limiting on LLM-triggering events/endpoints or `pcm-data` frame frequency | **Still open** (oversized PCM frame cap >32000 samples already exists). |
| Medium | Prompt-injection surface via raw STT transcripts | **Still open** (inherent to LLM classification/follow-up/evaluation). |
| Medium | Unbounded in-memory session map growth | **Still open** (no TTL/eviction for abandoned rooms). |
| Low | Legacy/unused agent files (`EvaluationAgent.js`, `PerformanceAnalysisAgent.js`, `evaluationPrompt.js`) | **Fixed (deleted)**. |

---

## Recommended next fixes
1. Fix `isClearlyNonQuestion` in `backend/src/agents/QuestionAgent.js` to strip `?` (`/[!.,?]+$/g`) and add explicit patterns for conversational greetings (`"how are you"`, `"how are you doing"`).
2. Add lightweight closing-phrase detection (e.g., `"we will connect with you"`, `"thank you for your time"`, `"end of the interview"`) or explicit interviewer auto-close prompt to prevent post-closing utterances like turn 10 from attaching to Q7 and triggering follow-ups.
3. Add a brief closing/courtesy filter in `FollowupAgent.isAnswerSubstantive` (e.g., `"looking forward to hearing from you"`).
4. Add `auth` + room-membership checks to legacy `/interview/*` REST endpoints and validate room admission/role server-side in `joinMeeting`.
5. Run a live end-to-end verification pass with MongoDB, Deepgram audio, Gemini API keys, and 2 interviewer browsers + 1 interviewee browser.

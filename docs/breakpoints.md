# Interview Room Dry Run and Breakpoints

This is a static dry run of the interview-room flow: public interviewer route (`/room/:roomName`), protected candidate route (`/interviewee/:roomName`), LiveKit media, Socket.IO signaling, Deepgram transcription, agent processing, and feedback generation.

No literal `debugger` statements or IDE breakpoint markers exist in the source. The “breakpoints” below are runtime points where the dry run can stop, silently degrade, or produce misleading output.

## Dry-run diagram

```mermaid
flowchart TD
    A[Open /room/:roomName or /interviewee/:roomName] --> B{Valid room?}
    B -->|No| X1[STOP: room not found]
    B -->|Yes| C[POST /api/token for LiveKit token]
    C --> D{Token issued?}
    D -->|No| X2[STOP: password / creator / LiveKit credential failure]
    D -->|Yes| E[socket.emit joinMeeting]
    E --> F{Socket JWT present at import time?}
    F -->|No| X3[STOP: handshake rejected by server]
    F -->|Yes| G[Server: initSession + join room + Deepgram connect]
    G --> H{Initial suggestions requested?}
    H -->|Interviewer| I[NextQuestionAgent -> ai-suggested-questions]
    H -->|Candidate| J[Wait for interviewer question]
    I --> K[LiveKitRoom mounts with audio=false]
    J --> K

    K --> L{Local mic publication available?}
    L -->|No| X4[STOP: PCM capture never starts; no retry]
    L -->|Yes| M[AudioCapture: worklet -> Int16 PCM]
    M --> N[socket.emit pcm-data with JSON array]
    N --> O{Deepgram key/connection alive?}
    O -->|No| X5[STOP: no transcripts; dummy/no-op connection reused]
    O -->|Yes| P[Deepgram transcript / UtteranceEnd]
    P --> Q[TranscriptService buffer + grace/backstop timers]
    Q --> R{Role?}

    R -->|Interviewer| S[QuestionAgent classifies speech]
    S --> T{Evaluable question?}
    T -->|Yes| U[Set currentQuestion + emit question:detected]
    T -->|No| V[Emit question:detected anyway; active question unchanged]
    U --> W[Candidate sees question banner]
    V --> W

    R -->|Candidate| Y[Short grace: NextQuestionAgent suggestions]
    Y --> Z[emit ai-suggested-questions to room]
    R -->|Candidate| AA[Long grace: evaluateIntervieweeAnswer]
    AA --> AB{Active evaluable question?}
    AB -->|No| X6[STOP: answer dropped, nothing stored]
    AB -->|Yes| AC[EvaluationAgent -> store evaluation]

    U --> AD[leaveMeeting / disconnect]
    W --> AD
    Z --> AD
    AC --> AD
    AD --> AE[flushAllForRoom + cleanup]
    AE --> AF[GET /interview/feedback/:roomName]
    AF --> AG{Authenticated, owner match, live session exists?}
    AG -->|No| X7[STOP: 401 / 403 / 404 or empty report]
    AG -->|Yes| AH[FeedbackAgent -> report UI]
```

## Breakpoints found

Severity key: **Blocker** = flow stops or core feature cannot work. **Degrader** = flow continues but silently gives wrong, stale, or incomplete behavior. **Security** = identity/authorization trust gap.

| ID | Severity | Breakpoint | Evidence |
|---|---|---|---|
| BP-01 | Blocker | Backend exits at startup if MongoDB is unreachable; `connectDB()` calls `process.exit(1)`. | `backend/src/config/db.js:3-9`, `backend/server.js:33-35` |
| BP-02 | Blocker | Global Socket.IO client is created with no JWT on app load; server rejects the handshake because auth token is missing. | `frontend/src/main.tsx:6`, `frontend/src/socket.ts:4-9`, `backend/server.js:52-67` |
| BP-03 | Blocker | Page sockets capture `localStorage.token` once at module import and never refresh it. Public interviewer route can get a LiveKit token while its socket handshake is rejected due to stale/missing JWT. | `frontend/src/pages/InterviewRoom.tsx:20-22`, `frontend/src/App.tsx:58-61`, `backend/server.js:52-67` |
| BP-04 | Blocker | `joinMeeting` trusts client-supplied `roomName` and `role`; it does not verify room existence, password, or LiveKit admission. Any authenticated socket can join an arbitrary room. | `backend/server.js:99-127`, `backend/src/routes/apiRoutes.js:16-86` |
| BP-05 | Security | Session report owner can be claimed/overwritten by joining as `INTERVIEWEE`; no check that the joiner is the room creator/intended candidate. | `backend/server.js:121-127`, `backend/src/controller/InterviewController.js:28-31` |
| BP-06 | Blocker | Missing or invalid Deepgram key returns no-op `send`/`finish`; no transcripts are produced, but the UI remains connected. | `backend/src/services/deepgramService.js:5-12` |
| BP-07 | Blocker | Deepgram error/close only clears keepalive; the failed connection stays in the map and `pcm-data` keeps reusing it. No reconnect path. | `backend/src/services/deepgramService.js:79-99`, `backend/server.js:71-96`, `backend/server.js:198-206` |
| BP-08 | Blocker | PCM capture exits early when mic publication/track/mediaTrack is missing, with no retry. `LiveKitRoom` is mounted with `audio={false}`, making this likely on initial join. | `frontend/src/pages/InterviewRoom.tsx:71-123`, `frontend/src/pages/Interviewee.tsx:37-90`, `frontend/src/pages/InterviewRoom.tsx:601-604` |
| BP-09 | Degrader | Audio capture failures and permission denials are only console-logged; no user-visible recovery. Candidate mic/camera toggles have no try/catch. | `frontend/src/audio/AudioCapture.ts:7-30`, `frontend/src/pages/InterviewRoom.tsx:113-115`, `frontend/src/pages/Interviewee.tsx:80-86`, `frontend/src/pages/Interviewee.tsx:121-123` |
| BP-10 | Degrader | Audio worklet path is hardcoded to `/audio/audio-worklet.js`, breaking subpath deployments; source node is never disconnected and worklet is not connected to destination. | `frontend/src/audio/AudioCapture.ts:14-30`, `frontend/src/audio/AudioCapture.ts:32-43` |
| BP-11 | Degrader | PCM frames are serialized as JSON number arrays with no shape/sample-rate validation; server assumes `Int16Array` + linear16/16 kHz mono. | `frontend/src/pages/InterviewRoom.tsx:105-111`, `backend/server.js:195-212`, `backend/src/services/deepgramService.js:21-26` |
| BP-12 | Degrader | Deepgram `onTranscript` is not awaited; transcript callbacks can overlap and errors become unhandled rejections. | `backend/src/services/deepgramService.js:49-56`, `backend/src/services/deepgramService.js:69-76`, `backend/server.js:79-91` |
| BP-13 | Degrader | Transcript timers call async `runStage()` without awaiting/catching; failures are logged globally, not tied to the stage. | `backend/src/services/transcriptService.js:67-69`, `backend/src/services/transcriptService.js:89-159`, `backend/server.js:362-368` |
| BP-14 | Blocker | Transcript buffers/timers are keyed only by `${roomName}-${role}`; multiple interviewers or candidates in one room share a buffer and the last armed callback wins for `userId` attribution. | `backend/src/services/transcriptService.js:9-15`, `backend/src/services/transcriptService.js:50-70`, `backend/src/services/transcriptService.js:161-224` |
| BP-15 | Blocker | Interviewer role casing is inconsistent: initial suggestions accept only exact `interviewer`/`INTERVIEWER`, ownership checks uppercase, transcript service treats anything not lowercase `interviewer` as interviewee. | `backend/server.js:123-127`, `backend/server.js:156-164`, `backend/src/services/transcriptService.js:171-176` |
| BP-16 | Degrader | Post-join socket events (`interviewer:transcript`, `refresh-suggestions`, `leaveMeeting`) use client `roomName` without checking joined-room membership or role. | `backend/server.js:167-174`, `backend/server.js:217-236` |
| BP-17 | Blocker | Candidate answers are dropped when no active evaluable question exists; answer is not stored and report misses it. | `backend/src/controller/InterviewController.js:89-108`, `backend/src/services/transcriptService.js:194-207` |
| BP-18 | Degrader | Non-evaluable interviewer speech is emitted as `question:detected` even though it is not set as the active question, causing UI/state mismatch. | `backend/src/controller/InterviewController.js:61-79`, `backend/src/services/transcriptService.js:187-189` |
| BP-19 | Degrader | Manual `interviewer:transcript` and Deepgram-driven interviewer evaluation are two un-deduplicated question paths. | `backend/server.js:167-174`, `backend/src/services/transcriptService.js:178-191` |
| BP-20 | Degrader | Without speech-final/UtteranceEnd, candidate evaluation can wait up to 15 seconds; repeated chunks keep re-arming the backstop. | `backend/src/services/transcriptService.js:17-30`, `backend/src/services/transcriptService.js:50-70`, `backend/src/services/transcriptService.js:246-248` |
| BP-21 | Blocker | Gemini failures fabricate plausible results: heuristic question classification, 7/10 evaluation, static suggestions, arithmetic feedback. The run looks successful but is not AI-generated. | `backend/src/agents/QuestionAgent.js:99-118`, `backend/src/agents/EvaluationAgent.js:37-56`, `backend/src/agents/NextQuestionAgent.js:43-55`, `backend/src/agents/FeedbackAgent.js:51-91`, `backend/src/config/gemini.js:12-17` |
| BP-22 | Degrader | Gemini model names are inconsistent across entry points (`gemini-3.5-flash-lite`, `gemini-3.1-flash`, `gemini-2.0-flash`). | `backend/src/agents/QuestionAgent.js:68-71`, `backend/server.js:315-342`, `backend/src/routes/interviewRoutes.js:112-120` |
| BP-23 | Degrader | `followUpCount` increments after every graded flush and never resets for a new question, so suggestion prompts eventually force “no more follow-ups” forever. | `backend/src/controller/InterviewController.js:121`, `backend/src/controller/InterviewController.js:138`, `backend/src/controller/InterviewController.js:181-208` |
| BP-24 | Blocker | Interview state is in-memory only; restart loses all sessions/evaluations/ownership. `clearInterview()` exists but is never called. | `backend/src/controller/InterviewController.js:5-31`, `backend/src/controller/InterviewController.js:212-225` |
| BP-25 | Security | Unauthenticated `POST /interview/select-question` can overwrite any room’s active question; save-answer/save-question endpoints are also unauthenticated and disconnected from feedback. | `backend/server.js:343-351`, `backend/src/routes/interviewRoutes.js:143-200` |
| BP-26 | Degrader | `leaveMeeting` flushes every pending key in the whole room, not only the leaving socket’s contribution; duplicate leave emits occur on manual leave and unmount. | `backend/server.js:231-267`, `backend/src/services/transcriptService.js:154-159`, `frontend/src/pages/InterviewRoom.tsx:189-193`, `frontend/src/pages/InterviewRoom.tsx:477-482`, `frontend/src/pages/Interviewee.tsx:115-119`, `frontend/src/pages/Interviewee.tsx:357-363` |
| BP-27 | Degrader | Server never calls `socket.leave(roomName)` on leave; stale socket-room membership can remain. | `backend/server.js:231-267` |
| BP-28 | Blocker | Feedback requires a token and owner match; if no session owner exists, owner falls back to room creator. Wrong/unauthenticated candidate sees 401/403/404. | `backend/src/routes/interviewRoutes.js:18-52`, `backend/src/middleware/auth.js:4-36`, `frontend/src/ProtectedRoute.tsx:8-16` |
| BP-29 | Degrader | Feedback returns `success: true` with “No Data Available” for empty evaluations and fills missing metrics with default `7`, which can look like a real report. | `backend/src/agents/FeedbackAgent.js:7-19`, `backend/src/routes/interviewRoutes.js:55-92` |
| BP-30 | Degrader | Room validity checks call `/rooms/${roomName}` without encoding, while feedback encodes the room name; room names with spaces/special characters diverge. | `frontend/src/pages/InterviewRoom.tsx:455-460`, `frontend/src/pages/Interviewee.tsx:269-276`, `frontend/src/pages/Feedback.tsx:107`, `backend/src/routes/roomRoutes.js:8` |
| BP-31 | Degrader | Multiple Socket.IO clients are created (global + page modules), fragmenting listeners/emits and making auth state inconsistent. | `frontend/src/socket.ts:4`, `frontend/src/pages/InterviewRoom.tsx:20`, `frontend/src/pages/Interviewee.tsx:21` |
| BP-32 | Security | CORS is wide open for REST and Socket.IO. | `backend/server.js:39-43`, `backend/server.js:313` |
| BP-33 | Degrader | Candidate auto-join effect calls `handleJoinDirect` before it is declared, producing a `react-hooks/immutability` error and a stale-closure risk on the RoomConfig-to-interview path. | `frontend/src/pages/Interviewee.tsx:279-307`, `frontend/src/pages/Interviewee.tsx:311` |
| BP-34 | Degrader | Multiple `setState` calls directly in effects and missing effect dependencies can cause cascading renders/stale room or user state in the interview pages. | `frontend/src/pages/InterviewRoom.tsx:463-475`, `frontend/src/pages/Interviewee.tsx:278-307`, `frontend/src/pages/Feedback.tsx:89-94` |

## Static verification

- `npm run build` in `frontend/`: passed (`tsc -b && vite build`).
- `npm run lint` in `frontend/`: failed with 39 errors and 2 warnings. Relevant interview-room errors include `any` types, synchronous `setState` in effects, an unused catch variable in `InterviewRoom.tsx:160`, `handleJoinDirect` used before declaration in `Interviewee.tsx:304`, and missing dependencies in `Interviewee.tsx:307`.
- Backend syntax check (`node --check` on all non-dependency JavaScript files): passed.
- No literal `debugger` statements or IDE breakpoint markers were found.

## Dry-run verdict

The nominal path exists, but it is fragile. The most likely real-run failures are:

1. Interviewer socket handshake failure from missing/stale JWT while LiveKit still connects.
2. PCM capture never starting because the microphone publication is unavailable at mount.
3. No Deepgram transcript because STT is misconfigured or a failed connection is reused.
4. Candidate answers silently dropped before an evaluable question is active.
5. Fabricated 7/10 evaluations and static suggestions masking Gemini failures.
6. Feedback returning empty/403/404 because ownership depends on in-memory state.

## Recommended debugger stop points for a live run

| Stop | Location | What to inspect |
|---|---|---|
| S1 | `backend/server.js:52-67` | `handshake.auth.token`, `socket.userId` |
| S2 | `backend/server.js:99-127` | `roomName`, `role`, session owner assignment |
| S3 | `frontend/src/pages/InterviewRoom.tsx:71-123` | mic publication/track and `AudioCapture.start()` |
| S4 | `frontend/src/pages/InterviewRoom.tsx:102-112` | emitted PCM payload |
| S5 | `backend/server.js:195-212` | PCM buffer sent to Deepgram |
| S6 | `backend/src/services/deepgramService.js:41-77` | transcript and `speech_final` / `UtteranceEnd` |
| S7 | `backend/src/services/transcriptService.js:161-249` | buffer contents, stage delays, role key |
| S8 | `backend/src/controller/InterviewController.js:57-128` | current question, skip reasons, evaluation |
| S9 | `backend/src/routes/interviewRoutes.js:26-92` | owner resolution and report payload |

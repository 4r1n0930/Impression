# Dry-Run Agent Trigger Analysis (10-dialogue interview) — New Architecture

## Scope / assumptions
- Based on updated flow: `Deepgram -> TranscriptService (per-speaker buffer, VAD grace) -> InterviewController -> agents`.
- Same example and same assumption: each line is one finalized interviewer/interviewee utterance.
- Roles inferred: lines 1,3,5,7,9 = interviewer; lines 2,4,6,8,10 = interviewee.
- New rules applied: no live `EvaluationAgent`; `QuestionAgent` heuristics-first + 3s interviewer VAD grace; interviewee answers captured raw (no LLM) and attached to active question or stored as orphan; follow-ups regenerate on active-question identification and on finalized interviewee answer (1 primary + 2 followups); `FeedbackAgent` runs only at report generation/end-report request.
- "Triggered" means the agent's `process()` LLM path is invoked (heuristic-only returns are noted).

## Agent wiring (new)
- `QuestionAgent`: interviewer finalized utterances only (`processInterviewerSpeech`). Heuristics-first: obvious smalltalk/non-question returns without LLM; question-like/ambiguous utterances call Gemini.
- `NextQuestionAgent` (follow-up generator): called only by `generateFollowups()` when there is an active question and a latest finalized interviewee answer (also via refresh). Not called for orphan/no-question interviewee turns.
- `EvaluationAgent`: **not in live flow** (file still exists but not imported/used).
- `FeedbackAgent`: only when `GET /interview/feedback/:roomName` is called (post-interview evaluator, sole scorer).
- `PerformanceAnalysisAgent`: still present, unwired (0 triggers).

## Turn-by-turn dry run

| # | Speaker | Dialogue (summary) | QuestionAgent (LLM) | NextQuestionAgent | EvaluationAgent | Notes |
|---|---|---|---:|---:|---:|---|
| 1 | Interviewer | "hello arin." | 0 (heuristic smalltalk) | 0 | 0 | Fails question-heuristic/smalltalk gate => no LLM, no active question. |
| 2 | Interviewee | "hello sir good morning." | 0 | 0 | 0 | Finalized utterance captured as **orphan** (no active question). No follow-up generation. |
| 3 | Interviewer | "how are you" | 1 | 0 | 0 | Question-like starter ("how") passes heuristic gate => LLM classification. Expected non-evaluable/smalltalk; active question remains unset. |
| 4 | Interviewee | "i am fine sir..." | 0 | 0 | 0 | Captured as **orphan** (no active question). No follow-up generation. |
| 5 | Interviewer | "so lets start. can you please introduce yourself" | 1 | 0 | 0 | Question-like (`can you`/`introduce`) => LLM. Classified evaluable => becomes active question; follow-up queue reset; followups may refresh but no interviewee answer yet (returns primary-only if no latest answer). |
| 6 | Interviewee | self-introduction answer | 0 | 1 | 0 | Answer captured under active Q5 (raw utterance + metadata). Follow-up regeneration triggers (active question + latest answer) => 2 follow-up suggestions generated. |
| 7 | Interviewer | "ok arin please describe your experience in cybersec" | 1 | 0 | 0 | Question-like (`describe`/`experience`) => LLM. New evaluable question closes Q5, becomes active; follow-up queue reset. |
| 8 | Interviewee | internship/vulnerabilities answer | 0 | 1 | 0 | Answer captured under active Q7. Follow-up regeneration triggers => 2 follow-up suggestions. |
| 9 | Interviewer | "great arin we will connect with you soon..." | 0 (heuristic non-question) | 0 | 0 | No question cue/question-mark/interview cue => heuristic smalltalk, no LLM. Does not clear active question. |
| 10 | Interviewee | "sure sir I am looking forward..." | 0 | 1 | 0 | No active-question clear happened; utterance is captured under Q7 and triggers follow-up regeneration. **No false LLM evaluation**, but answer is misattributed to Q7 (state issue). |

## Totals (for these 10 dialogues)

- `QuestionAgent` LLM calls: **3** (turns 3,5,7)  *(turns 1,9 filtered by heuristics; 2 fewer than before)*
- `NextQuestionAgent`: **3** (turns 6,8,10) *(only when active question + finalized answer; 2 fewer than before)*
- `EvaluationAgent`: **0** (removed from live flow)
- `FeedbackAgent`: **0** during interview (**1** when report endpoint is requested)
- `PerformanceAnalysisAgent`: **0** (unwired)

**Total live LLM agent invocations:** **6** (vs 13 before).  
**With report generation:** **7** total.

## What improved

1. **No false live evaluation on closing chatter:** turn 10 is no longer scored by `EvaluationAgent` against Q7.
2. **No LLM on obvious interviewer smalltalk:** turns 1 and 9 are filtered heuristically.
3. **No follow-up LLM on orphan/no-question interviewee turns:** turns 2 and 4 are stored as orphan utterances, no NextQ call.
4. **No fabricated 7/10 fallback:** failed/missing evaluation returns `null`/`partial`/`skipped`, never default scores.
5. **Raw answers preserved:** finalized utterances stored with speaker/participant/user/timestamps/source.

## Remaining technical instabilities

1. **Turn-10 misattribution (reduced severity):** turn 9 does not clear active Q7, so turn 10 is captured as a Q7 answer and can regenerate follow-ups. It is not auto-scored live, but pollutes Q7 transcript unless boundary is closed.
2. **Question-like smalltalk still hits LLM:** turn 3 ("how are you") starts with "how" so it passes heuristic gate and invokes QuestionAgent LLM.
3. **Active-question boundary still implicit:** only next evaluable question or `endInterview` closes a question; no closing-phrase/timeout auto-close.
4. **STT segmentation can duplicate/fragment triggers:** multiple finalized chunks for one logical answer create multiple captured utterances and follow-up regenerations (deduped only by in-flight lock, not answer hash).
5. **Follow-up regeneration on every finalized answer:** can be noisy/costly during long answers; no minimum answer-length/signal gate before follow-up LLM.
6. **In-memory session loss:** transcript state is still in memory; restart before report persistence loses active session data (final report is persisted to Mongo when generated).
7. **Primary queue is static/hardcoded:** role profile defaults to `general` unless passed; not yet wired to real role-selection UI/config.

## Vulnerabilities / security risks (current)

| Severity | Issue | Evidence / impact |
|---|---|---|
| High | **Unauthenticated interview mutation endpoints** | `POST /interview/question/room`, `/interview/question/save`, `/interview/answer`, and legacy `/interview/select-question` have no auth; anyone can inject questions/answers or mutate active question state. |
| High | **Socket room authorization missing** | `joinMeeting` accepts client `roomName`/`role` and does not verify room password/admission/creator mapping; any authenticated socket can join arbitrary room and receive room events. |
| High | **Socket event authorization missing** | `refresh-suggestions`, `endInterview`, and client-supplied room names are not checked against server-verified room membership/role; any joined/authenticated socket can trigger actions for a room. |
| High | **Identity/role trust gaps remain** | Server pins role at join but still trusts client-provided join role/roomName; interviewee role can claim session ownership (`initSession` sets owner when role is INTERVIEWEE). |
| Medium | **CORS wide open** | REST CORS `origin: *` and Socket.IO CORS `origin: *` allow broad cross-origin access. |
| Medium | **No rate limiting / abuse controls** | LLM-triggering socket events and endpoints have no rate limit; `pcm-data` has no payload size/rate validation (DoS/cost amplification risk). |
| Medium | **Prompt-injection surface** | Raw STT transcripts (user-controlled speech/text) are inserted into LLM prompts for classification/follow-up/evaluation. |
| Medium | **Unbounded in-memory growth** | Sessions, orphan utterances, buffers, and warnings are in-memory; no TTL/size cap/cleanup except report clear. |
| Medium | **Sensitive operational data exposure risk** | Raw transcripts/orphan utterances stored in report payload; logs may contain transcript/agent details; ensure access controls/log redaction in production. |
| Low | **Legacy/unused code paths** | `EvaluationAgent.js`, `PerformanceAnalysisAgent.js`, `InterviewService.js`, manual `/interview/*` routes increase attack/maintenance surface. |
| Low | **Client-trusted metadata** | `participantId`/speaker metadata is accepted from client payload for capture metadata (not for auth), can be spoofed in stored transcript records. |

## Recommended next fixes
- Require auth + room-membership + role checks for all socket events and interview mutation endpoints; derive role from server-side admission/token.
- Add per-socket/room rate limits and max payload/utterance sizes for `pcm-data`, refresh, and LLM-triggering events.
- Add closing-state detection/timeout (or explicit interviewer "question closed") to prevent post-close answer misattribution.
- Add min-signal gate before follow-up generation and dedupe by `questionId + answerHash`.
- Add session TTL/cleanup and persist session snapshots if restart safety is required.

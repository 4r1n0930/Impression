# Dry-Run Agent Trigger Analysis (10-dialogue interview)

## Scope / assumptions
- Based on current backend flow: `TranscriptService` -> `InterviewController` -> agents.
- Assumed each dialogue line is one finalized utterance (silence/end-of-speech flush). Real behavior can split/merge utterances.
- Roles inferred from transcript: lines 1,3,5,7,9 = interviewer; lines 2,4,6,8,10 = interviewee.
- "Triggered" below means the agent's `process()` is invoked.

## Agent wiring (from code)
- `QuestionAgent`: runs on interviewer utterances (`processInterviewerSpeech`).
- `NextQuestionAgent`: runs on interviewee utterances at next-question stage (`generateSuggestions`, short grace). It does **not** run for interviewer utterances.
- `EvaluationAgent`: runs on interviewee utterances at eval stage (`evaluateIntervieweeAnswer`) only when an active **evaluable** question exists.
- `FeedbackAgent`: runs only when report API `GET /api/interview/feedback/:roomName` is called (not during live turns).
- `PerformanceAnalysisAgent`: present in codebase but not wired into runtime flow (0 triggers).

## Turn-by-turn dry run

| # | Speaker | Dialogue (summary) | QuestionAgent | NextQuestionAgent | EvaluationAgent | Notes |
|---|---|---|---:|---:|---:|---|
| 1 | Interviewer | "hello arin." | 1 | 0 | 0 | Classified as smalltalk/non-evaluable; no active question set. |
| 2 | Interviewee | "hello sir good morning." | 0 | 1 | 0 | NextQ runs on interviewee utterance; eval skipped (no active evaluable question). |
| 3 | Interviewer | "how are you" | 1 | 0 | 0 | Smalltalk/non-evaluable question-like greeting; no active question set. |
| 4 | Interviewee | "i am fine sir..." | 0 | 1 | 0 | NextQ runs; eval skipped (no active evaluable question). |
| 5 | Interviewer | "so lets start. can you please introduce yourself" | 1 | 0 | 0 | Likely classified as evaluable (behavioral/intro) question; becomes active question. |
| 6 | Interviewee | self-introduction answer | 0 | 1 | 1 | NextQ uses current question+answer context; Eval grades answer against active question. |
| 7 | Interviewer | "ok arin please describe your experience in cybersec" | 1 | 0 | 0 | Evaluable technical/experience question; replaces active question. |
| 8 | Interviewee | internship/vulnerabilities answer | 0 | 1 | 1 | NextQ runs; Eval grades against cybersec-experience question. |
| 9 | Interviewer | "great arin we will connect with you soon..." | 1 | 0 | 0 | Closing/smalltalk-logistics, non-evaluable; active question is NOT cleared by design. |
| 10 | Interviewee | "sure sir I am looking forward..." | 0 | 1 | 1 | NextQ runs. **Eval also triggers** because turn-7 question is still active; this closing remark is likely graded as a follow-up/answer (false-positive evaluation). |

## Totals (for these 10 dialogues)

- `QuestionAgent`: **5 triggers** (turns 1,3,5,7,9)
- `NextQuestionAgent`: **5 triggers** (turns 2,4,6,8,10)
- `EvaluationAgent`: **3 triggers** (turns 6,8,10)
- `FeedbackAgent`: **0 triggers** during interview (1 trigger only if report endpoint is requested)
- `PerformanceAnalysisAgent`: **0 triggers** (not wired)

**Total live agent invocations:** **13** (5 + 5 + 3).

## Technical instabilities / risks observed in this dry run
1. **False evaluation on closing chatter (turn 10):** non-evaluable interviewer interjection (turn 9) does not clear the active question, so the candidate's closing reply is evaluated against the previous question.
2. **Unnecessary NextQuestionAgent calls on non-answer turns (2,4,10):** NextQ runs for every interviewee utterance, even when no evaluable question/meaningful answer context exists.
3. **Small-talk interviewer turns still invoke LLM classification (1,3,9):** `QuestionAgent` calls Gemini for every interviewer utterance (heuristic only on LLM failure), adding latency/cost.
4. **Question-category ambiguity:** "introduce yourself" may be classified behavioral/evaluable (expected) but depends on model output; fallback heuristic would treat it as a question and default to `technical`.
5. **Utterance segmentation dependency:** real STT chunking/silence detection can split one logical answer into multiple flushed utterances, causing extra NextQ/Eval invocations and fragmented/re-graded answers.
6. **Feedback/Performance mismatch:** `FeedbackAgent` is report-time only; `PerformanceAnalysisAgent` is unused dead path (potential confusion/maintenance drift).

# DFD1 — Interview Audio-to-Feedback Data Flow

```mermaid
flowchart LR
    U[Interviewer / Interviewee] -->|speaks| IR["frontend/src/pages/InterviewRoom.tsx<br/>gets microphone MediaStreamTrack"]

    subgraph FE[Frontend]
        IR -->|MediaStream| AC["frontend/src/audio/AudioCapture.ts<br/>AudioWorklet captures float PCM"]
        AC -->|float PCM| PU["frontend/src/audio/pcmUtils.ts<br/>floatTo16BitPCM"]
        PU -->|Int16Array PCM| SOCK["frontend/src/socket.ts<br/>socket.emit('pcm-data')"]
        SOCK -->|"socket.io pcm-data {roomName, role, pcm}"| SERVER
        FB["frontend/src/pages/Feedback.tsx"] -->|"GET /interview/feedback/:roomName"| API
    end

    subgraph BE[Backend]
        SERVER["backend/server.js<br/>io.on('connection')<br/>verifyToken on handshake<br/>socket.on('joinMeeting')<br/>socket.on('pcm-data')"]
        SERVER -->|"Buffer.from(Int16Array)"| DG["backend/src/services/deepgramService.js<br/>Deepgram live transcription"]
        DG -->|"{roomName, role, transcript, speechFinal / isUtteranceEnd}"| TS["backend/src/services/transcriptService.js<br/>buffer + grace timers"]
        TS -->|"final transcript"| IC["backend/src/controller/InterviewController.js<br/>in-memory sessions Map<br/>question / answers / evaluations"]
        IC -->|interviewer transcript| QA["backend/src/agents/QuestionAgent.js<br/>classifies question + category"]
        QA -->|"question, category, isEvaluable"| IC
        IC -->|interviewee question + answers| EA["backend/src/agents/EvaluationAgent.js<br/>scores question group"]
        EA -->|evaluation JSON| IC
        IC -->|evaluations| NA["backend/src/agents/NextQuestionAgent.js<br/>suggested follow-up questions"]
        NA -->|suggestions| TS
        API["backend/src/routes/interviewRoutes.js<br/>GET /feedback/:roomName"] -->|getInterviewData| IC
        API -->|"liveEvaluations"| FA["backend/src/agents/FeedbackAgent.js<br/>overall report"]
        FA -->|"overallScore, verdict, metrics, summary"| API
        SERVER -->|"io.to(roomName).emit(...)"| FE
    end

    API -->|JSON report| FB
    FB -->|render report| U

    SERVER -.->|"socket.on('joinMeeting') primeApiKey"| GKS["backend/src/services/geminiKeyService.js<br/>per-user Gemini key cache"]
    QA -.->|model| GEM["backend/src/config/gemini.js<br/>Gemini model"]
    EA -.->|model| GEM
    NA -.->|model| GEM
    GKS -.-> GEM
    API -.->|auth middleware| AUTH["backend/src/middleware/auth.js<br/>verify JWT"]
```

## File-to-file flow summary

1. `frontend/src/pages/InterviewRoom.tsx` captures the microphone track and starts `AudioCapture`.
2. `frontend/src/audio/AudioCapture.ts` converts worklet float samples using `frontend/src/audio/pcmUtils.ts`, then the room emits `pcm-data` through `frontend/src/socket.ts`.
3. `backend/server.js` authenticates the socket, pins `roomName`/`role`, initializes the interview session, and forwards PCM bytes to `backend/src/services/deepgramService.js`.
4. `backend/src/services/deepgramService.js` streams audio to Deepgram and sends transcript events into `backend/src/services/transcriptService.js`.
5. `backend/src/services/transcriptService.js` buffers speech, waits for silence/grace timers, then routes final transcripts into `backend/src/controller/InterviewController.js`.
6. `InterviewController.js` stores questions, answers, and evaluations in memory; interviewer speech goes to `backend/src/agents/QuestionAgent.js`, while interviewee answers go to `backend/src/agents/EvaluationAgent.js`; follow-up suggestions come from `backend/src/agents/NextQuestionAgent.js`.
7. `frontend/src/pages/Feedback.tsx` requests `GET /interview/feedback/:roomName`; `backend/src/routes/interviewRoutes.js` reads the live evaluations from `InterviewController.js`, builds the report with `backend/src/agents/FeedbackAgent.js`, and returns JSON for display.

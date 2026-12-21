import questionAgent from "../agents/QuestionAgent.js";
import nextQuestionAgent from "../agents/NextQuestionAgent.js";
import { agentLog } from "../utils/agentLogger.js";

const PRIMARY_QUESTIONS = {
  general: [
    "Can you introduce yourself and your technical background?",
    "Describe a challenging technical problem you solved recently.",
    "How do you debug an issue when you do not know the root cause?",
    "Explain a project you built and your specific contribution.",
    "How do you ensure code quality before shipping?",
    "Tell me about a time you learned a new technology quickly.",
    "How do you handle disagreements in a team?",
    "What would you improve in one of your past projects?",
  ],
  frontend: [
    "Can you introduce yourself and your frontend experience?",
    "Explain how React state and props flow in an application.",
    "How would you optimize a slow React page?",
    "Describe how you handle forms and validation.",
    "How do you ensure accessibility in UI development?",
    "Explain a challenging UI bug you fixed.",
  ],
  backend: [
    "Can you introduce yourself and your backend experience?",
    "Explain how you would design a REST API for a new resource.",
    "How do you handle authentication and authorization?",
    "Describe how you debug a production performance issue.",
    "How do you design database schema for scalability?",
    "What steps do you take to secure an API?",
  ],
};

const makeId = (prefix = "id") => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

class InterviewController {
  constructor() {
    this.sessions = new Map();
  }

  getSession(roomName) {
    if (!this.sessions.has(roomName)) {
      this.sessions.set(roomName, this._newSession(roomName));
    }
    return this.sessions.get(roomName);
  }

  _newSession(roomName) {
    return {
      roomName,
      ownerUserId: null,
      status: "active",
      roleProfile: "general",
      createdAt: new Date().toISOString(),
      endedAt: null,
      activeQuestion: null,
      questions: [],
      orphanUtterances: [],
      warnings: [],
      locks: { question: false, followup: false },
      lastInterviewerFinalAt: 0,
      pendingQuestionCandidates: [],
      primaryQueue: [],
      followupQueue: [],
      primaryIndex: 0,
    };
  }

  initSession(roomName, userId = null, roleProfile = "general") {
    const session = this.getSession(roomName);
    if (userId) session.ownerUserId = String(userId);
    if (roleProfile && session.questions.length === 0 && !session.activeQuestion) {
      session.roleProfile = roleProfile;
    }
    if (!session.primaryQueue.length) {
      const bank = PRIMARY_QUESTIONS[session.roleProfile] || PRIMARY_QUESTIONS.general;
      session.primaryQueue = bank.map((q, i) => ({ id: makeId("pq"), text: q, order: i, used: false }));
    }
    return session;
  }

  setRoleProfile(roomName, roleProfile) {
    const session = this.getSession(roomName);
    const next = PRIMARY_QUESTIONS[roleProfile] ? roleProfile : "general";
    // Only set before interview content starts.
    if (session.questions.length === 0 && !session.activeQuestion) {
      session.roleProfile = next;
      const bank = PRIMARY_QUESTIONS[next] || PRIMARY_QUESTIONS.general;
      session.primaryQueue = bank.map((q, i) => ({ id: makeId("pq"), text: q, order: i, used: false }));
    }
    return session.roleProfile;
  }

  getInterviewOwner(roomName) {
    return this.sessions.get(roomName)?.ownerUserId || null;
  }

  getCurrentQuestion(roomName) {
    return this.getSession(roomName).activeQuestion;
  }

  getInterviewData(roomName) {
    return this.getSession(roomName).questions;
  }

  questionKey(question) {
    return String(question || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\b(so|okay|ok|now|and|alright|right|well|um|uh|great|good|please|can you)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  _markPrimaryUsed(session, questionText) {
    const key = this.questionKey(questionText);
    const match = session.primaryQueue.find((q) => !q.used && this.questionKey(q.text) === key);
    if (match) match.used = true;
    // Also advance pointer past used items.
    while (session.primaryQueue[session.primaryIndex]?.used) session.primaryIndex += 1;
  }

  getPrimaryQuestion(roomName) {
    const session = this.getSession(roomName);
    while (session.primaryQueue[session.primaryIndex]?.used) session.primaryIndex += 1;
    return session.primaryQueue[session.primaryIndex] || null;
  }

  buildSuggestions(roomName) {
    const session = this.getSession(roomName);
    const primary = this.getPrimaryQuestion(roomName);
    const followups = (session.followupQueue || []).filter((q) => q && q.question).slice(0, 2);
    const questions = [];
    if (primary) questions.push({ type: "PRIMARY", source: "predefined", question: primary.text, questionId: primary.id });
    for (const fq of followups) {
      if (questions.length >= 3) break;
      questions.push({ type: "FOLLOW_UP", source: "ai", question: fq.question });
    }
    // fill remaining followup slots with next unused primary items (no LLM)
    let i = session.primaryIndex + (primary ? 1 : 0);
    while (questions.length < 3 && i < session.primaryQueue.length) {
      const q = session.primaryQueue[i++];
      if (!q.used) questions.push({ type: "PRIMARY", source: "predefined", question: q.text, questionId: q.id });
    }
    return { questions: questions.slice(0, 3), meta: { primaryQueueRemaining: session.primaryQueue.filter(q=>!q.used).length, followupCount: followups.length } };
  }

  async processInterviewerSpeech(roomName, transcript, meta = {}) {
    const session = this.getSession(roomName);
    const now = Date.now();
    const utterance = {
      id: makeId("utt"),
      questionId: null,
      role: "interviewer",
      speakerId: meta.speakerId || null,
      participantId: meta.participantId || null,
      userId: meta.userId || null,
      rawText: String(transcript || "").trim(),
      startedAt: meta.startedAt || null,
      endedAt: meta.endedAt || new Date().toISOString(),
      receivedAt: meta.receivedAt || new Date().toISOString(),
      source: meta.source || "deepgram",
      status: "captured",
    };

    // Room lock for question classification (concurrent interviewers / overlapping finals).
    if (session.locks.question) {
      session.pendingQuestionCandidates.push(utterance);
      agentLog("PIPELINE", roomName, `question lock busy · queued interviewer utterance`);
      return { type: "QUEUED" };
    }
    session.locks.question = true;
    try {
      return await this._classifyAndApplyInterviewerUtterance(session, utterance);
    } finally {
      session.locks.question = false;
      // Process only the latest queued candidate (latest wins) to avoid stale flips.
      const queued = session.pendingQuestionCandidates.pop();
      session.pendingQuestionCandidates = [];
      if (queued) {
        await this.processInterviewerSpeech(roomName, queued.rawText, { ...queued, source: queued.source });
      }
    }
  }

  async _classifyAndApplyInterviewerUtterance(session, utterance) {
    const roomName = session.roomName;
    const recentWindowMs = 1500;
    const overlap = session.lastInterviewerFinalAt && (Date.now() - session.lastInterviewerFinalAt) < recentWindowMs;
    session.lastInterviewerFinalAt = Date.now();

    const result = await questionAgent.process(roomName, utterance.rawText, utterance.userId);
    if (result.partial) {
      session.warnings.push(result.warning || "Question classification failed.");
      return { type: "PARTIAL", warning: result.warning };
    }

    if (result.success && result.isQuestion && result.isEvaluable) {
      // Close previous active question on next evaluable question boundary.
      if (session.activeQuestion) {
        this._closeActiveQuestion(session, "next_evaluable_question");
      }
      const question = {
        id: makeId("q"),
        key: this.questionKey(result.question),
        text: result.question,
        category: result.category || "technical",
        ambiguous: Boolean(overlap),
        candidates: overlap ? [{ text: utterance.rawText, speakerId: utterance.speakerId, endedAt: utterance.endedAt }] : [],
        askedBy: { speakerId: utterance.speakerId, participantId: utterance.participantId, userId: utterance.userId },
        status: "active",
        openedAt: utterance.endedAt || new Date().toISOString(),
        closedAt: null,
        closeReason: null,
        answers: [],
        evaluation: null,
        followUpCount: 0,
      };
      session.activeQuestion = question;
      session.questions.push(question);
      session.followupQueue = []; // reset follow-ups for new question
      this._markPrimaryUsed(session, question.text);

      // attach any orphan answers that arrived after last close? no: they remain orphan by design (decision #3)

      agentLog("PIPELINE", roomName, `active question set${question.ambiguous ? " (ambiguous overlap)" : ""} · ${JSON.stringify(question.text)}`);
      return {
        type: "QUESTION",
        roomName,
        questionId: question.id,
        question: question.text,
        category: question.category,
        isEvaluable: true,
        ambiguous: question.ambiguous,
      };
    }

    // Non-evaluable interviewer speech: do not clear active question.
    if (overlap && session.activeQuestion) {
      session.activeQuestion.ambiguous = true;
      session.activeQuestion.candidates.push({ text: utterance.rawText, speakerId: utterance.speakerId, endedAt: utterance.endedAt });
    }
    return { type: "IGNORE", reason: result.reason || "Non-evaluable interviewer speech" };
  }

  _closeActiveQuestion(session, reason) {
    if (!session.activeQuestion) return null;
    session.activeQuestion.status = "closed";
    session.activeQuestion.closedAt = new Date().toISOString();
    session.activeQuestion.closeReason = reason;
    const closed = session.activeQuestion;
    session.activeQuestion = null;
    return closed;
  }

  captureIntervieweeUtterance(roomName, transcript, meta = {}) {
    const session = this.getSession(roomName);
    const utterance = {
      id: makeId("utt"),
      questionId: session.activeQuestion?.id || null,
      role: "interviewee",
      speakerId: meta.speakerId || null,
      participantId: meta.participantId || null,
      userId: meta.userId || null,
      rawText: String(transcript || "").trim(),
      startedAt: meta.startedAt || null,
      endedAt: meta.endedAt || new Date().toISOString(),
      receivedAt: meta.receivedAt || new Date().toISOString(),
      source: meta.source || "deepgram",
      status: session.activeQuestion ? "captured" : "orphan",
    };
    if (!utterance.rawText) return { stored: false, reason: "empty" };

    if (session.activeQuestion) {
      session.activeQuestion.answers.push(utterance);
      return { stored: true, orphan: false, questionId: session.activeQuestion.id, utterance };
    }

    session.orphanUtterances.push(utterance);
    agentLog("PIPELINE", roomName, `orphan interviewee utterance stored · ${utterance.rawText.length} chars`);
    return { stored: true, orphan: true, utterance };
  }

  async generateFollowups(roomName, userId) {
    const session = this.getSession(roomName);
    const active = session.activeQuestion;
    if (!active) {
      // no active question: keep primary only
      session.followupQueue = [];
      return this.buildSuggestions(roomName);
    }
    const latestAnswer = active.answers.length ? active.answers[active.answers.length - 1].rawText : null;
    if (!latestAnswer) {
      session.followupQueue = [];
      return this.buildSuggestions(roomName);
    }
    if (session.locks.followup) {
      return this.buildSuggestions(roomName);
    }
    session.locks.followup = true;
    try {
      const result = await nextQuestionAgent.process(active.text, latestAnswer, active.followUpCount || 0, userId, roomName);
      if (result.partial) {
        session.warnings.push(result.warning || "Follow-up generation failed.");
        // keep previous followups if any
      } else {
        const qs = Array.isArray(result.questions) ? result.questions : [];
        session.followupQueue = qs
          .map((q) => ({ question: q.question || q.text || "", type: "FOLLOW_UP" }))
          .filter((q) => q.question.trim());
        active.followUpCount = (active.followUpCount || 0) + 1;
      }
      return this.buildSuggestions(roomName);
    } finally {
      session.locks.followup = false;
    }
  }

  async refreshSuggestions(roomName, userId) {
    const session = this.getSession(roomName);
    const active = session.activeQuestion;
    if (!active) {
      // opening: primary only, no LLM followups
      session.followupQueue = [];
      return this.buildSuggestions(roomName);
    }
    return this.generateFollowups(roomName, userId);
  }

  buildTranscriptDocument(roomName) {
    const session = this.getSession(roomName);
    // close active question at report/finalization boundary without losing it
    const questions = session.questions.map((q) => ({
      id: q.id,
      key: q.key,
      question: q.text,
      category: q.category,
      ambiguous: Boolean(q.ambiguous),
      askedBy: q.askedBy || null,
      status: q.status === "active" ? "closed" : q.status,
      openedAt: q.openedAt,
      closedAt: q.closedAt || new Date().toISOString(),
      closeReason: q.closedAt ? q.closeReason : "session_end",
      answers: (q.answers || []).map((a) => ({ ...a })),
      answerCount: (q.answers || []).length,
      evaluation: q.evaluation || null,
    }));
    return {
      roomName,
      ownerUserId: session.ownerUserId,
      roleProfile: session.roleProfile,
      status: session.status,
      createdAt: session.createdAt,
      endedAt: session.endedAt || new Date().toISOString(),
      questions,
      orphanUtterances: (session.orphanUtterances || []).map((u) => ({ ...u })),
      warnings: [...(session.warnings || [])],
      counts: {
        questions: questions.length,
        answeredQuestions: questions.filter((q) => q.answers.length > 0).length,
        orphanUtterances: (session.orphanUtterances || []).length,
      },
    };
  }

  finalizeSession(roomName) {
    const session = this.getSession(roomName);
    if (session.activeQuestion) this._closeActiveQuestion(session, "session_end");
    session.status = "ended";
    session.endedAt = new Date().toISOString();
    return this.buildTranscriptDocument(roomName);
  }

  clearInterview(roomName) {
    this.sessions.delete(roomName);
  }
}

export default new InterviewController();

import mongoose from "mongoose";
import defaultQuestionAgent from "../agents/QuestionAgent.js";
import defaultFollowupAgent from "../agents/NextQuestionAgent.js";
import InterviewSession from "../models/InterviewSession.js";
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

const VALID_QUESTION_STATUSES = new Set(["suggested", "active", "completed", "dismissed"]);

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export class InterviewController {
  constructor({
    questionAgent = defaultQuestionAgent,
    followupAgent = defaultFollowupAgent,
    concurrentWindowMs = 2500,
  } = {}) {
    this.sessions = new Map();
    this.questionAgent = questionAgent;
    this.followupAgent = followupAgent;
    this.concurrentWindowMs = concurrentWindowMs;
    this._persistTimers = new Map();
    this._clearedRooms = new Map(); // roomName -> clearedAtMs (prevents post-clear zombie sessions)
  }

  _isRecentlyCleared(roomName, ttlMs = 60_000) {
    const clearedAt = this._clearedRooms.get(roomName);
    if (!clearedAt) return false;
    if (Date.now() - clearedAt > ttlMs) {
      this._clearedRooms.delete(roomName);
      return false;
    }
    return true;
  }

  getSession(roomName) {
    if (!this.sessions.has(roomName)) {
      this.sessions.set(roomName, this._newSession(roomName));
    }
    return this.sessions.get(roomName);
  }

  _newSession(roomName) {
    const now = new Date().toISOString();
    return {
      roomName,
      ownerUserId: null,
      status: "active", // active | completed
      roleProfile: "general",
      createdAt: now,
      startedAt: now,
      endedAt: null,
      completedAt: null,
      seq: 0,
      seenUtteranceIds: new Set(),
      participants: new Map(), // key -> participant record
      interviewer_transcript: [],
      interviewee_transcript: [],
      palette: [], // all question items: ai_initial, interviewer, ai_followup
      activeQuestionId: null,
      pendingAmbiguity: null, // { createdAt, candidates: [...] }
      orphanUtterances: [],
      warnings: [],
      locks: { question: false, followup: false },
      lastQuestionIdentifiedAt: 0,
      lastQuestionSpeakerId: null,
      pendingQuestionQueue: [], // FIFO queue; never drops concurrent interviewer speech
      followupKeysSent: new Set(), // dedupe follow-up generation by questionId:answerSignature
    };
  }

  _ensurePrimaryPalette(session) {
    const hasPrimary = session.palette.some((q) => q.origin === "ai_initial");
    if (hasPrimary) return;
    const bank = PRIMARY_QUESTIONS[session.roleProfile] || PRIMARY_QUESTIONS.general;
    const now = new Date().toISOString();
    for (const text of bank) {
      session.palette.push({
        id: makeId("pq"),
        key: this.questionKey(text),
        text,
        origin: "ai_initial",
        type: "PRIMARY",
        source: "predefined",
        status: "suggested",
        category: "technical",
        ambiguous: false,
        candidates: [],
        askedBy: null,
        utteranceId: null,
        parentQuestionId: null,
        followUpIds: [],
        followUpCount: 0,
        lastFollowupAnswerId: null,
        answers: [],
        answerCount: 0,
        openedAt: null,
        closedAt: null,
        completedAt: null,
        dismissedAt: null,
        closeReason: null,
        createdAt: now,
      });
    }
  }

  initSession(roomName, userId = null, roleProfile = "general") {
    this._clearedRooms.delete(roomName);
    const session = this.getSession(roomName);
    if (userId) session.ownerUserId = String(userId);
    const hasAskedQuestions = session.palette.some((q) => q.origin === "interviewer" || q.status === "active" || q.status === "completed");
    if (roleProfile && !hasAskedQuestions && PRIMARY_QUESTIONS[roleProfile]) {
      session.roleProfile = roleProfile;
    }
    this._ensurePrimaryPalette(session);
    return session;
  }

  setRoleProfile(roomName, roleProfile) {
    const session = this.getSession(roomName);
    const next = PRIMARY_QUESTIONS[roleProfile] ? roleProfile : "general";
    const hasAskedQuestions = session.palette.some((q) => q.origin === "interviewer" || q.status === "active" || q.status === "completed");
    if (!hasAskedQuestions) {
      session.roleProfile = next;
      session.palette = session.palette.filter((q) => q.origin !== "ai_initial");
      this._ensurePrimaryPalette(session);
    }
    return session.roleProfile;
  }

  registerParticipant(roomName, participant = {}) {
    const session = this.getSession(roomName);
    const role = String(participant.role || "").toLowerCase() === "interviewer" ? "interviewer" : "interviewee";
    const participantId = participant.participantId || participant.socketId || participant.userId || makeId("p");
    const key = participant.userId && role === "interviewer"
      ? `${role}:${participant.userId}:${participantId}`
      : `${role}:${participant.userId || participantId}`;

    const existing = session.participants.get(key);
    const record = {
      participantId,
      userId: participant.userId ? String(participant.userId) : null,
      socketId: participant.socketId || existing?.socketId || null,
      name: participant.userName || participant.name || existing?.name || "",
      email: participant.email || existing?.email || "",
      role,
      joinedAt: existing?.joinedAt || new Date().toISOString(),
      leftAt: null,
    };
    session.participants.set(key, record);
    this.schedulePersist(roomName);
    return record;
  }

  markParticipantLeft(roomName, socketId) {
    const session = this.sessions.get(roomName);
    if (!session) return null;
    for (const record of session.participants.values()) {
      if (record.socketId === socketId) {
        record.leftAt = new Date().toISOString();
        this.schedulePersist(roomName);
        return record;
      }
    }
    return null;
  }

  getInterviewOwner(roomName) {
    return this.sessions.get(roomName)?.ownerUserId || null;
  }

  getActiveQuestion(roomName) {
    const session = this.getSession(roomName);
    if (!session.activeQuestionId) return null;
    return session.palette.find((q) => q.id === session.activeQuestionId) || null;
  }

  getCurrentQuestion(roomName) {
    return this.getActiveQuestion(roomName);
  }

  getInterviewData(roomName) {
    return this.getSession(roomName).palette.filter(
      (q) => q.origin === "interviewer" || q.status === "active" || q.status === "completed" || q.answers.length > 0
    );
  }

  getTranscripts(roomName) {
    const session = this.getSession(roomName);
    return {
      interviewer_transcript: [...session.interviewer_transcript].sort((a, b) => a.seq - b.seq),
      interviewee_transcript: [...session.interviewee_transcript].sort((a, b) => a.seq - b.seq),
    };
  }

  questionKey(question) {
    return String(question || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\b(so|okay|ok|now|and|alright|right|well|um|uh|great|good|please|can you|could you|tell me)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  _buildUtterance(session, role, text, meta = {}) {
    const nowIso = new Date().toISOString();
    const utteranceId = String(meta.utterance_id || meta.utteranceId || makeId("utt"));
    if (session.seenUtteranceIds.has(utteranceId)) {
      return { duplicate: true, utterance_id: utteranceId };
    }
    session.seenUtteranceIds.add(utteranceId);
    session.seq += 1;

    const speakerId = String(meta.speaker_id || meta.speakerId || meta.participantId || meta.userId || "unknown");
    const cleanText = String(text || "").trim();
    const timestamp = meta.timestamp || meta.endedAt || meta.receivedAt || nowIso;

    return {
      duplicate: false,
      utterance: {
        utterance_id: utteranceId,
        seq: session.seq,
        speaker_id: speakerId,
        speakerId,
        participantId: meta.participantId || null,
        userId: meta.userId ? String(meta.userId) : null,
        speakerName: meta.speakerName || null,
        role,
        timestamp,
        text: cleanText,
        rawText: cleanText,
        questionId: null,
        startedAt: meta.startedAt || null,
        endedAt: meta.endedAt || timestamp,
        receivedAt: meta.receivedAt || nowIso,
        source: meta.source || "deepgram",
        status: "captured",
        classification: null,
      },
    };
  }

  _serializeQuestion(q) {
    if (!q) return null;
    return {
      id: q.id,
      questionId: q.id,
      key: q.key,
      text: q.text,
      question: q.text,
      origin: q.origin,
      type: q.type,
      source: q.source,
      status: q.status,
      category: q.category,
      ambiguous: Boolean(q.ambiguous),
      candidates: Array.isArray(q.candidates) ? q.candidates : [],
      askedBy: q.askedBy || null,
      utteranceId: q.utteranceId || null,
      parentQuestionId: q.parentQuestionId || null,
      followUpIds: Array.isArray(q.followUpIds) ? q.followUpIds : [],
      followUpCount: q.followUpCount || 0,
      answerCount: Array.isArray(q.answers) ? q.answers.length : 0,
      openedAt: q.openedAt || null,
      closedAt: q.closedAt || null,
      completedAt: q.completedAt || null,
      dismissedAt: q.dismissedAt || null,
      closeReason: q.closeReason || null,
      createdAt: q.createdAt || null,
    };
  }

  getPaletteState(roomName) {
    const session = this.getSession(roomName);
    this._ensurePrimaryPalette(session);
    const active = this.getActiveQuestion(session.roomName);
    return {
      roomName,
      status: session.status,
      activeQuestionId: active ? active.id : null,
      activeQuestion: active ? this._serializeQuestion(active) : null,
      ambiguity: session.pendingAmbiguity ? { ...session.pendingAmbiguity } : null,
      palette: session.palette.map((q) => this._serializeQuestion(q)),
      counts: {
        total: session.palette.length,
        suggested: session.palette.filter((q) => q.status === "suggested").length,
        active: session.palette.filter((q) => q.status === "active").length,
        completed: session.palette.filter((q) => q.status === "completed").length,
        dismissed: session.palette.filter((q) => q.status === "dismissed").length,
        interviewerUtterances: session.interviewer_transcript.length,
        intervieweeUtterances: session.interviewee_transcript.length,
      },
    };
  }

  buildSuggestions(roomName) {
    const session = this.getSession(roomName);
    this._ensurePrimaryPalette(session);
    const suggested = session.palette.filter((q) => q.status === "suggested");
    const primaries = suggested.filter((q) => q.origin === "ai_initial");
    const followups = suggested.filter((q) => q.origin === "ai_followup").slice(-4);
    const questions = [];
    if (primaries[0]) {
      questions.push(this._serializeQuestion(primaries[0]));
    }
    for (const fq of followups) {
      questions.push(this._serializeQuestion(fq));
    }
    for (const pq of primaries.slice(1, 3)) {
      if (questions.length >= 5) break;
      questions.push(this._serializeQuestion(pq));
    }
    return {
      questions,
      palette: this.getPaletteState(roomName),
      meta: {
        primaryQueueRemaining: primaries.length,
        followupCount: followups.length,
      },
    };
  }

  _closeActiveQuestion(session, reason = "next_evaluable_question") {
    if (!session.activeQuestionId) return null;
    const active = session.palette.find((q) => q.id === session.activeQuestionId);
    if (!active) {
      session.activeQuestionId = null;
      return null;
    }
    const nowIso = new Date().toISOString();
    active.status = "completed";
    active.closedAt = nowIso;
    active.completedAt = nowIso;
    active.closeReason = reason;
    session.activeQuestionId = null;
    return active;
  }

  _markMatchingPrimaryCompleted(session, questionText) {
    const key = this.questionKey(questionText);
    if (!key) return;
    const match = session.palette.find(
      (q) => q.origin === "ai_initial" && q.status === "suggested" && q.key === key
    );
    if (match) {
      match.status = "completed";
      match.completedAt = new Date().toISOString();
      match.closeReason = "asked_by_interviewer";
    }
  }

  /**
   * Stage 2 & Stage 3:
   * - Always stores finalized interviewer utterance in `interviewer_transcript` immediately.
   * - Serializes QuestionAgent calls via a FIFO queue (never drops concurrent utterances).
   * - Detects concurrent interviewer ambiguity instead of blindly overwriting activeQuestion.
   */
  async processInterviewerSpeech(roomName, transcript, meta = {}) {
    const session = this.getSession(roomName);
    const cleanText = String(transcript || "").trim();
    if (!cleanText) return { type: "EMPTY" };

    const built = this._buildUtterance(session, "interviewer", cleanText, meta);
    if (built.duplicate) {
      return { type: "DUPLICATE", utterance_id: built.utterance_id };
    }
    const utterance = built.utterance;
    // Always preserve raw finalized interviewer utterance BEFORE classification.
    session.interviewer_transcript.push(utterance);
    this.schedulePersist(roomName);

    // Serialize classification through FIFO queue without losing any utterances.
    if (session.locks.question) {
      return new Promise((resolve) => {
        session.pendingQuestionQueue.push({ utterance, resolve });
        agentLog("PIPELINE", roomName, `question lock busy · queued interviewer utterance (${utterance.utterance_id})`);
      });
    }

    session.locks.question = true;
    try {
      const result = await this._classifyAndApplyInterviewerUtterance(session, utterance);
      const additionalEvents = [];

      // Drain all queued concurrent utterances in chronological order.
      while (session.pendingQuestionQueue.length > 0) {
        const nextItem = session.pendingQuestionQueue.shift();
        const nextRes = await this._classifyAndApplyInterviewerUtterance(session, nextItem.utterance, {
          wasQueued: true,
        });
        nextItem.resolve(nextRes);
        additionalEvents.push(nextRes);
      }

      if (additionalEvents.length > 0) {
        return { ...result, queuedResults: additionalEvents };
      }
      return result;
    } finally {
      session.locks.question = false;
      this.schedulePersist(roomName);
    }
  }

  async _classifyAndApplyInterviewerUtterance(session, utterance, { wasQueued = false } = {}) {
    const roomName = session.roomName;
    const currentActive = session.activeQuestionId
      ? session.palette.find((q) => q.id === session.activeQuestionId) || null
      : null;

    const result = await this.questionAgent.process(
      roomName,
      utterance.text,
      utterance.userId,
      currentActive?.text || null
    );

    utterance.classification = {
      isQuestion: Boolean(result.isQuestion),
      isEvaluable: Boolean(result.isEvaluable),
      replacesActive: Boolean(result.replacesActive),
      category: result.category || "unknown",
      source: result.source || "unknown",
      partial: Boolean(result.partial),
    };

    if (result.partial) {
      utterance.status = "classification_failed";
      session.warnings.push(result.warning || "Question classification failed; original transcript preserved.");
      return {
        type: "PARTIAL",
        roomName,
        utterance: { ...utterance },
        warning: result.warning,
        palette: this.getPaletteState(roomName),
      };
    }

    if (!result.success || !result.isQuestion || !result.isEvaluable) {
      return {
        type: "IGNORE",
        roomName,
        utterance: { ...utterance },
        reason: result.reason || "Non-evaluable interviewer speech",
      };
    }

    const questionText = String(result.question || utterance.text).trim();
    const key = this.questionKey(questionText);
    const nowMs = Date.now();
    const withinConcurrentWindow =
      session.lastQuestionIdentifiedAt > 0 &&
      nowMs - session.lastQuestionIdentifiedAt <= this.concurrentWindowMs;
    const differentSpeaker =
      Boolean(session.lastQuestionSpeakerId) &&
      session.lastQuestionSpeakerId !== utterance.speaker_id;

    // Case 1: Same question / rephrase of the currently active question.
    if (currentActive && (currentActive.key === key || result.replacesActive === false)) {
      utterance.questionId = currentActive.id;
      session.lastQuestionIdentifiedAt = nowMs;
      session.lastQuestionSpeakerId = utterance.speaker_id;
      return {
        type: "SAME_QUESTION",
        roomName,
        utterance: { ...utterance },
        activeQuestion: this._serializeQuestion(currentActive),
        palette: this.getPaletteState(roomName),
      };
    }

    // Case 2: Concurrent distinct interviewer question -> detect ambiguity rather than blindly replacing active question.
    const activeHasNoAnswers = currentActive && (!currentActive.answers || currentActive.answers.length === 0);
    const isConcurrentCollision = Boolean(
      currentActive &&
      (activeHasNoAnswers || wasQueued) &&
      (withinConcurrentWindow || wasQueued) &&
      (differentSpeaker || wasQueued)
    );

    if (isConcurrentCollision) {
      const candidateItem = {
        id: makeId("q"),
        key,
        text: questionText,
        origin: "interviewer",
        type: "INTERVIEWER",
        source: "interviewer",
        status: "suggested",
        category: result.category || "technical",
        ambiguous: true,
        candidates: [],
        askedBy: {
          speakerId: utterance.speaker_id,
          speaker_id: utterance.speaker_id,
          speakerName: utterance.speakerName || null,
          participantId: utterance.participantId || null,
          userId: utterance.userId || null,
        },
        utteranceId: utterance.utterance_id,
        parentQuestionId: null,
        followUpIds: [],
        followUpCount: 0,
        lastFollowupAnswerId: null,
        answers: [],
        answerCount: 0,
        openedAt: null,
        closedAt: null,
        completedAt: null,
        dismissedAt: null,
        closeReason: null,
        createdAt: utterance.timestamp,
      };
      utterance.questionId = candidateItem.id;
      session.palette.push(candidateItem);

      // Mark ambiguity on active question + session ambiguity banner.
      currentActive.ambiguous = true;
      const existingCandidates = session.pendingAmbiguity?.candidates || [
        {
          questionId: currentActive.id,
          utterance_id: currentActive.utteranceId,
          speaker_id: currentActive.askedBy?.speaker_id || currentActive.askedBy?.speakerId || null,
          speakerName: currentActive.askedBy?.speakerName || null,
          timestamp: currentActive.openedAt || currentActive.createdAt,
          text: currentActive.text,
          category: currentActive.category,
        },
      ];
      const newCandidate = {
        questionId: candidateItem.id,
        utterance_id: utterance.utterance_id,
        speaker_id: utterance.speaker_id,
        speakerName: utterance.speakerName || null,
        timestamp: utterance.timestamp,
        text: candidateItem.text,
        category: candidateItem.category,
      };
      const candidates = [...existingCandidates, newCandidate];
      currentActive.candidates = candidates;
      candidateItem.candidates = candidates;
      session.pendingAmbiguity = {
        createdAt: new Date().toISOString(),
        reason: differentSpeaker ? "concurrent_interviewers" : "rapid_concurrent_questions",
        candidates,
      };

      session.lastQuestionIdentifiedAt = nowMs;
      session.lastQuestionSpeakerId = utterance.speaker_id;

      agentLog("PIPELINE", roomName, `AMBIGUOUS concurrent question detected · preserving active=${currentActive.id}`);
      return {
        type: "AMBIGUOUS",
        roomName,
        utterance: { ...utterance },
        identified: this._serializeQuestion(candidateItem),
        activeQuestion: this._serializeQuestion(currentActive),
        ambiguity: { ...session.pendingAmbiguity },
        palette: this.getPaletteState(roomName),
      };
    }

    // Case 3: Clear new evaluable question -> complete previous active question and activate new one.
    const completedQuestion = this._closeActiveQuestion(session, "next_evaluable_question");
    session.pendingAmbiguity = null;

    const question = {
      id: makeId("q"),
      key,
      text: questionText,
      origin: "interviewer",
      type: "INTERVIEWER",
      source: "interviewer",
      status: "active",
      category: result.category || "technical",
      ambiguous: false,
      candidates: [],
      askedBy: {
        speakerId: utterance.speaker_id,
        speaker_id: utterance.speaker_id,
        speakerName: utterance.speakerName || null,
        participantId: utterance.participantId || null,
        userId: utterance.userId || null,
      },
      utteranceId: utterance.utterance_id,
      parentQuestionId: null,
      followUpIds: [],
      followUpCount: 0,
      lastFollowupAnswerId: null,
      answers: [],
      answerCount: 0,
      openedAt: utterance.timestamp || new Date().toISOString(),
      closedAt: null,
      completedAt: null,
      dismissedAt: null,
      closeReason: null,
      createdAt: utterance.timestamp || new Date().toISOString(),
    };
    utterance.questionId = question.id;
    session.palette.push(question);
    session.activeQuestionId = question.id;
    session.lastQuestionIdentifiedAt = nowMs;
    session.lastQuestionSpeakerId = utterance.speaker_id;
    this._markMatchingPrimaryCompleted(session, question.text);

    agentLog("PIPELINE", roomName, `active question set (${utterance.speaker_id}) · ${JSON.stringify(question.text)}`);
    return {
      type: "QUESTION",
      roomName,
      utterance: { ...utterance },
      questionId: question.id,
      question: question.text,
      category: question.category,
      isEvaluable: true,
      ambiguous: false,
      identified: this._serializeQuestion(question),
      activeQuestion: this._serializeQuestion(question),
      completedQuestion: completedQuestion ? this._serializeQuestion(completedQuestion) : null,
      palette: this.getPaletteState(roomName),
    };
  }

  /**
   * Stage 2:
   * - Preserves raw, unfiltered interviewee speech in `interviewee_transcript`.
   * - Associates answer with the authoritative active question (or orphanUtterances if none active).
   */
  captureIntervieweeUtterance(roomName, transcript, meta = {}) {
    const session = this.getSession(roomName);
    const cleanText = String(transcript || "").trim();
    if (!cleanText) return { stored: false, reason: "empty" };

    const built = this._buildUtterance(session, "interviewee", cleanText, meta);
    if (built.duplicate) {
      return { stored: false, duplicate: true, utterance_id: built.utterance_id };
    }
    const utterance = built.utterance;
    const active = this.getActiveQuestion(roomName);

    if (active) {
      utterance.questionId = active.id;
      utterance.status = "captured";
      active.answers.push({ ...utterance });
      active.answerCount = active.answers.length;
      session.interviewee_transcript.push(utterance);
      this.schedulePersist(roomName);
      return {
        stored: true,
        orphan: false,
        questionId: active.id,
        utterance: { ...utterance },
      };
    }

    utterance.status = "orphan";
    session.interviewee_transcript.push(utterance);
    session.orphanUtterances.push({ ...utterance });
    this.schedulePersist(roomName);
    agentLog("PIPELINE", roomName, `orphan interviewee utterance stored · ${utterance.text.length} chars`);
    return {
      stored: true,
      orphan: true,
      utterance: { ...utterance },
    };
  }

  /**
   * Stage 4: FollowupAgent
   * - Appends generated follow-ups to the palette WITHOUT replacing the active question.
   * - Prevents duplicate follow-ups for the same answer or duplicate text.
   */
  async generateFollowups(roomName, userId, triggerAnswer = null) {
    const session = this.getSession(roomName);
    const active = this.getActiveQuestion(roomName);
    if (!active) {
      return {
        addedFollowups: [],
        skipped: true,
        reason: "no_active_question",
        ...this.buildSuggestions(roomName),
      };
    }

    const answerObj = triggerAnswer || (active.answers.length ? active.answers[active.answers.length - 1] : null);
    if (!answerObj || !String(answerObj.text || answerObj.rawText || "").trim()) {
      return {
        addedFollowups: [],
        skipped: true,
        reason: "no_answer",
        ...this.buildSuggestions(roomName),
      };
    }

    const answerText = String(answerObj.text || answerObj.rawText || "").trim();
    const answerSig = answerObj.utterance_id
      ? `${active.id}:${answerObj.utterance_id}`
      : `${active.id}:${normalizeText(answerText)}`;

    if (session.followupKeysSent.has(answerSig) || (answerObj.utterance_id && active.lastFollowupAnswerId === answerObj.utterance_id)) {
      return {
        addedFollowups: [],
        skipped: true,
        reason: "duplicate_answer",
        ...this.buildSuggestions(roomName),
      };
    }

    if (session.locks.followup) {
      return {
        addedFollowups: [],
        skipped: true,
        reason: "followup_lock_busy",
        ...this.buildSuggestions(roomName),
      };
    }

    session.locks.followup = true;
    session.followupKeysSent.add(answerSig);
    try {
      const existingFollowupTexts = session.palette
        .filter((q) => q.parentQuestionId === active.id || q.origin === "ai_followup")
        .map((q) => q.text);

      // Provide combined recent answer context (raw unfiltered utterances linked to active question).
      const combinedContext = active.answers.length > 1
        ? active.answers.slice(-3).map((a) => a.text || a.rawText).filter(Boolean).join("\n")
        : answerText;

      const result = await this.followupAgent.process(
        active.text,
        combinedContext,
        active.followUpCount || 0,
        userId,
        roomName,
        existingFollowupTexts
      );

      if (result.partial) {
        session.warnings.push(result.warning || "Follow-up generation failed.");
        return {
          addedFollowups: [],
          warning: result.warning,
          ...this.buildSuggestions(roomName),
        };
      }

      if (result.skipped) {
        return {
          addedFollowups: [],
          skipped: true,
          reason: result.reason || "non_substantive_answer",
          ...this.buildSuggestions(roomName),
        };
      }

      const existingKeys = new Set(session.palette.map((q) => q.key || this.questionKey(q.text)));
      const nowIso = new Date().toISOString();
      const addedFollowups = [];

      for (const fq of Array.isArray(result.questions) ? result.questions : []) {
        const text = String(fq.question || fq.text || "").trim();
        const key = this.questionKey(text);
        if (!text || !key || existingKeys.has(key)) continue;
        existingKeys.add(key);

        const item = {
          id: makeId("fq"),
          key,
          text,
          origin: "ai_followup",
          type: "FOLLOW_UP",
          source: "ai",
          status: "suggested", // appended without replacing active question
          category: active.category || "technical",
          ambiguous: false,
          candidates: [],
          askedBy: null,
          utteranceId: null,
          parentQuestionId: active.id,
          followUpIds: [],
          followUpCount: 0,
          lastFollowupAnswerId: null,
          answers: [],
          answerCount: 0,
          openedAt: null,
          closedAt: null,
          completedAt: null,
          dismissedAt: null,
          closeReason: null,
          createdAt: nowIso,
        };
        session.palette.push(item);
        active.followUpIds.push(item.id);
        addedFollowups.push(this._serializeQuestion(item));
      }

      active.lastFollowupAnswerId = answerObj.utterance_id || null;
      if (addedFollowups.length > 0) {
        active.followUpCount = (active.followUpCount || 0) + 1;
        this.schedulePersist(roomName);
      }

      return {
        addedFollowups,
        parentQuestionId: active.id,
        ...this.buildSuggestions(roomName),
      };
    } finally {
      session.locks.followup = false;
    }
  }

  async refreshSuggestions(roomName, userId) {
    const active = this.getActiveQuestion(roomName);
    if (!active) {
      return { addedFollowups: [], ...this.buildSuggestions(roomName) };
    }
    return this.generateFollowups(roomName, userId);
  }

  /**
   * Stage 5: Question Palette manual controls (human interviewer retains control).
   */
  selectQuestion(roomName, questionIdOrPayload, actor = {}) {
    const session = this.getSession(roomName);
    this._ensurePrimaryPalette(session);

    let target = null;
    const targetId = typeof questionIdOrPayload === "string"
      ? questionIdOrPayload
      : questionIdOrPayload?.questionId || questionIdOrPayload?.id;

    if (targetId) {
      target = session.palette.find((q) => q.id === targetId) || null;
    }

    const customText = typeof questionIdOrPayload === "object"
      ? String(questionIdOrPayload?.text || questionIdOrPayload?.question || "").trim()
      : "";

    if (!target && customText) {
      const nowIso = new Date().toISOString();
      target = {
        id: makeId("q"),
        key: this.questionKey(customText),
        text: customText,
        origin: "interviewer",
        type: "INTERVIEWER",
        source: "interviewer",
        status: "suggested",
        category: questionIdOrPayload?.category || "technical",
        ambiguous: false,
        candidates: [],
        askedBy: {
          speakerId: actor.speaker_id || actor.speakerId || actor.participantId || actor.userId || null,
          speaker_id: actor.speaker_id || actor.speakerId || actor.participantId || actor.userId || null,
          speakerName: actor.speakerName || actor.userName || null,
          participantId: actor.participantId || null,
          userId: actor.userId || null,
        },
        utteranceId: null,
        parentQuestionId: null,
        followUpIds: [],
        followUpCount: 0,
        lastFollowupAnswerId: null,
        answers: [],
        answerCount: 0,
        openedAt: null,
        closedAt: null,
        completedAt: null,
        dismissedAt: null,
        closeReason: null,
        createdAt: nowIso,
      };
      session.palette.push(target);
    }

    if (!target) {
      return { ok: false, reason: "question_not_found", palette: this.getPaletteState(roomName) };
    }

    if (target.id === session.activeQuestionId) {
      session.pendingAmbiguity = null;
      return {
        ok: true,
        alreadyActive: true,
        completedQuestion: null,
        activeQuestion: this._serializeQuestion(target),
        palette: this.getPaletteState(roomName),
      };
    }

    const completedQuestion = this._closeActiveQuestion(session, "manual_select");
    session.pendingAmbiguity = null;

    target.status = "active";
    target.ambiguous = false;
    target.openedAt = new Date().toISOString();
    target.closedAt = null;
    target.completedAt = null;
    target.dismissedAt = null;
    target.closeReason = null;
    if (!target.askedBy && (actor.speakerId || actor.userId || actor.participantId)) {
      target.askedBy = {
        speakerId: actor.speaker_id || actor.speakerId || actor.participantId || actor.userId || null,
        speaker_id: actor.speaker_id || actor.speakerId || actor.participantId || actor.userId || null,
        speakerName: actor.speakerName || actor.userName || null,
        participantId: actor.participantId || null,
        userId: actor.userId || null,
      };
    }

    session.activeQuestionId = target.id;
    session.lastQuestionIdentifiedAt = Date.now();
    session.lastQuestionSpeakerId = target.askedBy?.speaker_id || null;
    this.schedulePersist(roomName);

    return {
      ok: true,
      completedQuestion: completedQuestion ? this._serializeQuestion(completedQuestion) : null,
      activeQuestion: this._serializeQuestion(target),
      palette: this.getPaletteState(roomName),
    };
  }

  completeQuestion(roomName, questionId = null) {
    const session = this.getSession(roomName);
    const id = questionId || session.activeQuestionId;
    if (!id) return { ok: false, reason: "no_active_question", palette: this.getPaletteState(roomName) };

    const target = session.palette.find((q) => q.id === id);
    if (!target) return { ok: false, reason: "question_not_found", palette: this.getPaletteState(roomName) };

    const nowIso = new Date().toISOString();
    target.status = "completed";
    target.closedAt = target.closedAt || nowIso;
    target.completedAt = nowIso;
    target.closeReason = target.closeReason || "manual_complete";
    if (session.activeQuestionId === target.id) {
      session.activeQuestionId = null;
      session.pendingAmbiguity = null;
    }
    this.schedulePersist(roomName);

    return {
      ok: true,
      completedQuestion: this._serializeQuestion(target),
      activeQuestion: this.getActiveQuestion(roomName) ? this._serializeQuestion(this.getActiveQuestion(roomName)) : null,
      palette: this.getPaletteState(roomName),
    };
  }

  dismissQuestion(roomName, questionId) {
    const session = this.getSession(roomName);
    const target = session.palette.find((q) => q.id === questionId);
    if (!target) return { ok: false, reason: "question_not_found", palette: this.getPaletteState(roomName) };

    target.status = "dismissed";
    target.dismissedAt = new Date().toISOString();
    if (session.activeQuestionId === target.id) {
      session.activeQuestionId = null;
      session.pendingAmbiguity = null;
    }
    this.schedulePersist(roomName);

    return {
      ok: true,
      dismissedQuestion: this._serializeQuestion(target),
      activeQuestion: this.getActiveQuestion(roomName) ? this._serializeQuestion(this.getActiveQuestion(roomName)) : null,
      palette: this.getPaletteState(roomName),
    };
  }

  updateQuestionStatus(roomName, questionId, status, actor = {}) {
    if (!VALID_QUESTION_STATUSES.has(status)) {
      return { ok: false, reason: "invalid_status" };
    }
    if (status === "active") return this.selectQuestion(roomName, questionId, actor);
    if (status === "completed") return this.completeQuestion(roomName, questionId);
    if (status === "dismissed") return this.dismissQuestion(roomName, questionId);
    return { ok: false, reason: "unsupported_transition" };
  }

  buildTranscriptDocument(roomName) {
    const session = this.getSession(roomName);
    const interviewerTranscript = [...session.interviewer_transcript].sort((a, b) => a.seq - b.seq);
    const intervieweeTranscript = [...session.interviewee_transcript].sort((a, b) => a.seq - b.seq);
    const timeline = [...interviewerTranscript, ...intervieweeTranscript].sort((a, b) => a.seq - b.seq);

    const byId = new Map(session.palette.map((q) => [q.id, q]));

    // Include only actually asked/active/completed/answered questions for evaluation.
    const askedQuestions = session.palette
      .filter(
        (q) =>
          q.origin === "interviewer" ||
          q.status === "active" ||
          q.status === "completed" ||
          (q.answers && q.answers.length > 0)
      )
      .filter((q) => !(q.origin === "ai_initial" && q.closeReason === "asked_by_interviewer"))
      .map((q) => ({
        id: q.id,
        key: q.key,
        question: q.text,
        origin: q.origin,
        type: q.type,
        source: q.source,
        category: q.category,
        ambiguous: Boolean(q.ambiguous),
        candidates: Array.isArray(q.candidates) ? q.candidates : [],
        askedBy: q.askedBy || null,
        utteranceId: q.utteranceId || null,
        parentQuestionId: q.parentQuestionId || null,
        followUpIds: Array.isArray(q.followUpIds) ? q.followUpIds : [],
        followUps: (q.followUpIds || [])
          .map((fid) => byId.get(fid))
          .filter(Boolean)
          .map((fq) => ({
            id: fq.id,
            text: fq.text,
            status: fq.status,
            origin: fq.origin,
          })),
        status: q.status === "active" ? "completed" : q.status,
        openedAt: q.openedAt,
        closedAt: q.closedAt || new Date().toISOString(),
        completedAt: q.completedAt || q.closedAt || new Date().toISOString(),
        closeReason: q.closeReason || (q.closedAt ? q.closeReason : "session_end"),
        answers: (q.answers || []).map((a) => ({ ...a })),
        answerCount: (q.answers || []).length,
      }));

    return {
      roomName,
      ownerUserId: session.ownerUserId,
      roleProfile: session.roleProfile,
      status: session.status,
      createdAt: session.createdAt,
      startedAt: session.startedAt,
      endedAt: session.endedAt || new Date().toISOString(),
      completedAt: session.completedAt || session.endedAt || new Date().toISOString(),
      participants: Array.from(session.participants.values()).map((p) => ({ ...p })),
      interviewer_transcript: interviewerTranscript.map((u) => ({ ...u })),
      interviewee_transcript: intervieweeTranscript.map((u) => ({ ...u })),
      timeline: timeline.map((u) => ({ ...u })),
      questions: askedQuestions,
      palette: session.palette.map((q) => ({ ...this._serializeQuestion(q), answers: (q.answers || []).map((a) => ({ ...a })) })),
      orphanUtterances: (session.orphanUtterances || []).map((u) => ({ ...u })),
      warnings: Array.from(new Set(session.warnings || [])),
      counts: {
        interviewerUtterances: interviewerTranscript.length,
        intervieweeUtterances: intervieweeTranscript.length,
        questions: askedQuestions.length,
        answeredQuestions: askedQuestions.filter((q) => q.answers.length > 0).length,
        orphanUtterances: (session.orphanUtterances || []).length,
        followUpsGenerated: session.palette.filter((q) => q.origin === "ai_followup").length,
      },
    };
  }

  finalizeSession(roomName) {
    const session = this.getSession(roomName);
    const closedActive = this._closeActiveQuestion(session, "session_end");
    const nowIso = new Date().toISOString();
    session.status = "completed";
    session.endedAt = session.endedAt || nowIso;
    session.completedAt = session.completedAt || nowIso;
    session.pendingAmbiguity = null;
    const doc = this.buildTranscriptDocument(roomName);
    return {
      doc,
      closedActive: closedActive ? this._serializeQuestion(closedActive) : null,
      // Maintain convenience for existing callers checking doc.questions directly:
      ...doc,
    };
  }

  schedulePersist(roomName, delayMs = 800) {
    if (mongoose.connection?.readyState !== 1) return;
    if (!this.sessions.has(roomName) || this._isRecentlyCleared(roomName)) return;
    if (this._persistTimers.has(roomName)) return;
    const timer = setTimeout(() => {
      this._persistTimers.delete(roomName);
      void this.persistSession(roomName);
    }, delayMs);
    this._persistTimers.set(roomName, timer);
  }

  async persistSession(roomName) {
    if (mongoose.connection?.readyState !== 1) return null;
    if (this._isRecentlyCleared(roomName)) return null;
    const session = this.sessions.get(roomName);
    if (!session) return null;
    const pendingTimer = this._persistTimers.get(roomName);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this._persistTimers.delete(roomName);
    }
    try {
      const doc = this.buildTranscriptDocument(roomName);
      return await InterviewSession.findOneAndUpdate(
        { roomName },
        {
          $set: {
            ownerUserId: session.ownerUserId,
            status: session.status,
            roleProfile: session.roleProfile,
            participants: doc.participants,
            interviewer_transcript: doc.interviewer_transcript,
            interviewee_transcript: doc.interviewee_transcript,
            activeQuestionId: session.activeQuestionId,
            questions: doc.palette,
            orphanUtterances: doc.orphanUtterances,
            warnings: doc.warnings,
            transcript: doc,
            startedAt: session.startedAt ? new Date(session.startedAt) : new Date(),
            endedAt: session.endedAt ? new Date(session.endedAt) : null,
            completedAt: session.completedAt ? new Date(session.completedAt) : null,
            updatedAt: new Date(),
          },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean();
    } catch (error) {
      console.error(`Failed to persist interview session (${roomName}):`, error.message);
      return null;
    }
  }

  async loadTranscriptDocumentFromDb(roomName) {
    if (mongoose.connection?.readyState !== 1) return null;
    try {
      const saved = await InterviewSession.findOne({ roomName }).lean();
      if (!saved) return null;
      if (saved.transcript && Array.isArray(saved.transcript.questions)) {
        return saved.transcript;
      }
      return {
        roomName: saved.roomName,
        ownerUserId: saved.ownerUserId || null,
        roleProfile: saved.roleProfile || "general",
        status: saved.status || "completed",
        createdAt: saved.createdAt,
        startedAt: saved.startedAt,
        endedAt: saved.endedAt || new Date().toISOString(),
        completedAt: saved.completedAt || saved.endedAt || new Date().toISOString(),
        participants: saved.participants || [],
        interviewer_transcript: saved.interviewer_transcript || [],
        interviewee_transcript: saved.interviewee_transcript || [],
        questions: (saved.questions || []).filter(
          (q) => q.origin === "interviewer" || q.status === "completed" || q.status === "active" || (q.answers || []).length > 0
        ),
        orphanUtterances: saved.orphanUtterances || [],
        warnings: saved.warnings || [],
      };
    } catch (error) {
      console.error(`Failed to load persisted interview session (${roomName}):`, error.message);
      return null;
    }
  }

  hasSession(roomName) {
    return this.sessions.has(roomName);
  }

  clearInterview(roomName) {
    const timer = this._persistTimers.get(roomName);
    if (timer) {
      clearTimeout(timer);
      this._persistTimers.delete(roomName);
    }
    this.sessions.delete(roomName);
    this._clearedRooms.set(roomName, Date.now());
  }
}

export default new InterviewController();

import express from "express";
import InterviewQuestion from "../models/InterviewQuestion.js";
import InterviewSession from "../models/InterviewSession.js";
import Room from "../models/Room.js";
import Report from "../models/Report.js";
import { auth } from "../middleware/auth.js";
import interviewController from "../controller/InterviewController.js";
import feedbackAgent from "../agents/FeedbackAgent.js";

const router = express.Router();

// Prevent duplicate concurrent FeedbackAgent executions for the same room.
const feedbackInFlight = new Map();

async function resolveReportOwner(roomName) {
  const sessionUserId = interviewController.getInterviewOwner(roomName);
  if (sessionUserId) return sessionUserId;
  const persistedSession = await InterviewSession.findOne({ roomName }).select("ownerUserId").lean();
  if (persistedSession?.ownerUserId) return String(persistedSession.ownerUserId);
  const room = await Room.findOne({ name: roomName }).select("creator").lean();
  return room?.creator ? String(room.creator) : null;
}

export async function generateAndPersistFeedbackReport(roomName, ownerId, userIdForKey = ownerId) {
  if (feedbackInFlight.has(roomName)) {
    return feedbackInFlight.get(roomName);
  }

  const job = (async () => {
    // 1. Prefer live/finalized in-memory session; fall back to persisted InterviewSession (survives restarts).
    let transcriptDoc = null;
    if (interviewController.hasSession(roomName)) {
      const finalized = interviewController.finalizeSession(roomName);
      transcriptDoc = finalized.doc || finalized;
      await interviewController.persistSession(roomName);
    } else {
      transcriptDoc = await interviewController.loadTranscriptDocumentFromDb(roomName);
    }

    if (!transcriptDoc) {
      return null;
    }

    const effectiveOwner = ownerId || transcriptDoc.ownerUserId || null;

    // 2. Pass structured dual-transcript document to FeedbackAgent (post-interview only).
    const feedback = await feedbackAgent.process(transcriptDoc, userIdForKey || effectiveOwner, roomName);

    const questions = (feedback.questions || []).map((q, idx) => ({
      id: idx + 1,
      questionId: q.questionId,
      question: q.question || `Question ${idx + 1}`,
      category: q.category || "technical",
      origin: q.origin || "interviewer",
      type: q.type || "INTERVIEWER",
      source: q.source || "interviewer",
      utteranceId: q.utteranceId || null,
      parentQuestionId: q.parentQuestionId || null,
      followUpIds: Array.isArray(q.followUpIds) ? q.followUpIds : [],
      followUps: Array.isArray(q.followUps) ? q.followUps : [],
      ambiguous: Boolean(q.ambiguous),
      askedBy: q.askedBy || null,
      openedAt: q.openedAt || null,
      closedAt: q.closedAt || null,
      completedAt: q.completedAt || q.closedAt || null,
      closeReason: q.closeReason || null,
      answer: (q.answers || []).map((a) => a.text || a.rawText).filter(Boolean).join("\n\n"),
      answers: (q.answers || []).map((a) => a.text || a.rawText).filter(Boolean),
      answerUtterances: q.answers || [],
      answerCount: q.answerCount ?? (q.answers || []).length,
      status: q.status || "skipped",
      score: q.score ?? null,
      technicalAccuracy: q.technicalAccuracy ?? null,
      depthOfUnderstanding: q.depthOfUnderstanding ?? null,
      problemSolving: q.problemSolving ?? null,
      completeness: q.completeness ?? null,
      communicationClarity: q.communicationClarity ?? null,
      confidence: q.confidence ?? null,
      strengths: Array.isArray(q.strengths) ? q.strengths : [],
      weaknesses: Array.isArray(q.weaknesses) ? q.weaknesses : [],
      missingConcepts: Array.isArray(q.missingConcepts) ? q.missingConcepts : [],
      recommendations: Array.isArray(q.recommendations) ? q.recommendations : [],
      feedback: q.feedback || "",
    }));

    const hasLiveData =
      questions.length > 0 ||
      (transcriptDoc.orphanUtterances || []).length > 0 ||
      (transcriptDoc.interviewer_transcript || []).length > 0 ||
      (transcriptDoc.interviewee_transcript || []).length > 0;

    const startMs = transcriptDoc.startedAt ? new Date(transcriptDoc.startedAt).getTime() : NaN;
    const endMs = transcriptDoc.endedAt ? new Date(transcriptDoc.endedAt).getTime() : NaN;
    const computedDuration = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.max(1, Math.round((endMs - startMs) / 60000))
      : Math.max(1, questions.length * 5);

    const reportPayload = {
      roomName,
      ownerUserId: effectiveOwner,
      status: feedback.status || "partial",
      interviewDate: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
      durationMinutes: computedDuration,
      overallScore: feedback.overallScore ?? null,
      verdict: feedback.verdict || "Not Available",
      metrics: feedback.metrics || {
        technicalAccuracy: null,
        depthOfUnderstanding: null,
        problemSolving: null,
        communicationClarity: null,
        completeness: null,
        confidence: null,
      },
      summary: feedback.summary || "",
      strengths: Array.isArray(feedback.strengths) ? feedback.strengths : [],
      weaknesses: Array.isArray(feedback.weaknesses) ? feedback.weaknesses : [],
      recommendations: Array.isArray(feedback.recommendations) ? feedback.recommendations : [],
      participants: transcriptDoc.participants || [],
      interviewer_transcript: transcriptDoc.interviewer_transcript || [],
      interviewee_transcript: transcriptDoc.interviewee_transcript || [],
      questions,
      orphanUtterances: transcriptDoc.orphanUtterances || [],
      warnings: Array.from(new Set([...(transcriptDoc.warnings || []), ...(feedback.warnings || [])])),
      transcript: transcriptDoc,
      hasLiveData,
    };

    const saved = await Report.findOneAndUpdate(
      { roomName, ownerUserId: effectiveOwner },
      { $set: { ...reportPayload, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    // Link report back to persisted InterviewSession for full relational traceability.
    if (saved?._id) {
      await InterviewSession.updateOne(
        { roomName },
        { $set: { reportId: saved._id, status: "completed", updatedAt: new Date() } }
      ).catch(() => {});
    }

    // Keep memory clean after persisting final report.
    interviewController.clearInterview(roomName);

    return { ...saved, hasLiveData };
  })().finally(() => {
    feedbackInFlight.delete(roomName);
  });

  feedbackInFlight.set(roomName, job);
  return job;
}

router.get("/feedback/:roomName", auth, async (req, res) => {
  try {
    const { roomName } = req.params;

    // Prefer persisted report (survives memory clear / restart).
    const existingAny = await Report.findOne({ roomName }).sort({ createdAt: -1 }).lean();
    if (existingAny) {
      if (existingAny.ownerUserId && String(req.user._id) !== String(existingAny.ownerUserId)) {
        return res.status(403).json({ success: false, message: "You are not allowed to view this interview report." });
      }
      if (existingAny.status && existingAny.status !== "failed") {
        const hasLiveData =
          (existingAny.questions || []).length > 0 ||
          (existingAny.orphanUtterances || []).length > 0 ||
          (existingAny.interviewer_transcript || []).length > 0 ||
          (existingAny.interviewee_transcript || []).length > 0;
        return res.json({ success: true, ...existingAny, hasLiveData });
      }
    }

    const ownerId = (await resolveReportOwner(roomName)) || existingAny?.ownerUserId || null;
    if (!ownerId) {
      return res.status(404).json({ success: false, message: "No interview session found for this room." });
    }
    if (String(req.user._id) !== String(ownerId)) {
      return res.status(403).json({ success: false, message: "You are not allowed to view this interview report." });
    }

    const report = await generateAndPersistFeedbackReport(roomName, ownerId, req.user._id);
    if (!report) {
      return res.status(404).json({ success: false, message: "No interview session found for this room." });
    }

    return res.json({ success: true, ...report });
  } catch (error) {
    console.error("Error generating interview feedback:", error);
    return res.status(500).json({ success: false, message: "Failed to generate interview feedback report" });
  }
});

// Legacy/manual endpoints (kept)
router.post("/question/room", async (req, res) => {
  try {
    const io = req.app.get("io");
    const { roomName } = req.body;
    const ai = new (await import("@google/genai")).GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: `Generate exactly 3 interview questions for a java developer. Return ONLY JSON {"questions":["q1","q2","q3"]}`,
    });
    const rawText = response.candidates[0].content.parts[0].text;
    const cleaned = rawText.replace(/```json\n?|\n?```/g, "").trim();
    const data = JSON.parse(cleaned);
    const questions = data.questions || [];
    io.to(roomName).emit("ai-suggested-questions", { questions: questions.map((q) => ({ type: "PRIMARY", question: q, source: "manual" })) });
    res.json({ success: true, questions });
  } catch (error) {
    console.error("Room Question Error:", error);
    res.status(500).json({ error: "Failed to generate question" });
  }
});

router.post("/question/save", async (req, res) => {
  try {
    const { roomName, question } = req.body;
    if (!roomName || !question) return res.status(400).json({ success: false, message: "roomName and question are required" });
    const savedQuestion = await InterviewQuestion.create({ roomName, question, answer: "" });
    res.status(201).json({ success: true, questionId: savedQuestion._id });
  } catch (error) {
    console.error("Error saving question:", error);
    res.status(500).json({ success: false, message: "Failed to save question" });
  }
});

router.post("/answer", async (req, res) => {
  try {
    const { questionId, answer } = req.body;
    if (!questionId || !answer) return res.status(400).json({ success: false, message: "questionId and answer required" });
    await InterviewQuestion.findByIdAndUpdate(questionId, { answer });
    res.json({ success: true, message: "Answer saved successfully" });
  } catch (error) {
    console.error("Error saving answer:", error);
    res.status(500).json({ success: false, message: "Failed to save answer" });
  }
});

export default router;

import { feedbackPrompt } from "./prompts/feedback.prompt.js";
import { getGeminiModelForUser } from "../config/gemini.js";
import { agentLog, agentError, elapsedMs } from "../utils/agentLogger.js";

const VALID_Q_STATUS = new Set(["evaluated", "partial", "skipped"]);

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 10 ? v : null;
}

class FeedbackAgent {
  _nullMetrics() {
    return {
      technicalAccuracy: null,
      depthOfUnderstanding: null,
      problemSolving: null,
      communicationClarity: null,
      completeness: null,
      confidence: null,
    };
  }

  _emptyReport(reason = "No interview data available.", warnings = []) {
    return {
      status: "no_data",
      overallScore: null,
      verdict: "No Data Available",
      metrics: this._nullMetrics(),
      summary: reason,
      strengths: [],
      weaknesses: [],
      recommendations: [],
      warnings: Array.from(new Set([reason, ...warnings].filter(Boolean))),
      questions: [],
    };
  }

  _buildQuestionSkeleton(q, hasAnswers, feedbackText) {
    return {
      questionId: q.id,
      question: q.question || q.text || "",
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
      completedAt: q.completedAt || null,
      closeReason: q.closeReason || null,
      answers: Array.isArray(q.answers) ? q.answers : [],
      answerCount: Array.isArray(q.answers) ? q.answers.length : 0,
      status: hasAnswers ? "partial" : "skipped",
      score: null,
      technicalAccuracy: null,
      depthOfUnderstanding: null,
      problemSolving: null,
      completeness: null,
      communicationClarity: null,
      confidence: null,
      strengths: [],
      weaknesses: [],
      missingConcepts: [],
      recommendations: [],
      feedback: feedbackText,
    };
  }

  async process(transcriptDoc, userId, roomName) {
    const questions = Array.isArray(transcriptDoc?.questions) ? transcriptDoc.questions : [];
    const orphans = Array.isArray(transcriptDoc?.orphanUtterances) ? transcriptDoc.orphanUtterances : [];
    const interviewerTranscript = Array.isArray(transcriptDoc?.interviewer_transcript)
      ? transcriptDoc.interviewer_transcript
      : [];
    const intervieweeTranscript = Array.isArray(transcriptDoc?.interviewee_transcript)
      ? transcriptDoc.interviewee_transcript
      : [];

    const hasAnyAnswer = questions.some((q) => (q.answers || []).length > 0);
    const hasAnyTranscript = interviewerTranscript.length > 0 || intervieweeTranscript.length > 0;

    if (!questions.length && !orphans.length && !hasAnyTranscript) {
      agentLog("FEEDBACK", roomName, "no transcript data · no report generated");
      return this._emptyReport("No interview transcript data was captured for this session.");
    }

    if (!questions.length && (orphans.length || intervieweeTranscript.length)) {
      return {
        status: "partial",
        overallScore: null,
        verdict: "Partial Evaluation",
        metrics: this._nullMetrics(),
        summary: "Interviewee speech was captured, but no active interview question was identified, so answers could not be scored.",
        strengths: [],
        weaknesses: [],
        recommendations: ["Ensure interviewers ask distinct questions or activate a question from the palette during the interview."],
        warnings: ["Interviewee utterances were captured without an active question (orphan answers)."],
        questions: [],
      };
    }

    if (questions.length && !hasAnyAnswer && !orphans.length) {
      agentLog("FEEDBACK", roomName, `${questions.length} question(s) without answers · marked skipped`);
      return {
        status: "no_data",
        overallScore: null,
        verdict: "No Data Available",
        metrics: this._nullMetrics(),
        summary: "Questions were recorded, but no candidate answers were captured for evaluation.",
        strengths: [],
        weaknesses: [],
        recommendations: [],
        warnings: ["No interviewee answers were captured; all questions were marked as skipped."],
        questions: questions.map((q) => this._buildQuestionSkeleton(q, false, "No answer captured for this question.")),
      };
    }

    const startedAt = Date.now();
    try {
      const prompt = feedbackPrompt(transcriptDoc);
      const model = await getGeminiModelForUser(userId);
      const result = await model.generateContent({ model: "gemini-3.5-flash-lite", contents: prompt });
      let response = result.text || result.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
      if (response.startsWith("```json")) response = response.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
      else if (response.startsWith("```")) response = response.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(response);

      const byId = new Map(
        (Array.isArray(parsed.questions) ? parsed.questions : []).map((q) => [String(q.questionId || q.id || ""), q])
      );

      const mergedQuestions = questions.map((q) => {
        const ev = byId.get(String(q.id)) || {};
        const hasAnswers = Array.isArray(q.answers) && q.answers.length > 0;
        const rawStatus = VALID_Q_STATUS.has(ev.status) ? ev.status : (hasAnswers ? "partial" : "skipped");
        // Never allow numeric scores on skipped questions or questions without answers.
        const status = hasAnswers ? rawStatus : "skipped";
        const canScore = hasAnswers && status !== "skipped";
        return {
          ...this._buildQuestionSkeleton(
            q,
            hasAnswers,
            typeof ev.feedback === "string" && ev.feedback.trim()
              ? ev.feedback.trim()
              : (hasAnswers ? "Insufficient evidence for full evaluation." : "No answer captured for this question.")
          ),
          status,
          score: canScore ? numOrNull(ev.score) : null,
          technicalAccuracy: canScore ? numOrNull(ev.technicalAccuracy) : null,
          depthOfUnderstanding: canScore ? numOrNull(ev.depthOfUnderstanding) : null,
          problemSolving: canScore ? numOrNull(ev.problemSolving) : null,
          completeness: canScore ? numOrNull(ev.completeness) : null,
          communicationClarity: canScore ? numOrNull(ev.communicationClarity) : null,
          confidence: canScore ? numOrNull(ev.confidence) : null,
          strengths: canScore && Array.isArray(ev.strengths) ? ev.strengths.filter(Boolean).map(String) : [],
          weaknesses: canScore && Array.isArray(ev.weaknesses) ? ev.weaknesses.filter(Boolean).map(String) : [],
          missingConcepts: canScore && Array.isArray(ev.missingConcepts) ? ev.missingConcepts.filter(Boolean).map(String) : [],
          recommendations: canScore && Array.isArray(ev.recommendations) ? ev.recommendations.filter(Boolean).map(String) : [],
        };
      });

      const hasEvaluated = mergedQuestions.some((q) => q.status === "evaluated" && q.score !== null);
      const overall = {
        status: parsed.status && ["generated", "partial", "no_data"].includes(parsed.status)
          ? parsed.status
          : (hasEvaluated ? "generated" : (hasAnyAnswer ? "partial" : "no_data")),
        overallScore: hasAnyAnswer ? numOrNull(parsed.overallScore) : null,
        verdict: parsed.verdict || (hasEvaluated ? "Potential Fit" : (hasAnyAnswer ? "Partial Evaluation" : "No Data Available")),
        metrics: hasAnyAnswer
          ? {
              technicalAccuracy: numOrNull(parsed.metrics?.technicalAccuracy),
              depthOfUnderstanding: numOrNull(parsed.metrics?.depthOfUnderstanding),
              problemSolving: numOrNull(parsed.metrics?.problemSolving),
              communicationClarity: numOrNull(parsed.metrics?.communicationClarity),
              completeness: numOrNull(parsed.metrics?.completeness),
              confidence: numOrNull(parsed.metrics?.confidence),
            }
          : this._nullMetrics(),
        summary: typeof parsed.summary === "string" ? parsed.summary : "",
        strengths: Array.isArray(parsed.strengths) ? parsed.strengths.filter(Boolean).map(String) : [],
        weaknesses: Array.isArray(parsed.weaknesses) ? parsed.weaknesses.filter(Boolean).map(String) : [],
        recommendations: Array.isArray(parsed.recommendations) ? parsed.recommendations.filter(Boolean).map(String) : [],
        warnings: Array.isArray(parsed.warnings) ? parsed.warnings.filter(Boolean).map(String) : [],
        questions: mergedQuestions,
      };

      if (orphans.length && !overall.warnings.some((w) => /orphan|not linked/i.test(String(w)))) {
        overall.warnings.push(`${orphans.length} interviewee utterance(s) were not linked to an active question.`);
      }

      agentLog(
        "FEEDBACK",
        roomName,
        `${JSON.stringify(overall.verdict)} · ${questions.length} questions · ${overall.overallScore ?? "n/a"}/10 (${elapsedMs(startedAt)})`
      );
      return overall;
    } catch (error) {
      agentError("FEEDBACK", roomName, "failed (no fabricated scores):", error);
      return {
        status: "partial",
        overallScore: null,
        verdict: "Partial Evaluation",
        metrics: this._nullMetrics(),
        summary: "Transcript was captured, but AI evaluation failed. No scores were fabricated.",
        strengths: [],
        weaknesses: [],
        recommendations: [],
        warnings: ["Feedback generation failed; report is partial."].concat(
          orphans.length ? [`${orphans.length} interviewee utterance(s) were not linked to an active question.`] : []
        ),
        questions: questions.map((q) => {
          const hasAnswers = Array.isArray(q.answers) && q.answers.length > 0;
          return this._buildQuestionSkeleton(
            q,
            hasAnswers,
            hasAnswers ? "Evaluation unavailable (AI error)." : "No answer captured for this question."
          );
        }),
      };
    }
  }
}

export default new FeedbackAgent();

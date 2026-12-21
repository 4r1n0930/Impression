import { feedbackPrompt } from "./prompts/feedback.prompt.js";
import { getGeminiModelForUser } from "../config/gemini.js";
import { agentLog, agentError, elapsedMs } from "../utils/agentLogger.js";

class FeedbackAgent {
  _nullMetrics() {
    return { technicalAccuracy: null, completeness: null, communicationClarity: null, confidence: null };
  }

  _emptyReport(reason = "No interview data available.") {
    return {
      status: "no_data",
      overallScore: null,
      verdict: "No Data Available",
      metrics: this._nullMetrics(),
      summary: reason,
      warnings: [reason],
      questions: [],
    };
  }

  async process(transcriptDoc, userId, roomName) {
    const questions = transcriptDoc?.questions || [];
    const orphans = transcriptDoc?.orphanUtterances || [];
    const hasAnyAnswer = questions.some((q) => (q.answers || []).length > 0) || orphans.length > 0;
    if (!questions.length && !orphans.length) {
      agentLog("FEEDBACK", roomName, "no transcript data · no report generated");
      return this._emptyReport("No interview transcript data was captured for this session.");
    }
    if (!questions.length && orphans.length) {
      return {
        status: "partial",
        overallScore: null,
        verdict: "Partial Evaluation",
        metrics: this._nullMetrics(),
        summary: "Interviewee speech was captured, but no active interview question was identified, so answers could not be scored.",
        warnings: ["Interviewee utterances were captured without an active question (orphan answers)."],
        questions: [],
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

      // Normalize/defend shape; never fabricate numeric defaults.
      const byId = new Map((Array.isArray(parsed.questions) ? parsed.questions : []).map((q) => [String(q.questionId || q.id || ""), q]));
      const mergedQuestions = questions.map((q) => {
        const ev = byId.get(String(q.id)) || {};
        const hasAnswers = (q.answers || []).length > 0;
        const status = ev.status || (hasAnswers ? "partial" : "skipped");
        const numOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
        return {
          questionId: q.id,
          question: q.question,
          category: q.category || "technical",
          ambiguous: Boolean(q.ambiguous),
          askedBy: q.askedBy || null,
          openedAt: q.openedAt || null,
          closedAt: q.closedAt || null,
          answers: q.answers || [],
          answerCount: (q.answers || []).length,
          status,
          score: hasAnswers ? numOrNull(ev.score) : null,
          technicalAccuracy: hasAnswers ? numOrNull(ev.technicalAccuracy) : null,
          completeness: hasAnswers ? numOrNull(ev.completeness) : null,
          communicationClarity: hasAnswers ? numOrNull(ev.communicationClarity) : null,
          confidence: hasAnswers ? numOrNull(ev.confidence) : null,
          strengths: Array.isArray(ev.strengths) ? ev.strengths : [],
          weaknesses: Array.isArray(ev.weaknesses) ? ev.weaknesses : [],
          missingConcepts: Array.isArray(ev.missingConcepts) ? ev.missingConcepts : [],
          feedback: typeof ev.feedback === "string" ? ev.feedback : (hasAnswers ? "" : "No answer captured for this question."),
        };
      });

      const overall = {
        status: parsed.status || (hasAnyAnswer ? "generated" : "no_data"),
        overallScore: typeof parsed.overallScore === "number" ? parsed.overallScore : null,
        verdict: parsed.verdict || (hasAnyAnswer ? "Partial Evaluation" : "No Data Available"),
        metrics: {
          technicalAccuracy: typeof parsed.metrics?.technicalAccuracy === "number" ? parsed.metrics.technicalAccuracy : null,
          completeness: typeof parsed.metrics?.completeness === "number" ? parsed.metrics.completeness : null,
          communicationClarity: typeof parsed.metrics?.communicationClarity === "number" ? parsed.metrics.communicationClarity : null,
          confidence: typeof parsed.metrics?.confidence === "number" ? parsed.metrics.confidence : null,
        },
        summary: typeof parsed.summary === "string" ? parsed.summary : "",
        warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
        questions: mergedQuestions,
      };

      // Preserve orphan warnings.
      if (orphans.length && !overall.warnings.some((w) => /orphan/i.test(String(w)))) {
        overall.warnings.push(`${orphans.length} interviewee utterance(s) were not linked to an active question.`);
      }
      agentLog("FEEDBACK", roomName, `${JSON.stringify(overall.verdict)} · ${questions.length} questions · ${overall.overallScore ?? "n/a"}/10 (${elapsedMs(startedAt)})`);
      return overall;
    } catch (error) {
      agentError("FEEDBACK", roomName, "failed (no fabricated scores):", error);
      return {
        status: "partial",
        overallScore: null,
        verdict: "Partial Evaluation",
        metrics: this._nullMetrics(),
        summary: "Transcript was captured, but AI evaluation failed. No scores were fabricated.",
        warnings: ["Feedback generation failed; report is partial."].concat(orphans.length ? [`${orphans.length} interviewee utterance(s) were not linked to an active question.`] : []),
        questions: (questions || []).map((q) => ({
          questionId: q.id,
          question: q.question,
          category: q.category || "technical",
          ambiguous: Boolean(q.ambiguous),
          askedBy: q.askedBy || null,
          openedAt: q.openedAt || null,
          closedAt: q.closedAt || null,
          answers: q.answers || [],
          answerCount: (q.answers || []).length,
          status: (q.answers || []).length ? "partial" : "skipped",
          score: null, technicalAccuracy: null, completeness: null, communicationClarity: null, confidence: null,
          strengths: [], weaknesses: [], missingConcepts: [],
          feedback: (q.answers || []).length ? "Evaluation unavailable (AI error)." : "No answer captured for this question.",
        })),
      };
    }
  }
}

export default new FeedbackAgent();

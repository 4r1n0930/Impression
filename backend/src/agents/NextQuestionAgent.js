import { nextQuestionPrompt } from "./prompts/nextQuestion.prompt.js";
import { getGeminiModelForUser } from "../config/gemini.js";
import { agentLog, agentError, elapsedMs } from "../utils/agentLogger.js";

const SMALLTALK_ANSWER_PATTERN = /^(hello|hi|hey|okay|ok|yes|no|yeah|yep|nope|sure|thanks|thank you|can you hear me|am i audible|one second|hold on|let me think|give me a second|good morning|good afternoon|good evening|um+|uh+|hmm+|alright|got it|sounds good|sorry|repeat that|could you repeat|please repeat)\.?$/i;

function normalizeQuestionKey(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Reused FollowupAgent (implemented in existing NextQuestionAgent module).
 * Generates non-blocking, technically challenging follow-up suggestions from
 * the active question and substantive finalized interviewee utterances.
 */
class NextQuestionAgent {
  isAnswerSubstantive(answerContext) {
    if (typeof answerContext !== "string") return Boolean(answerContext);
    const clean = answerContext.trim().replace(/[!.,?]+$/g, "");
    if (!clean || clean.length < 20) return false;
    if (SMALLTALK_ANSWER_PATTERN.test(clean)) return false;
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length < 5) return false;
    return true;
  }

  async process(question, answerContext, followUpCount = 0, userId, roomName, existingFollowups = []) {
    if (!question || !String(question).trim()) {
      return { questions: [], source: "heuristic", partial: false, skipped: true, reason: "No active question" };
    }

    if (!this.isAnswerSubstantive(answerContext)) {
      agentLog("FOLLOWUP", roomName, `skipped · HEURISTIC (short/smalltalk answer)`);
      return {
        questions: [],
        source: "heuristic",
        partial: false,
        skipped: true,
        reason: "Answer too short, incomplete, or small talk",
      };
    }

    const startedAt = Date.now();
    try {
      const prompt = nextQuestionPrompt(question, answerContext, followUpCount, existingFollowups);
      const geminiModel = await getGeminiModelForUser(userId);
      const result = await geminiModel.generateContent({ model: "gemini-3.5-flash-lite", contents: prompt });
      let response = result.text || result.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
      if (response.startsWith("```json")) response = response.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
      else if (response.startsWith("```")) response = response.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(response);
      const rawQuestions = Array.isArray(parsed?.questions) ? parsed.questions : [];

      const seenKeys = new Set([
        normalizeQuestionKey(question),
        ...(Array.isArray(existingFollowups) ? existingFollowups.map(normalizeQuestionKey) : []),
      ]);

      const questions = [];
      for (const item of rawQuestions) {
        const qText = String(item?.question || item?.text || (typeof item === "string" ? item : "")).trim();
        const key = normalizeQuestionKey(qText);
        if (!qText || !key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        questions.push({ type: "FOLLOW_UP", origin: "ai_followup", source: "ai", question: qText });
      }

      agentLog("FOLLOWUP", roomName, `${questions.length} suggestions · round=${followUpCount + 1} (${elapsedMs(startedAt)})`, parsed);
      return { questions, source: "llm", partial: false };
    } catch (error) {
      agentError("FOLLOWUP", roomName, "follow-up generation failed (no fabricated suggestions):", error);
      return { questions: [], source: "error", partial: true, warning: "Follow-up generation failed." };
    }
  }
}

const followupAgent = new NextQuestionAgent();
export { followupAgent as FollowupAgent };
export default followupAgent;

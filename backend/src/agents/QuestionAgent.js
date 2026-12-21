import { questionIntentPrompt } from "./prompts/questionIntentPrompt.js";
import { getGeminiModelForUser } from "../config/gemini.js";
import { agentLog, agentError, elapsedMs, NON_EVALUABLE_CATEGORIES } from "../utils/agentLogger.js";

const VALID_CATEGORIES = ["technical", "behavioral", ...NON_EVALUABLE_CATEGORIES];

export function normalizeClassification(parsed) {
  const rawCategory = String(parsed?.category || "").trim().toLowerCase();
  const category = VALID_CATEGORIES.includes(rawCategory) ? rawCategory : "smalltalk";
  let isEvaluable = parsed?.isEvaluable === true;
  if (!VALID_CATEGORIES.includes(rawCategory)) {
    isEvaluable = false;
  } else if (isEvaluable && NON_EVALUABLE_CATEGORIES.includes(category)) {
    isEvaluable = false;
  }
  return { category, isEvaluable, isQuestion: parsed?.isQuestion === true };
}

class QuestionAgent {
  isQuestionHeuristic(transcript) {
    if (!transcript || typeof transcript !== "string") return false;
    const clean = transcript.trim().toLowerCase();
    if (clean.length < 10) return false;
    const fillerOnly = /^(hello|hi|hey|okay|ok|thanks|thank you|good|great|nice|yes|no|yeah|yep|nope|sure|can you hear me|testing|right|sounds good|alright|got it|please continue|go ahead|hmm|mm hmm)\.?$/i;
    if (fillerOnly.test(clean)) return false;
    const questionStarters = [
      "what", "how", "why", "can you", "could you", "tell me", "explain",
      "describe", "where", "when", "which", "is there", "are there", "do you",
      "have you", "would you", "how would", "walk me through", "give me", "define",
      "introduce", "share", "talk about", "who", "name", "list"
    ];
    const endsWithQuestion = clean.endsWith("?");
    const startsWithQuestionWord = questionStarters.some((starter) => clean.startsWith(starter));
    const hasInterviewCue = /(introduce|experience|project|yourself|strength|weakness|challenge|role|background|skill)/i.test(clean);
    return endsWithQuestion || startsWithQuestionWord || (hasInterviewCue && clean.length > 15);
  }

  isClearlyNonQuestion(transcript) {
    const clean = String(transcript || "").trim().toLowerCase();
    if (!clean) return true;
    if (clean.length < 6) return true;
    const fillerOnly = /^(hello|hi|hey|okay|ok|thanks|thank you|good|great|nice|yes|no|yeah|yep|nope|sure|can you hear me|testing|right|sounds good|alright|got it|please continue|go ahead|hmm|mm hmm|welcome|good morning|good afternoon|good evening)\.?$/i;
    return fillerOnly.test(clean);
  }

  async process(roomName, transcript, userId) {
    const trimmed = String(transcript || "").trim();
    if (!trimmed || trimmed.length < 5) {
      return { success: true, isQuestion: false, isEvaluable: false, category: "smalltalk", question: "", source: "heuristic", partial: false, reason: "Transcript too short or empty" };
    }

    // Heuristics-first: obvious smalltalk/greetings never hit LLM.
    if (this.isClearlyNonQuestion(trimmed) || !this.isQuestionHeuristic(trimmed)) {
      agentLog("QUESTION", roomName, `smalltalk · HEURISTIC · ${JSON.stringify(trimmed)}`);
      return { success: true, isQuestion: false, isEvaluable: false, category: "smalltalk", question: "", source: "heuristic", partial: false };
    }

    const startedAt = Date.now();
    try {
      const prompt = questionIntentPrompt(trimmed);
      const model = await getGeminiModelForUser(userId);
      const result = await model.generateContent({ model: "gemini-3.5-flash-lite", contents: prompt });
      let response = result.text || result.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
      if (response.startsWith("```json")) response = response.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
      else if (response.startsWith("```")) response = response.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(response);
      const normalized = normalizeClassification(parsed);
      agentLog("QUESTION", roomName, `${normalized.category} · ${normalized.isEvaluable ? "EVALUABLE" : "skipped"} · ${JSON.stringify(parsed?.question || trimmed)} (${elapsedMs(startedAt)})`, parsed);
      return { success: true, isQuestion: normalized.isQuestion || normalized.isEvaluable, isEvaluable: normalized.isEvaluable, category: normalized.category, roomName, question: parsed.question || trimmed, source: "llm", partial: false };
    } catch (error) {
      agentError("QUESTION", roomName, "classification failed (no fabricated result):", error);
      return { success: false, isQuestion: this.isQuestionHeuristic(trimmed), isEvaluable: false, category: "unknown", roomName, question: trimmed, source: "error", partial: true, warning: "Question classification failed; utterance was not marked active." };
    }
  }
}

export default new QuestionAgent();

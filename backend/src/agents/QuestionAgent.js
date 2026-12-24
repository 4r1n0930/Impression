import { questionIntentPrompt } from "./prompts/questionIntentPrompt.js";
import { getGeminiModelForUser } from "../config/gemini.js";
import { agentLog, agentError, elapsedMs, NON_EVALUABLE_CATEGORIES } from "../utils/agentLogger.js";

const VALID_CATEGORIES = ["technical", "behavioral", ...NON_EVALUABLE_CATEGORIES];

const FILLER_PATTERN = /^(hello|hi|hey|okay|ok|thanks|thank you|good|great|nice|yes|no|yeah|yep|nope|sure|can you hear me|am i audible|testing|right|sounds good|alright|got it|please continue|go ahead|hmm|mm hmm|uh huh|welcome|good morning|good afternoon|good evening|take your time|makes sense|i see|fair enough|awesome|cool|perfect|moving on|next question|one second|hold on)\.?$/i;

const QUESTION_STARTERS = [
  "what", "how", "why", "can you", "could you", "tell me", "explain",
  "describe", "where", "when", "which", "is there", "are there", "do you",
  "have you", "would you", "how would", "walk me through", "give me", "define",
  "introduce", "share", "talk about", "who", "name", "list", "compare",
  "design", "implement", "write", "debug", "suppose", "imagine", "difference between"
];

export function normalizeClassification(parsed) {
  const rawCategory = String(parsed?.category || "").trim().toLowerCase();
  const category = VALID_CATEGORIES.includes(rawCategory) ? rawCategory : "smalltalk";
  let isEvaluable = parsed?.isEvaluable === true;
  if (!VALID_CATEGORIES.includes(rawCategory)) {
    isEvaluable = false;
  } else if (isEvaluable && NON_EVALUABLE_CATEGORIES.includes(category)) {
    isEvaluable = false;
  }
  const isQuestion = parsed?.isQuestion === true;
  const replacesActive = isEvaluable ? (parsed?.replacesActive !== false) : false;
  return { category, isEvaluable, isQuestion, replacesActive };
}

class QuestionAgent {
  isQuestionHeuristic(transcript) {
    if (!transcript || typeof transcript !== "string") return false;
    const clean = transcript.trim().toLowerCase();
    if (clean.length < 10) return false;
    if (FILLER_PATTERN.test(clean)) return false;
    const endsWithQuestion = clean.endsWith("?");
    const startsWithQuestionWord = QUESTION_STARTERS.some((starter) => clean.startsWith(starter));
    const hasQuestionWordInside = /\b(what|how|why|explain|describe|walk me through|tell me about|difference between|could you|can you|would you)\b/i.test(clean);
    const hasInterviewCue = /(introduce|experience|project|yourself|strength|weakness|challenge|role|background|skill|architecture|database|complexity|scale|system|api|algorithm)/i.test(clean);
    return endsWithQuestion || startsWithQuestionWord || (hasQuestionWordInside && clean.length > 18) || (hasInterviewCue && clean.length > 18);
  }

  isClearlyNonQuestion(transcript) {
    const clean = String(transcript || "").trim().toLowerCase().replace(/[!.,?]+$/g, "");
    if (!clean) return true;
    if (clean.length < 6) return true;
    if (FILLER_PATTERN.test(clean)) return true;
    if (/^(how are you|how are you doing|how is it going|how's it going|how have you been)(\s+today|\s+doing|\s+[a-z]+)?$/i.test(clean)) return true;
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length <= 2 && !String(transcript || "").trim().endsWith("?")) return true;
    if (/^(hi|hello|hey)\s+[a-z]+\b/i.test(clean) && !/\?/.test(transcript) && words.length <= 6) return true;
    if (/^(thanks|thank you|good job|great answer|nice explanation|sounds good|okay great|got it)\b/i.test(clean) && !/\?/.test(transcript) && words.length <= 8) return true;
    return false;
  }

  async process(roomName, transcript, userId, activeQuestionText = null) {
    const trimmed = String(transcript || "").trim();
    if (!trimmed || trimmed.length < 5) {
      return {
        success: true,
        isQuestion: false,
        isEvaluable: false,
        replacesActive: false,
        category: "smalltalk",
        question: "",
        source: "heuristic",
        partial: false,
        reason: "Transcript too short or empty",
      };
    }

    // Lightweight heuristic filter: obvious greetings, acknowledgements, and small talk never hit LLM.
    if (this.isClearlyNonQuestion(trimmed) || !this.isQuestionHeuristic(trimmed)) {
      agentLog("QUESTION", roomName, `smalltalk · HEURISTIC · ${JSON.stringify(trimmed)}`);
      return {
        success: true,
        isQuestion: false,
        isEvaluable: false,
        replacesActive: false,
        category: "smalltalk",
        question: "",
        source: "heuristic",
        partial: false,
      };
    }

    const startedAt = Date.now();
    try {
      const prompt = questionIntentPrompt(trimmed, activeQuestionText);
      const model = await getGeminiModelForUser(userId);
      const result = await model.generateContent({ model: "gemini-3.5-flash-lite", contents: prompt });
      let response = result.text || result.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
      if (response.startsWith("```json")) response = response.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
      else if (response.startsWith("```")) response = response.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(response);
      const normalized = normalizeClassification(parsed);
      agentLog(
        "QUESTION",
        roomName,
        `${normalized.category} · ${normalized.isEvaluable ? "EVALUABLE" : "skipped"}${normalized.isEvaluable && activeQuestionText ? (normalized.replacesActive ? " · replaces" : " · same") : ""} · ${JSON.stringify(parsed?.question || trimmed)} (${elapsedMs(startedAt)})`,
        parsed
      );
      return {
        success: true,
        isQuestion: normalized.isQuestion || normalized.isEvaluable,
        isEvaluable: normalized.isEvaluable,
        replacesActive: normalized.replacesActive,
        category: normalized.category,
        roomName,
        question: String(parsed.question || trimmed).trim(),
        source: "llm",
        partial: false,
      };
    } catch (error) {
      agentError("QUESTION", roomName, "classification failed (transcript preserved):", error);
      return {
        success: false,
        isQuestion: this.isQuestionHeuristic(trimmed),
        isEvaluable: false,
        replacesActive: false,
        category: "unknown",
        roomName,
        question: trimmed,
        source: "error",
        partial: true,
        warning: "Question classification failed; original transcript preserved and active question unchanged.",
      };
    }
  }
}

export default new QuestionAgent();

import { getGeminiModelForUser } from "../config/gemini.js";
import { generateContentWithRetry } from "../utils/geminiRetry.js";
import {
  ELEVATOR_CRITERIA_MAX,
  ELEVATOR_TOTAL_MARKS,
  MIN_TRANSCRIPT_WORDS,
} from "../constants/elevator.js";

const MODEL = "gemini-3.5-flash-lite";
const CRITERIA_KEYS = Object.keys(ELEVATOR_CRITERIA_MAX);

function extractJsonText(response) {
  let text =
    response?.text ||
    response?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "";

  text = String(text).trim();

  if (text.startsWith("```json")) {
    text = text.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
  } else if (text.startsWith("```")) {
    text = text.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
  }

  return text;
}

function clampScore(value, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(max, Math.round(number)));
}

function toTextArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .slice(0, 8);
}

function baseEvaluation(context, status, overallFeedback = "", warnings = []) {
  const criteria = {};
  for (const key of CRITERIA_KEYS) {
    criteria[key] = null;
  }

  return {
    participantId: context.participantId || null,
    participantName: context.participantName || "",
    round: Number(context.round) || 1,
    status,
    totalScore: null,
    criteria,
    strengths: [],
    weaknesses: [],
    suggestions: [],
    overallFeedback,
    warnings,
    evaluatedAt: new Date(),
  };
}

class ElevatorPitchEvaluatorService {
  buildPrompt({ topic, transcript, speakingDuration, actualSeconds }) {
    const criteriaLines = CRITERIA_KEYS.map(
      (key) => `- "${key}": integer 0 to ${ELEVATOR_CRITERIA_MAX[key]}`
    ).join("\n");

    return `You evaluate a single elevator pitch delivered in a speaking practice session.

Evaluate ONLY the transcript below. Do not invent statements that are not in the transcript.
Be fair, specific, and constructive. Penalize unsupported claims or off-topic content.

Topic:
- Title: ${topic?.title || ""}
- Description: ${topic?.description || ""}
- Category: ${topic?.category || ""}
- Difficulty: ${topic?.difficulty || ""}

Timing:
- Target speaking duration: ${speakingDuration} seconds
- Actual speaking duration: ${actualSeconds ?? speakingDuration} seconds

Transcript:
${transcript}

Scoring rubric (total ${ELEVATOR_TOTAL_MARKS} marks):
${criteriaLines}

Return ONLY valid JSON with this exact structure (no markdown, no commentary):
{
  "criteria": {
${CRITERIA_KEYS.map((key) => `    "${key}": 0`).join(",\n")}
  },
  "strengths": ["specific strength 1", "specific strength 2"],
  "weaknesses": ["specific weakness 1"],
  "suggestions": ["actionable suggestion 1"],
  "overallFeedback": "2-3 concise sentences summarizing the pitch.",
  "warnings": []
}

The sum of all criteria scores must not exceed ${ELEVATOR_TOTAL_MARKS}.`;
  }

  normalizeEvaluation(parsed, context) {
    const criteria = {};
    let totalScore = 0;

    for (const key of CRITERIA_KEYS) {
      const score = clampScore(parsed?.criteria?.[key], ELEVATOR_CRITERIA_MAX[key]);
      criteria[key] = score;
      totalScore += score;
    }

    totalScore = Math.min(totalScore, ELEVATOR_TOTAL_MARKS);

    return {
      ...baseEvaluation(context, "evaluated"),
      totalScore,
      criteria,
      strengths: toTextArray(parsed?.strengths),
      weaknesses: toTextArray(parsed?.weaknesses),
      suggestions: toTextArray(parsed?.suggestions),
      overallFeedback: String(parsed?.overallFeedback || "").trim(),
      warnings: toTextArray(parsed?.warnings),
      evaluatedAt: new Date(),
    };
  }

  async evaluatePitch({
    topic = {},
    transcript = "",
    speakingDuration = 60,
    actualSeconds = null,
    userId = null,
    participantId = null,
    participantName = "",
    round = 1,
  }) {
    const context = {
      participantId,
      participantName,
      round,
    };

    const safeTranscript = String(transcript || "").trim();
    const wordCount = safeTranscript
      ? safeTranscript.split(/\s+/).filter(Boolean).length
      : 0;

    if (wordCount < MIN_TRANSCRIPT_WORDS) {
      return baseEvaluation(
        context,
        "insufficient_transcript",
        "Not enough speech was captured to evaluate this pitch reliably.",
        ["Transcript is below the minimum word threshold."]
      );
    }

    try {
      const model = await getGeminiModelForUser(userId);
      const prompt = this.buildPrompt({
        topic,
        transcript: safeTranscript,
        speakingDuration,
        actualSeconds,
      });

      const response = await generateContentWithRetry(model, {
        model: MODEL,
        contents: prompt,
      });

      const parsed = JSON.parse(extractJsonText(response));
      if (!parsed || typeof parsed !== "object") {
        throw new Error("Evaluator returned invalid JSON.");
      }

      return this.normalizeEvaluation(parsed, context);
    } catch (error) {
      console.error(
        "Elevator pitch evaluation error:",
        error?.message || error
      );

      return baseEvaluation(
        context,
        "error",
        "AI evaluation was unavailable for this pitch.",
        ["Evaluation could not be completed."]
      );
    }
  }
}

export default new ElevatorPitchEvaluatorService();

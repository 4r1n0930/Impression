import { getGeminiModelForUser } from "../config/gemini.js";
import { generateContentWithRetry } from "../utils/geminiRetry.js";
import {
  ELEVATOR_CATEGORIES,
  ELEVATOR_DIFFICULTIES,
  ELEVATOR_DURATIONS,
} from "../constants/elevator.js";

const MODEL = "gemini-3.5-flash-lite";

function extractJsonText(response) {
  let text =
    response?.text ||
    response?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "";
  text = String(text).trim();
  if (text.startsWith("```json")) text = text.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
  else if (text.startsWith("```")) text = text.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
  return text;
}

function normalizeTopic(raw, category, difficulty, index) {
  if (!raw || typeof raw !== "object") return null;
  const title = String(raw.title || "").trim();
  const description = String(raw.description || "").trim();
  const rawCategory = String(raw.category || category).trim();
  const rawDifficulty = String(raw.difficulty || difficulty).trim();

  if (!title || !description) return null;
  if (!ELEVATOR_CATEGORIES.includes(rawCategory)) return null;
  if (!ELEVATOR_DIFFICULTIES.includes(rawDifficulty)) return null;

  return {
    title,
    description,
    category: rawCategory,
    difficulty: rawDifficulty,
    index,
  };
}

class ElevatorTopicGeneratorService {
  buildPrompt({ category, difficulty, speakingDuration, participantCount, excludeTitles, strict }) {
    const categoryInstruction =
      category === "Random Category"
        ? `Choose a distinct category from: ${ELEVATOR_CATEGORIES.filter((c) => c !== "Random Category").join(", ")}. Set "category" to the chosen value.`
        : `Every topic must use the exact category "${category}".`;

    const exclusionInstruction = excludeTitles.length
      ? `Do not reuse any of these previously generated titles: ${JSON.stringify(excludeTitles)}.`
      : "";

    return `You generate unique, realistic elevator pitch topics for a group speaking practice activity.

Requirements:
- Generate exactly ${participantCount} DISTINCT topics, one per participant.
- ${categoryInstruction}
- Difficulty level: "${difficulty}". Calibrate complexity accordingly.
- Each pitch is meant to be delivered in about ${speakingDuration} seconds.
- Topics must be specific, actionable, and clearly state the audience or goal.
- Vary scenarios so no two topics are repetitions of the same idea.
- ${exclusionInstruction}
${strict ? "- This is a correction pass: your previous output was invalid. Follow the schema exactly and avoid duplicate titles." : ""}

Return ONLY valid JSON with this exact structure (no markdown, no commentary):
{
  "topics": [
    {
      "title": "Pitch an AI-based education startup",
      "description": "Convince an investor to fund your idea.",
      "category": "Startup Pitch",
      "difficulty": "Intermediate"
    }
  ]
}`;
  }

  async generateTopics({
    category,
    difficulty,
    speakingDuration,
    participantCount,
    hostUserId,
    excludeTitles = [],
  }) {
    const count = Number(participantCount);
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw new Error("participantCount must be between 1 and 10");
    }
    if (!ELEVATOR_CATEGORIES.includes(category)) {
      throw new Error("Invalid pitch category");
    }
    if (!ELEVATOR_DIFFICULTIES.includes(difficulty)) {
      throw new Error("Invalid difficulty level");
    }
    if (!ELEVATOR_DURATIONS.includes(Number(speakingDuration))) {
      throw new Error("Invalid speaking duration");
    }

    const normalizedExclusions = Array.isArray(excludeTitles)
      ? excludeTitles.map((title) => String(title || "").trim().toLowerCase()).filter(Boolean)
      : [];

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const model = await getGeminiModelForUser(hostUserId);
        const prompt = this.buildPrompt({
          category,
          difficulty,
          speakingDuration: Number(speakingDuration),
          participantCount: count,
          excludeTitles: normalizedExclusions,
          strict: attempt > 0,
        });
        const response = await generateContentWithRetry(model, {
          model: MODEL,
          contents: prompt,
        });
        const parsed = JSON.parse(extractJsonText(response));
        const rawTopics = Array.isArray(parsed?.topics) ? parsed.topics : [];

        const seen = new Set(normalizedExclusions);
        const topics = [];
        for (const raw of rawTopics) {
          const candidate = normalizeTopic(raw, category, difficulty, topics.length);
          if (!candidate) continue;
          const key = candidate.title.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          topics.push({
            title: candidate.title,
            description: candidate.description,
            category: candidate.category,
            difficulty: candidate.difficulty,
          });
          if (topics.length === count) break;
        }

        if (topics.length !== count) {
          throw new Error(`Gemini returned ${topics.length} valid unique topics instead of ${count}`);
        }

        return { topics };
      } catch (error) {
        lastError = error;
        console.error(`Elevator topic generation attempt ${attempt + 1} failed:`, error?.message || error);
      }
    }

    const error = new Error(`Failed to generate elevator pitch topics: ${lastError?.message || "invalid AI response"}`);
    error.code = "TOPIC_GENERATION_FAILED";
    throw error;
  }
}

export default new ElevatorTopicGeneratorService();

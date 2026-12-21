import { nextQuestionPrompt } from "./prompts/nextQuestion.prompt.js";
import { getGeminiModelForUser } from "../config/gemini.js";
import { agentLog, agentError, elapsedMs } from "../utils/agentLogger.js";

class NextQuestionAgent {
  async process(question, answerContext, followUpCount = 0, userId, roomName) {
    const startedAt = Date.now();
    try {
      const prompt = nextQuestionPrompt(question, answerContext, followUpCount);
      const geminiModel = await getGeminiModelForUser(userId);
      const result = await geminiModel.generateContent({ model: "gemini-3.5-flash-lite", contents: prompt });
      let response = result.text || result.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
      if (response.startsWith("```json")) response = response.replace(/^```json\s*/, "").replace(/```\s*$/, "").trim();
      else if (response.startsWith("```")) response = response.replace(/^```\s*/, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(response);
      const questions = Array.isArray(parsed?.questions) ? parsed.questions : [];
      agentLog("NEXTQ", roomName, `${questions.length} suggestions · followUpCount=${followUpCount} (${elapsedMs(startedAt)})`, parsed);
      return { questions, source: "llm", partial: false };
    } catch (error) {
      agentError("NEXTQ", roomName, "follow-up generation failed (no fabricated suggestions):", error);
      return { questions: [], source: "error", partial: true, warning: "Follow-up generation failed." };
    }
  }
}

export default new NextQuestionAgent();

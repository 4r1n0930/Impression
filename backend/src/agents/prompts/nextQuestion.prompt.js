export const nextQuestionPrompt = (
  question,
  evaluationOrTranscript,
  followUpCount = 0,
  existingFollowups = []
) => {
  if (evaluationOrTranscript === null || evaluationOrTranscript === undefined) {
    return `
You are assisting a human interviewer.
This is the beginning of the interview.
Generate exactly 2 interview starter questions for a software engineering candidate.
Return ONLY valid JSON:
{"questions":[{"type":"FOLLOW_UP","question":""},{"type":"FOLLOW_UP","question":""}]}
Rules: concise, technically strong, no repeats, no markdown.`;
  }

  const questionText = question ? question : "(no active question)";
  const contextData = typeof evaluationOrTranscript === "string"
    ? `Candidate Answer Transcript:\n${evaluationOrTranscript}`
    : `Context:\n${JSON.stringify(evaluationOrTranscript)}`;

  const existingList = Array.isArray(existingFollowups) && existingFollowups.length
    ? `\nExisting Follow-up Suggestions (DO NOT repeat or closely paraphrase these):\n${existingFollowups.map((q) => `- ${q}`).join("\n")}\n`
    : "";

  return `
You are a senior technical interviewer assisting a human interviewer in real time.
Active Interview Question:
${questionText}

${contextData}

Follow-up Rounds Already Generated For This Question:
${followUpCount}
${existingList}
Generate up to 2 relevant, technically challenging follow-up questions based on the active question and the candidate's response.
Rules:
1. Probe deeper into technical correctness, edge cases, trade-offs, scalability, or gaps revealed in the candidate's answer.
2. Do NOT repeat the active question or any existing follow-up suggestion.
3. Keep each question concise and immediately askable by a human interviewer.
4. If the answer is small talk, incomplete, or lacks enough substance to form a meaningful technical follow-up, return {"questions":[]}.

Return ONLY valid JSON. No markdown.
{"questions":[{"type":"FOLLOW_UP","question":""}]}
`;
};

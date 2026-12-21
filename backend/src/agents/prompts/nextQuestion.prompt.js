export const nextQuestionPrompt = (
  question,
  evaluationOrTranscript,
  followUpCount = 0
) => {
  if (evaluationOrTranscript === null || evaluationOrTranscript === undefined) {
    return `
You are assisting a human interviewer.
This is the beginning of the interview.
Generate exactly 2 follow-up/interview starter questions for a fresher in IT sector.
Return ONLY valid JSON:
{"questions":[{"type":"FOLLOW_UP","question":""},{"type":"FOLLOW_UP","question":""}]}
Rules: concise, no repeats, no markdown.`;
  }

  const questionText = question ? question : "(no active question)";
  const contextData = typeof evaluationOrTranscript === "string"
    ? `Candidate Answer Transcript:\n${evaluationOrTranscript}`
    : `Context:\n${JSON.stringify(evaluationOrTranscript)}`;

  return `
You are assisting a human interviewer.
Current Interview Question:
${questionText}

${contextData}

Follow-up Questions Already Asked:
${followUpCount}

Generate exactly 2 follow-up questions based on the candidate's latest answer.
Rules:
1. Follow-ups must be relevant to the active question and answer.
2. Do not repeat the current question.
3. Keep questions concise.
4. If there is not enough answer context, return {"questions":[]}.

Return ONLY valid JSON.
{"questions":[{"type":"FOLLOW_UP","question":""},{"type":"FOLLOW_UP","question":""}]}
`;
};

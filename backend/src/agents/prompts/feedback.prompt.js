export const feedbackPrompt = (transcriptDoc) => `
You are a senior technical interviewer and hiring manager. Evaluate an interview using the transcript document below.

Interview transcript document (JSON):
${JSON.stringify(transcriptDoc, null, 2)}

IMPORTANT DATA RULES:
- "questions" contains DISTINCT active interview questions asked by interviewers.
- Each question includes "answers": finalized raw STT utterances from interviewee(s) captured while that question was active.
- "orphanUtterances" are interviewee utterances with no active question; do NOT invent a question for them, but mention them in warnings/summary if relevant.
- Answers may be noisy/unfiltered STT. Judge meaning fairly.
- Do NOT fabricate evidence. If an answer is missing/too thin, mark that question as skipped/partial and give null scores.
- Never assign default numeric scores when evidence is missing.

Return ONLY valid JSON with this exact shape:
{
  "status": "generated" | "partial" | "no_data",
  "overallScore": number | null,
  "verdict": "Strong Candidate" | "Potential Fit" | "Needs Improvement" | "No Data Available" | "Partial Evaluation",
  "metrics": {
    "technicalAccuracy": number | null,
    "completeness": number | null,
    "communicationClarity": number | null,
    "confidence": number | null
  },
  "summary": "2-3 sentence executive summary",
  "warnings": ["string"],
  "questions": [
    {
      "questionId": "id from input",
      "status": "evaluated" | "skipped" | "partial",
      "score": number | null,
      "technicalAccuracy": number | null,
      "completeness": number | null,
      "communicationClarity": number | null,
      "confidence": number | null,
      "strengths": ["string"],
      "weaknesses": ["string"],
      "missingConcepts": ["string"],
      "feedback": "short per-question feedback"
    }
  ]
}

Rules:
- One result per distinct question in input.questions (same questionId).
- If question has no meaningful answer, status="skipped" and all numeric scores=null.
- If transcript is empty, status="no_data", overallScore=null, metrics values null.
- overallScore/metrics are null when not enough evidence; otherwise numbers out of 10 (decimals allowed).
- Return raw JSON only. No markdown.
`;

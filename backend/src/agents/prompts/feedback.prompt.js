export const feedbackPrompt = (transcriptDoc) => `
You are a senior technical interviewer and hiring manager conducting the final post-interview evaluation.
Evaluate the interview using the structured dual-transcript document below.

Structured interview document (JSON):
${JSON.stringify(transcriptDoc, null, 2)}

DATA STRUCTURE:
- "interviewer_transcript": chronological finalized utterances from all interviewers (preserves speaker_id, utterance_id, timestamp, text).
- "interviewee_transcript": chronological raw, unfiltered finalized utterances from the interviewee.
- "questions": DISTINCT interview questions that were active/asked, each with:
  - "id", "question", "category", "origin", "askedBy", "ambiguous"
  - "answers": finalized interviewee utterances linked to that question
  - "followUps": follow-up questions associated with that question
- "orphanUtterances": interviewee utterances captured when no question was active. Do NOT invent a question for them, but mention them in warnings/summary if relevant.

EVALUATION CRITERIA:
1. Technical correctness (technicalAccuracy)
2. Depth of understanding (depthOfUnderstanding)
3. Problem-solving ability (problemSolving)
4. Communication (communicationClarity)
5. Completeness of answers (completeness)
6. Confidence (confidence)
7. Question-specific performance

STRICT INTEGRITY RULES:
- Answers may be noisy/unfiltered STT. Judge technical meaning fairly.
- Do NOT fabricate evidence or assign default numeric scores when information is insufficient.
- If a question has no meaningful answer or is unevaluable, set status="skipped" and ALL numeric scores to null.
- If a question has an incomplete/cut-off answer, set status="partial" and score only dimensions with real evidence (null otherwise).
- One result per distinct question in input.questions (matching exact questionId).
- Overall score and metrics are out of 10 (decimals allowed), or null when insufficient evidence.

Return ONLY valid JSON with this exact shape (no markdown):
{
  "status": "generated" | "partial" | "no_data",
  "overallScore": number | null,
  "verdict": "Strong Candidate" | "Potential Fit" | "Needs Improvement" | "No Data Available" | "Partial Evaluation",
  "metrics": {
    "technicalAccuracy": number | null,
    "depthOfUnderstanding": number | null,
    "problemSolving": number | null,
    "communicationClarity": number | null,
    "completeness": number | null,
    "confidence": number | null
  },
  "summary": "2-4 sentence executive summary",
  "strengths": ["string"],
  "weaknesses": ["string"],
  "recommendations": ["string"],
  "warnings": ["string"],
  "questions": [
    {
      "questionId": "id from input",
      "status": "evaluated" | "skipped" | "partial",
      "score": number | null,
      "technicalAccuracy": number | null,
      "depthOfUnderstanding": number | null,
      "problemSolving": number | null,
      "completeness": number | null,
      "communicationClarity": number | null,
      "confidence": number | null,
      "strengths": ["string"],
      "weaknesses": ["string"],
      "missingConcepts": ["string"],
      "recommendations": ["string"],
      "feedback": "detailed per-question feedback"
    }
  ]
}
`;

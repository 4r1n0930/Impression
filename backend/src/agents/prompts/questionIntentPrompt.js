export const questionIntentPrompt = (transcript, activeQuestion = null) => `
You are an AI assistant in a live technical interview system.
Classify the following finalized speech utterance spoken by an interviewer.
Decide whether it is a real interview question, whether the candidate's response should be evaluated, and whether it replaces the currently active question.

Currently Active Question: ${activeQuestion ? `"${activeQuestion}"` : "None"}
Interviewer Utterance: "${transcript}"

Return ONLY a JSON object in this format:
\`\`\`json
{
  "isQuestion": true | false,
  "isEvaluable": true | false,
  "replacesActive": true | false,
  "category": "technical" | "behavioral" | "logistics" | "smalltalk" | "candidate_question",
  "question": "Extracted cleaned question if isQuestion is true, or empty string"
}
\`\`\`

Categories:
1. "technical" - a fundamental, coding, architecture, or conceptual question the candidate must answer.
2. "behavioral" - a situational or past-experience question.
3. "logistics" - interview mechanics that require no real answer (e.g. "Can you hear me?", "Let's begin", "Please share your screen", "We are almost out of time").
4. "smalltalk" - greetings, praise, feedback, acknowledgements, fillers, or transitions (e.g. "Good answer", "Nice job", "Mm-hmm", "Okay next question", "Take your time", "Hello how are you?").
5. "candidate_question" - asking if the candidate has questions for the interviewers.

Rules:
1. Set "isEvaluable": true ONLY when "category" is "technical" or "behavioral". It must be false for "logistics", "smalltalk", and "candidate_question".
2. Set "isQuestion": true for "technical", "behavioral", and "candidate_question". It must be false for "logistics" and "smalltalk".
3. Set "replacesActive": true ONLY if this is a NEW distinct evaluable question that should replace the Currently Active Question. If Currently Active Question is None, set "replacesActive": true for any evaluable question. If the utterance merely repeats, rephrases, or clarifies the Currently Active Question, set "replacesActive": false.
4. Strip leading fillers like "So yeah...", "Okay next question..." so "question" holds only the clean interview question.
5. Never set "isEvaluable" to true together with a non-evaluable category.
`;

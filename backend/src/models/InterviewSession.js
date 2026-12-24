import mongoose from "mongoose";

export const utteranceSchema = new mongoose.Schema(
  {
    utterance_id: { type: String, required: true },
    seq: { type: Number, default: 0 },
    speaker_id: { type: String, default: null },
    speakerId: { type: String, default: null },
    participantId: { type: String, default: null },
    userId: { type: String, default: null },
    speakerName: { type: String, default: null },
    role: { type: String, enum: ["interviewer", "interviewee"], required: true },
    timestamp: { type: String, default: null },
    text: { type: String, default: "" },
    rawText: { type: String, default: "" },
    questionId: { type: String, default: null },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    source: { type: String, default: "deepgram" },
    status: { type: String, default: "captured" },
    classification: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { _id: false }
);

export const participantSchema = new mongoose.Schema(
  {
    participantId: { type: String, default: null },
    userId: { type: String, default: null },
    socketId: { type: String, default: null },
    name: { type: String, default: "" },
    email: { type: String, default: "" },
    role: { type: String, enum: ["interviewer", "interviewee"], required: true },
    joinedAt: { type: Date, default: Date.now },
    leftAt: { type: Date, default: null },
  },
  { _id: false }
);

export const questionStateSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    key: { type: String, default: "" },
    text: { type: String, default: "" },
    origin: {
      type: String,
      enum: ["ai_initial", "interviewer", "ai_followup"],
      default: "interviewer",
    },
    type: {
      type: String,
      enum: ["PRIMARY", "INTERVIEWER", "FOLLOW_UP"],
      default: "INTERVIEWER",
    },
    source: { type: String, default: "interviewer" },
    status: {
      type: String,
      enum: ["suggested", "active", "completed", "dismissed"],
      default: "suggested",
    },
    category: { type: String, default: "technical" },
    ambiguous: { type: Boolean, default: false },
    candidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
    askedBy: { type: mongoose.Schema.Types.Mixed, default: null },
    utteranceId: { type: String, default: null },
    parentQuestionId: { type: String, default: null },
    followUpIds: { type: [String], default: [] },
    followUpCount: { type: Number, default: 0 },
    lastFollowupAnswerId: { type: String, default: null },
    answers: { type: [utteranceSchema], default: [] },
    answerCount: { type: Number, default: 0 },
    openedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    dismissedAt: { type: Date, default: null },
    closeReason: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const interviewSessionSchema = new mongoose.Schema({
  roomName: { type: String, required: true, unique: true, index: true },
  ownerUserId: { type: String, default: null },
  status: { type: String, enum: ["active", "completed", "ended"], default: "active" },
  roleProfile: { type: String, default: "general" },
  participants: { type: [participantSchema], default: [] },
  interviewer_transcript: { type: [utteranceSchema], default: [] },
  interviewee_transcript: { type: [utteranceSchema], default: [] },
  activeQuestionId: { type: String, default: null },
  questions: { type: [questionStateSchema], default: [] },
  orphanUtterances: { type: [utteranceSchema], default: [] },
  warnings: { type: [String], default: [] },
  transcript: { type: mongoose.Schema.Types.Mixed, default: null },
  reportId: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: null },
  startedAt: { type: Date, default: Date.now },
  endedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

interviewSessionSchema.pre("save", function () {
  this.updatedAt = new Date();
});

export default mongoose.model("InterviewSession", interviewSessionSchema);

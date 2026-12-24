import mongoose from "mongoose";
import { utteranceSchema, participantSchema } from "./InterviewSession.js";

const questionReportSchema = new mongoose.Schema(
  {
    id: mongoose.Schema.Types.Mixed,
    questionId: String,
    question: String,
    category: String,
    origin: { type: String, default: "interviewer" },
    type: { type: String, default: "INTERVIEWER" },
    source: { type: String, default: "interviewer" },
    utteranceId: { type: String, default: null },
    parentQuestionId: { type: String, default: null },
    followUpIds: { type: [String], default: [] },
    followUps: { type: [mongoose.Schema.Types.Mixed], default: [] },
    ambiguous: { type: Boolean, default: false },
    askedBy: { type: Object, default: null },
    openedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    closeReason: { type: String, default: null },
    answer: { type: String, default: "" },
    answers: { type: [mongoose.Schema.Types.Mixed], default: [] },
    answerUtterances: { type: [utteranceSchema], default: [] },
    answerCount: { type: Number, default: 0 },
    status: { type: String, default: "skipped" }, // evaluated | partial | skipped
    score: { type: Number, default: null },
    technicalAccuracy: { type: Number, default: null },
    depthOfUnderstanding: { type: Number, default: null },
    problemSolving: { type: Number, default: null },
    completeness: { type: Number, default: null },
    communicationClarity: { type: Number, default: null },
    confidence: { type: Number, default: null },
    strengths: { type: [String], default: [] },
    weaknesses: { type: [String], default: [] },
    missingConcepts: { type: [String], default: [] },
    recommendations: { type: [String], default: [] },
    feedback: { type: String, default: "" },
    evaluation: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { _id: false }
);

const reportSchema = new mongoose.Schema({
  roomName: { type: String, required: true, index: true },
  ownerUserId: { type: String, default: null },
  status: { type: String, default: "partial" }, // generated | partial | failed | no_data
  interviewDate: { type: String, default: "" },
  durationMinutes: { type: Number, default: 0 },
  overallScore: { type: Number, default: null },
  verdict: { type: String, default: "Not Available" },
  metrics: { type: mongoose.Schema.Types.Mixed, default: null },
  summary: { type: String, default: "" },
  strengths: { type: [String], default: [] },
  weaknesses: { type: [String], default: [] },
  recommendations: { type: [String], default: [] },
  participants: { type: [participantSchema], default: [] },
  interviewer_transcript: { type: [utteranceSchema], default: [] },
  interviewee_transcript: { type: [utteranceSchema], default: [] },
  questions: [questionReportSchema],
  orphanUtterances: [utteranceSchema],
  warnings: { type: [String], default: [] },
  transcript: { type: mongoose.Schema.Types.Mixed, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

reportSchema.pre("save", function () {
  this.updatedAt = new Date();
});

export default mongoose.model("Report", reportSchema);

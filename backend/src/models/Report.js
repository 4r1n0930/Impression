import mongoose from "mongoose";

const utteranceSchema = new mongoose.Schema(
  {
    questionId: { type: String, default: null },
    role: { type: String, enum: ["interviewer", "interviewee"], required: true },
    speakerId: { type: String, default: null },
    participantId: { type: String, default: null },
    userId: { type: String, default: null },
    rawText: { type: String, default: "" },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    source: { type: String, default: "deepgram" },
    status: { type: String, default: "captured" },
  },
  { _id: false }
);

const questionReportSchema = new mongoose.Schema(
  {
    id: String,
    question: String,
    category: String,
    ambiguous: { type: Boolean, default: false },
    askedBy: { type: Object, default: null },
    openedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    answers: [utteranceSchema],
    answerCount: { type: Number, default: 0 },
    status: { type: String, default: "captured" },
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
  questions: [questionReportSchema],
  orphanUtterances: [utteranceSchema],
  warnings: { type: [String], default: [] },
  transcript: { type: mongoose.Schema.Types.Mixed, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

reportSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  next();
});

export default mongoose.model("Report", reportSchema);

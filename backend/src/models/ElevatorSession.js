import mongoose from "mongoose";

export const elevatorParticipantSchema = new mongoose.Schema(
  {
    participantId: { type: String, required: true },
    userId: { type: String, default: null },
    socketId: { type: String, default: null },
    name: { type: String, default: "" },
    email: { type: String, default: "" },
    isHost: { type: Boolean, default: false },
    connected: { type: Boolean, default: false },
    joinedAt: { type: Date, default: Date.now },
    leftAt: { type: Date, default: null },
  },
  { _id: false }
);

export const elevatorTopicSchema = new mongoose.Schema(
  {
    participantId: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String, default: "" },
    category: { type: String, default: "" },
    difficulty: { type: String, default: "" },
    generation: { type: Number, default: 1 },
    assignedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

export const elevatorEvaluationSchema = new mongoose.Schema(
  {
    participantId: { type: String, required: true },
    participantName: { type: String, default: "" },
    round: { type: Number, required: true },
    status: {
      type: String,
      enum: ["evaluated", "insufficient_transcript", "error"],
      default: "evaluated",
    },
    totalScore: { type: Number, default: null },
    criteria: {
      communicationClarity: { type: Number, default: null },
      confidenceIndicators: { type: Number, default: null },
      contentQuality: { type: Number, default: null },
      fluency: { type: Number, default: null },
      persuasiveness: { type: Number, default: null },
      timeManagement: { type: Number, default: null },
    },
    strengths: { type: [String], default: [] },
    weaknesses: { type: [String], default: [] },
    suggestions: { type: [String], default: [] },
    overallFeedback: { type: String, default: "" },
    warnings: { type: [String], default: [] },
    evaluatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

export const elevatorTurnSchema = new mongoose.Schema(
  {
    turnId: { type: String, required: true },
    round: { type: Number, required: true },
    orderIndex: { type: Number, required: true },
    participantId: { type: String, required: true },
    participantName: { type: String, default: "" },
    topicTitle: { type: String, default: "" },
    topicDescription: { type: String, default: "" },
    status: {
      type: String,
      enum: ["pending", "in_progress", "completed", "skipped"],
      default: "pending",
    },
    transcript: { type: String, default: "" },
    transcriptSource: {
      type: String,
      enum: ["deepgram", "manual", "none"],
      default: "none",
    },
    speakingDuration: { type: Number, default: 60 },
    actualSeconds: { type: Number, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    completionReason: { type: String, default: null },
    evaluation: { type: elevatorEvaluationSchema, default: null },
  },
  { _id: false }
);

const elevatorSessionSchema = new mongoose.Schema(
  {
    roomName: { type: String, required: true, unique: true, index: true },
    creatorUserId: { type: String, required: true },
    hostUserId: { type: String, required: true },
    config: {
      pitchCategory: { type: String, default: "Random Category" },
      difficulty: { type: String, default: "Intermediate" },
      speakingDuration: { type: Number, default: 60 },
      rounds: { type: Number, default: 1 },
      maxParticipants: { type: Number, default: 5 },
    },
    status: {
      type: String,
      enum: ["waiting", "topics_ready", "active", "completed"],
      default: "waiting",
    },
    topicGeneration: { type: Number, default: 0 },
    topicsGeneratedAt: { type: Date, default: null },
    participants: { type: [elevatorParticipantSchema], default: [] },
    speakingOrder: { type: [String], default: [] },
    topics: { type: [elevatorTopicSchema], default: [] },
    currentRound: { type: Number, default: 0 },
    currentTurnIndex: { type: Number, default: -1 },
    turns: { type: [elevatorTurnSchema], default: [] },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.model("ElevatorSession", elevatorSessionSchema);

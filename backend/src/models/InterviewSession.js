import mongoose from "mongoose";

const interviewSessionSchema = new mongoose.Schema({
  roomName: { type: String, required: true, unique: true, index: true },
  ownerUserId: { type: String, default: null },
  status: { type: String, default: "active" },
  roleProfile: { type: String, default: "general" },
  transcript: { type: mongoose.Schema.Types.Mixed, default: null },
  reportId: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

interviewSessionSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  next();
});

export default mongoose.model("InterviewSession", interviewSessionSchema);

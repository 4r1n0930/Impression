import mongoose from "mongoose";

const roomSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    maxInterviewers: {
      type: Number,
      default: 1,
      min: 1,
      max: 10,
    },
    roomType: {
      type: String,
      enum: ["interview", "impromptu", "elevator"],
      default: "interview",
    },
    elevatorConfig: {
      pitchCategory: { type: String, default: null },
      difficulty: { type: String, default: null },
      speakingDuration: { type: Number, default: null },
      rounds: { type: Number, default: null },
    },
    password: {
      type: String,
      required: true,
      select: false,
    },
    creator: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  { timestamps: true }
);

export default mongoose.model("Room", roomSchema);

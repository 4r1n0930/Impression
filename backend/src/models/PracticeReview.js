import mongoose from "mongoose";

const ratingSchema = new mongoose.Schema(
  {
    clarity: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
    confidence: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
    content: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
    pacing: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
  },
  { _id: false }
);

const practiceReviewSchema = new mongoose.Schema(
  {
    roomName: { type: String, required: true },
    turnId: { type: String, required: true },
    speakerUserId: { type: String, required: true },
    speakerName: { type: String, required: true },
    topic: { type: String, required: true },
    reviewerUserId: { type: String, required: true },
    reviewerName: { type: String, required: true },
    ratings: { type: ratingSchema, required: true },
    comment: { type: String, trim: true, maxlength: 500, default: "" },
  },
  { timestamps: true }
);

practiceReviewSchema.index(
  { roomName: 1, turnId: 1, reviewerUserId: 1 },
  { unique: true }
);

export default mongoose.model("PracticeReview", practiceReviewSchema);

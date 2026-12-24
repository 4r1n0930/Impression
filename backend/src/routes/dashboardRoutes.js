import express from "express";
import { auth } from "../middleware/auth.js";
import Report from "../models/Report.js";

const router = express.Router();

// @route   GET /dashboard
// @desc    Redirect to frontend dashboard (UI)
// @access  Public (Frontend handles UI protection)
router.get("/go", (req, res) => {
  res.redirect(`${process.env.FRONTEND_URL}/`);
});

// @route   GET /dashboard/data
// @desc    Access dashboard data (Protected API)
// @access  Private
router.get("/data", auth, async (req, res) => {
  try {
    const ownerUserId = String(req.user._id);
    const latestInterview = await Report.findOne({
      ownerUserId,
      overallScore: { $type: "number" },
    })
      .sort({ createdAt: -1 })
      .select("roomName overallScore verdict status interviewDate createdAt updatedAt")
      .lean();

    return res.status(200).json({
      message: "Welcome to the dashboard API",
      user: req.user,
      latestInterview: latestInterview || null,
    });
  } catch (error) {
    console.error("Failed to fetch dashboard data:", error);
    return res.status(500).json({ message: "Failed to load dashboard data" });
  }
});

export default router;

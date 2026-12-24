import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import dns from 'node:dns';
import http from "http";
import { Server } from "socket.io";
import interviewRoutes from "./src/routes/interviewRoutes.js";
import connectDB from "./src/config/db.js";
import authRoutes from "./src/routes/authRoutes.js";
import dashboardRoutes from "./src/routes/dashboardRoutes.js";
import apiRoutes from "./src/routes/apiRoutes.js";
import roomRoutes from "./src/routes/roomRoutes.js";
import cloudinary from "./src/config/cloudinary.js";
import { GoogleGenAI } from "@google/genai";
import interviewController from "./src/controller/InterviewController.js";
import { createDeepgramConnection } from "./src/services/deepgramService.js";
import transcriptService from "./src/services/transcriptService.js";
import { verifyToken } from "./src/utils/auth.js";
import { primeApiKey } from "./src/services/geminiKeyService.js";
import Room from "./src/models/Room.js";
import impromptuRoomService from "./src/services/ImpromptuRoomService.js";

const deepgramConnections = new Map();

dotenv.config();
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
});

dns.setServers(['8.8.8.8', '1.1.1.1']);

await connectDB();

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
  },
});

app.set("io", io);

// Store active users in meetings
const activeUsers = new Map(); // roomName -> [{ socketId, userId, userName, email, role, participantId }]

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (token) {
    try {
      const decoded = verifyToken(token);
      socket.userId = decoded.userId;
      socket.userEmail = decoded.email;
      return next();
    } catch (err) {
      return next(new Error("Invalid or expired token"));
    }
  }

  const practiceToken = socket.handshake.auth?.practiceToken;
  if (!practiceToken) return next(new Error("Authentication required"));
  try {
    const decoded = verifyToken(practiceToken);
    if (
      decoded.scope !== "impromptu-room" ||
      typeof decoded.roomName !== "string" ||
      typeof decoded.guestId !== "string" ||
      typeof decoded.name !== "string"
    ) {
      return next(new Error("Invalid practice room access"));
    }
    socket.userId = `guest:${decoded.guestId}`;
    socket.userEmail = null;
    socket.practiceRoomName = decoded.roomName;
    socket.practiceName = decoded.name;
    socket.isPracticeGuest = true;
    return next();
  } catch (err) {
    return next(new Error("Invalid or expired practice room access"));
  }
});

io.on("connection", (socket) => {
  console.log(" User Connected:", socket.id);

  const makeHandlers = (roomName) => ({
    onInterviewerFinal: async (finalTranscript, meta) => {
      const result = await interviewController.processInterviewerSpeech(roomName, finalTranscript, {
        ...meta,
        userId: socket.userId,
        speakerId: meta.speakerId || socket.id,
      });
      if (result.type === "QUESTION") {
        io.to(roomName).emit("question:detected", result);
        // Follow-ups regenerate when active question is identified (hybrid trigger).
        const suggestions = await interviewController.generateFollowups(roomName, socket.userId);
        io.to(roomName).emit("ai-suggested-questions", suggestions);
      }
    },
    onIntervieweeFinal: async (finalTranscript, meta) => {
      const capture = interviewController.captureIntervieweeUtterance(roomName, finalTranscript, {
        ...meta,
        userId: socket.userId,
        speakerId: meta.speakerId || socket.id,
      });
      if (capture?.stored && !capture.orphan) {
        io.to(roomName).emit("answer:captured", {
          roomName,
          questionId: capture.questionId,
          utteranceId: capture.utterance?.id,
        });
        // Follow-ups regenerate after finalized interviewee answer (hybrid trigger).
        const suggestions = await interviewController.generateFollowups(roomName, socket.userId);
        io.to(roomName).emit("ai-suggested-questions", suggestions);
      } else if (capture?.orphan) {
        io.to(roomName).emit("answer:orphan", { roomName, utteranceId: capture.utterance?.id });
      }
    },
  });

  function connectDeepgram(roomName, role, userId, participantId) {
    if (deepgramConnections.has(socket.id)) return deepgramConnections.get(socket.id);
    const handlers = makeHandlers(roomName);
    const connection = createDeepgramConnection(
      socket,
      roomName,
      role,
      { speakerId: socket.id, participantId: participantId || null, userId },
      async (payload) => {
        await transcriptService.handleTranscript({
          roomName: payload.roomName,
          role: payload.role,
          transcript: payload.transcript,
          isUtteranceEnd: payload.isUtteranceEnd,
          speechFinal: payload.speechFinal,
          meta: payload.meta || {},
          handlers,
        });
      }
    );
    deepgramConnections.set(socket.id, connection);
    return connection;
  }

  socket.on("joinMeeting", async (data) => {
    const { roomName, userName, email, role, participantId, roleProfile } = data || {};
    const userId = socket.userId;
    if (!userId || !roomName || !userName) {
      socket.emit("error", { message: "Authentication required to join a room." });
      return;
    }

    const isPracticeRoom = String(role || "").toLowerCase() === "practice";
    if (
      socket.isPracticeGuest &&
      (!isPracticeRoom || socket.practiceRoomName !== roomName || socket.practiceName !== userName)
    ) {
      socket.emit("error", { message: "This guest link is not valid for that room or name." });
      return;
    }
    if (isPracticeRoom) {
      let room;
      try {
        room = await Room.findOne({ name: roomName }).select("roomType").lean();
      } catch (error) {
        console.error("Could not verify Impromptu room:", error);
        socket.emit("error", { message: "Could not verify this practice room." });
        return;
      }
      if (!room || room.roomType !== "impromptu") {
        socket.emit("error", { message: "This is not an Impromptu practice room." });
        return;
      }
    } else {
      await primeApiKey(userId);
    }

    socket.join(roomName);
    socket.roomName = roomName;
    socket.role = role;
    socket.participantId = participantId || null;
    socket.isPracticeRoom = isPracticeRoom;

    const normalizedRole = String(role || "").toUpperCase();
    if (!isPracticeRoom) {
      interviewController.initSession(
        roomName,
        normalizedRole === "INTERVIEWEE" ? userId : null,
        typeof roleProfile === "string" ? roleProfile : "general"
      );
      if (roleProfile) interviewController.setRoleProfile(roomName, roleProfile);
    }

    if (!activeUsers.has(roomName)) activeUsers.set(roomName, []);
    const roomUsers = activeUsers.get(roomName);
    const existingIdx = roomUsers.findIndex((u) => u.socketId === socket.id);
    const userRecord = { socketId: socket.id, userId, userName, email, role, participantId: participantId || null };
    if (existingIdx !== -1) roomUsers[existingIdx] = userRecord;
    else roomUsers.push(userRecord);

    if (!isPracticeRoom) connectDeepgram(roomName, role, userId, participantId);

    const usersInRoom = activeUsers.get(roomName);
    io.to(roomName).emit("userJoined", {
      userName,
      email,
      totalUsers: usersInRoom.length,
      users: usersInRoom,
    });

    if (isPracticeRoom) socket.emit("practice:state", impromptuRoomService.getState(roomName));

    // Send initial 3-slot suggestions (1 primary + follow-up slots). No LLM unless active question exists.
    if (normalizedRole === "INTERVIEWER") {
      try {
        const suggestions = await interviewController.refreshSuggestions(roomName, userId);
        socket.emit("ai-suggested-questions", suggestions);
      } catch (err) {
        console.error("Error generating initial AI suggestions on join:", err);
      }
    }
  });

  // Manual interviewer transcript input (if used) goes through same pipeline.
  socket.on("interviewer:transcript", async ({ roomName, transcript }) => {
    if (socket.isPracticeRoom) return;
    const handlers = makeHandlers(roomName);
    await handlers.onInterviewerFinal(String(transcript || ""), {
      speakerId: socket.id,
      participantId: socket.participantId || null,
      userId: socket.userId,
      receivedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      source: "manual",
    });
  });

  socket.on("pcm-data", (data) => {
    try {
      if (socket.isPracticeRoom) return;
      if (!data || !data.pcm) return;
      let connection = deepgramConnections.get(socket.id);
      if (!connection) {
        connection = connectDeepgram(
          socket.roomName || data.roomName,
          socket.role || data.role,
          socket.userId,
          socket.participantId || data.participantId
        );
      }
      if (socket.participantId == null && data?.participantId) {
        socket.participantId = data.participantId;
      }
      if (connection && typeof connection.send === "function") {
        connection.send(Buffer.from(new Int16Array(data.pcm).buffer));
      }
    } catch (err) {
      console.error("PCM processing error:", err);
    }
  });

  socket.on("practice:claim-turn", (data = {}) => {
    const roomName = socket.roomName;
    const users = roomName ? activeUsers.get(roomName) : null;
    const isMember = Boolean(users?.some((user) => user.socketId === socket.id));
    if (!socket.isPracticeRoom || !isMember) {
      socket.emit("practice:error", { message: "Join an Impromptu room before starting a turn." });
      return;
    }

    const user = users.find((entry) => entry.socketId === socket.id);
    const state = impromptuRoomService.claimTurn(
      roomName,
      { userId: socket.userId, socketId: socket.id, userName: user.userName },
      data?.prepSeconds,
      data?.answerSeconds,
      { interests: data?.interests, difficulty: data?.difficulty }
    );
    if (!state) {
      const current = impromptuRoomService.getState(roomName);
      const message = current.phase === "choosing" || current.phase === "preparing" || current.phase === "answering"
        ? "Another participant is currently taking a turn."
        : "No topics match those interests and difficulty. Try different filters.";
      socket.emit("practice:error", { message });
      return;
    }
    io.to(roomName).emit("practice:state", state);
  });

  socket.on("practice:switch-topic", () => {
    const roomName = socket.roomName;
    const users = roomName ? activeUsers.get(roomName) : null;
    if (!socket.isPracticeRoom || !users?.some((user) => user.socketId === socket.id)) {
      socket.emit("practice:error", { message: "Join an Impromptu room before switching topics." });
      return;
    }

    const state = impromptuRoomService.switchTopic(roomName, socket.id);
    if (!state) {
      socket.emit("practice:error", {
        message: "You can switch topics before preparation starts, if at least two matching topics are available.",
      });
      return;
    }
    io.to(roomName).emit("practice:state", state);
  });

  socket.on("practice:start-preparation", () => {
    const roomName = socket.roomName;
    const users = roomName ? activeUsers.get(roomName) : null;
    if (!socket.isPracticeRoom || !users?.some((user) => user.socketId === socket.id)) {
      socket.emit("practice:error", { message: "Join an Impromptu room before starting preparation." });
      return;
    }

    const state = impromptuRoomService.startPreparation(roomName, socket.id, io);
    if (!state) {
      socket.emit("practice:error", { message: "Only the participant taking this turn can start preparation." });
      return;
    }
    io.to(roomName).emit("practice:state", state);
  });

  socket.on("practice:skip-phase", () => {
    const roomName = socket.roomName;
    const users = roomName ? activeUsers.get(roomName) : null;
    if (!socket.isPracticeRoom || !users?.some((user) => user.socketId === socket.id)) return;
    const state = impromptuRoomService.skipPhase(roomName, socket.userId, io);
    if (!state) {
      socket.emit("practice:error", { message: "Only the participant taking this turn can advance it." });
      return;
    }
    io.to(roomName).emit("practice:state", state);
  });

  socket.on("refresh-suggestions", async ({ roomName }) => {
    if (socket.isPracticeRoom) return;
    try {
      io.to(roomName).emit("ai-suggestions-pending", { roomName });
      const suggestions = await interviewController.refreshSuggestions(roomName, socket.userId);
      io.to(roomName).emit("ai-suggested-questions", suggestions);
    } catch (err) {
      console.error("Error refreshing AI suggestions:", err);
    }
  });

  socket.on("endInterview", async ({ roomName }) => {
    if (socket.isPracticeRoom) return;
    try {
      const targetRoom = roomName || socket.roomName;
      if (!targetRoom) return;
      // Flush pending transcripts for room before finalizing.
      const handlers = makeHandlers(targetRoom);
      await transcriptService.flushAllForRoom(targetRoom, handlers);
      const doc = interviewController.finalizeSession(targetRoom);
      io.to(targetRoom).emit("interview:ended", { roomName: targetRoom, endedAt: doc.endedAt });
    } catch (err) {
      console.error("Error ending interview:", err);
    }
  });

  socket.on("leaveMeeting", async (data) => {
    const { roomName, userName } = data || {};
    const targetRoom = roomName || socket.roomName;
    const role = String(socket.role || data?.role || "interviewee").toLowerCase();

    if (targetRoom) {
      const handlers = makeHandlers(targetRoom);
      // Flush only this speaker's pending buffer.
      await transcriptService.flushSpeaker(targetRoom, role, socket.id, handlers);
    }

    if (targetRoom && activeUsers.has(targetRoom)) {
      const users = activeUsers.get(targetRoom);
      const index = users.findIndex((u) => u.socketId === socket.id);
      const connection = deepgramConnections.get(socket.id);

      if (index > -1) {
        users.splice(index, 1);
        console.log(`${userName || "User"} left room: ${targetRoom}`);
        const sameUserStillPresent = users.some((user) => user.userId === socket.userId);
        if (socket.isPracticeRoom && !sameUserStillPresent) {
          const practiceState = impromptuRoomService.participantLeft(targetRoom, socket.userId);
          if (practiceState) io.to(targetRoom).emit("practice:state", practiceState);
        }

        io.to(targetRoom).emit("userLeft", {
          userName,
          totalUsers: users.length,
          users: users,
        });

        if (users.length === 0) {
          activeUsers.delete(targetRoom);
          impromptuRoomService.removeRoom(targetRoom);
          console.log(` Room ${targetRoom} is now empty, removed from tracking`);
        } else {
          console.log(` Room ${targetRoom} now has ${users.length} users`);
        }

        if (connection) {
          connection.finish();
          deepgramConnections.delete(socket.id);
        }
      }
    }
    if (targetRoom) socket.leave(targetRoom);
  });

  socket.on("disconnect", async () => {
    console.log("User Disconnected:", socket.id);
    const connection = deepgramConnections.get(socket.id);

    // Flush only this socket's own buffers.
    const roomsToFlush = [...activeUsers.entries()]
      .filter(([, users]) => users.some((u) => u.socketId === socket.id))
      .map(([roomName]) => roomName);

    for (const roomName of roomsToFlush) {
      const role = String(socket.role || "interviewee").toLowerCase();
      const handlers = makeHandlers(roomName);
      await transcriptService.flushSpeaker(roomName, role, socket.id, handlers);
    }

    if (connection) {
      connection.finish();
      deepgramConnections.delete(socket.id);
    }

    for (const [roomName, users] of activeUsers.entries()) {
      const index = users.findIndex((u) => u.socketId === socket.id);
      if (index > -1) {
        const userName = users[index].userName;
        users.splice(index, 1);
        const sameUserStillPresent = users.some((user) => user.userId === socket.userId);
        if (socket.isPracticeRoom && !sameUserStillPresent) {
          const practiceState = impromptuRoomService.participantLeft(roomName, socket.userId);
          if (practiceState) io.to(roomName).emit("practice:state", practiceState);
        }
        console.log(`${userName} disconnected from room: ${roomName}`);
        io.to(roomName).emit("userLeft", { userName, totalUsers: users.length, users });
        if (users.length === 0) {
          activeUsers.delete(roomName);
          impromptuRoomService.removeRoom(roomName);
        }
      }
    }
  });
});

// Middleware
app.use(cors());
app.use(express.json());

// Legacy endpoint kept for compatibility.
app.post("/interview/question", async (req, res) => {
  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: `Generate exactly 3 interview questions for a java developer.
      Rules:
      - Start with a basic question
      - Then medium
      - Then slightly advanced
      - Keep questions short and clear
      - Return ONLY valid JSON in this format:

      {
        "questions": [
          "question 1",
          "question 2",
          "question 3"
        ]
      }
      `,
    });
    const rawText = response.candidates[0].content.parts[0].text;
    const cleaned = rawText.replace(/```json\n?|\n?```/g, "").trim();
    const data = JSON.parse(cleaned);
    res.json({ questions: data.questions });
  } catch (error) {
    console.error("Gemini Error:", error);
    res.status(500).json({ error: "Failed to generate question" });
  }
});

// Not used in live flow (manual debug). Kept but routed through same controller.
app.post("/interview/select-question", (req, res) => {
  try {
    const { roomName, question } = req.body;
    if (!roomName || !question) {
      return res.status(400).json({ success: false, message: "roomName and question are required" });
    }
    interviewController.initSession(roomName);
    const session = interviewController.getSession(roomName);
    if (session.activeQuestion) interviewController._closeActiveQuestion(session, "manual_select");
    const q = {
      id: `q_manual_${Date.now()}`,
      key: interviewController.questionKey(question),
      text: String(question),
      category: "technical",
      ambiguous: false,
      candidates: [],
      askedBy: { speakerId: "manual", participantId: null, userId: socketSafeUser(req) },
      status: "active",
      openedAt: new Date().toISOString(),
      closedAt: null,
      closeReason: null,
      answers: [],
      evaluation: null,
      followUpCount: 0,
    };
    session.activeQuestion = q;
    session.questions.push(q);
    interviewController._markPrimaryUsed(session, q.text);
    return res.status(200).json({ success: true, activeQuestion: q });
  } catch (error) {
    console.error("Error selecting question:", error);
    return res.status(500).json({ success: false, message: "Failed to select question" });
  }
});

function socketSafeUser(req) {
  return req?.user?._id ? String(req.user._id) : null;
}

app.get("/", (req, res) => {
  res.status(200).send("API running");
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

app.use("/auth", authRoutes);
app.use("/dashboard", dashboardRoutes);
app.use("/api", apiRoutes);
app.use("/interview", interviewRoutes);
app.use("/rooms", roomRoutes);

process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT EXCEPTION:", err);
});

process.on("unhandledRejection", (err) => {
  console.error("UNHANDLED REJECTION:", err);
});

const PORT = process.env.PORT || 5000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server + Socket running on port ${PORT}`);
});

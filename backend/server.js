import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import dns from 'node:dns';
import http from "http";
import { randomUUID } from "node:crypto";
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
import PracticeReview from "./src/models/PracticeReview.js";
import impromptuRoomService from "./src/services/ImpromptuRoomService.js";
import elevatorRoutes from "./src/routes/elevatorRoutes.js";
import { decodeElevatorToken } from "./src/middleware/elevatorAuth.js";
import { deriveElevatorIdentity } from "./src/utils/elevatorIdentity.js";
import { registerElevatorSocketHandlers } from "./src/socket/elevatorSocket.js";

const deepgramConnections = new Map();
const deepgramReconnectTimers = new Map();
const deepgramReconnectAttempts = new Map();
const roomChatHistory = new Map();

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
      if (decoded?.type === "room_socket") {
        if (!decoded.roomName || !decoded.role) {
          return next(new Error("Invalid room socket token"));
        }
        socket.isRoomSocket = true;
        socket.verifiedRoomName = String(decoded.roomName);
        socket.verifiedRole = String(decoded.role).toLowerCase() === "interviewer" ? "interviewer" : "interviewee";
        socket.verifiedParticipantId = decoded.participantId ? String(decoded.participantId) : null;
        socket.verifiedName = decoded.name ? String(decoded.name) : "";
        socket.ownerUserId = decoded.ownerUserId ? String(decoded.ownerUserId) : null;
        socket.userId = decoded.userId ? String(decoded.userId) : (socket.verifiedParticipantId || socket.ownerUserId || "guest");
        socket.userEmail = decoded.email || null;
        return next();
      }
      socket.isRoomSocket = false;
      socket.userId = decoded.userId;
      socket.userEmail = decoded.email;
      return next();
    } catch (err) {
      return next(new Error("Invalid or expired token"));
    }
  }

  const elevatorToken = socket.handshake.auth?.elevatorToken;
  if (elevatorToken) {
    try {
      const decoded = decodeElevatorToken(elevatorToken);
      socket.isElevatorRoom = true;
      socket.elevatorRoomName = decoded.roomName;
      socket.elevatorClaims = decoded;
      socket.elevatorIdentity = deriveElevatorIdentity(decoded);
      socket.userId = socket.elevatorIdentity.userId;
      socket.userEmail = null;
      return next();
    } catch (err) {
      return next(new Error("Invalid or expired elevator room access"));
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
    socket.isRoomSocket = false;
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
  if (socket.isElevatorRoom) registerElevatorSocketHandlers(socket, io);

  const emitQuestionEvents = (roomName, res) => {
    if (!res || res.type === "EMPTY" || res.type === "DUPLICATE") return;
    if (res.type === "QUESTION") {
      if (res.completedQuestion) {
        io.to(roomName).emit("question:completed", { roomName, question: res.completedQuestion, reason: "next_evaluable_question" });
      }
      io.to(roomName).emit("question:identified", {
        roomName,
        question: res.identified,
        utterance: res.utterance,
        ambiguous: false,
        candidates: [],
      });
      io.to(roomName).emit("question:active", { roomName, question: res.activeQuestion });
      // Backward compatibility for existing interviewee UI listeners
      io.to(roomName).emit("question:detected", {
        type: "QUESTION",
        roomName,
        questionId: res.questionId,
        question: res.question,
        category: res.category,
        isEvaluable: true,
        ambiguous: false,
      });
      io.to(roomName).emit("palette:state", res.palette);
      io.to(roomName).emit("ai-suggested-questions", interviewController.buildSuggestions(roomName));
      return;
    }
    if (res.type === "AMBIGUOUS") {
      io.to(roomName).emit("question:identified", {
        roomName,
        question: res.identified,
        utterance: res.utterance,
        ambiguous: true,
        candidates: res.ambiguity?.candidates || [],
        ambiguity: res.ambiguity,
      });
      io.to(roomName).emit("palette:state", res.palette);
      return;
    }
    if (res.type === "PARTIAL") {
      io.to(roomName).emit("palette:state", res.palette);
    }
  };

  const emitFollowupAsync = (roomName, userId, triggerAnswer = null) => {
    // Non-blocking async FollowupAgent execution (never stalls audio/transcription).
    Promise.resolve()
      .then(() => interviewController.generateFollowups(roomName, userId, triggerAnswer))
      .then((followupResult) => {
        if (!followupResult) return;
        if (Array.isArray(followupResult.addedFollowups) && followupResult.addedFollowups.length > 0) {
          io.to(roomName).emit("followup:generated", {
            roomName,
            parentQuestionId: followupResult.parentQuestionId || null,
            followups: followupResult.addedFollowups,
            palette: followupResult.palette,
          });
          io.to(roomName).emit("palette:state", followupResult.palette);
          io.to(roomName).emit("ai-suggested-questions", {
            questions: followupResult.questions,
            palette: followupResult.palette,
            meta: followupResult.meta,
          });
        }
      })
      .catch((err) => {
        console.error("Async FollowupAgent error:", err);
      });
  };

  const makeHandlers = (roomName) => ({
    onInterviewerFinal: async (finalTranscript, meta) => {
      if (!interviewController.hasSession(roomName)) return;
      const result = await interviewController.processInterviewerSpeech(roomName, finalTranscript, {
        ...meta,
        userId: socket.ownerUserId || socket.userId,
        speakerId: meta.speakerId || socket.participantId || socket.id,
        speaker_id: meta.speaker_id || meta.participantId || socket.participantId || socket.id,
        speakerName: meta.speakerName || socket.userName || null,
      });
      if (result?.type === "DUPLICATE" || result?.type === "EMPTY") return;

      // Always broadcast finalized interviewer utterance immediately (dual transcript stream A).
      if (result?.utterance) {
        io.to(roomName).emit("interviewer:transcript", { roomName, utterance: result.utterance });
      }
      emitQuestionEvents(roomName, result);

      // Process any concurrent queued results in chronological order.
      if (Array.isArray(result?.queuedResults)) {
        for (const qr of result.queuedResults) {
          if (qr?.utterance) {
            io.to(roomName).emit("interviewer:transcript", { roomName, utterance: qr.utterance });
          }
          emitQuestionEvents(roomName, qr);
        }
      }
    },
    onIntervieweeFinal: async (finalTranscript, meta) => {
      if (!interviewController.hasSession(roomName)) return;
      const capture = interviewController.captureIntervieweeUtterance(roomName, finalTranscript, {
        ...meta,
        userId: socket.userId,
        speakerId: meta.speakerId || socket.participantId || socket.id,
        speaker_id: meta.speaker_id || meta.participantId || socket.participantId || socket.id,
        speakerName: meta.speakerName || socket.userName || null,
      });
      if (capture?.duplicate || !capture?.stored) return;

      // Always broadcast finalized raw interviewee utterance immediately (dual transcript stream B).
      io.to(roomName).emit("interviewee:transcript", { roomName, utterance: capture.utterance });

      if (!capture.orphan) {
        io.to(roomName).emit("answer:captured", {
          roomName,
          questionId: capture.questionId,
          utteranceId: capture.utterance?.utterance_id,
        });
        // Trigger FollowupAgent asynchronously (does NOT block interview or replace active question).
        emitFollowupAsync(roomName, socket.ownerUserId || socket.userId, capture.utterance);
      } else {
        io.to(roomName).emit("answer:orphan", { roomName, utteranceId: capture.utterance?.utterance_id });
      }
    },
  });

  function clearDeepgramReconnect(socketId) {
    const timer = deepgramReconnectTimers.get(socketId);
    if (timer) clearTimeout(timer);
    deepgramReconnectTimers.delete(socketId);
  }

  function teardownDeepgram(socketId, { notify = false } = {}) {
    clearDeepgramReconnect(socketId);
    deepgramReconnectAttempts.delete(socketId);
    const connection = deepgramConnections.get(socketId);
    if (connection) {
      try { connection.finish(); } catch (e) { console.warn("Deepgram finish error:", e?.message || e); }
      deepgramConnections.delete(socketId);
    }
    if (notify) socket.emit("deepgram:status", { status: "closed" });
  }

  function connectDeepgram(roomName, role, userId, participantId, { force = false } = {}) {
    const existing = deepgramConnections.get(socket.id);
    if (existing && !force) {
      if (typeof existing.isOpen === "function" && existing.isOpen()) return existing;
      if (typeof existing.isConnecting === "function" && existing.isConnecting()) return existing;
      // Keep disabled stub to avoid spamming errors/logs when key is missing.
      if (existing.__disabled) return existing;
      try { existing.finish(); } catch {}
      deepgramConnections.delete(socket.id);
    } else if (existing && force) {
      // Don't thrash a healthy/connecting connection on forced reconnect.
      if (typeof existing.isOpen === "function" && existing.isOpen()) return existing;
      if (typeof existing.isConnecting === "function" && existing.isConnecting()) return existing;
      try { existing.finish(); } catch {}
      deepgramConnections.delete(socket.id);
    }

    if (!process.env.DEEPGRAM_API_KEY) {
      console.warn(`Deepgram unavailable for ${socket.id}: DEEPGRAM_API_KEY missing`);
      socket.emit("deepgram:error", { status: "error", message: "DEEPGRAM_API_KEY is not configured on the server." });
      socket.emit("deepgram:status", { status: "error", reason: "missing_api_key" });
      const disabled = { isOpen: () => false, isConnecting: () => false, send: () => false, finish: () => {}, __disabled: true };
      deepgramConnections.set(socket.id, disabled);
      return disabled;
    }

    const handlers = makeHandlers(roomName);
    let connection;
    connection = createDeepgramConnection(
      socket,
      roomName,
      role,
      { speakerId: socket.id, participantId: participantId || null, userId },
      async (payload) => {
        try {
          await transcriptService.handleTranscript({
            roomName: payload.roomName,
            role: payload.role,
            transcript: payload.transcript,
            isUtteranceEnd: payload.isUtteranceEnd,
            speechFinal: payload.speechFinal,
            meta: payload.meta || {},
            handlers,
          });
        } catch (err) {
          console.error("Transcript pipeline error:", err);
        }
      },
      (state) => {
        if (!state) return;
        if (state.status === "open") {
          clearDeepgramReconnect(socket.id);
          deepgramReconnectAttempts.delete(socket.id);
          socket.emit("deepgram:status", { status: "open", roomName, role });
          return;
        }
        // Drop dead connection so the next pcm-data frame can recreate it.
        const current = deepgramConnections.get(socket.id);
        if (current === connection) {
          deepgramConnections.delete(socket.id);
        }
        socket.emit("deepgram:status", { status: state.status, reason: state.reason || null });
        if (state.status === "error" || state.status === "closed") {
          const reason = String(state.reason || "");
          const fatal = reason.includes("missing_api_key") || reason.includes("DEEPGRAM_API_KEY");
          // Reconnect with backoff; stop after repeated handshake/close failures.
          if (!fatal && socket.connected && socket.roomName && !deepgramReconnectTimers.has(socket.id)) {
            const attempts = (deepgramReconnectAttempts.get(socket.id) || 0) + 1;
            deepgramReconnectAttempts.set(socket.id, attempts);
            if (attempts > 5) {
              console.error(`Deepgram reconnect limit reached for ${socket.id}: ${reason}`);
              socket.emit("deepgram:error", { status: "error", message: `Deepgram connection failed: ${reason || "unknown error"}` });
              return;
            }
            const delay = Math.min(1000 * attempts, 5000);
            const timer = setTimeout(() => {
              deepgramReconnectTimers.delete(socket.id);
              if (!socket.connected || !socket.roomName) return;
              if (deepgramConnections.has(socket.id)) return;
              connectDeepgram(socket.roomName, socket.role, socket.userId, socket.participantId, { force: true });
            }, delay);
            deepgramReconnectTimers.set(socket.id, timer);
          }
        }
      }
    );

    if (connection) deepgramConnections.set(socket.id, connection);
    return connection;
  }

  socket.on("joinMeeting", async (data) => {
    const { roomName: rawRoomName, userName: rawUserName, email, role: rawRole, participantId, roleProfile } = data || {};
    const userId = socket.userId;
    if (!userId) {
      socket.emit("error", { message: "Authentication required to join a room." });
      return;
    }

    // Enforce server-signed room_socket claims when present so interviewers/guests cannot spoof room or role.
    if (
      socket.isRoomSocket &&
      rawRoomName &&
      String(rawRoomName).trim().toLowerCase() !== socket.verifiedRoomName.trim().toLowerCase()
    ) {
      console.warn(
        `joinMeeting room mismatch rejected: socket=${socket.id} verified=${socket.verifiedRoomName} requested=${rawRoomName}`
      );
      socket.emit("error", {
        message: "Socket token is scoped to a different room. Please reconnect.",
        code: "ROOM_TOKEN_MISMATCH",
      });
      return;
    }

    const isPracticeRoom = !socket.isRoomSocket && String(rawRole || "").toLowerCase() === "practice";
    const roomName = socket.isRoomSocket ? socket.verifiedRoomName : rawRoomName;
    const normalizedRole = socket.isRoomSocket
      ? socket.verifiedRole
      : (isPracticeRoom
          ? "practice"
          : (String(rawRole || "").toLowerCase() === "interviewer" ? "interviewer" : "interviewee"));
    const userName = rawUserName || socket.verifiedName || "";
    const resolvedParticipantId = socket.isRoomSocket
      ? (socket.verifiedParticipantId || participantId || `${normalizedRole}_${userId}`)
      : (participantId || `${normalizedRole}_${userId}`);

    if (!roomName || !normalizedRole) {
      socket.emit("error", { message: "roomName and role are required to join meeting." });
      return;
    }
    if (isPracticeRoom && !userName) {
      socket.emit("error", { message: "Name is required to join a practice room." });
      return;
    }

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
      const keyOwnerId = socket.ownerUserId || (normalizedRole === "interviewee" ? userId : null);
      if (keyOwnerId) {
        await primeApiKey(keyOwnerId);
      }
    }

    // Leave prior room if socket switches rooms.
    if (socket.roomName && socket.roomName !== roomName) {
      socket.leave(socket.roomName);
    }

    socket.join(roomName);
    socket.roomName = roomName;
    socket.role = normalizedRole;
    socket.userName = userName;
    socket.participantId = resolvedParticipantId;
    socket.isPracticeRoom = isPracticeRoom;
    console.log(`joinMeeting: socket=${socket.id} room=${roomName} role=${normalizedRole} user=${userId} participant=${resolvedParticipantId}`);

    if (!isPracticeRoom) {
      const keyOwnerId = socket.ownerUserId || (normalizedRole === "interviewee" ? userId : null);
      interviewController.initSession(
        roomName,
        keyOwnerId,
        typeof roleProfile === "string" ? roleProfile : "general"
      );
      if (roleProfile) interviewController.setRoleProfile(roomName, roleProfile);

      interviewController.registerParticipant(roomName, {
        participantId: resolvedParticipantId,
        userId,
        socketId: socket.id,
        userName,
        email,
        role: normalizedRole,
      });
    }

    if (!activeUsers.has(roomName)) activeUsers.set(roomName, []);
    const roomUsers = activeUsers.get(roomName);
    // Deduplicate reconnecting users by socketId or (userId + participantId + role).
    const existingIdx = roomUsers.findIndex(
      (u) => u.socketId === socket.id || (u.userId === userId && u.participantId === resolvedParticipantId && u.role === normalizedRole)
    );
    const userRecord = { socketId: socket.id, userId, userName, email, role: normalizedRole, participantId: resolvedParticipantId };
    if (existingIdx !== -1) roomUsers[existingIdx] = userRecord;
    else roomUsers.push(userRecord);

    if (!isPracticeRoom) connectDeepgram(roomName, normalizedRole, userId, resolvedParticipantId);
    if (!isPracticeRoom) socket.emit("chat:history", roomChatHistory.get(roomName) || []);

    const usersInRoom = activeUsers.get(roomName);
    io.to(roomName).emit("userJoined", {
      userName,
      email,
      totalUsers: usersInRoom.length,
      users: usersInRoom,
    });

    if (isPracticeRoom) {
      socket.emit("practice:state", impromptuRoomService.getState(roomName));
      return;
    }

    // Reconnection sync: immediately send authoritative palette, active question, and dual transcripts.
    const paletteState = interviewController.getPaletteState(roomName);
    const transcripts = interviewController.getTranscripts(roomName);
    socket.emit("palette:state", paletteState);
    if (paletteState.activeQuestion) {
      socket.emit("question:active", { roomName, question: paletteState.activeQuestion });
      socket.emit("question:detected", {
        type: "QUESTION",
        roomName,
        questionId: paletteState.activeQuestion.id,
        question: paletteState.activeQuestion.text,
        category: paletteState.activeQuestion.category,
        isEvaluable: true,
        ambiguous: Boolean(paletteState.activeQuestion.ambiguous),
      });
    }
    socket.emit("transcript:sync", {
      roomName,
      interviewer_transcript: transcripts.interviewer_transcript,
      interviewee_transcript: transcripts.interviewee_transcript,
      palette: paletteState,
    });

    // Send initial question palette suggestions to interviewer (no LLM unless active question + answer).
    if (normalizedRole === "interviewer") {
      try {
        socket.emit("ai-suggested-questions", interviewController.buildSuggestions(roomName));
      } catch (err) {
        console.error("Error sending initial AI suggestions on join:", err);
      }
    }
  });

  const sendChatHistory = () => {
    const roomName = socket.roomName;
    if (!roomName || socket.isPracticeRoom || !socket.rooms.has(roomName)) return;
    socket.emit("chat:history", roomChatHistory.get(roomName) || []);
  };

  socket.on("chat:history:request", sendChatHistory);

  socket.on("chat:send", (payload = {}, acknowledge) => {
    const respond = typeof acknowledge === "function" ? acknowledge : () => {};
    const roomName = socket.roomName;
    if (!roomName || socket.isPracticeRoom || !socket.rooms.has(roomName)) {
      respond({ ok: false, error: "Join an interview room before sending a message." });
      return;
    }

    const text = typeof payload?.text === "string" ? payload.text.trim() : "";
    if (!text) {
      respond({ ok: false, error: "Message cannot be empty." });
      return;
    }
    if (text.length > 2000) {
      respond({ ok: false, error: "Messages must be 2000 characters or fewer." });
      return;
    }

    const message = {
      id: randomUUID(),
      text,
      senderName: socket.userName || "Participant",
      role: socket.role,
      participantId: socket.participantId || null,
      sentAt: new Date().toISOString(),
    };
    const history = roomChatHistory.get(roomName) || [];
    history.push(message);
    roomChatHistory.set(roomName, history.slice(-100));
    io.to(roomName).emit("chat:message", message);
    respond({ ok: true });
  });

  // Manual interviewer transcript input (authorized interviewers only) goes through same dual-transcript pipeline.
  socket.on("interviewer:transcript", async ({ roomName, transcript, utterance_id, eventId } = {}) => {
    if (socket.isPracticeRoom) return;
    const targetRoom = socket.roomName || roomName;
    if (!targetRoom || socket.role !== "interviewer") {
      socket.emit("error", { message: "Only authenticated interviewers can submit interviewer transcripts." });
      return;
    }
    if (roomName && socket.roomName && roomName !== socket.roomName) {
      socket.emit("error", { message: "Cross-room transcript submission denied." });
      return;
    }
    const handlers = makeHandlers(targetRoom);
    const nowIso = new Date().toISOString();
    await handlers.onInterviewerFinal(String(transcript || ""), {
      utterance_id: utterance_id || eventId || undefined,
      speakerId: socket.participantId || socket.id,
      speaker_id: socket.participantId || socket.id,
      speakerName: socket.userName || null,
      participantId: socket.participantId || null,
      userId: socket.userId,
      receivedAt: nowIso,
      endedAt: nowIso,
      timestamp: nowIso,
      source: "manual",
    });
  });

  // Question Palette control events (interviewer retains authoritative control).
  socket.on("question:select", (payload = {}) => {
    const targetRoom = socket.roomName;
    if (!targetRoom || socket.role !== "interviewer") {
      socket.emit("error", { message: "Only interviewers can select the active question." });
      return;
    }
    const res = interviewController.selectQuestion(targetRoom, payload, {
      speaker_id: socket.participantId || socket.id,
      speakerId: socket.participantId || socket.id,
      speakerName: socket.userName || null,
      participantId: socket.participantId || null,
      userId: socket.userId,
    });
    if (!res.ok) {
      socket.emit("error", { message: `Unable to select question: ${res.reason}` });
      return;
    }
    if (res.completedQuestion) {
      io.to(targetRoom).emit("question:completed", { roomName: targetRoom, question: res.completedQuestion, reason: "manual_select" });
    }
    if (res.activeQuestion) {
      io.to(targetRoom).emit("question:active", { roomName: targetRoom, question: res.activeQuestion });
      io.to(targetRoom).emit("question:detected", {
        type: "QUESTION",
        roomName: targetRoom,
        questionId: res.activeQuestion.id,
        question: res.activeQuestion.text,
        category: res.activeQuestion.category,
        isEvaluable: true,
        ambiguous: false,
      });
    }
    io.to(targetRoom).emit("palette:state", res.palette);
    io.to(targetRoom).emit("ai-suggested-questions", interviewController.buildSuggestions(targetRoom));
  });

  socket.on("question:complete", ({ questionId } = {}) => {
    const targetRoom = socket.roomName;
    if (!targetRoom || socket.role !== "interviewer") {
      socket.emit("error", { message: "Only interviewers can complete questions." });
      return;
    }
    const res = interviewController.completeQuestion(targetRoom, questionId || null);
    if (!res.ok) return;
    io.to(targetRoom).emit("question:completed", { roomName: targetRoom, question: res.completedQuestion, reason: "manual_complete" });
    io.to(targetRoom).emit("palette:state", res.palette);
    io.to(targetRoom).emit("ai-suggested-questions", interviewController.buildSuggestions(targetRoom));
  });

  socket.on("question:dismiss", ({ questionId } = {}) => {
    const targetRoom = socket.roomName;
    if (!targetRoom || socket.role !== "interviewer") {
      socket.emit("error", { message: "Only interviewers can dismiss questions." });
      return;
    }
    if (!questionId) return;
    const res = interviewController.dismissQuestion(targetRoom, questionId);
    if (!res.ok) return;
    io.to(targetRoom).emit("palette:state", res.palette);
    io.to(targetRoom).emit("ai-suggested-questions", interviewController.buildSuggestions(targetRoom));
  });

  socket.on("pcm-data", (data) => {
    try {
      if (socket.isElevatorRoom || socket.isPracticeRoom) return;
      if (!data || !data.pcm) return;
      const pcmArray = Array.isArray(data.pcm)
        ? data.pcm
        : ArrayBuffer.isView(data.pcm)
          ? Array.from(data.pcm)
          : null;
      if (!pcmArray || pcmArray.length === 0) return;
      // Basic sanity cap (~2s of 16kHz mono) to avoid malformed payloads.
      if (pcmArray.length > 32000) {
        console.warn("Dropping oversized PCM frame:", pcmArray.length);
        return;
      }

      // Pin room and role to authenticated socket session (ignore client-spoofed role/room).
      const roomName = socket.roomName;
      const role = socket.role;
      if (!roomName || !role) return;

      let connection = deepgramConnections.get(socket.id);
      if (!connection) {
        if (!deepgramReconnectTimers.has(socket.id)) {
          connection = connectDeepgram(roomName, role, socket.userId, socket.participantId || data.participantId);
        } else {
          return;
        }
      }
      if (socket.participantId == null && data?.participantId) {
        socket.participantId = data.participantId;
      }
      if (data?.sampleRate && socket.sampleRate !== data.sampleRate) {
        socket.sampleRate = data.sampleRate;
        if (data.sampleRate !== 16000) {
          console.warn(`PCM sampleRate ${data.sampleRate} for ${socket.id} (Deepgram expects 16000)`);
        }
      }

      if (connection && typeof connection.send === "function") {
        const int16 = Int16Array.from(pcmArray);
        const ok = connection.send(Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength));
        if (ok !== false) {
          socket.__pcmFrames = (socket.__pcmFrames || 0) + 1;
          if (socket.__pcmFrames === 1 || socket.__pcmFrames % 100 === 0) {
            console.log(`PCM frames received (${socket.id}): ${socket.__pcmFrames}, last=${int16.length} samples`);
          }
        }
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

  const isPracticeRoomMember = (roomName) => Boolean(
    socket.isPracticeRoom &&
    roomName &&
    socket.rooms.has(roomName) &&
    activeUsers.get(roomName)?.some((user) => user.socketId === socket.id)
  );

  const serializePracticeReview = (review) => ({
    id: String(review._id),
    turnId: review.turnId,
    reviewerName: review.reviewerName,
    ratings: review.ratings,
    comment: review.comment,
    submittedAt: review.updatedAt || review.createdAt,
  });

  socket.on("practice:reviews:request", async () => {
    const roomName = socket.roomName;
    if (!isPracticeRoomMember(roomName)) return;
    const state = impromptuRoomService.getState(roomName);
    if (!state.turnId || !state.speaker) return;

    try {
      if (state.speaker.userId === socket.userId) {
        const reviews = await PracticeReview.find({ roomName, turnId: state.turnId })
          .sort({ createdAt: 1 })
          .lean();
        socket.emit("practice:review:list", {
          turnId: state.turnId,
          reviews: reviews.map(serializePracticeReview),
        });
      } else if (state.phase === "complete") {
        const review = await PracticeReview.findOne({
          roomName,
          turnId: state.turnId,
          reviewerUserId: socket.userId,
        }).lean();
        socket.emit("practice:review:mine", {
          turnId: state.turnId,
          review: review ? {
            ratings: review.ratings,
            comment: review.comment,
          } : null,
        });
      }
    } catch (error) {
      console.error("Could not load Impromptu reviews:", error);
      socket.emit("practice:error", { message: "Could not load turn reviews." });
    }
  });

  socket.on("practice:review:submit", async (payload = {}, acknowledge) => {
    const respond = typeof acknowledge === "function" ? acknowledge : () => {};
    const roomName = socket.roomName;
    if (!isPracticeRoomMember(roomName)) {
      respond({ ok: false, error: "Join an Impromptu room before submitting a review." });
      return;
    }

    const state = impromptuRoomService.getState(roomName);
    if (
      state.phase !== "complete" ||
      !state.turnId ||
      !state.speaker ||
      payload?.turnId !== state.turnId
    ) {
      respond({ ok: false, error: "This turn is no longer accepting reviews." });
      return;
    }
    if (state.speaker.userId === socket.userId) {
      respond({ ok: false, error: "You cannot review your own turn." });
      return;
    }

    const ratings = payload?.ratings;
    const criteria = ["clarity", "confidence", "content", "pacing"];
    if (!ratings || criteria.some((criterion) => !Number.isInteger(ratings[criterion]) || ratings[criterion] < 1 || ratings[criterion] > 5)) {
      respond({ ok: false, error: "Rate each category from 1 to 5." });
      return;
    }
    const comment = typeof payload?.comment === "string" ? payload.comment.trim() : "";
    if (comment.length > 500) {
      respond({ ok: false, error: "Comments must be 500 characters or fewer." });
      return;
    }

    try {
      const review = await PracticeReview.findOneAndUpdate(
        { roomName, turnId: state.turnId, reviewerUserId: socket.userId },
        {
          $set: {
            speakerUserId: state.speaker.userId,
            speakerName: state.speaker.userName,
            topic: state.topic?.text || "",
            reviewerName: socket.userName || "Participant",
            ratings,
            comment,
          },
        },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
      );
      const reviewPayload = serializePracticeReview(review);
      const speakerStillInRoom = activeUsers.get(roomName)?.some(
        (user) => user.socketId === state.speaker.socketId && user.userId === state.speaker.userId
      );
      if (speakerStillInRoom) {
        io.to(state.speaker.socketId).emit("practice:review:new", reviewPayload);
      }
      respond({ ok: true });
    } catch (error) {
      console.error("Could not save Impromptu review:", error);
      respond({ ok: false, error: "Could not save your review. Please try again." });
    }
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

  socket.on("refresh-suggestions", async () => {
    if (socket.isPracticeRoom) return;
    const targetRoom = socket.roomName;
    if (!targetRoom || socket.role !== "interviewer") return;
    try {
      emitFollowupAsync(targetRoom, socket.ownerUserId || socket.userId);
      io.to(targetRoom).emit("palette:state", interviewController.getPaletteState(targetRoom));
      io.to(targetRoom).emit("ai-suggested-questions", interviewController.buildSuggestions(targetRoom));
    } catch (err) {
      console.error("Error refreshing AI suggestions:", err);
    }
  });

  socket.on("endInterview", async ({ roomName } = {}) => {
    if (socket.isPracticeRoom) return;
    const targetRoom = socket.roomName || roomName;
    if (!targetRoom) return;
    const ownerId = interviewController.getInterviewOwner(targetRoom);
    if (socket.role !== "interviewer" && String(socket.userId) !== String(ownerId)) {
      socket.emit("error", { message: "Only an interviewer or room owner can end the interview." });
      return;
    }
    try {
      const existingSession = interviewController.getSession(targetRoom);
      if (existingSession.status === "completed") {
        io.to(targetRoom).emit("interview:completed", {
          roomName: targetRoom,
          completedAt: existingSession.completedAt || existingSession.endedAt,
          alreadyCompleted: true,
        });
        io.to(targetRoom).emit("interview:ended", { roomName: targetRoom, endedAt: existingSession.endedAt });
        return;
      }

      // Flush pending transcripts for room before finalizing.
      const handlers = makeHandlers(targetRoom);
      await transcriptService.flushAllForRoom(targetRoom, handlers);
      const finalized = interviewController.finalizeSession(targetRoom);
      const doc = finalized.doc || finalized;

      if (finalized.closedActive) {
        io.to(targetRoom).emit("question:completed", {
          roomName: targetRoom,
          question: finalized.closedActive,
          reason: "session_end",
        });
      }

      // Persist complete dual-transcript session immediately (FeedbackAgent runs post-interview).
      await interviewController.persistSession(targetRoom);

      const paletteState = interviewController.getPaletteState(targetRoom);
      io.to(targetRoom).emit("palette:state", paletteState);
      io.to(targetRoom).emit("interview:completed", {
        roomName: targetRoom,
        completedAt: doc.completedAt,
        endedAt: doc.endedAt,
        counts: doc.counts,
      });
      // Backward compatibility for existing listeners.
      io.to(targetRoom).emit("interview:ended", { roomName: targetRoom, endedAt: doc.endedAt });
    } catch (err) {
      console.error("Error ending interview:", err);
      socket.emit("error", { message: "Failed to end interview cleanly." });
    }
  });

  socket.on("leaveMeeting", async (data, ack) => {
    const cb = typeof data === "function" ? data : (typeof ack === "function" ? ack : null);
    const { roomName, userName } = (data && typeof data === "object") ? data : {};
    const targetRoom = socket.roomName || roomName;
    const role = String(socket.role || (data && typeof data === "object" ? data.role : "") || "interviewee").toLowerCase();

    try {
      if (targetRoom && interviewController.hasSession(targetRoom)) {
        const handlers = makeHandlers(targetRoom);
        // Flush only this speaker's pending buffer while the session is still live.
        await transcriptService.flushSpeaker(targetRoom, role, socket.participantId || socket.id, handlers);
        interviewController.markParticipantLeft(targetRoom, socket.id);
        await interviewController.persistSession(targetRoom);
      } else if (targetRoom) {
        transcriptService.clearSpeaker(targetRoom, role, socket.participantId || socket.id);
      }

      if (targetRoom && activeUsers.has(targetRoom)) {
        const users = activeUsers.get(targetRoom);
        const index = users.findIndex((u) => u.socketId === socket.id);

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
            roomChatHistory.delete(targetRoom);
            impromptuRoomService.removeRoom(targetRoom);
            console.log(` Room ${targetRoom} is now empty, removed from tracking`);
          } else {
            console.log(` Room ${targetRoom} now has ${users.length} users`);
          }
        }
      }
      if (targetRoom) {
        socket.leave(targetRoom);
      }
      if (socket.roomName === targetRoom) {
        socket.roomName = null;
        socket.role = null;
        socket.participantId = null;
        socket.isPracticeRoom = false;
      }
      teardownDeepgram(socket.id);
      cb?.({ flushed: true });
    } catch (err) {
      console.error("leaveMeeting error:", err);
      cb?.({ flushed: false });
    }
  });

  socket.on("disconnect", async () => {
    if (socket.isElevatorRoom) return;
    console.log("User Disconnected:", socket.id);

    // Flush only this socket's own buffers (do NOT resurrect cleared/completed rooms).
    const roomsToFlush = [...activeUsers.entries()]
      .filter(([, users]) => users.some((u) => u.socketId === socket.id))
      .map(([roomName]) => roomName);

    for (const roomName of roomsToFlush) {
      const role = String(socket.role || "interviewee").toLowerCase();
      if (!interviewController.hasSession(roomName)) {
        transcriptService.clearSpeaker(roomName, role, socket.participantId || socket.id);
        continue;
      }
      const handlers = makeHandlers(roomName);
      try {
        await transcriptService.flushSpeaker(roomName, role, socket.participantId || socket.id, handlers);
        interviewController.markParticipantLeft(roomName, socket.id);
      } catch (err) {
        console.error("Flush on disconnect error:", err);
      }
    }

    teardownDeepgram(socket.id);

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
          roomChatHistory.delete(roomName);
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

// Not used in live flow (manual debug). Routed through InterviewController palette state machine.
app.post("/interview/select-question", (req, res) => {
  try {
    const { roomName, question, questionId } = req.body;
    if (!roomName || (!question && !questionId)) {
      return res.status(400).json({ success: false, message: "roomName and question (or questionId) are required" });
    }
    interviewController.initSession(roomName);
    const result = interviewController.selectQuestion(
      roomName,
      questionId ? { questionId } : { text: String(question), category: "technical" },
      { speaker_id: "manual", speakerId: "manual", userId: socketSafeUser(req) }
    );
    if (!result.ok) {
      return res.status(404).json({ success: false, message: result.reason });
    }
    io.to(roomName).emit("question:active", { roomName, question: result.activeQuestion });
    io.to(roomName).emit("palette:state", result.palette);
    return res.status(200).json({ success: true, activeQuestion: result.activeQuestion, palette: result.palette });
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
app.use("/elevator", elevatorRoutes);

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


import mongoose from "mongoose";

import Room from "../models/Room.js";
import ElevatorSession from "../models/ElevatorSession.js";

import elevatorTopicGeneratorService from "./ElevatorTopicGeneratorService.js";
import elevatorPitchEvaluatorService from "./ElevatorPitchEvaluatorService.js";
import elevatorTranscriptionService from "./ElevatorTranscriptionService.js";

const PERSIST_FIELDS = [
  "creatorUserId",
  "hostUserId",
  "config",
  "status",
  "topicGeneration",
  "topicsGeneratedAt",
  "participants",
  "speakingOrder",
  "topics",
  "currentRound",
  "currentTurnIndex",
  "turns",
  "startedAt",
  "completedAt",
];

const VALID_STATUSES = new Set([
  "waiting",
  "topics_ready",
  "active",
  "completed",
]);

const MAX_TRANSCRIPT_LENGTH = 12000;
const TIMER_TICK_MS = 1000;
const TRANSCRIPT_SETTLE_MS = 450;

class ElevatorRoomService {
  constructor() {
    this.sessions = new Map();
    this.timers = new Map();
    this.queues = new Map();
    this.completing = new Set();
    this.pendingEvaluations = new Map();
  }

  // --------------------------------------------------
  // Validation and authorization
  // --------------------------------------------------

  _normalizeId(value) {
    return value == null ? "" : String(value).trim();
  }

  _validRoomName(roomName) {
    return (
      typeof roomName === "string" &&
      roomName.trim().length > 0 &&
      roomName.length <= 100
    );
  }

  _validParticipantId(participantId) {
    return (
      typeof participantId === "string" &&
      participantId.trim().length > 0 &&
      participantId.length <= 128
    );
  }

  _isHost(session, actor) {
    if (!session || !actor?.userId) return false;

    return (
      this._normalizeId(actor.userId) ===
      this._normalizeId(session.creatorUserId)
    );
  }

  _authorizeHost(session, actor) {
    return this._isHost(session, actor);
  }

  _authorizeParticipant(session, participantId, actor) {
    if (!session || !actor?.userId) return false;

    const participant = session.participants.find(
      (item) => item.participantId === participantId
    );

    return Boolean(
      participant &&
      this._normalizeId(participant.userId) ===
        this._normalizeId(actor.userId)
    );
  }

  _error(message) {
    return { ok: false, reason: message };
  }

  // --------------------------------------------------
  // Per-room serialization
  // --------------------------------------------------

  _queue(roomName, task) {
    const previous =
      this.queues.get(roomName) || Promise.resolve();

    const next = previous.then(task, task);

    this.queues.set(
      roomName,
      next.catch(() => {})
    );

    return next;
  }

  // --------------------------------------------------
  // Session initialization and persistence
  // --------------------------------------------------

  _emptySession(roomName, room) {
    const creatorUserId = this._normalizeId(room.creator);

    return {
      roomName,
      creatorUserId,
      hostUserId: creatorUserId,

      config: {
        pitchCategory:
          room.elevatorConfig?.pitchCategory || "Random Category",

        difficulty:
          room.elevatorConfig?.difficulty || "Intermediate",

        speakingDuration:
          Number(room.elevatorConfig?.speakingDuration) || 60,

        rounds:
          Number(room.elevatorConfig?.rounds) || 1,

        maxParticipants:
          Number(room.maxInterviewers) || 5,
      },

      status: "waiting",

      topicGeneration: 0,
      topicsGeneratedAt: null,

      participants: [],
      speakingOrder: [],
      topics: [],

      currentRound: 0,
      currentTurnIndex: -1,

      turns: [],

      startedAt: null,
      completedAt: null,

      turnRunning: false,
      turnEndsAt: null,
      turnStartedAtMs: null,
    };
  }

  async loadSession(roomName) {
    if (!this._validRoomName(roomName)) return null;

    if (this.sessions.has(roomName)) {
      return this.sessions.get(roomName);
    }

    return this._queue(roomName, async () => {
      if (this.sessions.has(roomName)) {
        return this.sessions.get(roomName);
      }

      const room = await Room.findOne({
        name: roomName,
      }).lean();

      if (!room || room.roomType !== "elevator") {
        return null;
      }

      const doc = await ElevatorSession.findOne({
        roomName,
      }).lean();

      const session = {
        ...this._emptySession(roomName, room),
        ...(doc || {}),
        roomName,
      };

      if (!VALID_STATUSES.has(session.status)) {
        session.status = "waiting";
      }

      session.participants = Array.isArray(session.participants)
        ? session.participants
        : [];

      session.speakingOrder = Array.isArray(session.speakingOrder)
        ? session.speakingOrder
        : [];

      session.topics = Array.isArray(session.topics)
        ? session.topics
        : [];

      session.turns = Array.isArray(session.turns)
        ? session.turns
        : [];

      // Recover a running turn after a server restart.
      // The original start time is persisted on the turn.
      session.turnRunning = false;
      session.turnEndsAt = null;
      session.turnStartedAtMs = null;

      const currentTurn = this._currentTurn(session);

      if (
        session.status === "active" &&
        currentTurn?.status === "in_progress" &&
        currentTurn.startedAt
      ) {
        const startedAt = new Date(currentTurn.startedAt).getTime();

        if (Number.isFinite(startedAt)) {
          session.turnStartedAtMs = startedAt;

          session.turnEndsAt =
            startedAt + currentTurn.speakingDuration * 1000;

          session.turnRunning = true;
        }
      }

      this.sessions.set(roomName, session);

      return session;
    });
  }

  async persist(roomName) {
    const session = this.sessions.get(roomName);

    if (!session) return;

    const payload = {};

    for (const field of PERSIST_FIELDS) {
      payload[field] = session[field];
    }

    await ElevatorSession.findOneAndUpdate(
      { roomName },
      { $set: payload },
      {
        upsert: true,
        new: true,
        runValidators: true,
      }
    );
  }

  // --------------------------------------------------
  // Timer management
  // --------------------------------------------------

  _timer(roomName) {
    let entry = this.timers.get(roomName);

    if (!entry) {
      entry = {
        tick: null,
        expiry: null,
        turnId: null,
      };

      this.timers.set(roomName, entry);
    }

    return entry;
  }

  _stopTimers(roomName) {
    const entry = this.timers.get(roomName);

    if (!entry) return;

    if (entry.tick) {
      clearInterval(entry.tick);
    }

    if (entry.expiry) {
      clearTimeout(entry.expiry);
    }

    this.timers.delete(roomName);
  }

  _timerState(session) {
    const active = Boolean(
      session?.turnRunning &&
      session?.turnEndsAt
    );

    const serverNow = Date.now();

    return {
      active,

      endsAt: active
        ? session.turnEndsAt
        : null,

      serverNow,

      secondsLeft: active
        ? Math.max(
            0,
            Math.ceil(
              (session.turnEndsAt - serverNow) / 1000
            )
          )
        : 0,
    };
  }

  _scheduleTimerForSession(session, io, turn) {
    this._stopTimers(session.roomName);

    if (!session.turnRunning || !session.turnEndsAt) {
      return;
    }

    const entry = this._timer(session.roomName);

    entry.turnId = turn.turnId;

    const endsAt = session.turnEndsAt;
    const turnId = turn.turnId;

    entry.tick = setInterval(() => {
      const current = this.sessions.get(session.roomName);

      if (
        !current ||
        !current.turnRunning ||
        current.turnEndsAt !== endsAt ||
        this._currentTurn(current)?.turnId !== turnId
      ) {
        this._stopTimers(session.roomName);
        return;
      }

      io?.to(session.roomName).emit(
        "elevator:timer-update",
        {
          roomName: session.roomName,
          turnId,
          participantId: turn.participantId,
          round: turn.round,
          timer: this._timerState(current),
        }
      );
    }, TIMER_TICK_MS);

    entry.expiry = setTimeout(async () => {
      const current = this.sessions.get(session.roomName);

      if (
        !current ||
        !current.turnRunning ||
        current.turnEndsAt !== endsAt ||
        this._currentTurn(current)?.turnId !== turnId
      ) {
        return;
      }

      try {
        await this.finishPitch(
          session.roomName,
          turn.participantId,
          io,
          "timeout"
        );
      } catch (error) {
        console.error(
          "Elevator timer expiry error:",
          error
        );
      }
    }, Math.max(0, endsAt - Date.now()));
  }

  // --------------------------------------------------
  // Turn and topic helpers
  // --------------------------------------------------

  _currentTurn(session) {
    if (!session || session.currentTurnIndex < 0) {
      return null;
    }

    return session.turns[session.currentTurnIndex] || null;
  }

  _topicForTurn(session, turn) {
    return (
      session.topics.find(
        (topic) =>
          topic.participantId === turn?.participantId
      ) || {
        title: turn?.topicTitle || "",
        description: turn?.topicDescription || "",
        category: session.config.pitchCategory,
        difficulty: session.config.difficulty,
      }
    );
  }

  // --------------------------------------------------
  // Public state serialization
  // --------------------------------------------------

  getPublicState(session) {
    if (!session) return null;

    const currentTurn = this._currentTurn(session);

    const topic = currentTurn
      ? this._topicForTurn(session, currentTurn)
      : null;

    const participantsById = new Map(
      session.participants.map((participant) => [
        participant.participantId,
        participant,
      ])
    );

    return {
      roomName: session.roomName,

      status: session.status,

      config: {
        pitchCategory: session.config.pitchCategory,
        difficulty: session.config.difficulty,
        speakingDuration: session.config.speakingDuration,
        rounds: session.config.rounds,
        maxParticipants: session.config.maxParticipants,
      },

      topicGeneration: session.topicGeneration,
      topicsGeneratedAt: session.topicsGeneratedAt,

      participants: session.participants.map((participant) => ({
        participantId: participant.participantId,
        name: participant.name,
        isHost: Boolean(participant.isHost),
        connected: Boolean(participant.connected),
        joinedAt: participant.joinedAt,
      })),

      speakingOrder: session.speakingOrder.map((id) => {
        const participant = participantsById.get(id);

        return {
          participantId: id,
          name: participant?.name || "",
          isHost: Boolean(participant?.isHost),
        };
      }),

      currentRound: session.currentRound,
      currentTurnIndex: session.currentTurnIndex,

      currentTurn: currentTurn
        ? {
            turnId: currentTurn.turnId,
            round: currentTurn.round,
            orderIndex: currentTurn.orderIndex,
            participantId: currentTurn.participantId,
            participantName: currentTurn.participantName,
            status: currentTurn.status,
            speakingDuration: currentTurn.speakingDuration,
            actualSeconds: currentTurn.actualSeconds,
            startedAt: currentTurn.startedAt,
            completedAt: currentTurn.completedAt,
            completionReason: currentTurn.completionReason,

            topicTitle: topic.title,
            topicDescription: topic.description,
            category: topic.category,
            difficulty: topic.difficulty,
          }
        : null,

      turns: session.turns.map((turn) => ({
        turnId: turn.turnId,
        round: turn.round,
        orderIndex: turn.orderIndex,
        participantId: turn.participantId,
        participantName: turn.participantName,
        status: turn.status,
        speakingDuration: turn.speakingDuration,
        actualSeconds: turn.actualSeconds,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        completionReason: turn.completionReason,
        evaluation: turn.evaluation || null,
      })),

      timer: this._timerState(session),

      transcriptionAvailable:
        elevatorTranscriptionService.isAvailable(),

      startedAt: session.startedAt,
      completedAt: session.completedAt,

      serverNow: Date.now(),
    };
  }

  // --------------------------------------------------
  // Socket events
  // --------------------------------------------------

  _emitState(io, session) {
    if (!io || !session) return;

    io.to(session.roomName).emit(
      "elevator:state",
      this.getPublicState(session)
    );
  }

  _emitParticipants(io, session) {
    if (!io || !session) return;

    const state = this.getPublicState(session);

    io.to(session.roomName).emit(
      "elevator:participants",
      {
        roomName: session.roomName,
        participants: state.participants,
        speakingOrder: state.speakingOrder,
        status: session.status,
        serverNow: Date.now(),
      }
    );
  }

  _emitAssignedTopic(io, session, participant) {
    if (!io || !participant?.socketId) return;

    const topic = session.topics.find(
      (item) =>
        item.participantId === participant.participantId
    );

    if (!topic) return;

    io.to(participant.socketId).emit(
      "elevator:topic-assigned",
      {
        roomName: session.roomName,
        participantId: participant.participantId,

        topic: {
          title: topic.title,
          description: topic.description,
          category: topic.category,
          difficulty: topic.difficulty,
        },

        generation:
          topic.generation || session.topicGeneration,

        isRegeneration:
          session.topicGeneration > 1,
      }
    );
  }

  // --------------------------------------------------
  // Join and reconnect
  // --------------------------------------------------

  async join(roomName, identity, socket, io) {
    if (
      !this._validRoomName(roomName) ||
      !identity?.userId ||
      !this._validParticipantId(identity.participantId) ||
      !socket?.id
    ) {
      return this._error("Invalid participant identity.");
    }

    const session = await this.loadSession(roomName);

    if (!session) {
      return this._error("Elevator room not found.");
    }

    return this._queue(roomName, async () => {
      const userId = this._normalizeId(identity.userId);

      const isHost =
        userId === this._normalizeId(session.creatorUserId);

      const existing = session.participants.find(
        (participant) =>
          participant.participantId === identity.participantId
      );

      if (
        existing &&
        this._normalizeId(existing.userId) !== userId
      ) {
        return this._error(
          "This participant ID belongs to another user."
        );
      }

      if (session.status === "completed") {
        if (!existing) {
          return this._error(
            "This Elevator activity has already completed."
          );
        }

        socket.join(roomName);

        socket.emit(
          "elevator:state",
          this.getPublicState(session)
        );

        return {
          ok: true,
          publicState: this.getPublicState(session),
        };
      }

      const connectedCount =
        session.participants.filter(
          (participant) => participant.connected
        ).length;

      if (
        !existing &&
        !isHost &&
        connectedCount >= session.config.maxParticipants
      ) {
        return this._error(
          "This Elevator room is full."
        );
      }

      if (existing) {
        existing.socketId = socket.id;
        existing.connected = true;
        existing.name =
          identity.name || existing.name;
        existing.leftAt = null;
        existing.isHost = isHost;
      } else {
        session.participants.push({
          participantId: identity.participantId,
          userId,
          socketId: socket.id,
          name: identity.name || "Participant",
          isHost,
          connected: true,
          joinedAt: new Date(),
          leftAt: null,
        });
      }

      if (isHost) {
        session.hostUserId = userId;
      }

      // Invalidate topic assignments if the participant
      // list changes before the activity starts.
      if (
        ["waiting", "topics_ready"].includes(session.status) &&
        session.speakingOrder.length > 0 &&
        session.speakingOrder.length !==
          session.participants.filter((p) => p.connected).length
      ) {
        session.status = "waiting";
        session.topics = [];
        session.speakingOrder = [];
        session.topicGeneration = 0;
        session.topicsGeneratedAt = null;
      }

      socket.join(roomName);

      await this.persist(roomName);

      this._emitParticipants(io, session);
      this._emitState(io, session);

      const participant = session.participants.find(
        (item) =>
          item.participantId === identity.participantId
      );

      this._emitAssignedTopic(
        io,
        session,
        participant
      );

      // Restore a timer after reconnect or server restart.
      const currentTurn = this._currentTurn(session);

      if (
        session.turnRunning &&
        currentTurn &&
        !this.timers.has(roomName)
      ) {
        this._scheduleTimerForSession(
          session,
          io,
          currentTurn
        );
      }

      return {
        ok: true,
        publicState: this.getPublicState(session),
      };
    });
  }

  // --------------------------------------------------
  // Topic generation
  // --------------------------------------------------

  async _generateTopicsLocked(session, io) {
    const participants = session.participants.filter(
      (participant) => participant.connected
    );

    if (participants.length === 0) {
      return this._error(
        "At least one connected participant is required."
      );
    }

    const previousTopics = session.topics.map(
      (topic) => topic.title
    );

    try {
      const result =
        await elevatorTopicGeneratorService.generateTopics({
          category: session.config.pitchCategory,
          difficulty: session.config.difficulty,
          speakingDuration: session.config.speakingDuration,
          participantCount: participants.length,
          hostUserId: session.hostUserId,
          excludeTitles: previousTopics,
        });

      const topics = result?.topics;

      if (
        !Array.isArray(topics) ||
        topics.length < participants.length ||
        topics.some(
          (topic) =>
            !topic ||
            typeof topic.title !== "string" ||
            !topic.title.trim()
        )
      ) {
        return this._error(
          "Topic generator returned invalid topics."
        );
      }

      session.topicGeneration += 1;
      session.topicsGeneratedAt = new Date();

      session.speakingOrder = participants.map(
        (participant) => participant.participantId
      );

      session.topics = participants.map(
        (participant, index) => ({
          participantId: participant.participantId,
          title: topics[index].title.trim(),
          description: topics[index].description || "",
          category:
            topics[index].category ||
            session.config.pitchCategory,
          difficulty:
            topics[index].difficulty ||
            session.config.difficulty,
          generation: session.topicGeneration,
          assignedAt: new Date(),
        })
      );

      session.status = "topics_ready";

      await this.persist(session.roomName);

      for (const participant of participants) {
        this._emitAssignedTopic(
          io,
          session,
          participant
        );
      }

      this._emitParticipants(io, session);
      this._emitState(io, session);

      return {
        ok: true,
        generation: session.topicGeneration,
      };
    } catch (error) {
      console.error(
        "Elevator topic generation failed:",
        error
      );

      return this._error(
        "Failed to generate topics."
      );
    }
  }

  async regenerateTopics(roomName, io, actor) {
    const session = await this.loadSession(roomName);

    if (!session) {
      return this._error("Elevator room not found.");
    }

    if (!this._authorizeHost(session, actor)) {
      return this._error("Only the room host can generate topics.");
    }

    return this._queue(roomName, async () => {
      if (!["waiting", "topics_ready"].includes(session.status)) {
        return this._error(
          "Topics can only be generated before the activity starts."
        );
      }

      return this._generateTopicsLocked(session, io);
    });
  }

  // --------------------------------------------------
  // Start activity
  // --------------------------------------------------

  async start(roomName, io, actor) {
    const session = await this.loadSession(roomName);

    if (!session) {
      return this._error("Elevator room not found.");
    }

    if (!this._authorizeHost(session, actor)) {
      return this._error("Only the room host can start the activity.");
    }

    return this._queue(roomName, async () => {
      if (session.status === "active") {
        return this._error("Activity already started.");
      }

      if (session.status === "completed") {
        return this._error("Activity already completed.");
      }

      const participants = session.participants.filter(
        (participant) => participant.connected
      );

      if (participants.length === 0) {
        return this._error(
          "At least one connected participant is required to start."
        );
      }

      if (
        session.status !== "topics_ready" ||
        session.speakingOrder.length !== participants.length
      ) {
        const generated =
          await this._generateTopicsLocked(session, io);

        if (!generated.ok) return generated;
      }

      const order = [...session.speakingOrder];
      const turns = [];

      for (
        let round = 1;
        round <= session.config.rounds;
        round += 1
      ) {
        order.forEach((participantId, orderIndex) => {
          const participant =
            session.participants.find(
              (item) =>
                item.participantId === participantId
            );

          const topic = session.topics.find(
            (item) =>
              item.participantId === participantId
          );

          turns.push({
            turnId: new mongoose.Types.ObjectId().toString(),

            round,
            orderIndex,

            participantId,
            participantName: participant?.name || "",

            topicTitle: topic?.title || "",
            topicDescription: topic?.description || "",

            status: "pending",

            transcript: "",
            transcriptSource: "none",

            speakingDuration:
              session.config.speakingDuration,

            actualSeconds: null,
            startedAt: null,
            completedAt: null,
            completionReason: null,

            evaluation: null,
          });
        });
      }

      session.turns = turns;

      session.currentRound = 1;
      session.currentTurnIndex = 0;

      session.status = "active";

      session.startedAt = new Date();
      session.completedAt = null;

      session.turnRunning = false;
      session.turnEndsAt = null;
      session.turnStartedAtMs = null;

      this.pendingEvaluations.set(roomName, []);

      await this.persist(roomName);

      const firstTurn = this._currentTurn(session);

      this._emitState(io, session);
      this._emitTurnStart(io, session, firstTurn);

      return {
        ok: true,
        publicState: this.getPublicState(session),
      };
    });
  }

  _emitTurnStart(io, session, turn) {
    if (!io || !turn) return;

    const topic = this._topicForTurn(session, turn);

    io.to(session.roomName).emit(
      "elevator:turn-start",
      {
        roomName: session.roomName,

        round: turn.round,
        totalRounds: session.config.rounds,

        turnId: turn.turnId,
        turnIndex: session.currentTurnIndex,
        totalTurns: session.turns.length,

        participantId: turn.participantId,
        participantName: turn.participantName,

        topic: {
          title: topic.title,
          description: topic.description,
          category: topic.category,
          difficulty: topic.difficulty,
        },

        durationSeconds: turn.speakingDuration,

        timer: this._timerState(session),

        speakingOrder:
          this.getPublicState(session).speakingOrder,

        serverNow: Date.now(),
      }
    );
  }

  // --------------------------------------------------
  // Start pitch
  // --------------------------------------------------

  async startPitch(
    roomName,
    participantId,
    io,
    actor
  ) {
    const session = await this.loadSession(roomName);

    if (!session) {
      return this._error("Elevator room not found.");
    }

    if (!this._authorizeParticipant(session, participantId, actor)) {
      return this._error("You are not authorized to start this pitch.");
    }

    return this._queue(roomName, async () => {
      if (session.status !== "active") {
        return this._error("Activity is not active.");
      }

      const turn = this._currentTurn(session);

      if (!turn) {
        return this._error("No active turn.");
      }

      if (turn.participantId !== participantId) {
        return this._error("It is not your turn to speak.");
      }

      if (session.turnRunning || turn.status !== "pending") {
        return this._error("Pitch is already running or completed.");
      }

      const participant = session.participants.find(
        (item) =>
          item.participantId === participantId
      );

      if (!participant?.connected) {
        return this._error(
          "You are not connected to this room."
        );
      }

      const now = Date.now();

      session.turnRunning = true;
      session.turnStartedAtMs = now;

      session.turnEndsAt =
        now + turn.speakingDuration * 1000;

      turn.status = "in_progress";
      turn.startedAt = new Date(now);

      turn.transcript = "";
      turn.transcriptSource = "none";

      turn.actualSeconds = null;
      turn.completionReason = null;

      await this.persist(roomName);

      this._scheduleTimerForSession(
        session,
        io,
        turn
      );

      io?.to(roomName).emit(
        "elevator:timer-update",
        {
          roomName,
          turnId: turn.turnId,
          participantId: turn.participantId,
          round: turn.round,
          timer: this._timerState(session),
        }
      );

      this._emitState(io, session);

      return { ok: true };
    });
  }

  // --------------------------------------------------
  // Audio stream authorization
  // --------------------------------------------------

  canStreamPCM(roomName, participantId, socketId) {
    const session = this.sessions.get(roomName);

    if (
      !session ||
      session.status !== "active" ||
      !session.turnRunning
    ) {
      return false;
    }

    const turn = this._currentTurn(session);

    if (
      !turn ||
      turn.participantId !== participantId
    ) {
      return false;
    }

    const participant = session.participants.find(
      (item) =>
        item.participantId === participantId
    );

    return Boolean(
      participant &&
      participant.connected &&
      participant.socketId === socketId
    );
  }

  // --------------------------------------------------
  // Automatic transcription
  // --------------------------------------------------

  async handleTranscript({
    roomName,
    participantId,
    socketId,
    text,
    io,
  }) {
    const session = this.sessions.get(roomName);

    if (!session || session.status !== "active") {
      return false;
    }

    return this._queue(roomName, async () => {
      const turn = this._currentTurn(session);

      if (
        !turn ||
        turn.participantId !== participantId ||
        !session.turnRunning ||
        turn.status !== "in_progress"
      ) {
        return false;
      }

      const participant = session.participants.find(
        (item) =>
          item.participantId === participantId
      );

      if (
        !participant ||
        !participant.connected ||
        participant.socketId !== socketId
      ) {
        return false;
      }

      const safeText = String(text || "")
        .trim()
        .slice(0, 2000);

      if (!safeText) return false;

      turn.transcript = [
        turn.transcript.trim(),
        safeText,
      ]
        .filter(Boolean)
        .join(" ")
        .slice(-MAX_TRANSCRIPT_LENGTH);

      turn.transcriptSource = "deepgram";

      io?.to(roomName).emit(
        "elevator:transcript",
        {
          roomName,
          participantId,
          turnId: turn.turnId,
          text: safeText,
          source: "deepgram",
        }
      );

      return true;
    });
  }

  // --------------------------------------------------
  // Manual transcription
  // --------------------------------------------------

  async submitTranscript(
    roomName,
    participantId,
    transcript,
    io,
    actor
  ) {
    const session = await this.loadSession(roomName);

    if (!session || session.status !== "active") {
      return this._error("Activity is not active.");
    }

    if (!this._authorizeParticipant(session, participantId, actor)) {
      return this._error("You are not authorized to submit this transcript.");
    }

    return this._queue(roomName, async () => {
      const turn = this._currentTurn(session);

      if (
        !turn ||
        turn.participantId !== participantId ||
        turn.status !== "in_progress" ||
        !session.turnRunning
      ) {
        return this._error(
          "Only the current speaker can submit a transcript during their active pitch."
        );
      }

      const text = String(transcript || "")
        .trim()
        .slice(0, MAX_TRANSCRIPT_LENGTH);

      turn.transcript = text;
      turn.transcriptSource = text ? "manual" : "none";

      await this.persist(roomName);

      io?.to(roomName).emit(
        "elevator:transcript",
        {
          roomName,
          participantId,
          turnId: turn.turnId,
          text,
          source: "manual",
        }
      );

      return { ok: true };
    });
  }

  // --------------------------------------------------
  // Complete pitch
  // --------------------------------------------------

  async finishPitch(
    roomName,
    participantId,
    io,
    reason = "early",
    actor = null
  ) {
    const session = await this.loadSession(roomName);

    if (!session || session.status !== "active") {
      return this._error("Activity is not active.");
    }

    // Client-initiated early completion requires ownership.
    // Timeout and disconnect are internal service operations.
    if (
      reason === "early" &&
      !this._authorizeParticipant(session, participantId, actor)
    ) {
      return this._error("You are not authorized to finish this pitch.");
    }

    if (this.completing.has(roomName)) {
      return this._error("Turn completion is already in progress.");
    }

    this.completing.add(roomName);

    let finishedTurn = null;

    try {
      const result = await this._queue(
        roomName,
        async () => {
          if (session.status !== "active") {
            return false;
          }

          const turn = this._currentTurn(session);

          if (
            !turn ||
            turn.participantId !== participantId ||
            !session.turnRunning ||
            turn.status !== "in_progress"
          ) {
            return false;
          }

          this._stopTimers(roomName);

          const now = Date.now();

          const elapsed = Math.max(
            0,
            Math.round(
              (now - (session.turnStartedAtMs || now)) / 1000
            )
          );

          const actualSeconds =
            reason === "timeout"
              ? turn.speakingDuration
              : Math.min(
                  turn.speakingDuration,
                  elapsed
                );

          turn.status = "completed";
          turn.actualSeconds = actualSeconds;
          turn.completedAt = new Date(now);
          turn.completionReason = reason;

          session.turnRunning = false;
          session.turnEndsAt = null;
          session.turnStartedAtMs = null;

          finishedTurn = turn;

          await this.persist(roomName);

          io?.to(roomName).emit(
            "elevator:turn-complete",
            {
              roomName,
              turnId: turn.turnId,
              round: turn.round,
              participantId: turn.participantId,
              participantName: turn.participantName,
              actualSeconds,
              speakingDuration: turn.speakingDuration,
              reason,
              transcriptLength: turn.transcript.trim().length,
              serverNow: now,
            }
          );

          return true;
        }
      );

      if (!result || !finishedTurn) {
        return this._error(
          "No matching active turn to complete."
        );
      }

      // Allow the final automatic transcription segment to arrive.
      if (elevatorTranscriptionService.isAvailable()) {
        await new Promise((resolve) =>
          setTimeout(resolve, TRANSCRIPT_SETTLE_MS)
        );
      }

      const pendingPromises =
        this.pendingEvaluations.get(roomName) || [];

      const evaluationPromise = this._evaluateTurn(
        roomName,
        session,
        finishedTurn,
        io
      );

      pendingPromises.push(evaluationPromise);

      this.pendingEvaluations.set(
        roomName,
        pendingPromises
      );

      await this._advanceTurn(
        roomName,
        io,
        pendingPromises
      );

      return { ok: true };
    } finally {
      this.completing.delete(roomName);
    }
  }

  // --------------------------------------------------
  // AI evaluation
  // --------------------------------------------------

  async _evaluateTurn(roomName, session, turn, io) {
    const topic = this._topicForTurn(session, turn);

    try {
      const evaluation =
        await elevatorPitchEvaluatorService.evaluatePitch({
          topic,

          transcript: turn.transcript,

          speakingDuration: turn.speakingDuration,
          actualSeconds: turn.actualSeconds,

          userId: session.hostUserId,

          participantId: turn.participantId,
          participantName: turn.participantName,

          round: turn.round,
        });

      if (!evaluation) {
        throw new Error("Evaluator returned an empty result.");
      }

      // Only update the matching turn.
      const updateResult = await ElevatorSession.updateOne(
        {
          roomName,
          "turns.turnId": turn.turnId,
        },
        {
          $set: {
            "turns.$.evaluation": evaluation,
          },
        }
      );

      if (updateResult.matchedCount === 0) {
        throw new Error(
          "Turn not found while saving evaluation."
        );
      }

      const current = this.sessions.get(roomName);

      const target = current?.turns.find(
        (item) => item.turnId === turn.turnId
      );

      if (target) {
        target.evaluation = evaluation;
      }

      io?.to(roomName).emit(
        "elevator:evaluation-complete",
        {
          roomName,
          turnId: turn.turnId,
          round: turn.round,
          participantId: turn.participantId,
          participantName: turn.participantName,

          topic: {
            title: topic.title,
            description: topic.description,
            category: topic.category,
            difficulty: topic.difficulty,
          },

          transcript: target?.transcript || turn.transcript,

          actualSeconds:
            target?.actualSeconds ?? turn.actualSeconds,

          evaluation,
        }
      );

      return evaluation;
    } catch (error) {
      console.error(
        `Elevator evaluation failed for turn ${turn.turnId}:`,
        error
      );

      // Evaluation failure must not block the next turn.
      return null;
    }
  }

  // --------------------------------------------------
  // Advance to next turn
  // --------------------------------------------------

  async _advanceTurn(roomName, io, pendingPromises = []) {
    return this._queue(roomName, async () => {
      const session = this.sessions.get(roomName);

      if (!session || session.status !== "active") {
        return;
      }

      const previousTurn = this._currentTurn(session);

      const skippedTurns = [];

      let nextIndex = -1;

      for (
        let index = session.currentTurnIndex + 1;
        index < session.turns.length;
        index += 1
      ) {
        const candidate = session.turns[index];

        if (candidate.status !== "pending") {
          continue;
        }

        const participant = session.participants.find(
          (item) =>
            item.participantId === candidate.participantId
        );

        if (participant?.connected) {
          nextIndex = index;
          break;
        }

        candidate.status = "completed";
        candidate.actualSeconds = 0;
        candidate.completedAt = new Date();
        candidate.completionReason = "absent";

        skippedTurns.push(candidate);
      }

      // Emit round completion without scores or result summaries.
      if (previousTurn) {
        const completedRounds = new Set([
          previousTurn.round,
          ...skippedTurns.map((turn) => turn.round),
        ]);

        for (const round of completedRounds) {
          const hasRemainingTurn = session.turns.some(
            (turn, index) =>
              turn.round === round &&
              index > session.currentTurnIndex &&
              turn.status === "pending"
          );

          if (!hasRemainingTurn) {
            io?.to(roomName).emit(
              "elevator:round-complete",
              {
                roomName,
                round,
                totalRounds: session.config.rounds,
                serverNow: Date.now(),
              }
            );
          }
        }
      }

      for (const skipped of skippedTurns) {
        io?.to(roomName).emit(
          "elevator:turn-complete",
          {
            roomName,
            turnId: skipped.turnId,
            round: skipped.round,
            participantId: skipped.participantId,
            participantName: skipped.participantName,
            actualSeconds: 0,
            speakingDuration: skipped.speakingDuration,
            reason: "absent",
            transcriptLength: 0,
            serverNow: Date.now(),
          }
        );

        pendingPromises.push(
          this._evaluateTurn(
            roomName,
            session,
            skipped,
            io
          )
        );
      }

      this._stopTimers(roomName);

      session.turnRunning = false;
      session.turnEndsAt = null;
      session.turnStartedAtMs = null;

      if (nextIndex === -1) {
        session.status = "completed";
        session.completedAt = new Date();

        session.currentTurnIndex = -1;
        session.currentRound = session.config.rounds;

        await this.persist(roomName);

        // Wait for all evaluations, but never fail the activity
        // because an individual evaluation failed.
        await Promise.allSettled(pendingPromises);

        io?.to(roomName).emit(
          "elevator:activity-complete",
          {
            roomName,
            completedAt: session.completedAt,
            serverNow: Date.now(),
          }
        );

        this._emitState(io, session);

        this.pendingEvaluations.delete(roomName);

        return;
      }

      const nextTurn = session.turns[nextIndex];

      session.currentTurnIndex = nextIndex;
      session.currentRound = nextTurn.round;

      await this.persist(roomName);

      io?.to(roomName).emit(
        "elevator:next-turn",
        {
          roomName,
          fromTurnId: previousTurn?.turnId || null,
          turnId: nextTurn.turnId,
          round: nextTurn.round,
          participantId: nextTurn.participantId,
          participantName: nextTurn.participantName,
          serverNow: Date.now(),
        }
      );

      this._emitState(io, session);
      this._emitTurnStart(io, session, nextTurn);
    });
  }

  // --------------------------------------------------
  // Participant disconnect
  // --------------------------------------------------

  async participantLeft(socketId, io) {
    if (!socketId) return;

    elevatorTranscriptionService.teardown(socketId);

    for (const [roomName, session] of this.sessions.entries()) {
      const participant = session.participants.find(
        (item) => item.socketId === socketId
      );

      if (!participant) continue;

      await this._queue(roomName, async () => {
        // Avoid marking a newer reconnect as disconnected.
        if (participant.socketId !== socketId) {
          return;
        }

        participant.socketId = null;
        participant.connected = false;
        participant.leftAt = new Date();

        await this.persist(roomName);

        this._emitParticipants(io, session);
      });

      const current = this._currentTurn(session);

      if (
        session.status === "active" &&
        session.turnRunning &&
        current?.participantId === participant.participantId
      ) {
        await this.finishPitch(
          roomName,
          participant.participantId,
          io,
          "disconnect"
        );
      }

      await this.cleanupIfEmpty(roomName);
    }
  }

  // --------------------------------------------------
  // Cleanup
  // --------------------------------------------------

  async cleanupIfEmpty(roomName) {
    const session = this.sessions.get(roomName);

    if (!session || session.status === "active") {
      return;
    }

    const hasConnectedParticipants =
      session.participants.some(
        (participant) => participant.connected
      );

    if (!hasConnectedParticipants) {
      await this.cleanupRoom(roomName);
    }
  }

  async cleanupRoom(roomName) {
    this._stopTimers(roomName);

    const pending =
      this.pendingEvaluations.get(roomName) || [];

    await Promise.allSettled(pending);

    this.pendingEvaluations.delete(roomName);
    this.completing.delete(roomName);
    this.sessions.delete(roomName);
    this.queues.delete(roomName);
  }
}

export default new ElevatorRoomService();

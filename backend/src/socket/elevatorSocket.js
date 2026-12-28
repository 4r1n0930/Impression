
import Room from "../models/Room.js";
import { primeApiKey } from "../services/geminiKeyService.js";
import elevatorRoomService from "../services/ElevatorRoomService.js";
import elevatorTranscriptionService from "../services/ElevatorTranscriptionService.js";

export function registerElevatorSocketHandlers(socket, io) {
  // --------------------------------------------------
  // Common helpers
  // --------------------------------------------------

  const fail = (message, code = "ELEVATOR_ERROR") => {
    socket.emit("elevator:error", { message, code });
  };

  const acknowledge = (ack, result) => {
    if (typeof ack === "function") {
      ack(result);
    }
  };

  const isMember = () =>
    Boolean(
      socket.isElevatorRoom &&
      socket.elevatorRoomName &&
      socket.elevatorIdentity?.participantId &&
      socket.rooms.has(socket.elevatorRoomName)
    );

  const getParticipantId = () =>
    socket.elevatorIdentity?.participantId;

  const getActor = () =>
    ({ userId: socket.elevatorIdentity?.userId });

  const ensureMember = (ack) => {
    if (!isMember()) {
      const message = "Join the Elevator room first.";

      fail(message, "NOT_IN_ROOM");
      acknowledge(ack, { ok: false, error: message });

      return false;
    }

    return true;
  };

  const ensureHost = (ack) => {
    if (!ensureMember(ack)) return false;

    if (!socket.elevatorIdentity?.isHost) {
      const message = "Only the host can perform this action.";

      fail(message, "HOST_ONLY");
      acknowledge(ack, { ok: false, error: message });

      return false;
    }

    return true;
  };

  const handleError = (eventName, error, ack, message) => {
    console.error(`${eventName} error:`, error);

    fail(message, "ELEVATOR_ERROR");
    acknowledge(ack, {
      ok: false,
      error: message,
    });
  };

  // --------------------------------------------------
  // JOIN ROOM
  // --------------------------------------------------

  socket.on("elevator:join", async (_payload, ack) => {
    try {
      if (!socket.isElevatorRoom || !socket.elevatorRoomName) {
        const message = "Elevator room access required.";

        fail(message, "UNAUTHORIZED");
        acknowledge(ack, { ok: false, error: message });

        return;
      }

      const roomName = socket.elevatorRoomName;

      const room = await Room.findOne({
        name: roomName,
        roomType: "elevator",
      })
        .select("roomType creator")
        .lean();

      if (!room) {
        const message = "Elevator room not found.";

        fail(message, "ROOM_NOT_FOUND");
        acknowledge(ack, { ok: false, error: message });

        return;
      }

      const existingIdentity = socket.elevatorIdentity;

      // Identity must originate from authenticated server middleware.
      if (
        !existingIdentity?.userId ||
        !existingIdentity?.participantId
      ) {
        const message = "Invalid participant identity.";

        fail(message, "UNAUTHORIZED");
        acknowledge(ack, { ok: false, error: message });

        return;
      }

      // Never trust the client's host flag.
      const isHost =
        String(existingIdentity.userId) === String(room.creator);

      const identity = {
        ...existingIdentity,
        isHost,
      };

      socket.elevatorIdentity = identity;

      // Initialize host's Gemini API access.
      if (isHost) {
        await primeApiKey(identity.userId);
      }

      const result = await elevatorRoomService.join(
        roomName,
        identity,
        socket,
        io
      );

      if (!result?.ok) {
        const message = result?.reason || "Could not join the room.";

        fail(message, "JOIN_FAILED");
        acknowledge(ack, { ok: false, error: message });

        return;
      }

      acknowledge(ack, {
        ok: true,
        state: result.publicState,
      });
    } catch (error) {
      handleError(
        "elevator:join",
        error,
        ack,
        "Could not join the Elevator room."
      );
    }
  });

  // --------------------------------------------------
  // LEAVE ROOM
  // --------------------------------------------------

  socket.on("elevator:leave", async (_payload, ack) => {
    try {
      if (!socket.isElevatorRoom || !socket.elevatorRoomName) {
        acknowledge(ack, { ok: true });
        return;
      }

      const roomName = socket.elevatorRoomName;

      // Stop any active transcription connection.
      elevatorTranscriptionService.teardown(socket.id);

      await elevatorRoomService.participantLeft(socket.id, io);

      await socket.leave(roomName);

      await elevatorRoomService.cleanupIfEmpty(roomName);

      acknowledge(ack, { ok: true });
    } catch (error) {
      handleError(
        "elevator:leave",
        error,
        ack,
        "Could not leave the Elevator room."
      );
    }
  });

  // --------------------------------------------------
  // REGENERATE TOPICS (HOST ONLY)
  // --------------------------------------------------

  socket.on("elevator:regenerate-topics", async (_payload, ack) => {
    if (!ensureHost(ack)) return;

    try {
      const result = await elevatorRoomService.regenerateTopics(
        socket.elevatorRoomName,
        io,
        getActor()
      );

      if (!result.ok) {
        fail(result.reason, "TOPIC_GENERATION_FAILED");
      }

      acknowledge(ack, result);
    } catch (error) {
      handleError(
        "elevator:regenerate-topics",
        error,
        ack,
        "Could not regenerate topics."
      );
    }
  });

  // --------------------------------------------------
  // START ACTIVITY (HOST ONLY)
  // --------------------------------------------------

  socket.on("elevator:start", async (_payload, ack) => {
    if (!ensureHost(ack)) return;

    try {
      const result = await elevatorRoomService.start(
        socket.elevatorRoomName,
        io,
        getActor()
      );

      if (!result.ok) {
        fail(result.reason, "START_FAILED");
      }

      acknowledge(ack, result);
    } catch (error) {
      handleError(
        "elevator:start",
        error,
        ack,
        "Could not start the activity."
      );
    }
  });

  // --------------------------------------------------
  // START PITCH
  // --------------------------------------------------

  socket.on("elevator:start-pitch", async (_payload, ack) => {
    if (!ensureMember(ack)) return;

    try {
      const result = await elevatorRoomService.startPitch(
        socket.elevatorRoomName,
        getParticipantId(),
        io,
        getActor()
      );

      if (!result.ok) {
        fail(result.reason, "UNAUTHORIZED_TURN");
      }

      acknowledge(ack, result);
    } catch (error) {
      handleError(
        "elevator:start-pitch",
        error,
        ack,
        "Could not start the pitch."
      );
    }
  });

  // --------------------------------------------------
  // FINISH PITCH
  // --------------------------------------------------

  socket.on("elevator:finish-pitch", async (_payload, ack) => {
    if (!ensureMember(ack)) return;

    try {
      const result = await elevatorRoomService.finishPitch(
        socket.elevatorRoomName,
        getParticipantId(),
        io,
        "early",
        getActor()
      );

      if (!result.ok) {
        fail(result.reason, "FINISH_FAILED");
      }

      acknowledge(ack, result);
    } catch (error) {
      handleError(
        "elevator:finish-pitch",
        error,
        ack,
        "Could not finish the pitch."
      );
    }
  });

  // --------------------------------------------------
  // MANUAL TRANSCRIPT SUBMISSION
  // --------------------------------------------------

  socket.on("elevator:submit-transcript", async (payload = {}, ack) => {
    if (!ensureMember(ack)) return;

    try {
      if (typeof payload.transcript !== "string") {
        acknowledge(ack, {
          ok: false,
          error: "Transcript must be a string.",
        });
        return;
      }

      const transcript = payload.transcript.trim();

      if (!transcript) {
        acknowledge(ack, {
          ok: false,
          error: "Transcript cannot be empty.",
        });
        return;
      }

      const result = await elevatorRoomService.submitTranscript(
        socket.elevatorRoomName,
        getParticipantId(),
        transcript,
        io,
        getActor()
      );

      if (!result.ok) {
        fail(result.reason, "TRANSCRIPT_FAILED");
      }

      acknowledge(ack, result);
    } catch (error) {
      handleError(
        "elevator:submit-transcript",
        error,
        ack,
        "Could not submit the transcript."
      );
    }
  });

  // --------------------------------------------------
  // LIVE PCM TRANSCRIPTION
  // --------------------------------------------------

  socket.on("pcm-data", (data) => {
    if (!isMember()) return;

    const roomName = socket.elevatorRoomName;
    const participantId = getParticipantId();

    try {
      const canStream = elevatorRoomService.canStreamPCM(
        roomName,
        participantId,
        socket.id
      );

      if (!canStream) {
        elevatorTranscriptionService.teardown(socket.id);
        return;
      }

      elevatorTranscriptionService.handlePCM(socket, data, {
        onFinalTranscript: ({
          roomName: targetRoom,
          participantId: targetParticipant,
          socketId,
          text,
        }) => {
          if (
            targetRoom !== roomName ||
            targetParticipant !== participantId ||
            socketId !== socket.id
          ) {
            return;
          }

          void elevatorRoomService.handleTranscript({
            roomName: targetRoom,
            participantId: targetParticipant,
            socketId,
            text,
            io,
          }).catch((error) => {
            console.error("Elevator live transcript error:", error);
          });
        },
      });
    } catch (error) {
      console.error("Elevator PCM handling error:", error);
      elevatorTranscriptionService.teardown(socket.id);
    }
  });

  // --------------------------------------------------
  // DISCONNECT
  // --------------------------------------------------

  socket.on("disconnect", async () => {
    if (!socket.isElevatorRoom) return;

    try {
      elevatorTranscriptionService.teardown(socket.id);

      await elevatorRoomService.participantLeft(socket.id, io);

      if (socket.elevatorRoomName) {
        await elevatorRoomService.cleanupIfEmpty(
          socket.elevatorRoomName
        );
      }
    } catch (error) {
      console.error("Elevator disconnect cleanup error:", error);
    }
  });
}

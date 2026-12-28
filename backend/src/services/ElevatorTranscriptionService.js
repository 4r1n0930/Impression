import { createDeepgramConnection } from "./deepgramService.js";

const MAX_PCM_SAMPLES = 32000;

class ElevatorTranscriptionService {
  constructor() {
    this.connections = new Map();
    this.unavailableNotified = new Set();
  }

  isAvailable() {
    return Boolean(process.env.DEEPGRAM_API_KEY);
  }

  _extractPcm(data) {
    if (!data?.pcm) return null;

    const pcm = Array.isArray(data.pcm)
      ? data.pcm
      : ArrayBuffer.isView(data.pcm)
        ? Array.from(data.pcm)
        : null;

    if (!Array.isArray(pcm) || pcm.length === 0 || pcm.length > MAX_PCM_SAMPLES) {
      return null;
    }

    return Int16Array.from(pcm);
  }

  _openConnection(socket, roomName, participantId, onFinalTranscript) {
    const existing = this.connections.get(socket.id);
    if (
      existing &&
      existing.roomName === roomName &&
      existing.participantId === participantId &&
      (existing.connection.isOpen?.() || existing.connection.isConnecting?.())
    ) {
      return existing.connection;
    }

    this.teardown(socket.id);

    const connection = createDeepgramConnection(
      socket,
      roomName,
      "elevator",
      {
        speakerId: socket.id,
        participantId,
        userId: socket.userId || null,
      },
      (payload) => {
        const text = String(payload?.transcript || "").trim();
        if (!text) return;
        if (payload?.roomName !== roomName) return;

        onFinalTranscript?.({
          roomName,
          participantId,
          socketId: socket.id,
          text,
        });
      },
      (state) => {
        if (!state) return;

        try {
          socket.emit("elevator:transcription-status", {
            status: state.status,
            reason: state.reason || null,
          });
        } catch (error) {
          console.error("Elevator transcription status error:", error);
        }

        if (state.status === "error" || state.status === "closed") {
          const current = this.connections.get(socket.id);
          if (current?.connection === connection) {
            this.connections.delete(socket.id);
          }
        }
      }
    );

    this.connections.set(socket.id, {
      connection,
      roomName,
      participantId,
    });

    return connection;
  }

  handlePCM(socket, data, { onFinalTranscript } = {}) {
    const roomName = socket?.elevatorRoomName;
    const participantId = socket?.elevatorIdentity?.participantId;

    if (!socket?.id || !roomName || !participantId) return;

    if (!this.isAvailable()) {
      if (!this.unavailableNotified.has(socket.id)) {
        this.unavailableNotified.add(socket.id);
        socket.emit("elevator:transcription-status", {
          status: "error",
          reason: "DEEPGRAM_API_KEY is not configured on the server.",
        });
      }
      return;
    }

    const int16 = this._extractPcm(data);
    if (!int16) return;

    const connection = this._openConnection(
      socket,
      roomName,
      participantId,
      onFinalTranscript
    );

    if (!connection) return;

    connection.send(
      Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength)
    );
  }

  teardown(socketId) {
    this.unavailableNotified.delete(socketId);

    const entry = this.connections.get(socketId);
    if (!entry) return;

    this.connections.delete(socketId);

    try {
      entry.connection.finish?.();
    } catch (error) {
      console.warn("Elevator transcription teardown error:", error?.message || error);
    }
  }
}

export default new ElevatorTranscriptionService();

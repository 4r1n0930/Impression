import { agentLog } from "../utils/agentLogger.js";

const makeUtteranceId = () => `utt_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

class TranscriptService {
  constructor() {
    this.buffers = new Map(); // key -> { text, startedAt, lastMeta, utteranceId }
    this.timers = new Map();  // key -> timeoutId
    this.flushing = new Set(); // prevent duplicate concurrent flush of same speaker key
  }

  _key(roomName, role, speakerId) {
    return `${roomName}:${role}:${speakerId || "unknown"}`;
  }

  _delay(role) {
    if (role === "interviewer") return 3000;
    return 1500;
  }

  _safetyDelay(role) {
    if (role === "interviewer") return 6000;
    return 8000;
  }

  clearSpeaker(roomName, role, speakerId) {
    const key = this._key(roomName, role, speakerId);
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.delete(key);
    this.buffers.delete(key);
    this.flushing.delete(key);
  }

  clearRoom(roomName) {
    for (const key of [...this.timers.keys()]) {
      if (key.startsWith(`${roomName}:`)) {
        clearTimeout(this.timers.get(key));
        this.timers.delete(key);
      }
    }
    for (const key of [...this.buffers.keys()]) {
      if (key.startsWith(`${roomName}:`)) {
        this.buffers.delete(key);
      }
    }
    for (const key of [...this.flushing.values()]) {
      if (key.startsWith(`${roomName}:`)) {
        this.flushing.delete(key);
      }
    }
  }

  async flushSpeaker(roomName, role, speakerId, handlers) {
    const normalizedRole = String(role || "").toLowerCase() === "interviewer" ? "interviewer" : "interviewee";
    const key = this._key(roomName, normalizedRole, speakerId);
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);

    // Snapshot & delete synchronously BEFORE any await to eliminate duplicate flushes.
    const buf = this.buffers.get(key);
    if (!buf) return null;
    this.buffers.delete(key);

    const finalText = (buf.text || "").trim();
    if (!finalText) return null;

    const nowIso = new Date().toISOString();
    const meta = {
      ...(buf.lastMeta || {}),
      utterance_id: buf.utteranceId || makeUtteranceId(),
      speakerId: buf.lastMeta?.speakerId || speakerId || "unknown",
      speaker_id: buf.lastMeta?.speaker_id || buf.lastMeta?.speakerId || buf.lastMeta?.participantId || speakerId || "unknown",
      startedAt: buf.startedAt || buf.lastMeta?.startedAt || null,
      endedAt: buf.lastMeta?.endedAt || nowIso,
      receivedAt: buf.lastMeta?.receivedAt || nowIso,
      timestamp: buf.lastMeta?.timestamp || buf.lastMeta?.endedAt || nowIso,
    };

    agentLog("PIPELINE", roomName, `${normalizedRole} finalized (${meta.speaker_id}) · ${finalText.length} chars`);
    if (normalizedRole === "interviewer") {
      return handlers?.onInterviewerFinal?.(finalText, meta);
    }
    return handlers?.onIntervieweeFinal?.(finalText, meta);
  }

  async flushAllForRoom(roomName, handlers) {
    const keys = [...this.buffers.keys()].filter((k) => k.startsWith(`${roomName}:`));
    const results = [];
    for (const key of keys) {
      const [, role, ...rest] = key.split(":");
      const speakerId = rest.join(":");
      const res = await this.flushSpeaker(roomName, role, speakerId, handlers);
      if (res !== null && res !== undefined) results.push(res);
    }
    return results;
  }

  scheduleFlush(roomName, role, speakerId, handlers, useGrace) {
    const key = this._key(roomName, role, speakerId);
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const delay = useGrace ? this._delay(role) : this._safetyDelay(role);
    const timer = setTimeout(async () => {
      this.timers.delete(key);
      try {
        await this.flushSpeaker(roomName, role, speakerId, handlers);
      } catch (err) {
        console.error("Transcript flush error:", err);
      }
    }, delay);
    this.timers.set(key, timer);
  }

  async handleTranscript({ roomName, role, transcript, isUtteranceEnd, speechFinal, meta = {}, handlers }) {
    const normalizedRole = String(role || "").toLowerCase() === "interviewer" ? "interviewer" : "interviewee";
    const speakerId = meta.speakerId || meta.speaker_id || meta.participantId || "unknown";
    const key = this._key(roomName, normalizedRole, speakerId);
    const nowIso = new Date().toISOString();

    if (transcript && String(transcript).trim()) {
      const prev = this.buffers.get(key) || {
        utteranceId: meta.utterance_id || makeUtteranceId(),
        text: "",
        startedAt: meta.startedAt || nowIso,
        lastMeta: {},
      };
      prev.text = `${prev.text} ${String(transcript).trim()}`.trim();
      prev.lastMeta = {
        ...prev.lastMeta,
        ...meta,
        speakerId,
        speaker_id: meta.speaker_id || meta.participantId || speakerId,
        endedAt: meta.endedAt || nowIso,
        receivedAt: nowIso,
        timestamp: nowIso,
      };
      this.buffers.set(key, prev);
    }

    const sawSilence = Boolean(isUtteranceEnd || speechFinal);
    if (this.buffers.has(key)) {
      this.scheduleFlush(roomName, normalizedRole, speakerId, handlers, sawSilence);
    }

    return null;
  }
}

export default new TranscriptService();

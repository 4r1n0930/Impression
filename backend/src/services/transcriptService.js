import interviewController from "../controller/InterviewController.js";
import { agentLog } from "../utils/agentLogger.js";

class TranscriptService {
  constructor() {
    this.buffers = new Map(); // key -> {text, lastMeta}
    this.timers = new Map();  // key -> timeoutId
  }

  _key(roomName, role, speakerId) {
    return `${roomName}:${role}:${speakerId || "unknown"}`;
  }

  _delay(role) {
    // Decision #2: interviewer auto-trigger after 3s VAD silence.
    if (role === "interviewer") return 3000;
    return 1500; // interviewee: shorter finalize for capture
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
  }

  clearRoom(roomName) {
    for (const key of [...this.timers.keys()]) {
      if (key.startsWith(`${roomName}:`)) {
        clearTimeout(this.timers.get(key));
        this.timers.delete(key);
        this.buffers.delete(key);
      }
    }
  }

  async flushSpeaker(roomName, role, speakerId, handlers) {
    const key = this._key(roomName, role, speakerId);
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
    const buf = this.buffers.get(key);
    this.buffers.delete(key);
    const finalText = (buf?.text || "").trim();
    if (!finalText) return null;
    const meta = buf?.lastMeta || {};
    agentLog("PIPELINE", roomName, `${role} finalized (${speakerId || "unknown"}) · ${finalText.length} chars`);
    if (role === "interviewer") {
      return handlers.onInterviewerFinal(finalText, meta);
    }
    return handlers.onIntervieweeFinal(finalText, meta);
  }

  async flushAllForRoom(roomName, handlers) {
    const keys = [...this.buffers.keys()].filter((k) => k.startsWith(`${roomName}:`));
    for (const key of keys) {
      const [, role, ...rest] = key.split(":");
      const speakerId = rest.join(":");
      await this.flushSpeaker(roomName, role, speakerId, handlers);
    }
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
    const speakerId = meta.speakerId || meta.participantId || "unknown";
    const key = this._key(roomName, normalizedRole, speakerId);

    if (transcript && String(transcript).trim()) {
      const prev = this.buffers.get(key) || { text: "", lastMeta: {} };
      prev.text = `${prev.text} ${String(transcript).trim()}`.trim();
      prev.lastMeta = { ...meta, endedAt: meta.endedAt || new Date().toISOString() };
      this.buffers.set(key, prev);
    }

    const sawSilence = Boolean(isUtteranceEnd || speechFinal);
    // arm/re-arm timer; grace when silence detected, else safety backstop
    this.scheduleFlush(roomName, normalizedRole, speakerId, handlers, sawSilence);

    // If explicit utterance end arrives and we already have text, we still wait for grace window
    // (decision #2: interviewer auto-triggers after 3s VAD/silence). For interviewee same behavior.
    return null;
  }
}

export default new TranscriptService();

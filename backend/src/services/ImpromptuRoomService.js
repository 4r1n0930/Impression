import topics from "../data/impromptuTopics.js";

const PREP_OPTIONS = [15, 30, 45, 60, 90, 120];
const ANSWER_OPTIONS = [30, 45, 60, 90, 120, 180];
const DIFFICULTIES = ["easy", "medium", "hard"];
const CATEGORIES = [...new Set(topics.map((topic) => topic.category))];

class ImpromptuRoomService {
  constructor() {
    this.sessions = new Map();
    this.timers = new Map();
  }

  getState(roomName) {
    return this.sessions.get(roomName) || { phase: "waiting", recentTopicIds: [], serverNow: Date.now() };
  }

  claimTurn(roomName, speaker, prepSeconds, answerSeconds, filters, io) {
    const previous = this.sessions.get(roomName) || { recentTopicIds: [] };
    if (previous.phase === "preparing" || previous.phase === "answering") return null;

    const validPrep = PREP_OPTIONS.includes(prepSeconds) ? prepSeconds : 60;
    const validAnswer = ANSWER_OPTIONS.includes(answerSeconds) ? answerSeconds : 60;
    const requestedInterests = Array.isArray(filters?.interests) ? filters.interests : [];
    const interests = requestedInterests.filter((interest) => CATEGORIES.includes(interest));
    if (interests.length !== requestedInterests.length) return null;
    const difficulty = filters?.difficulty || "";
    if (difficulty && !DIFFICULTIES.includes(difficulty)) return null;

    const pool = topics.filter((topic) =>
      (!interests.length || interests.includes(topic.category)) &&
      (!difficulty || topic.difficulty === difficulty)
    );
    if (!pool.length) return null;
    let available = pool.filter((topic) => !previous.recentTopicIds.includes(topic.id));
    if (!available.length) available = pool;
    const topic = available[Math.floor(Math.random() * available.length)];
    const recentTopicIds = [...previous.recentTopicIds, topic.id].slice(-Math.max(1, pool.length - 1));

    const state = {
      phase: "preparing",
      speaker,
      topic: { id: topic.id, text: topic.text, category: topic.category, difficulty: topic.difficulty },
      prepSeconds: validPrep,
      answerSeconds: validAnswer,
      phaseEndsAt: Date.now() + validPrep * 1000,
      serverNow: Date.now(),
      recentTopicIds,
    };
    this.sessions.set(roomName, state);
    this.schedulePhase(roomName, io);
    return state;
  }

  skipPhase(roomName, userId, io) {
    const state = this.sessions.get(roomName);
    if (!state || state.speaker.userId !== userId) return null;

    if (state.phase === "preparing") {
      state.phase = "answering";
      state.phaseEndsAt = Date.now() + state.answerSeconds * 1000;
      state.serverNow = Date.now();
      this.schedulePhase(roomName, io);
    } else if (state.phase === "answering") {
      this.completeTurn(roomName);
    } else {
      return null;
    }

    return state;
  }

  completeTurn(roomName) {
    const timer = this.timers.get(roomName);
    if (timer) clearTimeout(timer);
    this.timers.delete(roomName);
    const state = this.sessions.get(roomName);
    if (!state) return null;
    state.phase = "complete";
    state.phaseEndsAt = null;
    state.serverNow = Date.now();
    return state;
  }

  participantLeft(roomName, userId) {
    const state = this.sessions.get(roomName);
    if (state?.speaker?.userId === userId && (state.phase === "preparing" || state.phase === "answering")) {
      return this.completeTurn(roomName);
    }
    return null;
  }

  removeRoom(roomName) {
    const timer = this.timers.get(roomName);
    if (timer) clearTimeout(timer);
    this.timers.delete(roomName);
    this.sessions.delete(roomName);
  }

  schedulePhase(roomName, io) {
    const oldTimer = this.timers.get(roomName);
    if (oldTimer) clearTimeout(oldTimer);

    const state = this.sessions.get(roomName);
    if (!state?.phaseEndsAt) return;
    const timer = setTimeout(() => {
      const current = this.sessions.get(roomName);
      if (!current) return;

      if (current.phase === "preparing") {
        current.phase = "answering";
        current.phaseEndsAt = Date.now() + current.answerSeconds * 1000;
        current.serverNow = Date.now();
        this.schedulePhase(roomName, io);
      } else if (current.phase === "answering") {
        this.completeTurn(roomName);
      }
      io.to(roomName).emit("practice:state", this.getState(roomName));
    }, Math.max(0, state.phaseEndsAt - Date.now()));
    this.timers.set(roomName, timer);
  }
}

export default new ImpromptuRoomService();

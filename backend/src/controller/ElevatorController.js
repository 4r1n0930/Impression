import elevatorRoomService from "../services/ElevatorRoomService.js";
import ElevatorSession from "../models/ElevatorSession.js";

class ElevatorController {
  constructor() {
    this.getState = this.getState.bind(this);
    this.regenerateTopics = this.regenerateTopics.bind(this);
  }

  async _resolveSession(roomName) {
    return elevatorRoomService.loadSession(roomName) || ElevatorSession.findOne({ roomName }).lean();
  }

  async getState(req, res) {
    try {
      const roomName = String(req.params.roomName || "");
      const session = await this._resolveSession(roomName);
      if (!session) {
        return res.status(404).json({ message: "Elevator session not found" });
      }

      const publicState = elevatorRoomService.getPublicState(session);
      const myTopic = session.topics?.find(
        (topic) => topic.participantId === req.elevatorIdentity.participantId
      ) || null;

      return res.json({
        state: publicState,
        myTopic: myTopic
          ? {
              title: myTopic.title,
              description: myTopic.description,
              category: myTopic.category,
              difficulty: myTopic.difficulty,
              generation: myTopic.generation,
            }
          : null,
      });
    } catch (error) {
      console.error("Get elevator state error:", error);
      return res.status(500).json({ message: "Failed to load elevator room state" });
    }
  }

  async regenerateTopics(req, res) {
    try {
      const roomName = String(req.params.roomName || "");
      const result = await elevatorRoomService.regenerateTopics(
        roomName,
        req.app.get("io"),
        { userId: req.elevatorIdentity?.userId }
      );
      if (!result.ok) {
        return res.status(400).json({ message: result.reason });
      }
      return res.json({ message: "Topics regenerated", generation: result.generation });
    } catch (error) {
      console.error("Regenerate elevator topics error:", error);
      return res.status(500).json({ message: "Failed to regenerate topics" });
    }
  }
}

export default new ElevatorController();

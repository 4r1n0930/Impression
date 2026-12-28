import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { BACKEND_URL } from "../config";
import "../style/RoomConfig.css";

type RoomType = "interview" | "impromptu" | "elevator";

const PITCH_CATEGORIES = [
  "Startup Pitch",
  "Self Introduction",
  "Project Pitch",
  "Product Selling Pitch",
  "Situation-Based Pitch",
  "Random Category",
];

const DIFFICULTIES = ["Beginner", "Intermediate", "Advanced"];
const DURATIONS = [30, 45, 60, 90];
const ROUNDS = [1, 2, 3];

const RoomConfig: React.FC = () => {
  const navigate = useNavigate();

  const [roomName, setRoomName] = useState("");
  const [maxInterviewers, setMaxInterviewers] = useState(1);
  const [roomType, setRoomType] = useState<RoomType>("interview");
  const [password, setPassword] = useState("");
  const [pitchCategory, setPitchCategory] = useState("Random Category");
  const [difficulty, setDifficulty] = useState("Intermediate");
  const [speakingDuration, setSpeakingDuration] = useState(60);
  const [rounds, setRounds] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const increaseInterviewers = () => {
    if (maxInterviewers < 10) {
      setMaxInterviewers((prev) => prev + 1);
    }
  };

  const decreaseInterviewers = () => {
    if (maxInterviewers > 1) {
      setMaxInterviewers((prev) => prev - 1);
    }
  };

  const selectRoomType = (next: RoomType) => {
    if (next === "elevator" && maxInterviewers === 1) {
      setMaxInterviewers(5);
    } else if (next !== "elevator" && maxInterviewers === 5) {
      setMaxInterviewers(1);
    }
    setRoomType(next);
  };

  const handleSubmit = async (e: React.SyntheticEvent<HTMLFormElement, SubmitEvent>) => {
    e.preventDefault();
    setLoading(true);
    setError("");

    const nameToUse = roomName.trim() || `room-${Math.random().toString(36).substring(2, 8)}`;

    try {
      const token = localStorage.getItem("token");
      const res = await axios.post(
        `${BACKEND_URL}/rooms`,
        {
          roomName: nameToUse,
          maxInterviewers,
          password,
          roomType,
          ...(roomType === "elevator"
            ? {
                pitchCategory,
                difficulty,
                speakingDuration: Number(speakingDuration),
                rounds: Number(rounds),
              }
            : {}),
        },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const createdRoomName = res.data.room.name;

      const destination =
        roomType === "elevator"
          ? `/elevator/${encodeURIComponent(createdRoomName)}`
          : roomType === "impromptu"
            ? `/practice/${encodeURIComponent(createdRoomName)}`
            : `/interviewee/${encodeURIComponent(createdRoomName)}`;

      navigate(destination, { state: { password } });
    } catch (err: unknown) {
      setError(
        axios.isAxiosError<{ message?: string }>(err)
          ? err.response?.data?.message || "Failed to create room"
          : "Failed to create room"
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="room-config-container">
      <div className="room-config-card">
        <h2>Create Room</h2>

        <form onSubmit={handleSubmit} className="room-config-form">

          <div className="form-group">
            <label>Room Feature</label>
            <div className="room-type-options" role="group" aria-label="Room feature">
              <button
                type="button"
                className={`room-type-option ${roomType === "interview" ? "selected" : ""}`}
                aria-pressed={roomType === "interview"}
                onClick={() => selectRoomType("interview")}
              >
                <strong>Interview</strong>
                <span>AI-assisted mock interview</span>
              </button>
              <button
                type="button"
                className={`room-type-option ${roomType === "impromptu" ? "selected" : ""}`}
                aria-pressed={roomType === "impromptu"}
                onClick={() => selectRoomType("impromptu")}
              >
                <strong>Impromptu</strong>
                <span>Take turns answering random topics</span>
              </button>
              <button
                type="button"
                className={`room-type-option ${roomType === "elevator" ? "selected" : ""}`}
                aria-pressed={roomType === "elevator"}
                onClick={() => selectRoomType("elevator")}
              >
                <strong>Elevator</strong>
                <span>Group turn-by-turn pitch practice</span>
              </button>
            </div>
          </div>

          {/* Room Name */}
          <div className="form-group">
            <label>{roomType === "interview" ? "Interview Room Name" : "Practice Room Name"}</label>
            <input
              type="text"
              className="form-input"
              placeholder="Enter Name(optional)"
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
            />
          </div>

          {/* Max Interviewers / Participants */}
          <div className="form-group">
            <label>{roomType === "interview" ? "Maximum Interviewers" : "Maximum Participants"}</label>

            <div className="participant-control">
              <button
                type="button"
                className="counter-button"
                onClick={decreaseInterviewers}
                disabled={maxInterviewers <= 1}
              >
                -
              </button>

              <span className="participant-count">
                {maxInterviewers}
              </span>

              <button
                type="button"
                className="counter-button"
                onClick={increaseInterviewers}
                disabled={maxInterviewers >= 10}
              >
                +
              </button>
            </div>

            <span className="help-text">
              {roomType === "interview"
                ? "Candidate is not included in this count."
                : "Includes you and everyone joining the room."}
            </span>
          </div>

          {roomType === "elevator" && (
            <>
              <div className="form-group">
                <label htmlFor="elevator-category">Pitch Category</label>
                <select
                  id="elevator-category"
                  className="form-input"
                  value={pitchCategory}
                  onChange={(e) => setPitchCategory(e.target.value)}
                >
                  {PITCH_CATEGORIES.map((category) => (
                    <option key={category} value={category}>{category}</option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label htmlFor="elevator-difficulty">Difficulty Level</label>
                <select
                  id="elevator-difficulty"
                  className="form-input"
                  value={difficulty}
                  onChange={(e) => setDifficulty(e.target.value)}
                >
                  {DIFFICULTIES.map((level) => (
                    <option key={level} value={level}>{level}</option>
                  ))}
                </select>
              </div>

              <div className="elevator-config-grid">
                <div className="form-group">
                  <label htmlFor="elevator-duration">Speaking Duration</label>
                  <select
                    id="elevator-duration"
                    className="form-input"
                    value={speakingDuration}
                    onChange={(e) => setSpeakingDuration(Number(e.target.value))}
                  >
                    {DURATIONS.map((seconds) => (
                      <option key={seconds} value={seconds}>{seconds} seconds</option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label htmlFor="elevator-rounds">Number of Rounds</label>
                  <select
                    id="elevator-rounds"
                    className="form-input"
                    value={rounds}
                    onChange={(e) => setRounds(Number(e.target.value))}
                  >
                    {ROUNDS.map((count) => (
                      <option key={count} value={count}>{count}</option>
                    ))}
                  </select>
                </div>
              </div>
            </>
          )}

          {/* Password */}
          <div className="form-group">
            <label>Meeting Password</label>
            <input
              type="password"
              className="form-input"
              placeholder="Enter meeting password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>

          {error && <p className="error-text">{error}</p>}

          <button
            type="submit"
            className="submit-button"
            disabled={loading}
          >
            {loading
              ? "Creating..."
              : roomType === "elevator"
                ? "Create Elevator Room"
                : roomType === "impromptu"
                  ? "Create Impromptu Room"
                  : "Create Interview Room"}
          </button>

        </form>
      </div>
    </div>
  );
};

export default RoomConfig;

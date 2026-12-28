
import { useEffect, useRef, useState, type FormEvent } from "react";

import { useLocation, useNavigate, useParams } from "react-router-dom";

import {
  LiveKitRoom,
  ParticipantTile,
  useLocalParticipant,
  useParticipants,
  useTracks,
} from "@livekit/components-react";

import { Track } from "livekit-client";
import "@livekit/components-styles";

import {
  Check,
  Copy,
  Mic,
  MicOff,
  PhoneOff,
  Users,
  Video,
  VideoOff,
} from "lucide-react";

import { BACKEND_URL } from "../config";
import { decodeElevatorClaims } from "../elevator/api";
import {
  useElevatorSession,
  type ElevatorSessionController,
} from "../elevator/useElevatorSession";

import { ELEVATOR_CRITERIA_LABELS } from "../elevator/types";
import "../style/ElevatorRoom.css";

// ---------------------------------------------
// User Details
// ---------------------------------------------

function getSavedUser(): { name: string; email: string } {
  try {
    const saved = JSON.parse(localStorage.getItem("user") || "{}");

    const email =
      typeof saved.email === "string" ? saved.email : "";

    return {
      name:
        typeof saved.name === "string"
          ? saved.name
          : email.split("@")[0],
      email,
    };
  } catch {
    return { name: "", email: "" };
  }
}

// ---------------------------------------------
// Timer Formatter
// ---------------------------------------------

const formatClock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(
    Math.max(0, seconds) % 60
  ).padStart(2, "0")}`;

// ---------------------------------------------
// Elevator Room View
// ---------------------------------------------

const ElevatorRoomView = ({
  session,
  onLeave,
}: {
  session: ElevatorSessionController;
  onLeave: () => void;
}) => {
  const {
    state,
    access,
    myTopic,
    myLatestEvaluation,
    secondsLeft,
    error,
  } = session;

  const { localParticipant, isMicrophoneEnabled, isCameraEnabled } =
    useLocalParticipant();

  const participants = useParticipants();

  const tracks = useTracks([
    { source: Track.Source.Camera, withPlaceholder: true },
  ]);

  const [copied, setCopied] = useState(false);

  const [manualOverride, setManualOverride] = useState<{
    turnId: string;
    text: string;
  } | null>(null);

  const currentTurnId = state?.currentTurn?.turnId || "";

  const manualDraft =
    manualOverride?.turnId === currentTurnId
      ? manualOverride.text
      : session.manualTranscript || "";

  const isHost = Boolean(access?.isHost);
  const isMyTurn = session.isMyTurn;

  const timerActive = Boolean(state?.timer.active);
  const isCompleted = state?.status === "completed";

  const canStart =
    isHost &&
    (state?.status === "waiting" ||
      state?.status === "topics_ready");

  // -------------------------------------------
  // Invite Link
  // -------------------------------------------

  const inviteUrl = `${window.location.origin}/elevator/${encodeURIComponent(
    state?.roomName || ""
  )}`;

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);

      setCopied(true);

      window.setTimeout(() => setCopied(false), 1800);
    } catch (copyError) {
      console.error("Could not copy invite link:", copyError);
    }
  };

  // -------------------------------------------
  // Current Topic
  // -------------------------------------------

  const turn = state?.currentTurn;

  const currentTopic = turn
    ? {
        title: turn.topicTitle,
        description: turn.topicDescription,
        category: turn.category,
        difficulty: turn.difficulty,
      }
    : myTopic;

  // -------------------------------------------
  // Room Status
  // -------------------------------------------

  const statusLabel: Record<string, string> = {
    waiting: "Waiting to start",
    topics_ready: "Topics ready",
    active: "Activity in progress",
    completed: "Activity complete",
  };

  // -------------------------------------------
  // UI
  // -------------------------------------------

  return (
    <div className="elevator-room">

      {/* Header */}

      <header className="elevator-header">
        <div>
          <span className="elevator-eyebrow">
            ELEVATOR PITCH
          </span>

          <h1>{state?.roomName}</h1>
        </div>

        <div className="elevator-header-actions">
          <span
            className={`elevator-status-pill elevator-status-${
              state?.status || "waiting"
            }`}
          >
            {statusLabel[state?.status || "waiting"]}
          </span>

          <button
            className="elevator-secondary-button"
            onClick={copyInvite}
          >
            {copied ? <Check size={16} /> : <Copy size={16} />}
            {copied ? "Copied" : "Invite"}
          </button>

          <span
            className="elevator-participant-count"
            title={`${participants.length} in video room`}
          >
            <Users size={17} />
            {participants.length}
          </span>

          <button
            className="elevator-leave-button"
            onClick={onLeave}
          >
            <PhoneOff size={16} />
            Leave
          </button>
        </div>
      </header>

      {/* Main Content */}

      <main className="elevator-main">

        {/* Pitch Stage */}

        <section className="elevator-stage">

          <div className="elevator-stage-top">
            <span className="elevator-round-badge">
              Round {state?.currentRound || 0} /{" "}
              {state?.config.rounds || 1}
            </span>

            <span className="elevator-duration-badge">
              {state?.config.speakingDuration || 60}s pitch
            </span>
          </div>

          {/* Timer */}

          <div className="elevator-clock">
            <span className="elevator-clock-label">
              {isCompleted
                ? "Finished"
                : timerActive
                ? "Speaking time left"
                : "Countdown"}
            </span>

            <strong>
              {isCompleted
                ? "Done"
                : timerActive
                ? formatClock(secondsLeft)
                : "--:--"}
            </strong>

            <span className="elevator-speaker-label">
              {state?.currentTurn
                ? `Current speaker: ${state.currentTurn.participantName}${
                    isMyTurn ? " (you)" : ""
                  }`
                : "Waiting for the host to start"}
            </span>
          </div>

          {/* Topic Card */}

          <div className="elevator-topic-card" aria-live="polite">
            <div className="elevator-topic-meta">
              <span>
                {currentTopic?.category ||
                  state?.config.pitchCategory}
              </span>

              <span>
                {currentTopic?.difficulty ||
                  state?.config.difficulty}
              </span>

              {state?.topicGeneration && (
                <span>
                  Topic set #{state.topicGeneration}
                </span>
              )}
            </div>

            {currentTopic?.title ? (
              <>
                <h2>{currentTopic.title}</h2>

                {currentTopic.description && (
                  <p>{currentTopic.description}</p>
                )}
              </>
            ) : (
              <p className="elevator-topic-placeholder">
                Topics are generated when the room is ready to start.
              </p>
            )}
          </div>

          {/* Host Controls */}

          {isHost && canStart && (
            <div className="elevator-host-controls">

              <button
                className="elevator-secondary-button"
                onClick={() =>
                  void session.regenerateTopicsViaApi()
                }
                disabled={state?.status === "topics_ready"}
              >
                {state?.status === "topics_ready"
                  ? "Topics Generated"
                  : "Generate Topics"}
              </button>

              <button
                className="elevator-primary-button"
                onClick={() => void session.startActivity()}
              >
                Start Activity
              </button>
            </div>
          )}

          {/* Pitch Controls */}

          {state?.status === "active" && isMyTurn && (
            <div className="elevator-speak-controls">

              {!timerActive ? (
                <button
                  className="elevator-primary-button"
                  onClick={() => void session.startPitch()}
                >
                  Start Pitch
                </button>
              ) : (
                <button
                  className="elevator-secondary-button"
                  onClick={() => void session.finishPitch()}
                >
                  Finish Pitch Early
                </button>
              )}

              {/* Transcription Status */}

              <span className="elevator-transcription-note">
                {state.transcriptionAvailable
                  ? session.transcriptionStatus.status === "open"
                    ? "Live speech transcription is active."
                    : "Speak clearly into your microphone for live transcription."
                  : "Live transcription is unavailable on the server; enter your transcript manually below."}
              </span>

              {/* Manual Transcript */}

              <div className="elevator-manual-transcript">
                <label htmlFor="elevator-transcript-input">
                  Transcript (auto-captured or manual fallback)
                </label>

                <textarea
                  id="elevator-transcript-input"
                  value={manualDraft}
                  onChange={(event) =>
                    setManualOverride({
                      turnId: currentTurnId,
                      text: event.target.value,
                    })
                  }
                  placeholder="Your pitch transcript appears here from speech recognition, or you can type/edit it before finishing."
                  rows={3}
                />

                <button
                  className="elevator-secondary-button"
                  onClick={() =>
                    void session.submitTranscript(manualDraft)
                  }
                  disabled={!manualDraft.trim()}
                >
                  Save Transcript
                </button>
              </div>
            </div>
          )}

          {/* Other Participant Turn */}

          {state?.status === "active" &&
            !isMyTurn &&
            state.currentTurn && (
              <p className="elevator-waiting-copy">
                Listen while {state.currentTurn.participantName} delivers
                their pitch. Your topic and turn will appear automatically.
              </p>
            )}

          {/* AI Evaluation */}

          {myLatestEvaluation && (
            <div
              className="elevator-feedback-card"
              aria-live="polite"
            >
              <h3>
                Your pitch feedback · Round{" "}
                {myLatestEvaluation.round}
              </h3>

              <p className="elevator-feedback-score">
                Score:{" "}
                <strong>
                  {myLatestEvaluation.evaluation.totalScore ?? "—"} / 100
                </strong>
              </p>

              {myLatestEvaluation.evaluation.overallFeedback && (
                <p>
                  {myLatestEvaluation.evaluation.overallFeedback}
                </p>
              )}

              {myLatestEvaluation.evaluation.criteria && (
                <div className="elevator-criteria-grid">
                  {ELEVATOR_CRITERIA_LABELS.map(
                    ({ key, label, max }) => (
                      <div
                        className="elevator-criterion"
                        key={key}
                      >
                        <span>{label}</span>

                        <strong>
                          {myLatestEvaluation.evaluation.criteria?.[
                            key
                          ] ?? "—"}{" "}
                          / {max}
                        </strong>
                      </div>
                    )
                  )}
                </div>
              )}

              {myLatestEvaluation.evaluation.suggestions.length > 0 && (
                <div>
                  <h4>Suggestions</h4>

                  <ul>
                    {myLatestEvaluation.evaluation.suggestions.map(
                      (item, index) => (
                        <li key={index}>{item}</li>
                      )
                    )}
                  </ul>
                </div>
              )}

              {myLatestEvaluation.evaluation.warnings.length > 0 && (
                <p className="elevator-warning">
                  {myLatestEvaluation.evaluation.warnings.join(" ")}
                </p>
              )}
            </div>
          )}

          {/* Error Message */}

          {error && (
            <p className="elevator-error" role="alert">
              {error}
            </p>
          )}

        </section>

        {/* Sidebar */}

        <aside className="elevator-sidebar">

          {/* Participants */}

          <div className="elevator-panel">
            <h2>
              Participants ({state?.participants.length || 0})
            </h2>

            <ul className="elevator-participant-list">
              {(state?.participants || []).map((participant) => (
                <li key={participant.participantId}>
                  <span className="elevator-person-avatar">
                    {(participant.name || "?")
                      .slice(0, 1)
                      .toUpperCase()}
                  </span>

                  <span className="elevator-person-name">
                    {participant.name || "Guest"}

                    {participant.participantId ===
                      access?.participantId && " (you)"}

                    {participant.isHost && " · Host"}
                  </span>

                  <span
                    className={`elevator-connection ${
                      participant.connected
                        ? "online"
                        : "offline"
                    }`}
                  >
                    {participant.connected
                      ? "Online"
                      : "Offline"}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {/* Speaking Order */}

          <div className="elevator-panel">
            <h2>Speaking Order</h2>

            <ol className="elevator-order-list">
              {(state?.speakingOrder || []).map(
                (entry, index) => (
                  <li
                    key={entry.participantId}
                    className={
                      state?.currentTurn?.participantId ===
                        entry.participantId &&
                      state.status === "active"
                        ? "active"
                        : ""
                    }
                  >
                    <span className="elevator-order-index">
                      {index + 1}
                    </span>

                    <span>
                      {entry.name || `Participant ${index + 1}`}
                    </span>
                  </li>
                )
              )}

              {(state?.speakingOrder || []).length === 0 && (
                <li className="elevator-empty-item">
                  Order set once topics are generated.
                </li>
              )}
            </ol>
          </div>

          {/* Turns */}

          <div className="elevator-panel">
            <h2>
              Turns ({state?.turns.length || 0})
            </h2>

            <ul className="elevator-turn-list">
              {(state?.turns || []).map((turn) => (
                <li
                  key={turn.turnId}
                  className={`elevator-turn-${turn.status}`}
                >
                  <span>
                    R{turn.round} ·{" "}
                    {turn.participantName || "Participant"}
                  </span>

                  <span className="elevator-turn-status">
                    {turn.status}

                    {typeof turn.evaluation?.totalScore ===
                      "number" &&
                      ` · ${turn.evaluation.totalScore}`}
                  </span>
                </li>
              ))}

              {(state?.turns || []).length === 0 && (
                <li className="elevator-empty-item">
                  Turns appear when the activity starts.
                </li>
              )}
            </ul>
          </div>
        </aside>

        {/* Video Grid */}

        <section
          className="elevator-video-grid"
          aria-label="Room video"
        >
          {tracks.map((track) => (
            <div
              className="elevator-video-tile"
              key={track.participant.identity}
            >
              <ParticipantTile trackRef={track} />

              <span>
                {track.participant.name ||
                  track.participant.identity}
              </span>
            </div>
          ))}
        </section>

      </main>

      {/* Footer Controls */}

      <footer className="elevator-footer">

        <button
          className="elevator-device-button"
          onClick={() =>
            localParticipant.setMicrophoneEnabled(
              !isMicrophoneEnabled
            )
          }
          aria-label={
            isMicrophoneEnabled
              ? "Mute microphone"
              : "Turn microphone on"
          }
        >
          {isMicrophoneEnabled ? (
            <Mic size={18} />
          ) : (
            <MicOff size={18} />
          )}
        </button>

        <button
          className="elevator-device-button"
          onClick={() =>
            localParticipant.setCameraEnabled(!isCameraEnabled)
          }
          aria-label={
            isCameraEnabled
              ? "Turn camera off"
              : "Turn camera on"
          }
        >
          {isCameraEnabled ? (
            <Video size={18} />
          ) : (
            <VideoOff size={18} />
          )}
        </button>

        <button
          className="elevator-leave-button"
          onClick={onLeave}
        >
          <PhoneOff size={16} />
          Leave room
        </button>

      </footer>
    </div>
  );
};

// ---------------------------------------------
// Main Elevator Room Component
// ---------------------------------------------

const ElevatorRoom = () => {
  const { roomName: rawRoomName } = useParams();

  const roomName = decodeURIComponent(rawRoomName || "");

  const location = useLocation();
  const navigate = useNavigate();

  const session = useElevatorSession(roomName);

  const [savedUser] = useState(getSavedUser);

  const [name, setName] = useState(savedUser.name);

  const [password, setPassword] = useState(
    (location.state as { password?: string } | null)?.password || ""
  );

  const autoJoinedRef = useRef(false);

  // -------------------------------------------
  // Authentication
  // -------------------------------------------

  const authToken = localStorage.getItem("token");

  const claims = authToken
    ? decodeElevatorClaims(authToken)
    : null;

  const loggedInUserId =
    claims?.userId || claims?.creatorUserId || null;

  const isCreator = Boolean(
    loggedInUserId &&
      session.roomInfo?.creator &&
      String(loggedInUserId) ===
        String(session.roomInfo.creator)
  );

  const { roomValid, access, join, leave } = session;

  // -------------------------------------------
  // Cleanup
  // -------------------------------------------

  useEffect(() => {
    return () => {
      leave();
    };
  }, [leave]);

  // -------------------------------------------
  // Automatic Host Join
  // -------------------------------------------

  useEffect(() => {
    const createdPassword = (
      location.state as { password?: string } | null
    )?.password;

    if (
      roomValid &&
      isCreator &&
      authToken &&
      createdPassword &&
      name.trim() &&
      !access &&
      !autoJoinedRef.current
    ) {
      autoJoinedRef.current = true;

      void join({
        name,
        password: createdPassword,
        isHost: true,
      });
    }
  }, [
    access,
    authToken,
    isCreator,
    join,
    location.state,
    name,
    roomValid,
  ]);

  // -------------------------------------------
  // Join Form
  // -------------------------------------------

  const handleJoinSubmit = (event: FormEvent) => {
    event.preventDefault();

    void session.join({
      name,
      password,
      isHost: isCreator,
    });
  };

  // -------------------------------------------
  // Loading State
  // -------------------------------------------

  if (session.roomValid === null) {
    return (
      <div className="elevator-loading">
        Checking Elevator room…
      </div>
    );
  }

  // -------------------------------------------
  // Invalid Room
  // -------------------------------------------

  if (!session.roomValid) {
    return (
      <div className="elevator-loading">
        <h1>Elevator room not found</h1>

        <p>This link is not an Elevator Pitch room.</p>

        <button
          className="elevator-primary-button"
          onClick={() => navigate("/dashboard")}
        >
          Back to dashboard
        </button>
      </div>
    );
  }

  // -------------------------------------------
  // Join Screen
  // -------------------------------------------

  if (!session.access) {
    return (
      <main className="elevator-join-screen">
        <form
          className="elevator-join-card"
          onSubmit={handleJoinSubmit}
        >
          <span className="elevator-eyebrow">
            ELEVATOR PITCH
          </span>

          <h1>Join {roomName}</h1>

          <p>
            Take turns delivering a concise pitch on your
            assigned topic.
          </p>

          <div className="elevator-join-meta">
            <span>
              {session.roomInfo?.elevatorConfig?.pitchCategory ||
                "Random Category"}
            </span>

            <span>
              {session.roomInfo?.elevatorConfig?.difficulty ||
                "Intermediate"}
            </span>

            <span>
              {session.roomInfo?.elevatorConfig?.speakingDuration ||
                60}
              s
            </span>

            <span>
              {session.roomInfo?.elevatorConfig?.rounds || 1}
              {" "}round(s)
            </span>
          </div>

          {isCreator && (
            <span className="elevator-host-badge">
              You are the room host
            </span>
          )}

          <label>
            Your name

            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>

          <label>
            Room password

            <input
              type="password"
              value={password}
              onChange={(event) =>
                setPassword(event.target.value)
              }
              required
            />
          </label>

          {session.error && (
            <p className="elevator-error" role="alert">
              {session.error}
            </p>
          )}

          <button
            className="elevator-primary-button"
            disabled={session.joining}
          >
            {session.joining
              ? "Joining…"
              : isCreator
              ? "Enter as host"
              : "Join Elevator room"}
          </button>
        </form>
      </main>
    );
  }

  // -------------------------------------------
  // LiveKit Room
  // -------------------------------------------

  return (
    <LiveKitRoom
      audio
      video
      token={session.access.livekitToken}
      serverUrl={session.access.livekitUrl || BACKEND_URL}
      data-lk-theme="default"
      className="livekit-container"
    >
      <ElevatorRoomView
        session={session}
        onLeave={() => {
          session.leave();
          navigate("/dashboard");
        }}
      />
    </LiveKitRoom>
  );
};

export default ElevatorRoom;

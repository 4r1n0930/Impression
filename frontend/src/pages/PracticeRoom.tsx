 import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import axios from "axios";
import {
  LiveKitRoom,
  ParticipantTile,
  RoomAudioRenderer,
  StartAudio,
  useLocalParticipant,
  useParticipants,
  useTracks,
} from "@livekit/components-react";
import { Track } from "livekit-client";
import "@livekit/components-styles";
import { io, type Socket } from "socket.io-client";
import { BACKEND_URL } from "../config";
import "../style/PracticeRoom.css";
import PracticeFeedback from "../components/PracticeFeedback";
import { Camera, CameraOff, Check, Copy, Mic, MicOff, PhoneOff, RefreshCw, Users } from "lucide-react";

interface PracticeSpeaker {
  userId: string;
  socketId: string;
  userName: string;
}

interface PracticeState {
  phase: "waiting" | "choosing" | "preparing" | "answering" | "complete";
  turnId?: string;
  speaker?: PracticeSpeaker;
  topic?: { text: string; category: string; difficulty: string };
  prepSeconds?: number;
  answerSeconds?: number;
  phaseEndsAt?: number | null;
  serverNow?: number;
  clientServerOffset?: number;
}

interface RoomUser {
  socketId: string;
  userId: string;
  userName: string;
}

const INTEREST_OPTIONS = [
  { value: "general", label: "General" },
  { value: "professional", label: "Professional" },
  { value: "personal", label: "Personal" },
  { value: "opinion", label: "Opinion" },
  { value: "hypothetical", label: "Hypothetical" },
  { value: "philosophical", label: "Philosophical" },
  { value: "creative", label: "Creative" },
  { value: "funny", label: "Funny" },
  { value: "past", label: "Past tense" },
  { value: "present", label: "Present tense" },
  { value: "future", label: "Future tense" },
] as const;

function getSavedUser(): { name: string; email: string } {
  try {
    const savedUser = JSON.parse(localStorage.getItem("user") || "{}");
    const email = typeof savedUser.email === "string" ? savedUser.email : "";
    return {
      name: typeof savedUser.name === "string" ? savedUser.name : email.split("@")[0],
      email,
    };
  } catch (error) {
    console.error("Could not read the signed-in user:", error);
    return { name: "", email: "" };
  }
}

const socket: Socket = io(BACKEND_URL, {
  autoConnect: false,
});

const PracticeRoomView = ({
  roomName,
  userName,
  practice,
  users,
  prepSeconds,
  answerSeconds,
  interests,
  difficulty,
  setPrepSeconds,
  setAnswerSeconds,
  setInterests,
  setDifficulty,
  error,
  onClaimTurn,
  onSwitchTopic,
  onStartPreparation,
  onSkipPhase,
  onLeave,
}: {
  roomName: string;
  userName: string;
  practice: PracticeState;
  users: RoomUser[];
  prepSeconds: number;
  answerSeconds: number;
  interests: string[];
  difficulty: string;
  setPrepSeconds: (value: number) => void;
  setAnswerSeconds: (value: number) => void;
  setInterests: (value: string[]) => void;
  setDifficulty: (value: string) => void;
  error: string;
  onClaimTurn: () => void;
  onSwitchTopic: () => void;
  onStartPreparation: () => void;
  onSkipPhase: () => void;
  onLeave: () => void;
}) => {
  const participants = useParticipants();
  const { localParticipant, isMicrophoneEnabled, isCameraEnabled } = useLocalParticipant();
  const tracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: true }]);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(0);
  const inviteUrl = `${window.location.origin}/practice/${encodeURIComponent(roomName)}`;
  const currentUser = users.find((user) => user.socketId === socket.id);
  const isMyTurn = Boolean(currentUser && practice.speaker?.userId === currentUser.userId);
  const isActive = practice.phase === "choosing" || practice.phase === "preparing" || practice.phase === "answering";
  const isTimed = practice.phase === "preparing" || practice.phase === "answering";
  const secondsLeft = practice.phaseEndsAt
    ? now === 0
      ? 0
      : Math.max(0, Math.ceil((practice.phaseEndsAt - (now + (practice.clientServerOffset || 0))) / 1000))
    : 0;

  useEffect(() => {
    if (!isTimed) return;
    const intervalId = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(intervalId);
  }, [isTimed, practice.phaseEndsAt]);

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch (copyError) {
      console.error("Could not copy practice invite link:", copyError);
    }
  };

  const formatClock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <div className="practice-room">
      <header className="practice-header">
        <div>
          <span className="practice-eyebrow">IMPROMPTU PRACTICE</span>
          <h1>{roomName}</h1>
        </div>
        <div className="practice-header-actions">
          <button className="practice-secondary-button" onClick={copyInvite}>
            {copied ? <Check size={16} /> : <Copy size={16} />}
            {copied ? "Copied" : "Invite"}
          </button>
          <span className="practice-participant-count" title={`${participants.length} participants`}>
            <Users size={17} /> {participants.length}
          </span>
        </div>
      </header>

      <main className="practice-main">
        <section className="practice-stage">
          <div className="practice-topic-card" aria-live="polite">
            {practice.topic ? (
              <>
                <div className="practice-topic-meta">
                  <span>{practice.topic.category}</span>
                  <span>{practice.topic.difficulty}</span>
                </div>
                <p className="practice-topic">{practice.topic.text}</p>
              </>
            ) : (
              <>
                <span className="practice-topic-meta">YOUR TURN, YOUR TOPIC</span>
                <p className="practice-topic-placeholder">
                  Claim the next turn to reveal a random topic to everyone in the room.
                </p>
              </>
            )}
          </div>

          <div className={`practice-clock practice-clock-${practice.phase}`}>
            <span className="practice-phase-label">
              {practice.phase === "preparing" && "Prepare"}
              {practice.phase === "answering" && "Your answer"}
              {practice.phase === "choosing" && "Choose your topic"}
              {practice.phase === "complete" && "Turn complete"}
              {practice.phase === "waiting" && "Ready"}
            </span>
            <strong>
              {practice.phase === "choosing"
                ? "Ready?"
                : isTimed
                  ? (now === 0 ? "--:--" : formatClock(secondsLeft))
                  : practice.phase === "complete" ? "Done" : "--:--"}
            </strong>
            {practice.speaker && isActive && (
              <span className="practice-speaker-label">
                {practice.phase === "choosing"
                  ? `${practice.speaker.userName} is choosing a topic`
                  : `${practice.speaker.userName} is taking this turn`}
              </span>
            )}
          </div>

          <div className="practice-turn-controls">
            {(practice.phase === "waiting" || practice.phase === "complete") && (
              <>
                <label>
                  Prepare
                  <select value={prepSeconds} onChange={(event) => setPrepSeconds(Number(event.target.value))}>
                    {[15, 30, 45, 60, 90, 120].map((value) => (
                      <option key={value} value={value}>{value < 60 ? `${value} sec` : `${value / 60} min`}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Answer
                  <select value={answerSeconds} onChange={(event) => setAnswerSeconds(Number(event.target.value))}>
                    {[30, 45, 60, 90, 120, 180].map((value) => (
                      <option key={value} value={value}>{value < 60 ? `${value} sec` : `${value / 60} min`}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Difficulty
                  <select value={difficulty} onChange={(event) => setDifficulty(event.target.value)}>
                    <option value="">All levels</option>
                    <option value="easy">Easy</option>
                    <option value="medium">Medium</option>
                    <option value="hard">Hard</option>
                  </select>
                </label>
                <button className="practice-primary-button" onClick={onClaimTurn}>
                  {practice.phase === "complete" ? "Take the next turn" : "Take the first turn"}
                </button>
              </>
            )}
            {practice.phase === "choosing" && isMyTurn && (
              <>
                <button className="practice-secondary-button" onClick={onSwitchTopic}>
                  <RefreshCw size={16} /> Switch topic
                </button>
                <button className="practice-primary-button" onClick={onStartPreparation}>
                  Start preparation
                </button>
              </>
            )}
            {(practice.phase === "preparing" || practice.phase === "answering") && isMyTurn && (
              <button className="practice-primary-button" onClick={onSkipPhase}>
                {practice.phase === "preparing" ? "Start answering now" : "Finish my turn"}
              </button>
            )}
            {isActive && !isMyTurn && (
              <p className="practice-waiting-copy">It’s {practice.speaker?.userName}’s turn. The next person can claim a turn when it ends.</p>
            )}
            {error && <p className="practice-error" role="alert">{error}</p>}
          </div>
          {(practice.phase === "waiting" || practice.phase === "complete") && (
            <details className="practice-interests">
              <summary>
                Interests{interests.length ? ` · ${interests.length} selected` : " · All"}
              </summary>
              <div className="practice-interest-options">
                {INTEREST_OPTIONS.map((interest) => (
                  <label key={interest.value}>
                    <input
                      type="checkbox"
                      checked={interests.includes(interest.value)}
                      onChange={(event) => setInterests(
                        event.target.checked
                          ? [...interests, interest.value]
                          : interests.filter((value) => value !== interest.value)
                      )}
                    />
                    {interest.label}
                  </label>
                ))}
              </div>
            </details>
          )}
          <PracticeFeedback
            socket={socket}
            turnId={practice.turnId}
            phase={practice.phase}
            speakerName={practice.speaker?.userName}
            topic={practice.topic?.text}
            isSpeaker={isMyTurn}
          />
        </section>

        <aside className="practice-people">
          <h2>In this room</h2>
          {users.map((user) => (
            <div className="practice-person" key={user.socketId}>
              <span className="practice-person-avatar">{user.userName.slice(0, 1).toUpperCase()}</span>
              <span>{user.userName}{user.userName === userName ? " (you)" : ""}</span>
              {practice.speaker?.userId === user.userId && isActive && <span className="practice-speaking-tag">Speaking</span>}
            </div>
          ))}
        </aside>

        <section className="practice-video-grid" aria-label="Room video">
          {tracks.map((track) => (
            <div className="practice-video-tile" key={track.participant.identity}>
              <ParticipantTile trackRef={track} />
              <span>{track.participant.name || track.participant.identity}</span>
            </div>
          ))}
        </section>
      </main>

      <footer className="practice-footer">
        <button
          className="practice-device-button"
          onClick={() => localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled)}
          aria-label={isMicrophoneEnabled ? "Mute microphone" : "Turn microphone on"}
        >
          {isMicrophoneEnabled ? <Mic size={18} /> : <MicOff size={18} />}
        </button>
        <button
          className="practice-device-button"
          onClick={() => localParticipant.setCameraEnabled(!isCameraEnabled)}
          aria-label={isCameraEnabled ? "Turn camera off" : "Turn camera on"}
        >
          {isCameraEnabled ? <Camera size={18} /> : <CameraOff size={18} />}
        </button>
        <button className="practice-leave-button" onClick={onLeave}>
          <PhoneOff size={17} /> Leave room
        </button>
      </footer>
    </div>
  );
};

const PracticeRoom = () => {
  const { roomName: rawRoomName } = useParams();
  const roomName = decodeURIComponent(rawRoomName || "");
  const location = useLocation();
  const navigate = useNavigate();
  const [savedUser] = useState(getSavedUser);
  const [name, setName] = useState(savedUser.name);
  const [email] = useState(savedUser.email);
  const [password, setPassword] = useState(
    (location.state as { password?: string } | null)?.password || ""
  );
  const [token, setToken] = useState<string | null>(null);
  const [livekitUrl, setLivekitUrl] = useState("");
  const [roomValid, setRoomValid] = useState<boolean | null>(null);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState("");
  const [users, setUsers] = useState<RoomUser[]>([]);
  const [practice, setPractice] = useState<PracticeState>({ phase: "waiting" });
  const [prepSeconds, setPrepSeconds] = useState(60);
  const [answerSeconds, setAnswerSeconds] = useState(60);
  const [interests, setInterests] = useState<string[]>([]);
  const [difficulty, setDifficulty] = useState("");
  const joinedRef = useRef(false);
  const autoJoinRef = useRef(false);

  useEffect(() => {
    axios.get(`${BACKEND_URL}/rooms/${encodeURIComponent(roomName)}`)
      .then((response) => setRoomValid(response.data?.room?.roomType === "impromptu"))
      .catch(() => setRoomValid(false));
  }, [roomName]);

  useEffect(() => {
    const handleRoomState = (state: PracticeState) => {
      setPractice({
        ...state,
        clientServerOffset: state.serverNow ? state.serverNow - Date.now() : 0,
      });
    };
    const handleUsers = (data: { users?: RoomUser[] }) => setUsers(data.users || []);
    const handlePracticeError = (data: { message?: string }) => setError(data.message || "Practice action failed.");
    const handleSocketError = (data: { message?: string }) => setError(data.message || "Could not join practice room.");
    const handleConnectionError = (connectionError: Error) => setError(connectionError.message);
    socket.on("practice:state", handleRoomState);
    socket.on("userJoined", handleUsers);
    socket.on("userLeft", handleUsers);
    socket.on("practice:error", handlePracticeError);
    socket.on("error", handleSocketError);
    socket.on("connect_error", handleConnectionError);
    return () => {
      if (joinedRef.current) socket.emit("leaveMeeting", { roomName, userName: name });
      joinedRef.current = false;
      socket.disconnect();
      socket.off("practice:state", handleRoomState);
      socket.off("userJoined", handleUsers);
      socket.off("userLeft", handleUsers);
      socket.off("practice:error", handlePracticeError);
      socket.off("error", handleSocketError);
      socket.off("connect_error", handleConnectionError);
    };
  }, [name, roomName]);

  const joinRoom = useCallback(async () => {
    if (!name.trim() || !roomName || !password) return;
    setJoining(true);
    setError("");
    try {
      const response = await axios.post(
        `${BACKEND_URL}/api/token`,
        { roomName, name: name.trim(), password, creator: false }
      );
      if (!response.data.practiceToken) {
        throw new Error("The server did not issue practice room access.");
      }
      socket.auth = { practiceToken: response.data.practiceToken };
      await new Promise<void>((resolve, reject) => {
        const handleConnect = () => {
          socket.off("connect_error", handleConnectError);
          resolve();
        };
        const handleConnectError = (connectionError: Error) => {
          socket.off("connect", handleConnect);
          reject(connectionError);
        };
        socket.once("connect", handleConnect);
        socket.once("connect_error", handleConnectError);
        socket.connect();
      });
      socket.emit("joinMeeting", {
        roomName,
        userName: name.trim(),
        email,
        role: "practice",
      });
      joinedRef.current = true;
      setToken(response.data.token);
      setLivekitUrl(response.data.livekitUrl);
    } catch (joinError) {
      if (axios.isAxiosError(joinError)) {
        setError(joinError.response?.data?.message || "Could not join the room. Check the room password.");
      } else {
        setError("Could not join the room.");
      }
    } finally {
      setJoining(false);
    }
  }, [email, name, password, roomName]);

  useEffect(() => {
    const createdRoomPassword = (location.state as { password?: string } | null)?.password;
    if (roomValid && createdRoomPassword && name.trim() && password && !token && !autoJoinRef.current) {
      autoJoinRef.current = true;
      void joinRoom();
    }
  }, [joinRoom, location.state, name, password, roomValid, token]);

  const claimTurn = () => {
    setError("");
    socket.emit("practice:claim-turn", { prepSeconds, answerSeconds, interests, difficulty });
  };

  const switchTopic = () => {
    setError("");
    socket.emit("practice:switch-topic");
  };

  const startPreparation = () => {
    setError("");
    socket.emit("practice:start-preparation");
  };

  const skipPhase = () => {
    setError("");
    socket.emit("practice:skip-phase");
  };

  const leaveRoom = () => {
    if (joinedRef.current) socket.emit("leaveMeeting", { roomName, userName: name });
    joinedRef.current = false;
    navigate("/dashboard");
  };

  if (roomValid === null) {
    return <div className="practice-loading">Checking practice room…</div>;
  }

  if (!roomValid) {
    return (
      <div className="practice-loading">
        <h1>Impromptu room not found</h1>
        <p>This link is not an Impromptu practice room.</p>
        <button className="practice-primary-button" onClick={() => navigate("/dashboard")}>Back to dashboard</button>
      </div>
    );
  }

  if (!token) {
    return (
      <main className="practice-join-screen">
        <form className="practice-join-card" onSubmit={(event) => { event.preventDefault(); void joinRoom(); }}>
          <span className="practice-eyebrow">IMPROMPTU PRACTICE</span>
          <h1>Join {roomName}</h1>
          <p>Join the room, take turns, and answer a random topic together.</p>
          <label>
            Your name
            <input value={name} onChange={(event) => setName(event.target.value)} required />
          </label>
          <label>
            Room password
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {error && <p className="practice-error" role="alert">{error}</p>}
          <button className="practice-primary-button" disabled={joining}>
            {joining ? "Joining…" : "Join practice room"}
          </button>
        </form>
      </main>
    );
  }

  return (
    <LiveKitRoom
      audio
      video
      token={token}
      serverUrl={livekitUrl}
      onDisconnected={leaveRoom}
      data-lk-theme="default"
      className="livekit-container"
    >
      <PracticeRoomView
        roomName={roomName}
        userName={name}
        practice={practice}
        users={users}
        prepSeconds={prepSeconds}
        answerSeconds={answerSeconds}
        interests={interests}
        difficulty={difficulty}
        setPrepSeconds={setPrepSeconds}
        setAnswerSeconds={setAnswerSeconds}
        setInterests={setInterests}
        setDifficulty={setDifficulty}
        error={error}
        onClaimTurn={claimTurn}
        onSwitchTopic={switchTopic}
        onStartPreparation={startPreparation}
        onSkipPhase={skipPhase}
        onLeave={leaveRoom}
      />
      <RoomAudioRenderer />
      <StartAudio
        label="Click to enable audio"
        style={{ position: "fixed", top: "76px", left: "50%", transform: "translateX(-50%)", zIndex: 100 }}
      />
    </LiveKitRoom>
  );
};

export default PracticeRoom;

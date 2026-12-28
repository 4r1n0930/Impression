import { useEffect, useState, useRef } from "react";
import { useParams, useLocation, useNavigate } from "react-router-dom";
import axios from "axios";
import {
  LiveKitRoom,
  ParticipantTile,
  RoomAudioRenderer,
  StartAudio,
  useTracks,
  useParticipants,
  useLocalParticipant,
  useRoomContext,
} from "@livekit/components-react";
import { Track } from "livekit-client";
import "@livekit/components-styles";
import { io, type Socket } from "socket.io-client";
import { BACKEND_URL } from "../config";
import "../style/Interviewee.css";
import "../style/InterviewRoom.css";
import AudioCapture from "../audio/AudioCapture";
import InterviewChat from "../components/InterviewChat";
import { Users, Copy, Check, HelpCircle } from "lucide-react";
import GradientMenu, { type ControlItem } from "../components/GradientMenu";
import {
  IoMicOutline,
  IoMicOffOutline,
  IoVideocamOutline,
  IoVideocamOffOutline,
  IoDesktopOutline,
  IoChatbubbleEllipsesOutline,
  IoCallOutline,
} from "react-icons/io5";

const socket: Socket = io(BACKEND_URL, {
  autoConnect: false,
  transports: ["websocket"],
  auth: { token: localStorage.getItem("token") || "" },
});

socket.on("connect_error", (err) => {
  console.error("Socket connect error:", err.message);
});

let currentSocketToken = "";

function ensureSocketConnected(authToken?: string | null) {
  const nextToken = authToken || localStorage.getItem("token") || "";
  if (socket.connected && currentSocketToken !== nextToken) {
    socket.disconnect();
  }
  currentSocketToken = nextToken;
  socket.auth = { token: nextToken };
  if (!socket.connected) socket.connect();
}

function disconnectSocket() {
  currentSocketToken = "";
  if (socket.connected) socket.disconnect();
}

const IntervieweeLayout = ({
  roomName,
  name,
  participantId,
}: {
  roomName: string;
  name: string;
  participantId?: string | null;
}) => {
  const navigate = useNavigate();
  const participants = useParticipants();
  const { localParticipant, isMicrophoneEnabled, isCameraEnabled, isScreenShareEnabled } = useLocalParticipant();
  const room = useRoomContext();
  const cameraTracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: true }]);
  const screenShareTracks = useTracks([{ source: Track.Source.ScreenShare, withPlaceholder: false }]);
  const captureRef = useRef<AudioCapture | null>(null);

  const [currentQuestion, setCurrentQuestion] = useState<string | null>(null);
  const [currentQuestionId, setCurrentQuestionId] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showChat, setShowChat] = useState(false);

  // Audio PCM capture setup
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const stopCapture = () => {
      captureRef.current?.stop();
      captureRef.current = null;
    };

    const startPCM = async () => {
      try {
        if (cancelled) return;
        const publication = localParticipant.getTrackPublication(Track.Source.Microphone);
        const localAudioTrack = publication?.track;
        const mediaTrack = localAudioTrack?.mediaStreamTrack;

        if (!publication || !localAudioTrack || !mediaTrack) {
          retryTimer = setTimeout(startPCM, 500);
          return;
        }

        if (captureRef.current) return;

        const stream = new MediaStream([mediaTrack]);
        const capture = new AudioCapture();
        captureRef.current = capture;

        await capture.start(stream, (pcm, sampleRate) => {
          if (!isMicrophoneEnabled) return;
          if (!socket.connected) return;

          socket.emit("pcm-data", {
            roomName,
            role: "interviewee",
            participantId: localParticipant.identity,
            speakerName: name,
            sampleRate,
            pcm: Array.from(pcm),
          });
        });

        console.log("PCM capture started (interviewee)", { roomName, sampleRate: 16000 });
      } catch (err) {
        console.error("PCM Capture Error:", err);
        stopCapture();
        if (!cancelled) retryTimer = setTimeout(startPCM, 1000);
      }
    };

    startPCM();
    const handleTrackPublished = () => {
      if (!captureRef.current && !cancelled) void startPCM();
    };
    localParticipant.on("trackPublished", handleTrackPublished as any);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      localParticipant.off("trackPublished", handleTrackPublished as any);
      stopCapture();
    };
  }, [localParticipant, isMicrophoneEnabled, roomName, name]);

  // Socket event listeners for authoritative active question & interview completion
  useEffect(() => {
    const handleQuestionActive = (data: any) => {
      const q = data?.question;
      if (typeof q === "string") {
        setCurrentQuestion(q);
        setCurrentQuestionId(data?.questionId || null);
      } else if (q && (q.text || q.question)) {
        setCurrentQuestion(q.text || q.question);
        setCurrentQuestionId(q.id || q.questionId || null);
      }
    };

    const handleQuestionCompleted = (data: any) => {
      const completedId = data?.question?.id || data?.question?.questionId;
      setCurrentQuestion((prev) => {
        if (!completedId || !currentQuestionId || completedId === currentQuestionId) {
          setCurrentQuestionId(null);
          return null;
        }
        return prev;
      });
    };

    const handleInterviewCompleted = () => {
      setCurrentQuestion(null);
      setCurrentQuestionId(null);
    };

    const handleReconnect = () => {
      socket.emit("joinMeeting", {
        roomName,
        userName: name,
        role: "interviewee",
        participantId: participantId || undefined,
      });
    };

    socket.on("question:active", handleQuestionActive);
    socket.on("question:detected", handleQuestionActive);
    socket.on("question:completed", handleQuestionCompleted);
    socket.on("interview:completed", handleInterviewCompleted);
    socket.on("interview:ended", handleInterviewCompleted);
    socket.on("connect", handleReconnect);

    return () => {
      socket.off("question:active", handleQuestionActive);
      socket.off("question:detected", handleQuestionActive);
      socket.off("question:completed", handleQuestionCompleted);
      socket.off("interview:completed", handleInterviewCompleted);
      socket.off("interview:ended", handleInterviewCompleted);
      socket.off("connect", handleReconnect);
    };
  }, [roomName, name, currentQuestionId]);

  const interviewerTracks = cameraTracks.filter((t: any) => !t.participant.isLocal);
  const localTrack = cameraTracks.find((t: any) => t.participant.isLocal);
  const meetingLink = `${window.location.origin}/room/${roomName}`;

  const handleCopyLink = () => {
    navigator.clipboard.writeText(meetingLink);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const leaveRoom = async () => {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(done, 1500);
      if (socket.connected) {
        socket.emit("leaveMeeting", { roomName, userName: name }, () => {
          clearTimeout(timer);
          done();
        });
      } else {
        clearTimeout(timer);
        done();
      }
    });
    disconnectSocket();
    room.disconnect();
    navigate(`/feedback/${encodeURIComponent(roomName)}`);
  };

  const toggleMic = () => localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
  const toggleCam = () => localParticipant.setCameraEnabled(!isCameraEnabled);
  const toggleScreenShare = () => localParticipant.setScreenShareEnabled(!isScreenShareEnabled);

  const controlItems: ControlItem[] = [
    {
      id: "mic",
      title: isMicrophoneEnabled ? "Mute" : "Unmute",
      icon: isMicrophoneEnabled ? <IoMicOutline /> : <IoMicOffOutline />,
      gradientFrom: "#a955ff",
      gradientTo: "#ea51ff",
      isOff: !isMicrophoneEnabled,
      onClick: toggleMic,
    },
    {
      id: "video",
      title: isCameraEnabled ? "Camera Off" : "Camera On",
      icon: isCameraEnabled ? <IoVideocamOutline /> : <IoVideocamOffOutline />,
      gradientFrom: "#56CCF2",
      gradientTo: "#2F80ED",
      isOff: !isCameraEnabled,
      onClick: toggleCam,
    },
    {
      id: "screen",
      title: "Share Screen",
      icon: <IoDesktopOutline />,
      gradientFrom: "#80FF72",
      gradientTo: "#7EE8FA",
      isOff: isScreenShareEnabled,
      onClick: toggleScreenShare,
    },
    {
      id: "chat",
      title: "Chat",
      icon: <IoChatbubbleEllipsesOutline />,
      gradientFrom: "#FF9966",
      gradientTo: "#FF5E62",
      isOff: showChat,
      onClick: () => setShowChat((prev) => !prev),
    },
    {
      id: "end-call",
      title: "End Call",
      icon: <IoCallOutline />,
      gradientFrom: "#FF416C",
      gradientTo: "#FF4B2B",
      onClick: leaveRoom,
    },
  ];

  return (
    <div className="room-wrapper">
      <header className="room-header">
        <div className="header-left">
          <button
            className={`invite-link-btn ${copiedLink ? "copied" : ""}`}
            onClick={handleCopyLink}
          >
            {copiedLink ? <Check size={14} /> : <Copy size={14} />}
            <span>{copiedLink ? "Copied!" : "Invite link"}</span>
          </button>
        </div>
        <div className="header-center">
          <h2 className="room-name">{roomName}</h2>
        </div>

        <div className="header-right">
          <button className="circular-participants-btn" title={`Participants (${participants.length})`}>
            <Users size={18} />
            <span className="participants-badge">{participants.length}</span>
          </button>
        </div>
      </header>

      <main className="interviewee-main">
        {screenShareTracks.length > 0 ? (
          <div className="screen-share-stage">
            {/* Active Screen Share Tile */}
            <div className="screen-tile-container">
              {screenShareTracks.map((screenTrack: any) => (
                <div key={screenTrack.participant.identity + "_screen"} className="screen-share-tile">
                  <ParticipantTile trackRef={screenTrack} />
                  <span className="participant-label">
                    {screenTrack.participant.isLocal
                      ? "Your Screen (Sharing)"
                      : `${screenTrack.participant.name || screenTrack.participant.identity}'s Screen`}
                  </span>
                </div>
              ))}
            </div>

            {/* Interviewers Row below screen share */}
            {interviewerTracks.length > 0 && (
              <div className="interviewer-subrow">
                {interviewerTracks.map((t: any) => (
                  <div key={t.participant.identity} className="interviewer-subrow-tile">
                    <ParticipantTile trackRef={t} />
                    <span className="participant-label">
                      {t.participant.name || t.participant.identity}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : interviewerTracks.length === 0 ? (
          <div className="waiting-container">
            <p className="waiting-message">
              Waiting for interviewers to join...
            </p>
          </div>
        ) : (
          <div className="interviewer-grid">
            {interviewerTracks.map((t: any) => (
              <div key={t.participant.identity} className="interviewers-tile">
                <ParticipantTile trackRef={t} />
                <span className="participant-label">
                  {t.participant.name || t.participant.identity}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="pip-tile">
          {localTrack && (
            <>
              <ParticipantTile trackRef={localTrack} />
              <span className="participant-label">You</span>
            </>
          )}
        </div>

        {currentQuestion && (
          <div className="bottom-question-banner">
            <div className="banner-title">
              <HelpCircle size={15} />
              <span>Active Question</span>
            </div>
            <p className="banner-question-text">{currentQuestion}</p>
          </div>
        )}
        <InterviewChat
          socket={socket}
          roomName={roomName}
          participantId={participantId || localParticipant.identity}
          isOpen={showChat}
          onClose={() => setShowChat(false)}
        />
      </main>

      <footer className="room-footer">
        <GradientMenu items={controlItems} />
      </footer>
    </div>
  );
};

const Interviewee = () => {
  const { roomName: rawRoomName } = useParams();
  const roomName = decodeURIComponent(rawRoomName || "");
  const location = useLocation();
  const navigate = useNavigate();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [livekitUrl, setLivekitUrl] = useState("");
  const [error, setError] = useState("");
  const [isJoining, setIsJoining] = useState(false);
  const [roomStatus, setRoomStatus] = useState<"loading" | "valid" | "invalid">("loading");

  // Check room validity
  useEffect(() => {
    if (!roomName) return;
    axios
      .get(`${BACKEND_URL}/rooms/${roomName}`)
      .then(() => setRoomStatus("valid"))
      .catch(() => setRoomStatus("invalid"));
  }, [roomName]);

  // Auto-fill logged in user info & handle state passed from RoomConfig
  useEffect(() => {
    let uName = name;
    let uEmail = email;

    const storedUserStr = localStorage.getItem("user");
    if (storedUserStr) {
      try {
        const storedUser = JSON.parse(storedUserStr);
        if (!uName && (storedUser.name || storedUser.email)) {
          uName = storedUser.name || storedUser.email.split("@")[0];
          setName(uName);
        }
        if (!uEmail && storedUser.email) {
          uEmail = storedUser.email;
          setEmail(storedUser.email);
        }
      } catch (e) {
        console.error("Error parsing stored user:", e);
      }
    }

    const statePass = (location.state as { password?: string })?.password;
    if (statePass) {
      setPassword(statePass);
      if (uName && uEmail && roomName && !token && !isJoining) {
        handleJoinDirect(uName, uEmail, statePass);
      }
    }
  }, [location.state, roomName]);

  const hasJoinedRef = useRef(false);

  const handleJoinDirect = async (uName: string, uEmail: string, pass: string) => {
    if (!uName || !uEmail || !roomName || !pass || hasJoinedRef.current) return;
    hasJoinedRef.current = true;
    setIsJoining(true);
    setError("");

    try {
      const jwtToken = localStorage.getItem("token");
      const headers: Record<string, string> = {};
      if (jwtToken && jwtToken !== "null" && jwtToken !== "undefined") {
        headers.Authorization = `Bearer ${jwtToken}`;
      }

      const res = await axios.post(
        `${BACKEND_URL}/api/token`,
        {
          roomName,
          name: uName,
          password: pass,
          role: "INTERVIEWEE",
          creator: true,
        },
        { headers }
      );

      const roomSocketToken = res.data.socketToken || jwtToken || "";
      const resolvedParticipantId = res.data.participantId || undefined;
      setParticipantId(resolvedParticipantId || null);

      ensureSocketConnected(roomSocketToken);
      socket.emit("joinMeeting", {
        roomName,
        userName: uName,
        email: uEmail,
        role: "interviewee",
        participantId: resolvedParticipantId,
      });

      setToken(res.data.token);
      setLivekitUrl(res.data.livekitUrl);
    } catch (err: any) {
      hasJoinedRef.current = false;
      setError(err.response?.data?.message || "Failed to join room. Please check password.");
    } finally {
      setIsJoining(false);
    }
  };

  const handleJoin = async () => {
    handleJoinDirect(name, email, password);
  };

  const roomNameRef = useRef(roomName);
  const nameRef = useRef(name);
  roomNameRef.current = roomName;
  nameRef.current = name;

  useEffect(() => {
    return () => {
      if (socket.connected) {
        if (roomNameRef.current && nameRef.current) {
          socket.emit("leaveMeeting", { roomName: roomNameRef.current, userName: nameRef.current });
        }
        disconnectSocket();
      }
    };
  }, []);

  if (roomStatus === "loading") {
    return (
      <div className="error-container">
        <p>Checking room status...</p>
      </div>
    );
  }

  if (roomStatus === "invalid") {
    return (
      <div className="error-container">
        <h2>Room Not Found</h2>
        <p>The meeting room you're looking for doesn't exist.</p>
        <button onClick={() => navigate("/dashboard")}>Back to Dashboard</button>
      </div>
    );
  }

  if (!token) {
    return (
      <div className="prejoin-container">
        <div className="prejoin-card">
          <h2>Candidate Portal: {roomName}</h2>
          <p className="prejoin-subtitle">
            Enter your details & room password to enter the interview
          </p>

          <div className="join-form">
            <input
              type="text"
              placeholder="Your Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              className="form-input"
            />
            <input
              type="email"
              placeholder="Your Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="form-input"
            />
            <input
              type="password"
              placeholder="Meeting Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="form-input"
            />

            {error && <p className="error-text">{error}</p>}

            <button
              className="submit-button"
              onClick={handleJoin}
              disabled={isJoining || !name.trim() || !email.trim() || !password}
            >
              {isJoining ? "Entering Room..." : "Enter Room"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <LiveKitRoom
      video={false}
      audio={false}
      token={token}
      serverUrl={livekitUrl}
      onDisconnected={() => navigate(`/feedback/${encodeURIComponent(roomName || "")}`)}
      data-lk-theme="default"
      className="livekit-container"
    >
      <IntervieweeLayout roomName={roomName || ""} name={name} participantId={participantId} />
      <RoomAudioRenderer />
      <StartAudio
        label="Click to enable audio"
        style={{ position: "fixed", top: "76px", left: "50%", transform: "translateX(-50%)", zIndex: 100 }}
      />
    </LiveKitRoom>
  );
};

export default Interviewee;
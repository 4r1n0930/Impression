import { useEffect, useState, useRef } from "react";
import {
  LiveKitRoom,
  ParticipantTile,
  useTracks,
  useParticipants,
  useLocalParticipant,
  useRoomContext,
} from "@livekit/components-react";
import { Track } from "livekit-client";
import "@livekit/components-styles";
import { useParams, useNavigate } from "react-router-dom";
import axios from "axios";
import { BACKEND_URL } from "../config";
import "../style/InterviewRoom.css";
import { io, type Socket } from "socket.io-client";
import AudioCapture from "../audio/AudioCapture";
import { Users, Copy, Sparkles, RefreshCw, Check, X, Mic, MicOff, Video, VideoOff, Monitor, MessageSquare, PhoneOff } from "lucide-react";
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

type QuestionStatus = "suggested" | "active" | "completed" | "dismissed";

interface PaletteQuestionItem {
  id: string;
  questionId?: string;
  type?: string;
  origin?: "ai_initial" | "interviewer" | "ai_followup" | string;
  question: string;
  text?: string;
  source?: string;
  status: QuestionStatus;
  category?: string;
  ambiguous?: boolean;
  askedBy?: { speakerName?: string | null; speaker_id?: string | null; speakerId?: string | null } | null;
  parentQuestionId?: string | null;
  answerCount?: number;
}

interface AmbiguityCandidate {
  questionId: string;
  utterance_id?: string;
  speaker_id?: string;
  speakerName?: string | null;
  timestamp?: string;
  text: string;
  category?: string;
}

interface AmbiguityState {
  reason?: string;
  candidates: AmbiguityCandidate[];
}

const normalizePaletteItem = (q: any, fallbackIdx = 0): PaletteQuestionItem | null => {
  if (!q) return null;
  const text = typeof q === "string" ? q : String(q.question || q.text || q.suggestedQuestion || "").trim();
  if (!text) return null;
  const id = String(q.id || q.questionId || `legacy_${fallbackIdx}_${text.slice(0, 16)}`);
  const type = String(q.type || q.action || "PRIMARY").toUpperCase();
  const status: QuestionStatus = ["suggested", "active", "completed", "dismissed"].includes(q.status)
    ? q.status
    : "suggested";
  return {
    id,
    questionId: id,
    type,
    origin: q.origin || (type.includes("FOLLOW") ? "ai_followup" : type === "INTERVIEWER" ? "interviewer" : "ai_initial"),
    question: text,
    text,
    source: q.source,
    status,
    category: q.category,
    ambiguous: Boolean(q.ambiguous),
    askedBy: q.askedBy || null,
    parentQuestionId: q.parentQuestionId || null,
    answerCount: typeof q.answerCount === "number" ? q.answerCount : 0,
  };
};

const parseLegacySuggested = (data: any): PaletteQuestionItem[] => {
  if (!data) return [];
  const raw = Array.isArray(data?.questions) ? data.questions : Array.isArray(data) ? data : [];
  return raw
    .map((q: any, idx: number) => normalizePaletteItem(q, idx))
    .filter((item: PaletteQuestionItem | null): item is PaletteQuestionItem => Boolean(item));
};

const InterviewerLayout = ({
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
  const captureRef = useRef<AudioCapture | null>(null);
  const seenUtterancesRef = useRef<Set<string>>(new Set());
  const room = useRoomContext();

  const cameraTracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: true }]);
  const screenShareTracks = useTracks([{ source: Track.Source.ScreenShare, withPlaceholder: false }]);

  const [palette, setPalette] = useState<PaletteQuestionItem[]>([]);
  const [activeQuestion, setActiveQuestion] = useState<PaletteQuestionItem | null>(null);
  const [ambiguity, setAmbiguity] = useState<AmbiguityState | null>(null);
  const [paletteFilter, setPaletteFilter] = useState<"all" | "suggested" | "completed">("all");
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showAiDrawer, setShowAiDrawer] = useState<boolean>(false);
  const [deepgramStatus, setDeepgramStatus] = useState<string>("connecting");
  const [socketError, setSocketError] = useState<string | null>(null);
  const [interviewCompleted, setInterviewCompleted] = useState<boolean>(false);
  const [showChat, setShowChat] = useState<boolean>(false);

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
            role: "interviewer",
            participantId: localParticipant.identity,
            speakerName: name,
            sampleRate,
            pcm: Array.from(pcm),
          });
        });

        console.log("PCM capture started (interviewer)", { roomName, sampleRate: 16000 });
      } catch (err) {
        console.error("PCM capture start error:", err);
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

  useEffect(() => {
    const applyPaletteState = (state: any) => {
      if (!state || !Array.isArray(state.palette)) return;
      const normalized = state.palette
        .map((item: any, idx: number) => normalizePaletteItem(item, idx))
        .filter((x: PaletteQuestionItem | null): x is PaletteQuestionItem => Boolean(x));
      setPalette(normalized);
      const active = state.activeQuestion
        ? normalizePaletteItem(state.activeQuestion)
        : normalized.find((q: PaletteQuestionItem) => q.status === "active") || null;
      setActiveQuestion(active);
      setAmbiguity(state.ambiguity && Array.isArray(state.ambiguity.candidates) ? state.ambiguity : null);
      if (state.status === "completed") setInterviewCompleted(true);
      setIsLoadingSuggestions(false);
    };

    const handlePending = () => {
      setIsLoadingSuggestions(true);
    };

    const handleDeepgramStatus = (data: any) => {
      if (!data?.status) return;
      setDeepgramStatus(String(data.status));
      if (data.status === "error") {
        console.error("Deepgram error:", data.reason || "unknown");
      }
    };

    const handleTranscriptEvent = (payload: any) => {
      const uttId = payload?.utterance?.utterance_id;
      if (!uttId || seenUtterancesRef.current.has(uttId)) return;
      seenUtterancesRef.current.add(uttId);
    };

    const handleQuestionActive = (payload: any) => {
      const normalized = normalizePaletteItem(payload?.question);
      if (normalized) {
        setActiveQuestion({ ...normalized, status: "active" });
        setAmbiguity(null);
      }
    };

    const handleQuestionCompleted = (payload: any) => {
      const completedId = payload?.question?.id || payload?.question?.questionId;
      if (completedId) {
        setActiveQuestion((prev) => (prev?.id === completedId ? null : prev));
      }
    };

    const handleQuestionIdentified = (payload: any) => {
      if (payload?.ambiguous && payload?.ambiguity) {
        setAmbiguity(payload.ambiguity);
      }
    };

    const handleFollowupGenerated = (payload: any) => {
      if (payload?.palette) {
        applyPaletteState(payload.palette);
        return;
      }
      if (Array.isArray(payload?.followups)) {
        setPalette((prev) => {
          const existingIds = new Set(prev.map((p) => p.id));
          const additions = payload.followups
            .map((item: any, idx: number) => normalizePaletteItem(item, idx))
            .filter((x: PaletteQuestionItem | null): x is PaletteQuestionItem => Boolean(x && !existingIds.has(x.id)));
          return additions.length ? [...prev, ...additions] : prev;
        });
      }
      setIsLoadingSuggestions(false);
    };

    const handleSuggestedCompat = (data: any) => {
      if (data?.palette) {
        applyPaletteState(data.palette);
        return;
      }
      const parsed = parseLegacySuggested(data);
      if (parsed.length) {
        setPalette((prev) => {
          if (prev.length > 0) return prev;
          return parsed;
        });
      }
      setIsLoadingSuggestions(false);
    };

    const handleTranscriptSync = (payload: any) => {
      if (Array.isArray(payload?.interviewer_transcript)) {
        for (const u of payload.interviewer_transcript) {
          if (u?.utterance_id) seenUtterancesRef.current.add(u.utterance_id);
        }
      }
      if (Array.isArray(payload?.interviewee_transcript)) {
        for (const u of payload.interviewee_transcript) {
          if (u?.utterance_id) seenUtterancesRef.current.add(u.utterance_id);
        }
      }
      if (payload?.palette) applyPaletteState(payload.palette);
    };

    const handleInterviewCompleted = () => {
      setInterviewCompleted(true);
    };

    const handleReconnect = () => {
      setSocketError(null);
      socket.emit("joinMeeting", {
        roomName,
        userName: name,
        role: "interviewer",
        participantId: participantId || undefined,
      });
    };

    const handleConnectError = (err: any) => {
      setSocketError(err?.message || "Socket connection failed");
      setDeepgramStatus("error");
    };

    socket.on("ai-suggestions-pending", handlePending);
    socket.on("deepgram:status", handleDeepgramStatus);
    socket.on("deepgram:error", handleDeepgramStatus);
    socket.on("palette:state", applyPaletteState);
    socket.on("interviewer:transcript", handleTranscriptEvent);
    socket.on("interviewee:transcript", handleTranscriptEvent);
    socket.on("question:identified", handleQuestionIdentified);
    socket.on("question:active", handleQuestionActive);
    socket.on("question:completed", handleQuestionCompleted);
    socket.on("followup:generated", handleFollowupGenerated);
    socket.on("ai-suggested-questions", handleSuggestedCompat);
    socket.on("transcript:sync", handleTranscriptSync);
    socket.on("interview:completed", handleInterviewCompleted);
    socket.on("connect", handleReconnect);
    socket.on("connect_error", handleConnectError);

    return () => {
      socket.off("ai-suggestions-pending", handlePending);
      socket.off("deepgram:status", handleDeepgramStatus);
      socket.off("deepgram:error", handleDeepgramStatus);
      socket.off("palette:state", applyPaletteState);
      socket.off("interviewer:transcript", handleTranscriptEvent);
      socket.off("interviewee:transcript", handleTranscriptEvent);
      socket.off("question:identified", handleQuestionIdentified);
      socket.off("question:active", handleQuestionActive);
      socket.off("question:completed", handleQuestionCompleted);
      socket.off("followup:generated", handleFollowupGenerated);
      socket.off("ai-suggested-questions", handleSuggestedCompat);
      socket.off("transcript:sync", handleTranscriptSync);
      socket.off("interview:completed", handleInterviewCompleted);
      socket.off("connect", handleReconnect);
      socket.off("connect_error", handleConnectError);
    };
  }, [roomName, name, participantId]);

  const handleCopyQuestion = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleSelectQuestion = (questionId: string) => {
    socket.emit("question:select", { questionId });
  };

  const handleCompleteQuestion = (questionId: string) => {
    socket.emit("question:complete", { questionId });
  };

  const handleDismissQuestion = (questionId: string) => {
    socket.emit("question:dismiss", { questionId });
  };

  const suggestedCount = palette.filter((q) => q.status === "suggested").length;
  const visiblePalette = palette.filter((item) => {
    if (paletteFilter === "suggested") return item.status === "suggested";
    if (paletteFilter === "completed") return item.status === "completed" || item.status === "dismissed";
    return item.status !== "active";
  });

  const isInterviewee = (participant: any) => {
    if (!participant) return false;
    try {
      const meta = JSON.parse(participant.metadata || "{}");
      if (meta.role === "INTERVIEWEE" || meta.role === "interviewee") return true;
    } catch (e) {
      // ignore
    }
    return false;
  };

  // Identify remote candidate (interviewee)
  const candidateTrackRef = cameraTracks.find((t: any) => !t.participant.isLocal && isInterviewee(t.participant))
    || cameraTracks.find((t: any) => !t.participant.isLocal);

  const candidateIdentity = candidateTrackRef?.participant?.identity;

  // Top row: All interviewers (local + remote co-interviewers)
  const interviewerTracks = cameraTracks.filter(
    (t: any) => t.participant.identity !== candidateIdentity
  );

  // Candidate camera track
  const candidateCamTrack = candidateIdentity
    ? cameraTracks.find((t: any) => t.participant.identity === candidateIdentity)
    : null;

  // Candidate screen share track (if active)
  const candidateScreenTrack = candidateIdentity
    ? screenShareTracks.find((t: any) => t.participant.identity === candidateIdentity)
    : null;

  const meetingLink = `${window.location.origin}/room/${roomName}`;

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
    navigate("/gratification");
  };

  const toggleMic = async () => {
    try {
      await localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
    } catch (e) {
      console.error("Error toggling mic:", e);
    }
  };

  const toggleCam = async () => {
    try {
      await localParticipant.setCameraEnabled(!isCameraEnabled);
    } catch (e) {
      console.error("Error toggling camera:", e);
    }
  };

  const toggleScreenShare = async () => {
    try {
      await localParticipant.setScreenShareEnabled(!isScreenShareEnabled);
    } catch (e) {
      console.error("Error toggling screen share:", e);
    }
  };

  const [copiedLink, setCopiedLink] = useState(false);

  const handleCopyLink = () => {
    navigator.clipboard.writeText(meetingLink);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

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
          <button
            className={`ai-trigger-btn ${showAiDrawer ? "active" : ""}`}
            onClick={() => setShowAiDrawer(!showAiDrawer)}
            title="Toggle Optional AI Suggested Questions"
          >
            <Sparkles size={15} />
            <span>AI Questions</span>
            {suggestedCount > 0 && (
              <span className="ai-count-badge">{suggestedCount}</span>
            )}
          </button>

          <button className="circular-participants-btn" title={`Participants (${participants.length})`}>
            <Users size={18} />
            <span className="participants-badge">{participants.length}</span>
          </button>
        </div>
      </header>

      <main className="interview-room-main">
        <div className="interview-content">
          <div className="video-section">
            {/* Top Row: All Interviewers */}
            <div className="interviewer-row">
              {interviewerTracks.length === 0 ? (
                <p className="waiting-text">No interviewers</p>
              ) : (
                interviewerTracks.map((t: any) => (
                  <div key={t.participant.identity + "_" + (t.source || "cam")} className="interviewer-tile">
                    <ParticipantTile trackRef={t} />
                    <span className="participant-label">
                      {t.participant.name || t.participant.identity} {t.participant.isLocal ? "(You)" : ""}
                    </span>
                  </div>
                ))
              )}
            </div>

            {/* Center Area: Participant & Screen Share (if shared) */}
            <div className="interviewee-section">
              {!candidateIdentity ? (
                <div className="waiting-container" style={{ textAlign: "center" }}>
                  <p className="waiting-text">Waiting for interviewee to join...</p>
                </div>
              ) : (
                <div className={`interviewee-stage-container ${candidateScreenTrack ? "has-screen-share" : ""}`}>
                  {/* Candidate Screen Share if active */}
                  {candidateScreenTrack && (
                    <div className="interviewee-tile-large screen-tile">
                      <ParticipantTile trackRef={candidateScreenTrack} />
                      <span className="participant-label">
                        {candidateScreenTrack.participant.name || "Interviewee"}'s Screen
                      </span>
                    </div>
                  )}

                  {/* Candidate Camera */}
                  {candidateCamTrack && (
                    <div className="interviewee-tile-large">
                      <ParticipantTile trackRef={candidateCamTrack} />
                      <span className="participant-label">
                        {candidateCamTrack.participant.name || "Interviewee"}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Question Palette Drawer */}
          {showAiDrawer && (
            <div className="ai-drawer-overlay">
              <div className="ai-panel drawer-mode">
                <div className="ai-panel-header">
                  <div className="header-title-group">
                    <Sparkles size={16} />
                    <h3>Question Palette</h3>
                    <span className="optional-badge">
                      {interviewCompleted ? "COMPLETED" : "LIVE"}
                    </span>
                  </div>
                  <button
                    className="ai-close-btn"
                    onClick={() => setShowAiDrawer(false)}
                    aria-label="Close AI panel"
                  >
                    <X size={16} />
                  </button>
                </div>

                {/* Authoritative Active Question */}
                {activeQuestion && (
                  <div className="question-card active-question-card">
                    <div className="question-card-header">
                      <span className="q-status-badge status-active">ACTIVE</span>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <button
                          className="q-action-btn"
                          onClick={() => handleCompleteQuestion(activeQuestion.id)}
                          title="Mark active question completed"
                        >
                          <Check size={12} /> Complete
                        </button>
                        <button
                          className="q-action-btn"
                          onClick={() => handleCopyQuestion(activeQuestion.question, activeQuestion.id)}
                          title="Copy question"
                        >
                          {copiedId === activeQuestion.id ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </div>
                    </div>
                    <p className="question-text">{activeQuestion.question}</p>
                  </div>
                )}

                {/* Concurrent Interviewer Ambiguity Alert */}
                {ambiguity && ambiguity.candidates.length > 1 && (
                  <div className="ambiguity-alert">
                    <span className="ambiguity-title">Concurrent questions detected — choose active:</span>
                    <div className="ambiguity-list">
                      {ambiguity.candidates.map((cand) => (
                        <button
                          key={cand.questionId}
                          className="ambiguity-option"
                          onClick={() => handleSelectQuestion(cand.questionId)}
                        >
                          <span className="ambiguity-speaker">{cand.speakerName || cand.speaker_id || "Interviewer"}</span>
                          <span className="ambiguity-text">{cand.text}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Status Filter */}
                <div className="palette-filter-row">
                  <button
                    className={`palette-filter-btn ${paletteFilter === "all" ? "active" : ""}`}
                    onClick={() => setPaletteFilter("all")}
                  >
                    All ({palette.filter((q) => q.status !== "active").length})
                  </button>
                  <button
                    className={`palette-filter-btn ${paletteFilter === "suggested" ? "active" : ""}`}
                    onClick={() => setPaletteFilter("suggested")}
                  >
                    Suggested ({suggestedCount})
                  </button>
                  <button
                    className={`palette-filter-btn ${paletteFilter === "completed" ? "active" : ""}`}
                    onClick={() => setPaletteFilter("completed")}
                  >
                    Done ({palette.filter((q) => q.status === "completed" || q.status === "dismissed").length})
                  </button>
                </div>

                <div className="questions-container">
                  {isLoadingSuggestions && visiblePalette.length === 0 ? (
                    <div className="suggestions-loading-state">
                      <div className="loading-header">
                        <RefreshCw size={14} className="animate-spin" />
                        <span>Generating follow-up suggestions...</span>
                      </div>
                      {[0, 1, 2].map((i) => (
                        <div key={i} className="question-card skeleton-card">
                          <div className="skeleton-line skeleton-badge" />
                          <div className="skeleton-line skeleton-text" />
                          <div className="skeleton-line skeleton-text short" />
                        </div>
                      ))}
                    </div>
                  ) : visiblePalette.length === 0 ? (
                    <div className="empty-questions-state">
                      No questions in this view yet. Ask a question or wait for AI follow-ups.
                    </div>
                  ) : (
                    visiblePalette.map((item) => {
                      const originLabel =
                        item.origin === "ai_followup"
                          ? "FOLLOW UP"
                          : item.origin === "interviewer"
                            ? "INTERVIEWER"
                            : "PRIMARY";
                      const badgeClass =
                        item.origin === "ai_followup"
                          ? "type-followup"
                          : item.origin === "interviewer"
                            ? "type-interviewer"
                            : "type-next";
                      return (
                        <div key={item.id} className={`question-card status-${item.status}`}>
                          <div className="question-card-header">
                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                              <span className={`q-type-badge ${badgeClass}`}>{originLabel}</span>
                              <span className={`q-status-badge status-${item.status}`}>
                                {item.status.toUpperCase()}
                              </span>
                            </div>
                            <button
                              className="q-action-btn"
                              onClick={() => handleCopyQuestion(item.question, item.id)}
                              title="Copy question"
                            >
                              {copiedId === item.id ? <Check size={12} /> : <Copy size={12} />}
                            </button>
                          </div>
                          <p className="question-text">{item.question}</p>
                          <div className="q-card-actions">
                            {item.status !== "active" && (
                              <button
                                className="q-action-btn primary"
                                onClick={() => handleSelectQuestion(item.id)}
                              >
                                Set Active
                              </button>
                            )}
                            {item.status !== "completed" && (
                              <button
                                className="q-action-btn"
                                onClick={() => handleCompleteQuestion(item.id)}
                              >
                                Complete
                              </button>
                            )}
                            {item.status !== "dismissed" && (
                              <button
                                className="q-action-btn danger"
                                onClick={() => handleDismissQuestion(item.id)}
                              >
                                Dismiss
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  <button
                    className="refresh-btn"
                    disabled={isLoadingSuggestions || interviewCompleted}
                    onClick={() => {
                      setIsLoadingSuggestions(true);
                      socket.emit("refresh-suggestions", { roomName });
                    }}
                  >
                    <RefreshCw size={15} className={isLoadingSuggestions ? "animate-spin" : ""} />
                    {isLoadingSuggestions ? "Generating..." : "Refresh Follow-ups"}
                  </button>
                  <button
                    className="refresh-btn end-interview-btn"
                    disabled={interviewCompleted}
                    onClick={() => {
                      socket.emit("endInterview", { roomName });
                    }}
                    title="Finalize dual transcripts and enable post-interview feedback report"
                  >
                    {interviewCompleted ? "Interview Completed" : "End Interview"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </main>

      <footer className="room-footer">
        <div
          className="dg-status"
          title={
            socketError
              ? `Transcription socket error: ${socketError}`
              : deepgramStatus === "open"
                ? "Deepgram connected"
                : `Deepgram: ${deepgramStatus}`
          }
        >
          <span className={`dg-dot ${socketError || deepgramStatus === "error" ? "err" : deepgramStatus === "open" ? "ok" : "warn"}`} />
          <span className="dg-label">
            {socketError ? `STT ERR: ${socketError}` : `STT ${deepgramStatus}`}
          </span>
        </div>
        <div className="floating-dock">
          <button
            className={"control-btn" + (isMicrophoneEnabled ? " active" : " inactive")}
            onClick={toggleMic}
            title={isMicrophoneEnabled ? "Mute" : "Unmute"}
          >
            {isMicrophoneEnabled ? <Mic size={20} /> : <MicOff size={20} />}
          </button>
          <button
            className={"control-btn" + (isCameraEnabled ? " active" : " inactive")}
            onClick={toggleCam}
            title={isCameraEnabled ? "Camera Off" : "Camera On"}
          >
            {isCameraEnabled ? <Video size={20} /> : <VideoOff size={20} />}
          </button>
          <button
            className={"control-btn" + (isScreenShareEnabled ? " screen-active" : " active")}
            onClick={toggleScreenShare}
            title={isScreenShareEnabled ? "Stop Sharing" : "Share Screen"}
          >
            <Monitor size={20} />
          </button>
          <button
            className={`control-btn ai-toggle ${showAiDrawer ? "ai-active" : ""}`}
            onClick={() => setShowAiDrawer(!showAiDrawer)}
            title="Optional AI Suggested Questions"
          >
            <Sparkles size={20} />
          </button>
          <button className="control-btn chat" title="Chat">
            <MessageSquare size={20} />
          </button>
          <button className="control-btn leave" onClick={leaveRoom} title="Leave">
            <PhoneOff size={20} />
          </button>
        </div>
        <GradientMenu items={controlItems} />
      </footer>
    </div>
  );
};

const InterviewRoom = () => {
  const { roomName } = useParams();
  const navigate = useNavigate();

  const [token, setToken] = useState<string | null>(null);
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [livekitUrl, setLivekitUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [userName, setUserName] = useState("");
  const [password, setPassword] = useState("");
  const [isJoining, setIsJoining] = useState(false);
  const [roomStatus, setRoomStatus] = useState<"loading" | "valid" | "invalid">("loading");

  useEffect(() => {
    if (!roomName) return;
    axios
      .get(`${BACKEND_URL}/rooms/${roomName}`)
      .then(() => setRoomStatus("valid"))
      .catch(() => setRoomStatus("invalid"));
  }, [roomName]);

  useEffect(() => {
    const storedUserStr = localStorage.getItem("user");
    if (storedUserStr) {
      try {
        const storedUser = JSON.parse(storedUserStr);
        if (storedUser.name || storedUser.email) {
          setUserName(storedUser.name || storedUser.email.split("@")[0]);
        }
      } catch (e) {
        console.error("Error parsing stored user:", e);
      }
    }
  }, []);

  const roomNameRef = useRef(roomName);
  const userNameRef = useRef(userName);
  roomNameRef.current = roomName;
  userNameRef.current = userName;

  useEffect(() => {
    return () => {
      if (socket.connected) {
        if (roomNameRef.current && userNameRef.current) {
          socket.emit("leaveMeeting", { roomName: roomNameRef.current, userName: userNameRef.current });
        }
        disconnectSocket();
      }
    };
  }, []);

  const handleJoin = async () => {
    if (!userName.trim() || !roomName) return;

    setIsJoining(true);
    setError(null);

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
          name: userName,
          password,
          role: "INTERVIEWER",
          creator: false,
        },
        { headers }
      );

      const roomSocketToken = res.data.socketToken || jwtToken || "";
      const resolvedParticipantId = res.data.participantId || undefined;
      setParticipantId(resolvedParticipantId || null);

      ensureSocketConnected(roomSocketToken);
      socket.emit("joinMeeting", {
        roomName,
        userName: userName,
        role: "interviewer",
        participantId: resolvedParticipantId,
      });

      setToken(res.data.token);
      setLivekitUrl(res.data.livekitUrl);

    } catch (err: any) {
      const msg =
        err.response?.data?.message ||
        "Failed to join room. You might not be authorized.";

      setError(msg);

      if (msg.toLowerCase().includes("full")) {
        alert(msg);
        navigate("/");
      }
    } finally {
      setIsJoining(false);
    }
  };

  if (roomStatus === "loading") {
    return (
      <div className="error-container">
        <p>Checking room...</p>
      </div>
    );
  }

  if (roomStatus === "invalid") {
    return (
      <div className="error-container">
        <h2>Room not found</h2>
        <p>The meeting room you're looking for doesn't exist.</p>
        <button onClick={() => navigate("/")}>Back to Landing</button>
      </div>
    );
  }

  if (error) {
    const isRoomFull = error.toLowerCase().includes("full");
    return (
      <div className="error-container">
        <h2>{isRoomFull ? "Room Full" : "Access Denied"}</h2>
        <p>{error}</p>
        <button onClick={() => navigate("/")}>Back to Landing</button>
      </div>
    );
  }

  if (!token) {
    return (
      <div className="prejoin-container">
        <div className="prejoin-card">
          <h2>Join Interview: {roomName}</h2>

          <div className="join-form">
            <input
              type="text"
              placeholder="Enter your name"
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              className="form-input"
              required
            />
            <input
              type="password"
              placeholder="Enter room password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="form-input"
              required
            />
            <button
              className="submit-button"
              onClick={() => handleJoin()}
              disabled={isJoining || !userName || !password}
            >
              {isJoining ? "Joining..." : "Join Room"}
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
      onDisconnected={() => {
        navigate("/gratification");
      }}
      data-lk-theme="default"
      className="livekit-container"
    >
      <InterviewerLayout roomName={roomName || ""} name={userName} participantId={participantId} />
    </LiveKitRoom>
  );
};

export default InterviewRoom;

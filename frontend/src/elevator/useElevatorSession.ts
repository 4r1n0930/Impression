
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { io, type Socket } from "socket.io-client";
import { BACKEND_URL } from "../config";

import {
  regenerateElevatorTopics,
  requestElevatorToken,
  verifyElevatorRoom,
} from "./api";

import type {
  ElevatorAccess,
  ElevatorEvaluationEvent,
  ElevatorParticipant,
  ElevatorPublicState,
  ElevatorRoomInfo,
  ElevatorSpeakingOrderEntry,
  ElevatorStatus,
  ElevatorTimerState,
  ElevatorTopic,
} from "./types";

// --------------------------------------------------
// Socket acknowledgement
// --------------------------------------------------

interface ElevatorAck {
  ok?: boolean;
  error?: string;
  reason?: string;
  publicState?: ElevatorPublicState;
  state?: ElevatorPublicState;
  generation?: number;
}

interface ElevatorParticipantsEvent {
  participants?: ElevatorParticipant[];
  speakingOrder?: ElevatorSpeakingOrderEntry[];
  status?: ElevatorStatus;
  serverNow?: number;
}

interface ElevatorTurnStartEvent {
  roomName: string;
  round: number;
  totalRounds: number;
  turnId: string;
  turnIndex: number;
  totalTurns: number;
  participantId: string;
  participantName: string;
  topic: ElevatorTopic;
  durationSeconds: number;
  timer: ElevatorTimerState;
  speakingOrder: ElevatorSpeakingOrderEntry[];
  serverNow: number;
}

interface ElevatorTimerUpdateEvent {
  roomName: string;
  turnId: string;
  participantId: string;
  round: number;
  timer: ElevatorTimerState;
}

interface ElevatorTurnCompleteEvent {
  roomName: string;
  turnId: string;
  round: number;
  participantId: string;
  participantName: string;
  actualSeconds: number;
  speakingDuration: number;
  reason: string;
  transcriptLength: number;
  serverNow: number;
}

interface ElevatorTranscriptEvent {
  roomName: string;
  participantId: string;
  turnId: string;
  text: string;
  source?: string;
}

interface ElevatorActivityCompleteEvent {
  roomName: string;
  completedAt: string;
  serverNow: number;
}

// --------------------------------------------------
// Socket acknowledgement helper
// --------------------------------------------------

const emitAck = (
  socket: Socket,
  event: string,
  payload: unknown = {}
): Promise<ElevatorAck> =>
  new Promise((resolve) => {
    socket.timeout(20000).emit(
      event,
      payload,
      (err: Error | null, response: ElevatorAck) => {
        if (err) {
          resolve({
            ok: false,
            error: err.message || "Request timed out.",
          });
        } else {
          resolve(response || {});
        }
      }
    );
  });

// --------------------------------------------------
// Hook
// --------------------------------------------------

export function useElevatorSession(roomName: string) {
  const [roomInfo, setRoomInfo] =
    useState<ElevatorRoomInfo | null>(null);

  const [roomValid, setRoomValid] =
    useState<boolean | null>(null);

  const [access, setAccess] =
    useState<ElevatorAccess | null>(null);

  const [socket, setSocket] =
    useState<Socket | null>(null);

  const [state, setState] =
    useState<ElevatorPublicState | null>(null);

  const [myTopic, setMyTopic] =
    useState<ElevatorTopic | null>(null);

  const [evaluations, setEvaluations] =
    useState<ElevatorEvaluationEvent[]>([]);

  const [liveTranscript, setLiveTranscript] =
    useState("");

  const [manualTranscript, setManualTranscript] =
    useState("");

  const [transcriptionStatus, setTranscriptionStatus] =
    useState<{
      status: string;
      reason?: string;
    }>({
      status: "idle",
    });

  const [error, setError] = useState("");
  const [joining, setJoining] = useState(false);

  const [clientServerOffset, setClientServerOffset] =
    useState(0);

  const [nowMs, setNowMs] = useState(() => Date.now());

  const socketRef = useRef<Socket | null>(null);

  // ------------------------------------------------
  // Verify room
  // ------------------------------------------------

  useEffect(() => {
    let active = true;

    setRoomInfo(null);
    setRoomValid(null);
    setError("");

    void verifyElevatorRoom(roomName)
      .then((info) => {
        if (!active) return;

        setRoomInfo(info);
        setRoomValid(Boolean(info));
      })
      .catch(() => {
        if (!active) return;

        setRoomInfo(null);
        setRoomValid(false);
      });

    return () => {
      active = false;
    };
  }, [roomName]);

  // ------------------------------------------------
  // Socket connection
  // ------------------------------------------------

  useEffect(() => {
    if (!access || !roomName) return;

    let active = true;

    const s = io(BACKEND_URL, {
      auth: {
        elevatorToken: access.elevatorToken,
      },

      autoConnect: false,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      reconnectionAttempts: 20,
    });

    socketRef.current = s;

    const syncOffset = (serverNow?: number) => {
      if (
        typeof serverNow === "number" &&
        Number.isFinite(serverNow)
      ) {
        setClientServerOffset(
          serverNow - Date.now()
        );
      }
    };

    // ----------------------------------------------
    // Connection
    // ----------------------------------------------

    const handleConnect = () => {
      if (!active) return;

      setSocket(s);
      setError("");

      s.emit(
        "elevator:join",
        {},
        (ack: ElevatorAck) => {
          if (!active) return;

          if (!ack?.ok) {
            setError(
              ack?.error ||
                ack?.reason ||
                "Could not join the Elevator room."
            );
            return;
          }

          const joinedState =
            ack.publicState || ack.state;

          if (joinedState) {
            setState(joinedState);
            syncOffset(joinedState.serverNow);
          }
        }
      );
    };

    // ----------------------------------------------
    // Room state
    // ----------------------------------------------

    const handleState = (
      payload: ElevatorPublicState
    ) => {
      if (!active) return;

      setState(payload);
      syncOffset(payload.serverNow);
    };

    const handleParticipants = (
      payload: ElevatorParticipantsEvent
    ) => {
      if (!active) return;

      syncOffset(payload.serverNow);

      setState((previous) =>
        previous
          ? {
              ...previous,

              participants:
                payload.participants ||
                previous.participants,

              speakingOrder:
                payload.speakingOrder ||
                previous.speakingOrder,

              status:
                payload.status ||
                previous.status,
            }
          : previous
      );
    };

    // ----------------------------------------------
    // Topic assignment
    // ----------------------------------------------

    const handleTopicAssigned = (
      payload: { topic: ElevatorTopic }
    ) => {
      if (!active) return;

      setMyTopic(payload.topic);
    };

    // ----------------------------------------------
    // Turn start
    // ----------------------------------------------

    const handleTurnStart = (
      payload: ElevatorTurnStartEvent
    ) => {
      if (!active) return;

      syncOffset(payload.serverNow);

      setManualTranscript("");
      setLiveTranscript("");

      if (
        payload.participantId === access.participantId
      ) {
        setMyTopic(payload.topic);
      }
    };

    // ----------------------------------------------
    // Timer
    // ----------------------------------------------

    const handleTimerUpdate = (
      payload: ElevatorTimerUpdateEvent
    ) => {
      if (!active || !payload.timer) return;

      setState((previous) =>
        previous
          ? {
              ...previous,
              timer: payload.timer,
            }
          : previous
      );

      syncOffset(payload.timer.serverNow);
    };

    // ----------------------------------------------
    // Turn complete
    // ----------------------------------------------

    const handleTurnComplete = (
      payload: ElevatorTurnCompleteEvent
    ) => {
      if (!active) return;

      syncOffset(payload.serverNow);

      setState((previous) =>
        previous
          ? {
              ...previous,

              turns: previous.turns.map((turn) =>
                turn.turnId === payload.turnId
                  ? {
                      ...turn,
                      status: "completed",
                      actualSeconds: payload.actualSeconds,
                      completionReason: payload.reason,

                      completedAt: new Date(
                        payload.serverNow
                      ).toISOString(),
                    }
                  : turn
              ),
            }
          : previous
      );
    };

    // ----------------------------------------------
    // Next turn
    // ----------------------------------------------

    const handleNextTurn = (
      payload: { serverNow: number }
    ) => {
      if (!active) return;

      syncOffset(payload.serverNow);
    };

    // ----------------------------------------------
    // Evaluation
    // ----------------------------------------------

    const handleEvaluationComplete = (
      payload: ElevatorEvaluationEvent
    ) => {
      if (!active) return;

      setEvaluations((previous) => {
        const filtered = previous.filter(
          (entry) =>
            entry.turnId !== payload.turnId
        );

        return [...filtered, payload];
      });

      setState((previous) =>
        previous
          ? {
              ...previous,

              turns: previous.turns.map((turn) =>
                turn.turnId === payload.turnId
                  ? {
                      ...turn,
                      evaluation: payload.evaluation,
                    }
                  : turn
              ),
            }
          : previous
      );
    };

    // ----------------------------------------------
    // Activity complete
    // ----------------------------------------------

    const handleActivityComplete = (
      payload: ElevatorActivityCompleteEvent
    ) => {
      if (!active) return;

      syncOffset(payload.serverNow);

      setState((previous) =>
        previous
          ? {
              ...previous,
              status: "completed",
              completedAt: payload.completedAt,
              timer: {
                ...previous.timer,
                active: false,
                endsAt: null,
                secondsLeft: 0,
              },
            }
          : previous
      );
    };

    // ----------------------------------------------
    // Transcription
    // ----------------------------------------------

    const handleTranscript = (
      payload: ElevatorTranscriptEvent
    ) => {
      if (!active) return;

      if (
        payload.source === "manual" &&
        payload.participantId === access.participantId
      ) {
        setManualTranscript(payload.text || "");
        return;
      }

      setLiveTranscript((previous) =>
        [
          previous.trim(),
          String(payload.text || "").trim(),
        ]
          .filter(Boolean)
          .join(" ")
          .slice(-12000)
      );
    };

    const handleTranscriptionStatus = (
      payload: {
        status: string;
        reason?: string;
      }
    ) => {
      if (!active) return;

      setTranscriptionStatus(payload);
    };

    // ----------------------------------------------
    // Errors
    // ----------------------------------------------

    const handleError = (
      payload: { message?: string }
    ) => {
      if (!active) return;

      setError(
        payload?.message ||
          "Elevator room action failed."
      );
    };

    const handleConnectError = (
      connectionError: Error
    ) => {
      if (!active) return;

      setError(
        connectionError?.message ||
          "Could not connect to the Elevator room."
      );
    };

    // ----------------------------------------------
    // Register listeners
    // ----------------------------------------------

    s.on("connect", handleConnect);
    s.on("elevator:state", handleState);
    s.on("elevator:participants", handleParticipants);
    s.on("elevator:topic-assigned", handleTopicAssigned);
    s.on("elevator:turn-start", handleTurnStart);
    s.on("elevator:timer-update", handleTimerUpdate);
    s.on("elevator:turn-complete", handleTurnComplete);
    s.on("elevator:next-turn", handleNextTurn);
    s.on(
      "elevator:evaluation-complete",
      handleEvaluationComplete
    );
    s.on(
      "elevator:activity-complete",
      handleActivityComplete
    );
    s.on("elevator:transcript", handleTranscript);
    s.on(
      "elevator:transcription-status",
      handleTranscriptionStatus
    );
    s.on("elevator:error", handleError);
    s.on("connect_error", handleConnectError);

    s.connect();

    // ----------------------------------------------
    // Cleanup
    // ----------------------------------------------

    return () => {
      active = false;

      s.removeAllListeners();
      s.disconnect();

      if (socketRef.current === s) {
        socketRef.current = null;
      }

      setSocket((previous) =>
        previous === s ? null : previous
      );
    };
  }, [access, roomName]);

  // ------------------------------------------------
  // Timer calculation
  // ------------------------------------------------

  const timerActive = Boolean(
    state?.timer?.active &&
      state.timer.endsAt
  );

  useEffect(() => {
    if (!timerActive) return;

    const interval = window.setInterval(
      () => setNowMs(Date.now()),
      200
    );

    return () => window.clearInterval(interval);
  }, [timerActive]);

  const secondsLeft = useMemo(() => {
    if (
      !state?.timer?.active ||
      !state.timer.endsAt
    ) {
      return 0;
    }

    return Math.max(
      0,
      Math.ceil(
        (
          state.timer.endsAt -
          (nowMs + clientServerOffset)
        ) / 1000
      )
    );
  }, [
    state?.timer?.active,
    state?.timer?.endsAt,
    nowMs,
    clientServerOffset,
  ]);

  // ------------------------------------------------
  // Guest ID
  // ------------------------------------------------

  const getGuestId = useCallback(() => {
    return sessionStorage.getItem(
      `elevator_guest_id_${roomName}`
    ) || "";
  }, [roomName]);

  // ------------------------------------------------
  // Join room
  // ------------------------------------------------

  const join = useCallback(
    async ({
      name,
      password,
      isHost,
    }: {
      name: string;
      password: string;
      isHost: boolean;
    }) => {
      if (
        !name.trim() ||
        !password ||
        !roomName
      ) {
        setError("Name and password are required.");
        return;
      }

      setJoining(true);
      setError("");

      try {
        const nextAccess =
          await requestElevatorToken({
            roomName,
            name: name.trim(),
            password,
            isHost,
            guestId: getGuestId(),
          });

        setAccess(nextAccess);
      } catch (err) {
        const message =
          err instanceof Error && "response" in err
            ? (
                err as {
                  response?: {
                    data?: {
                      message?: string;
                    };
                  };
                }
              ).response?.data?.message
            : null;

        setError(
          message ||
            "Could not join the room. Check the room password."
        );
      } finally {
        setJoining(false);
      }
    },
    [roomName, getGuestId]
  );

  // ------------------------------------------------
  // Socket actions
  // ------------------------------------------------

  const emitAction = useCallback(
    async (
      event: string,
      payload: unknown = {},
      fallbackError = "Elevator action failed."
    ) => {
      setError("");

      const currentSocket = socketRef.current;

      if (!currentSocket?.connected) {
        const message =
          "Not connected to the Elevator room.";

        setError(message);

        return {
          ok: false,
          error: message,
        };
      }

      const ack = await emitAck(
        currentSocket,
        event,
        payload
      );

      if (!ack?.ok) {
        const message =
          ack?.error ||
          ack?.reason ||
          fallbackError;

        setError(message);

        return {
          ...ack,
          ok: false,
          error: message,
        };
      }

      return ack;
    },
    []
  );

  // ------------------------------------------------
  // Activity actions
  // ------------------------------------------------

  const startActivity = useCallback(
    () =>
      emitAction(
        "elevator:start",
        {},
        "Could not start the activity."
      ),
    [emitAction]
  );

  const regenerateTopics = useCallback(
    () =>
      emitAction(
        "elevator:regenerate-topics",
        {},
        "Could not generate topics."
      ),
    [emitAction]
  );

  const regenerateTopicsViaApi = useCallback(
    async () => {
      if (!access?.elevatorToken || !roomName) {
        const message = "Not connected to the Elevator room.";

        setError(message);

        return {
          ok: false,
          error: message,
        };
      }

      setError("");

      try {
        const result = await regenerateElevatorTopics(
          roomName,
          access.elevatorToken
        );

        return {
          ok: true,
          ...result,
        };
      } catch (err) {
        const message =
          err instanceof Error && "response" in err
            ? (
                err as {
                  response?: {
                    data?: {
                      message?: string;
                    };
                  };
                }
              ).response?.data?.message ||
              "Failed to generate topics."
            : "Failed to generate topics.";

        setError(message);

        return {
          ok: false,
          error: message,
        };
      }
    },
    [access, roomName]
  );

  const startPitch = useCallback(
    () =>
      emitAction(
        "elevator:start-pitch",
        {},
        "Could not start your pitch."
      ),
    [emitAction]
  );

  const finishPitch = useCallback(
    () =>
      emitAction(
        "elevator:finish-pitch",
        {},
        "Could not finish your pitch."
      ),
    [emitAction]
  );

  // ------------------------------------------------
  // Manual transcription
  // ------------------------------------------------

  const submitTranscript = useCallback(
    async (transcript: string) => {
      const result = await emitAction(
        "elevator:submit-transcript",
        { transcript },
        "Could not submit transcript."
      );

      if (result.ok) {
        setManualTranscript(transcript);
      }

      return result;
    },
    [emitAction]
  );

  // ------------------------------------------------
  // Leave room
  // ------------------------------------------------

  const leave = useCallback(() => {
    const currentSocket = socketRef.current;

    if (currentSocket) {
      currentSocket.emit(
        "elevator:leave",
        {},
        () => currentSocket.disconnect()
      );

      currentSocket.removeAllListeners();
    }

    socketRef.current = null;

    setSocket(null);
    setAccess(null);
    setState(null);
    setMyTopic(null);
    setEvaluations([]);
    setLiveTranscript("");
    setManualTranscript("");
  }, []);

  // ------------------------------------------------
  // Derived values
  // ------------------------------------------------

  const myLatestEvaluation = useMemo(() => {
    if (!access) return null;

    const mine = evaluations.filter(
      (entry) =>
        entry.participantId === access.participantId
    );

    return mine.length
      ? mine[mine.length - 1]
      : null;
  }, [evaluations, access]);

  const isMyTurn = Boolean(
    access &&
      state?.currentTurn?.participantId ===
        access.participantId
  );

  const isHost = Boolean(
    access?.isHost
  );

  // ------------------------------------------------
  // Controller
  // ------------------------------------------------

  return {
    roomInfo,
    roomValid,

    access,
    socket,
    state,

    myTopic,

    evaluations,
    myLatestEvaluation,

    liveTranscript,
    manualTranscript,
    transcriptionStatus,

    error,
    joining,

    secondsLeft,
    clientServerOffset,

    isMyTurn,
    isHost,

    join,

    startActivity,
    regenerateTopics,
    regenerateTopicsViaApi,

    startPitch,
    finishPitch,

    submitTranscript,

    leave,
  };
}

export type ElevatorSessionController =
  ReturnType<typeof useElevatorSession>;

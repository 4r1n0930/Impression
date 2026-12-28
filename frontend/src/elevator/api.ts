
import axios from "axios";
import { BACKEND_URL } from "../config";

import type {
  ElevatorAccess,
  ElevatorPublicState,
  ElevatorRoomInfo,
  ElevatorTokenResponse,
  ElevatorTopic,
} from "./types";

// -----------------------------------------
// AUTHENTICATION
// -----------------------------------------

interface ElevatorClaims {
  scope?: string;
  roomName?: string;
  guestId?: string;
  name?: string;
  isHost?: boolean;
  creatorUserId?: string;
  userId?: string | null;
}

const authHeaders = (token: string) => ({
  Authorization: `Bearer ${token}`,
});

// -----------------------------------------
// JWT CLAIMS DECODER
// -----------------------------------------

export function decodeElevatorClaims(token: string): ElevatorClaims {
  try {
    const segment = token.split(".")[1];

    if (!segment) return {};

    const base64 = segment
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const padded = base64.padEnd(
      Math.ceil(base64.length / 4) * 4,
      "="
    );

    const binary = atob(padded);

    const bytes = Uint8Array.from(
      binary,
      (char) => char.charCodeAt(0)
    );

    return JSON.parse(
      new TextDecoder().decode(bytes)
    );
  } catch {
    return {};
  }
}

// -----------------------------------------
// GUEST ID MANAGEMENT
// -----------------------------------------

export function getOrCreateElevatorGuestId(
  roomName: string
): string {
  const storageKey = `elevator_guest_id_${roomName}`;

  try {
    const storedId = sessionStorage.getItem(storageKey);

    if (storedId && /^[a-zA-Z0-9_-]{8,64}$/.test(storedId)) {
      return storedId;
    }
  } catch {
    // Storage unavailable.
  }

  const guestId =
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `g_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

  try {
    sessionStorage.setItem(storageKey, guestId);
  } catch {
    // Continue with generated ID.
  }

  return guestId;
}

// -----------------------------------------
// VERIFY ELEVATOR ROOM
// -----------------------------------------

export async function verifyElevatorRoom(
  roomName: string
): Promise<ElevatorRoomInfo | null> {
  try {
    const response = await axios.get<{ room: ElevatorRoomInfo }>(
      `${BACKEND_URL}/rooms/${encodeURIComponent(roomName)}`
    );

    const room = response.data?.room;

    if (room?.roomType !== "elevator") {
      return null;
    }

    return room;
  } catch {
    return null;
  }
}

// -----------------------------------------
// REQUEST ELEVATOR ACCESS TOKEN
// -----------------------------------------

export async function requestElevatorToken(params: {
  roomName: string;
  name: string;
  password: string;
  isHost: boolean;
  guestId?: string;
}): Promise<ElevatorAccess> {

  const authToken = localStorage.getItem("token");

  const headers =
    params.isHost && authToken
      ? authHeaders(authToken)
      : {};

  const response = await axios.post<ElevatorTokenResponse>(
    `${BACKEND_URL}/api/token`,
    {
      roomName: params.roomName,
      name: params.name.trim(),
      password: params.password,
      creator: params.isHost,

      ...(params.isHost
        ? {}
        : {
            guestId:
              params.guestId ||
              getOrCreateElevatorGuestId(params.roomName),
          }),
    },
    { headers }
  );

  const data = response.data;

  if (!data.elevatorToken || !data.token) {
    throw new Error(
      "Unable to generate Elevator room access token."
    );
  }

  const claims = decodeElevatorClaims(data.elevatorToken);

  const isHost = Boolean(
    claims.isHost || data.isHost
  );

  const guestId =
    claims.guestId ||
    data.elevatorGuestId ||
    "";

  const creatorUserId =
    claims.creatorUserId || "";

  const participantId =
    isHost && creatorUserId
      ? `host_${creatorUserId}`
      : `guest_${guestId || creatorUserId || "unknown"}`;

  return {
    elevatorToken: data.elevatorToken,
    guestId,
    isHost,
    creatorUserId,
    name: params.name.trim(),
    participantId,
    livekitToken: data.token,
    livekitUrl: data.livekitUrl,
  };
}

// -----------------------------------------
// FETCH ELEVATOR ROOM STATE
// -----------------------------------------

export async function fetchElevatorState(
  roomName: string,
  elevatorToken: string
): Promise<{
  state: ElevatorPublicState;
  myTopic: ElevatorTopic | null;
}> {

  const response = await axios.get<{
    state: ElevatorPublicState;
    myTopic: ElevatorTopic | null;
  }>(
    `${BACKEND_URL}/elevator/rooms/${encodeURIComponent(roomName)}`,
    {
      headers: authHeaders(elevatorToken),
    }
  );

  return response.data;
}

// -----------------------------------------
// REGENERATE TOPICS
// -----------------------------------------

export async function regenerateElevatorTopics(
  roomName: string,
  elevatorToken: string
): Promise<{
  message?: string;
  generation?: number;
}> {

  const response = await axios.post(
    `${BACKEND_URL}/elevator/rooms/${encodeURIComponent(roomName)}/regenerate-topics`,
    {},
    {
      headers: authHeaders(elevatorToken),
    }
  );

  return response.data;
}

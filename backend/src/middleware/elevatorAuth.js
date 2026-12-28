import jwt from "jsonwebtoken";
import Room from "../models/Room.js";
import { deriveElevatorIdentity } from "../utils/elevatorIdentity.js";

export function decodeElevatorToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (
    decoded?.type === "room_socket" ||
    decoded?.scope !== "elevator-room" ||
    typeof decoded.roomName !== "string" ||
    typeof decoded.guestId !== "string"
  ) {
    throw new Error("Invalid elevator room access");
  }
  return decoded;
}

export async function requireElevatorRoomAccess(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ message: "Authentication required" });
    }

    const token = authHeader.split(" ")[1];
    const roomName = String(req.params.roomName || "");
    let claims;

    try {
      claims = decodeElevatorToken(token);
      if (claims.roomName !== roomName) {
        return res.status(403).json({ message: "Token is scoped to a different elevator room" });
      }
    } catch {
      let decoded;
      try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
      } catch {
        return res.status(401).json({ message: "Invalid or expired token" });
      }
      if (decoded?.type === "room_socket" || !decoded?.userId) {
        return res.status(401).json({ message: "Invalid authentication token" });
      }
      claims = {
        scope: "elevator-room",
        roomName,
        isHost: true,
        creatorUserId: String(decoded.userId),
        userId: String(decoded.userId),
        name: "",
      };
    }

    const room = await Room.findOne({ name: roomName }).lean();
    if (!room || room.roomType !== "elevator") {
      return res.status(404).json({ message: "Elevator room not found" });
    }

    if (claims.isHost && String(claims.creatorUserId) !== String(room.creator)) {
      return res.status(403).json({ message: "You are not the host of this room" });
    }

    req.elevatorRoom = room;
    req.elevatorIdentity = deriveElevatorIdentity(claims);
    req.elevatorClaims = claims;
    return next();
  } catch (error) {
    console.error("Elevator room authorization error:", error);
    return res.status(401).json({ message: "Unauthorized" });
  }
}

export function requireElevatorHost(req, res, next) {
  if (!req.elevatorIdentity?.isHost) {
    return res.status(403).json({ message: "Only the host can perform this action" });
  }
  return next();
}

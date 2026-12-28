import express from "express";
import elevatorController from "../controller/ElevatorController.js";
import {
  requireElevatorRoomAccess,
  requireElevatorHost,
} from "../middleware/elevatorAuth.js";

const router = express.Router();

router.get("/rooms/:roomName", requireElevatorRoomAccess, elevatorController.getState);
router.post(
  "/rooms/:roomName/regenerate-topics",
  requireElevatorRoomAccess,
  requireElevatorHost,
  elevatorController.regenerateTopics
);

export default router;

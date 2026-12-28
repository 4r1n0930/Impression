export type ElevatorRoomType = "elevator";
export type ElevatorStatus = "waiting" | "topics_ready" | "active" | "completed";

export interface ElevatorConfig {
  pitchCategory: string;
  difficulty: string;
  speakingDuration: number;
  rounds: number;
  maxParticipants: number;
}

export interface ElevatorParticipant {
  participantId: string;
  userId: string | null;
  name: string;
  email: string;
  isHost: boolean;
  connected: boolean;
  joinedAt: string;
}

export interface ElevatorSpeakingOrderEntry {
  participantId: string;
  name: string;
  isHost: boolean;
}

export interface ElevatorTopic {
  title: string;
  description: string;
  category: string;
  difficulty: string;
  generation?: number;
}

export interface ElevatorCriteriaScores {
  communicationClarity: number | null;
  confidenceIndicators: number | null;
  contentQuality: number | null;
  fluency: number | null;
  persuasiveness: number | null;
  timeManagement: number | null;
}

export interface ElevatorEvaluation {
  participantId: string | null;
  participantName: string;
  round: number;
  status: "evaluated" | "insufficient_transcript" | "error";
  totalScore: number | null;
  criteria: ElevatorCriteriaScores | null;
  strengths: string[];
  weaknesses: string[];
  suggestions: string[];
  overallFeedback: string;
  warnings: string[];
  evaluatedAt?: string;
}

export interface ElevatorTurn {
  turnId: string;
  round: number;
  orderIndex: number;
  participantId: string;
  participantName: string;
  status: "pending" | "in_progress" | "completed" | "skipped";
  speakingDuration: number;
  actualSeconds: number | null;
  startedAt: string | null;
  completedAt: string | null;
  completionReason: string | null;
  evaluation: ElevatorEvaluation | null;
}

export interface ElevatorCurrentTurn {
  turnId: string;
  round: number;
  orderIndex: number;
  participantId: string;
  participantName: string;
  status: "pending" | "in_progress" | "completed" | "skipped";
  topicTitle: string;
  topicDescription: string;
  category: string;
  difficulty: string;
  speakingDuration: number;
  actualSeconds: number | null;
  startedAt: string | null;
  completedAt: string | null;
  completionReason: string | null;
  evaluation: ElevatorEvaluation | null;
}

export interface ElevatorTimerState {
  active: boolean;
  endsAt: number | null;
  serverNow: number;
  secondsLeft: number;
}

export interface ElevatorPublicState {
  roomName: string;
  status: ElevatorStatus;
  config: ElevatorConfig;
  topicGeneration: number;
  topicsGeneratedAt: string | null;
  participants: ElevatorParticipant[];
  speakingOrder: ElevatorSpeakingOrderEntry[];
  currentRound: number;
  currentTurnIndex: number;
  currentTurn: ElevatorCurrentTurn | null;
  turns: ElevatorTurn[];
  timer: ElevatorTimerState;
  transcriptionAvailable: boolean;
  startedAt: string | null;
  completedAt: string | null;
  serverNow: number;
}

export interface ElevatorEvaluationEvent {
  turnId: string;
  round: number;
  participantId: string;
  participantName: string;
  topic: ElevatorTopic;
  transcript: string;
  actualSeconds: number;
  evaluation: ElevatorEvaluation;
}

export interface ElevatorRoomInfo {
  name: string;
  maxInterviewers: number;
  creator: string;
  roomType: ElevatorRoomType;
  elevatorConfig: Partial<ElevatorConfig>;
}

export interface ElevatorTokenResponse {
  token: string;
  socketToken: string;
  role: string;
  participantId: string;
  livekitUrl: string;
  elevatorToken?: string;
  elevatorGuestId?: string;
  isHost?: boolean;
}

export interface ElevatorAccess {
  elevatorToken: string;
  guestId: string;
  isHost: boolean;
  creatorUserId: string;
  name: string;
  participantId: string;
  livekitToken: string;
  livekitUrl: string;
}

export const ELEVATOR_CRITERIA_LABELS: { key: keyof ElevatorCriteriaScores; label: string; max: number }[] = [
  { key: "communicationClarity", label: "Communication Clarity", max: 20 },
  { key: "confidenceIndicators", label: "Confidence Indicators (verbal cues)", max: 20 },
  { key: "contentQuality", label: "Content Quality", max: 20 },
  { key: "fluency", label: "Fluency", max: 15 },
  { key: "persuasiveness", label: "Persuasiveness", max: 15 },
  { key: "timeManagement", label: "Time Management", max: 10 },
];

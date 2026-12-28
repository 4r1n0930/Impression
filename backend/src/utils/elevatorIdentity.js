export function deriveElevatorIdentity(claims = {}) {
  const isHost = Boolean(claims.isHost);
  const creatorUserId = claims.creatorUserId ? String(claims.creatorUserId) : null;
  const guestId = claims.guestId ? String(claims.guestId) : null;

  if (isHost && creatorUserId) {
    return {
      isHost: true,
      userId: creatorUserId,
      participantId: `host_${creatorUserId}`,
      name: String(claims.name || ""),
    };
  }

  const guestSuffix = guestId || creatorUserId || "unknown";
  return {
    isHost: false,
    userId: guestId ? `guest:${guestId}` : creatorUserId,
    participantId: `guest_${guestSuffix}`,
    name: String(claims.name || ""),
  };
}

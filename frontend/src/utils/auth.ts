const SESSION_KEYS = ["token", "user"];
const CLOCK_TOLERANCE_SECONDS = 60;

export const getAuthToken = (): string | null => {
  const token = localStorage.getItem("token");

  if (!token || token === "null" || token === "undefined") {
    return null;
  }

  try {
    const payloadSegment = token.split(".")[1];
    if (!payloadSegment) throw new Error("Malformed token");

    const base64 = payloadSegment.replace(/-/g, "+").replace(/_/g, "/");
    const paddedBase64 = base64.padEnd(
      Math.ceil(base64.length / 4) * 4,
      "="
    );
    const binaryPayload = atob(paddedBase64);
    const payloadBytes = Uint8Array.from(binaryPayload, (char) =>
      char.charCodeAt(0)
    );
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as {
      exp?: unknown;
    };

    if (
      typeof payload.exp !== "number" ||
      payload.exp + CLOCK_TOLERANCE_SECONDS <= Date.now() / 1000
    ) {
      throw new Error("Expired token");
    }

    return token;
  } catch {
    SESSION_KEYS.forEach((key) => localStorage.removeItem(key));
    return null;
  }
};

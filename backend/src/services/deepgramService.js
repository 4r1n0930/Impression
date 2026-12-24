import { createRequire } from "module";

const require = createRequire(import.meta.url);
let WS = null;
try {
  const wsMod = require("ws");
  WS = wsMod?.WebSocket || wsMod?.default || wsMod;
} catch {
  WS = globalThis.WebSocket || null;
}

function toErrorMessage(err) {
  if (!err) return "unknown error";
  if (typeof err === "string") return err;
  if (err?.message) return err.message;
  try { return JSON.stringify(err); } catch { return String(err); }
}

function buildDeepgramUrl(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  return `wss://api.deepgram.com/v1/listen?${search.toString()}`;
}

export function createDeepgramConnection(socket, roomName, role, meta = {}, onTranscript, onStateChange) {
  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) {
    const err = new Error("DEEPGRAM_API_KEY is not set");
    console.warn("Deepgram disabled:", err.message);
    onStateChange?.({ status: "error", reason: err.message });
    return {
      isOpen: () => false,
      isConnecting: () => false,
      send: () => {},
      finish: () => {},
    };
  }
  if (!WS) {
    const err = new Error("WebSocket implementation not available (install ws)");
    console.error("Deepgram disabled:", err.message);
    onStateChange?.({ status: "error", reason: err.message });
    return { isOpen: () => false, isConnecting: () => false, send: () => {}, finish: () => {} };
  }

  let closed = false;
  let opened = false;
  let connecting = true;
  let streamOpenedAtMs = null;
  let keepAliveInterval;
  let connection;

  const notify = (payload) => {
    try { onStateChange?.(payload); } catch (e) { console.error("Deepgram state callback error:", e); }
  };

  const clearKeepAlive = () => {
    if (keepAliveInterval) {
      clearInterval(keepAliveInterval);
      keepAliveInterval = undefined;
    }
  };

  const markClosed = (reason, err) => {
    if (closed) return;
    closed = true;
    opened = false;
    connecting = false;
    clearKeepAlive();
    const message = err ? toErrorMessage(err) : reason;
    if (err) console.error(`Deepgram ${reason}:`, err);
    notify({ status: "closed", reason: message || String(reason || "closed") });
  };

  try {
    const model = process.env.DEEPGRAM_MODEL || "nova-3";
    const url = buildDeepgramUrl({
      model,
      language: "en",
      smart_format: true,
      punctuate: true,
      interim_results: true,
      encoding: "linear16",
      sample_rate: 16000,
      channels: 1,
      vad_events: true,
      utterance_end_ms: 1500,
      endpointing: 300,
    });

    connection = new WS(url, {
      headers: {
        Authorization: `Token ${apiKey}`,
      },
    });

    const handleOpen = () => {
      opened = true;
      closed = false;
      connecting = false;
      streamOpenedAtMs = Date.now();
      notify({ status: "open" });
      clearKeepAlive();
      keepAliveInterval = setInterval(() => {
        try {
          if (!closed && opened && connection?.readyState === WS.OPEN) {
            connection.send(JSON.stringify({ type: "KeepAlive" }));
          }
        } catch (e) {
          console.error("Deepgram keepAlive error:", e);
        }
      }, 3000);
    };

    const handleMessage = async (raw) => {
      let data;
      try {
        const text = typeof raw === "string" ? raw : raw?.toString?.("utf8") ?? String(raw);
        data = JSON.parse(text);
      } catch {
        return;
      }

      const type = data?.type;
      if (type === "Metadata") {
        return;
      }

      if (type === "Results") {
        const transcript = data?.channel?.alternatives?.[0]?.transcript ?? "";
        const isFinal = Boolean(data?.is_final);
        const speechFinal = Boolean(data?.speech_final);
        // With interim_results enabled, only forward final segments.
        if (!isFinal && !speechFinal) return;
        if (!transcript.trim() && !speechFinal) return;
        if (!onTranscript) return;
        try {
          const nowMs = Date.now();
          const startedAtIso =
            streamOpenedAtMs !== null && typeof data?.start === "number"
              ? new Date(streamOpenedAtMs + Math.round(data.start * 1000)).toISOString()
              : (typeof data?.duration === "number"
                  ? new Date(nowMs - Math.round(data.duration * 1000)).toISOString()
                  : null);
          const endedAtIso =
            streamOpenedAtMs !== null && typeof data?.start === "number" && typeof data?.duration === "number"
              ? new Date(streamOpenedAtMs + Math.round((data.start + data.duration) * 1000)).toISOString()
              : new Date(nowMs).toISOString();
          await onTranscript({
            roomName,
            role,
            transcript,
            speechFinal,
            isUtteranceEnd: false,
            meta: {
              speakerId: meta.speakerId || socket.id,
              participantId: meta.participantId || null,
              userId: meta.userId || socket.userId || null,
              startedAt: startedAtIso,
              endedAt: endedAtIso,
              receivedAt: new Date(nowMs).toISOString(),
              source: "deepgram",
            },
          });
        } catch (err) {
          console.error("Deepgram transcript handler error:", err);
        }
        if (transcript.trim()) {
          socket.emit("transcript", { roomName, role, transcript, speechFinal });
        }
        return;
      }

      if (type === "UtteranceEnd") {
        if (!onTranscript) return;
        try {
          await onTranscript({
            roomName,
            role,
            transcript: "",
            isUtteranceEnd: true,
            meta: {
              speakerId: meta.speakerId || socket.id,
              participantId: meta.participantId || null,
              userId: meta.userId || socket.userId || null,
              receivedAt: new Date().toISOString(),
              source: "deepgram",
            },
          });
        } catch (err) {
          console.error("Deepgram utterance handler error:", err);
        }
      }
    };

    const handleClose = (code, reasonBuf) => {
      const reason = typeof reasonBuf === "string"
        ? reasonBuf
        : (reasonBuf?.toString?.("utf8") || "");
      const detail = `code=${code ?? "?"}${reason ? ` reason=${reason}` : ""}`;
      markClosed("close", detail);
    };

    const handleError = (err) => {
      // 'close' usually follows; markClosed guards double-reporting.
      console.error(`Deepgram socket error (${roomName}/${role}/${socket.id}):`, toErrorMessage(err));
      if (!opened && !closed) {
        markClosed("error", err);
      }
    };

    const handleUnexpectedResponse = (_req, res) => {
      let body = "";
      try {
        res.on("data", (d) => { if (body.length < 500) body += String(d); });
        res.on("end", () => {
          const msg = `unexpected response ${res?.statusCode || "?"}${body ? `: ${body.slice(0, 300)}` : ""}`;
          console.error(`Deepgram handshake failed (${roomName}/${role}/${socket.id}): ${msg}`);
          markClosed("error", msg);
        });
      } catch (e) {
        markClosed("error", `unexpected response ${res?.statusCode || "?"}`);
      }
    };

    if (typeof connection.on === "function") {
      connection.on("open", handleOpen);
      connection.on("message", handleMessage);
      connection.on("close", handleClose);
      connection.on("error", handleError);
      connection.on("unexpected-response", handleUnexpectedResponse);
    } else {
      connection.addEventListener?.("open", handleOpen);
      connection.addEventListener?.("message", (ev) => handleMessage(ev?.data));
      connection.addEventListener?.("close", (ev) => handleClose(ev?.code, ev?.reason));
      connection.addEventListener?.("error", (ev) => handleError(ev?.error || ev));
    }

    return {
      isOpen: () => opened && !closed && connection?.readyState === WS.OPEN,
      isConnecting: () => connecting && !closed && connection?.readyState === WS.CONNECTING,
      send: (audio) => {
        if (closed || !connection) return false;
        if (connection.readyState !== WS.OPEN) {
          return false;
        }
        try {
          connection.send(audio);
          return true;
        } catch (err) {
          const msg = toErrorMessage(err);
          if (/not open|CONNECTING|CLOSED/i.test(msg)) {
            console.warn("Deepgram send skipped (socket not ready):", msg);
            return false;
          }
          console.error("Deepgram send error:", err);
          markClosed("send_error", err);
          return false;
        }
      },
      finish: () => {
        if (closed) return;
        const wasOpen = opened;
        closed = true;
        opened = false;
        connecting = false;
        clearKeepAlive();
        try {
          if (connection && wasOpen && connection.readyState === WS.OPEN) {
            connection.send(JSON.stringify({ type: "CloseStream" }));
            connection.close();
          } else if (connection && connection.readyState === WS.CONNECTING) {
            try { connection.terminate?.(); } catch { try { connection.close(); } catch {} }
          } else if (connection && connection.readyState !== WS.CLOSED) {
            try { connection.close(); } catch {}
          }
        } catch (err) {
          console.warn("Deepgram finish warning:", toErrorMessage(err));
        }
      },
    };
  } catch (err) {
    console.error("Failed to initialize Deepgram connection:", err);
    notify({ status: "error", reason: toErrorMessage(err) });
    return { isOpen: () => false, isConnecting: () => false, send: () => {}, finish: () => {} };
  }
}

import { createClient, LiveTranscriptionEvents } from "@deepgram/sdk";

export function createDeepgramConnection(socket, roomName, role, meta = {}, onTranscript) {
  try {
    const apiKey = process.env.DEEPGRAM_API_KEY;
    if (!apiKey) {
      console.warn("DEEPGRAM_API_KEY is not set. Deepgram connection skipped.");
      return { send: () => {}, finish: () => {} };
    }

    const deepgram = createClient(apiKey);
    const connection = deepgram.listen.live({
      model: "nova-3",
      language: "en",
      smart_format: true,
      punctuate: true,
      interim_results: false,
      encoding: "linear16",
      sample_rate: 16000,
      channels: 1,
      vad_events: true,
      utterance_end_ms: 1500,
      endpointing: 300,
    });

    let keepAliveInterval;

    connection.on(LiveTranscriptionEvents.Open, () => {
      keepAliveInterval = setInterval(() => {
        try { connection.keepAlive(); } catch (e) {}
      }, 3000);
    });

    connection.on(LiveTranscriptionEvents.Transcript, (data) => {
      const transcript = data.channel?.alternatives?.[0]?.transcript ?? "";
      const speechFinal = Boolean(data.speech_final);
      if (!transcript.trim() && !speechFinal) return;

      const payload = {
        roomName,
        role,
        transcript,
        speechFinal,
        isUtteranceEnd: false,
        meta: {
          speakerId: meta.speakerId || socket.id,
          participantId: meta.participantId || null,
          userId: meta.userId || socket.userId || null,
          startedAt: typeof data.start === "number" ? data.start : null,
          endedAt: typeof data.start === "number" && typeof data.duration === "number" ? data.start + data.duration : null,
          receivedAt: new Date().toISOString(),
          source: "deepgram",
        },
      };

      if (onTranscript) onTranscript(payload);
      if (transcript.trim()) {
        socket.emit("transcript", { roomName, role, transcript, speechFinal });
      }
    });

    connection.on(LiveTranscriptionEvents.UtteranceEnd || "UtteranceEnd", () => {
      if (onTranscript) {
        onTranscript({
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
      }
    });

    const clearKeepAlive = () => { if (keepAliveInterval) clearInterval(keepAliveInterval); };
    connection.on(LiveTranscriptionEvents.Error, (err) => { console.error("Deepgram Connection Error:", err); clearKeepAlive(); });
    connection.on("error", (err) => { console.error("Deepgram Socket Error:", err); clearKeepAlive(); });
    connection.on(LiveTranscriptionEvents.Close, () => { clearKeepAlive(); });

    return connection;
  } catch (err) {
    console.error("Failed to initialize Deepgram connection:", err);
    return { send: () => {}, finish: () => {} };
  }
}

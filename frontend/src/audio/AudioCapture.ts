export default class AudioCapture {
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private inputSampleRate = 16000;

  async start(
    stream: MediaStream,
    onPCM: (pcm: Int16Array, sampleRate: number) => void
  ) {
    const AudioContextCtor =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

    // Let the browser pick a supported rate; we downsample to 16kHz ourselves.
    this.context = new AudioContextCtor();
    this.inputSampleRate = this.context.sampleRate;

    if (this.context.state === "suspended") {
      await this.context.resume();
    }

    this.source = this.context.createMediaStreamSource(stream);

    // ScriptProcessor is deprecated but widely supported and simple for PCM extraction.
    // Buffer size 4096 @ 48kHz ~= 85ms; after downsample to 16k => ~1365 samples.
    const bufferSize = 4096;
    this.processor = this.context.createScriptProcessor(bufferSize, 1, 1);

    const targetRate = 16000;
    const ratio = this.inputSampleRate / targetRate;

    this.processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      if (!input || input.length === 0) return;

      const outputLength = Math.max(1, Math.round(input.length / ratio));
      const pcm = new Int16Array(outputLength);

      for (let i = 0; i < outputLength; i++) {
        const start = Math.floor(i * ratio);
        const end = Math.min(input.length, Math.floor((i + 1) * ratio));
        let sum = 0;
        let count = 0;
        for (let j = start; j < end; j++) {
          sum += input[j];
          count++;
        }
        const sample = count > 0 ? sum / count : input[Math.min(start, input.length - 1)];
        const s = Math.max(-1, Math.min(1, sample));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }

      // Skip silent frames to reduce noise/load.
      let energy = 0;
      for (let i = 0; i < pcm.length; i += 8) energy += Math.abs(pcm[i]);
      if (energy === 0) return;

      onPCM(pcm, targetRate);
    };

    // Keep processor alive in graph without audible output.
    this.silentGain = this.context.createGain();
    this.silentGain.gain.value = 0;

    this.source.connect(this.processor);
    this.processor.connect(this.silentGain);
    this.silentGain.connect(this.context.destination);
  }

  stop() {
    try { this.processor?.disconnect(); } catch {}
    try { this.source?.disconnect(); } catch {}
    try { this.silentGain?.disconnect(); } catch {}
    this.processor = null;
    this.source = null;
    this.silentGain = null;

    if (this.context && this.context.state !== "closed") {
      void this.context.close().catch(() => {});
    }
    this.context = null;
  }
}

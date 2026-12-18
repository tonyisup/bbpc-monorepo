// A stable outbound track lets us switch mics without renegotiating the call.
// The recorder takes the hardware stream directly so it can detect device loss
// and continue a take independently of the call. Neither path feeds speakers.
export function createStudioMic(context: AudioContext, stream: MediaStream, level: number) {
  const output = context.createMediaStreamDestination();
  const gain = context.createGain();
  gain.gain.value = level;
  gain.connect(output);
  let source = context.createMediaStreamSource(stream);
  source.connect(gain);
  return {
    context,
    stream: output.stream,
    setLevel(value: number) {
      gain.gain.setTargetAtTime(value, context.currentTime, .01);
    },
    switchInput(next: MediaStream) {
      const replacement = context.createMediaStreamSource(next);
      source.disconnect();
      replacement.connect(gain);
      source = replacement;
    },
    dispose() {
      source.disconnect();
      gain.disconnect();
      output.stream.getTracks().forEach(track => track.stop());
      void context.close();
    },
  };
}

import { untilAborted } from "./abort";
import { sampleRate, maxSeconds } from "../models";
import { AnswerError } from "./stream";

function pcm(samples: Float32Array) {
  const data = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++)
    data[i] = Math.round(32767 * Math.max(-1, Math.min(1, samples[i])));
  return data;
}

export async function fileAudio(file: File, signal: AbortSignal) {
  if (file.size > 8 * 1024 * 1024) throw new AnswerError("Choose a recording smaller than 8 MB.");
  signal.throwIfAborted();
  const audio = new OfflineAudioContext(1, 1, sampleRate);
  const bytes = await untilAborted(file.arrayBuffer(), signal);
  const decoded = await untilAborted(audio.decodeAudioData(bytes), signal).catch(() => null);
  signal.throwIfAborted();
  if (!decoded?.length)
    throw new AnswerError("Could not decode this recording. Try an MP3, WAV or M4A file.");
  if (decoded.duration > maxSeconds) throw new AnswerError("Choose a recording of up to 30 seconds.");
  const mono = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const channel = decoded.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / decoded.numberOfChannels;
  }
  return pcm(mono).buffer;
}

// Keep one bounded recording locally. Only an explicit confirmation may send it.
export async function microphone(
  signal: AbortSignal,
  finish: AbortSignal,
  ready: () => void,
  meter: (level: number, seconds: number) => void,
) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new AnswerError("Microphone access requires a secure browser connection.");
  const audio = new AudioContext({ sampleRate });
  let stream: MediaStream | undefined;
  try {
    await untilAborted(audio.resume(), AbortSignal.any([signal, AbortSignal.timeout(10000)])).catch(() => {
      throw new AnswerError("Audio could not start. Check your audio device and try again.");
    });
    signal.throwIfAborted();
    const pending = navigator.mediaDevices.getUserMedia({ audio: true });
    pending.then(
      (s) => {
        if (signal.aborted) s.getTracks().forEach((track) => track.stop());
      },
      () => {},
    );
    stream = await untilAborted(pending, signal).catch(() => {
      throw new AnswerError("Check microphone access in browser settings or choose a file.");
    });
    signal.throwIfAborted();
    await untilAborted(
      audio.audioWorklet.addModule("/capture.js"),
      AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    );
    signal.throwIfAborted();
    const source = audio.createMediaStreamSource(stream);
    const track = stream.getAudioTracks()[0];
    const node = new AudioWorkletNode(audio, "capture", { channelCount: 1, channelCountMode: "explicit" });
    const samples = new Float32Array(sampleRate * maxSeconds);
    let count = 0,
      power = 0;
    await new Promise<void>((resolve) => {
      const stop = () => resolve();
      finish.addEventListener("abort", stop, { once: true });
      signal.addEventListener("abort", stop, { once: true });
      track.onended = stop;
      node.port.onmessage = ({ data }: { data: Float32Array }) => {
        for (const sample of data) {
          samples[count++] = sample;
          power += sample * sample;
          if (count % (sampleRate / 20) === 0) {
            meter(Math.sqrt(power / (sampleRate / 20)), count / sampleRate);
            power = 0;
          }
          if (count === samples.length) return stop();
        }
      };
      source.connect(node).connect(audio.destination);
      ready();
    });
    node.port.onmessage = null;
    signal.throwIfAborted();
    return samples.subarray(0, count);
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
    void audio.close().catch(() => {});
  }
}

export function recordingPCM(samples: Float32Array) {
  // Ignore clicks and silence without slicing words at quiet boundaries.
  const frame = sampleRate / 20;
  let voiced = 0;
  for (let i = 0; i < samples.length; i += frame) {
    const data = samples.subarray(i, i + frame);
    if (data.reduce((sum, n) => sum + n * n, 0) > data.length * 0.005 ** 2) voiced += data.length;
  }
  if (voiced < sampleRate / 10)
    throw new AnswerError("No speech detected. Check your microphone and try again.");
  return pcm(samples).buffer;
}

export function withTranscript(draft: string, text: string) {
  return draft && !/\s$/.test(draft) ? draft + " " + text : draft + text;
}

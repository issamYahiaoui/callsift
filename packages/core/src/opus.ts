// Decode-free Ogg/Opus container statistics.
//
// Codec damage is invisible to both engines: Whisper transcribes a 6 kbps
// re-encode fine (so the ASR veto says "clean"), and the audio LLM calls it
// "clear". But the damage is written in the container itself — every Opus
// packet's TOC byte declares its bandwidth and mode (RFC 6716 §3.1), and the
// Ogg pages give byte count and duration. No PCM decode, no WASM, pure bytes.
//
// Layout walked here: Ogg pages ("OggS" capture, header_type, 64-bit granule
// position in 48 kHz samples, segment table with 255-lacing continuation),
// packet 0 = OpusHead (RFC 7845 §5.1: pre-skip, input sample rate),
// packet 1 = OpusTags (skipped), packets 2+ = audio.

export type OpusContainerStats = {
  /** Average audio bitrate over the stream, kilobits per second. */
  kbps: number;
  /**
   * Bitrate implied by the MEDIAN packet size — the rate the codec is spending on
   * typical (speech) packets. Silence/DTX packets are 1–3 bytes, so a call with
   * hold time drags the average down while the median stays put. Measured: 15 s
   * of inserted dead air took a 24 kbps clip's average to ~14 kbps.
   */
  kbpsMedian: number;
  /**
   * Longest run of near-empty packets, in seconds — dead air as the encoder saw
   * it. A VBR/DTX encoder spends 1–3 bytes on silence, so a hold gap is a run of
   * tiny packets. 0 when the encoder is CBR (every packet the same size) or the
   * stream has no such run. This is the container's own clock; unlike ASR
   * segment timestamps it cannot collapse a gap.
   */
  longestQuietRunSec: number;
  durationSec: number;
  packets: number;
  /** Packet counts by coded bandwidth: NB 4 kHz · MB 6 · WB 8 · SWB 12 · FB 20. */
  bandwidth: { NB: number; MB: number; WB: number; SWB: number; FB: number };
  mode: { SILK: number; HYBRID: number; CELT: number };
  /** Share of packets coded narrowband — the signature of a telephone-band or starved encode. */
  narrowbandFraction: number;
  inputSampleRate: number;
  channels: number;
};

type Bandwidth = keyof OpusContainerStats["bandwidth"];
type Mode = keyof OpusContainerStats["mode"];

/** RFC 6716 Table 2: the 5-bit config field → coding mode and bandwidth. */
function classify(config: number): { bw: Bandwidth; mode: Mode } {
  if (config <= 3) return { bw: "NB", mode: "SILK" };
  if (config <= 7) return { bw: "MB", mode: "SILK" };
  if (config <= 11) return { bw: "WB", mode: "SILK" };
  if (config <= 13) return { bw: "SWB", mode: "HYBRID" };
  if (config <= 15) return { bw: "FB", mode: "HYBRID" };
  if (config <= 19) return { bw: "NB", mode: "CELT" };
  if (config <= 23) return { bw: "WB", mode: "CELT" };
  if (config <= 27) return { bw: "SWB", mode: "CELT" };
  return { bw: "FB", mode: "CELT" };
}

const OGGS = [0x4f, 0x67, 0x67, 0x53];
const OPUS_HEAD = "OpusHead";

/**
 * Returns null for anything that is not a well-formed Ogg/Opus stream (WAV,
 * MP3, Ogg Vorbis, truncated headers) — the caller treats null as "no codec
 * evidence", never as an error.
 */
export function inspectOggOpus(bytes: Uint8Array): OpusContainerStats | null {
  const u32 = (o: number) =>
    (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)) + bytes[o + 3] * 16777216;
  const u16 = (o: number) => bytes[o] | (bytes[o + 1] << 8);
  const ascii = (o: number, n: number) => String.fromCharCode(...bytes.subarray(o, o + n));

  let headerSeen = false;
  let preSkip = 0,
    inputSampleRate = 0,
    channels = 0;
  let lastGranule = -1;
  let audioBytes = 0,
    packets = 0;
  const packetSizes: number[] = [];
  let packetBytes = 0;
  const bandwidth = { NB: 0, MB: 0, WB: 0, SWB: 0, FB: 0 };
  const mode = { SILK: 0, HYBRID: 0, CELT: 0 };
  let packetIndex = 0; // 0 = OpusHead, 1 = OpusTags, 2+ = audio

  let pos = 0;
  while (pos + 27 <= bytes.length) {
    if (!OGGS.every((b, i) => bytes[pos + i] === b)) {
      if (pos === 0) return null; // not an Ogg stream at all
      break; // trailing junk: stop at the last good page
    }
    const headerType = bytes[pos + 5];
    const granLo = u32(pos + 6),
      granHi = u32(pos + 10);
    const noPacketEnds = granLo === 0xffffffff && granHi === 0xffffffff; // Ogg's "-1"
    const nseg = bytes[pos + 26];
    const segTable = pos + 27;
    let data = segTable + nseg;
    if (data > bytes.length) break;

    // Bit 0 of header_type: the first segment continues a packet from the
    // previous page, so it does NOT start a new packet.
    let startsPacket = (headerType & 1) === 0;
    for (let i = 0; i < nseg; i++) {
      const lace = bytes[segTable + i];
      if (data + lace > bytes.length) {
        data = bytes.length;
        break;
      } // truncated tail
      if (startsPacket) {
        if (packetIndex === 0) {
          if (lace < 19 || ascii(data, 8) !== OPUS_HEAD) return null; // not Opus
          headerSeen = true;
          channels = bytes[data + 9];
          preSkip = u16(data + 10);
          inputSampleRate = u32(data + 12);
        } else if (packetIndex >= 2) {
          const { bw, mode: m } = classify(bytes[data] >> 3);
          bandwidth[bw]++;
          mode[m]++;
          packets++;
        }
        startsPacket = false;
      }
      if (packetIndex >= 2) {
        audioBytes += lace;
        packetBytes += lace;
      }
      data += lace;
      if (lace < 255) {
        // packet complete
        if (packetIndex >= 2) {
          packetSizes.push(packetBytes);
        }
        packetBytes = 0;
        packetIndex++;
        startsPacket = true;
      }
    }
    if (!noPacketEnds) lastGranule = granHi * 4294967296 + granLo;
    pos = data;
  }

  if (!headerSeen || packets === 0 || lastGranule < 0) return null;
  const durationSec = Math.max(0, lastGranule - preSkip) / 48000;
  if (durationSec <= 0) return null;

  const sorted = [...packetSizes].sort((a, b) => a - b);
  const medianBytes = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const packetsPerSec = packets / durationSec;
  // "Near-empty" is relative to the stream's own speech packets, so a CBR stream
  // (every packet the same size) never produces a run.
  const quietMax = Math.max(3, medianBytes * 0.1);
  let run = 0,
    longestRun = 0;
  for (const size of packetSizes) {
    run = size <= quietMax ? run + 1 : 0; // absolute cap: CBR packets are never near-empty
    if (run > longestRun) longestRun = run;
  }
  return {
    kbps: (audioBytes * 8) / durationSec / 1000,
    kbpsMedian: (medianBytes * 8 * packetsPerSec) / 1000,
    longestQuietRunSec: packetsPerSec > 0 ? longestRun / packetsPerSec : 0,
    durationSec,
    packets,
    bandwidth,
    mode,
    narrowbandFraction: bandwidth.NB / packets,
    inputSampleRate,
    channels,
  };
}

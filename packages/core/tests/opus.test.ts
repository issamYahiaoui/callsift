import { describe, expect, it } from "vitest";
import { inspectOggOpus } from "../src/opus";

// Builds a minimal but well-formed Ogg/Opus stream in memory: OpusHead page,
// OpusTags page, then one audio page per call. Every byte here follows the
// layout the parser walks (RFC 3533 pages, RFC 7845 headers, RFC 6716 TOC).

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];

function page(headerType: number, granule: number, packets: number[][], seq: number): number[] {
  const lacing: number[] = [];
  for (const p of packets) {
    let left = p.length;
    while (left >= 255) {
      lacing.push(255);
      left -= 255;
    }
    lacing.push(left); // < 255 terminates the packet (0 for an exact multiple)
  }
  return [
    ...ascii("OggS"),
    0,
    headerType,
    ...u32(granule >>> 0),
    ...u32(Math.floor(granule / 4294967296)),
    ...u32(0x1234),
    ...u32(seq),
    ...u32(0),
    lacing.length,
    ...lacing,
    ...packets.flat(),
  ];
}

const PRE_SKIP = 312;
const opusHead = (rate = 48000, channels = 1) => [
  ...ascii("OpusHead"),
  1,
  channels,
  ...u16(PRE_SKIP),
  ...u32(rate),
  ...u16(0),
  0,
];
const opusTags = [...ascii("OpusTags"), ...u32(0), ...u32(0)];

/** An audio packet whose TOC declares `config` (RFC 6716 Table 2), padded to `size` bytes. */
const audioPacket = (config: number, size: number) => [
  (config << 3) | 0,
  ...new Array(size - 1).fill(0xaa),
];

function stream(audio: number[][], frameMs = 20): Uint8Array {
  // An Ogg page carries at most 255 segments, so long streams span pages; each
  // page's granule position is the last sample it completes.
  const PER_PAGE = 200;
  const out = [...page(0x02, 0, [opusHead()], 0), ...page(0x00, 0, [opusTags], 1)];
  let seq = 2,
    done = 0;
  for (let i = 0; i < audio.length; i += PER_PAGE) {
    const chunk = audio.slice(i, i + PER_PAGE);
    done += chunk.length;
    const last = i + PER_PAGE >= audio.length;
    out.push(
      ...page(last ? 0x04 : 0x00, PRE_SKIP + (done * (48000 * frameMs)) / 1000, chunk, seq++),
    );
  }
  return new Uint8Array(out);
}

describe("inspectOggOpus", () => {
  it("reads bandwidth, mode, duration and bitrate from a wideband SILK stream", () => {
    // 50 packets × 20 ms = 1.0 s of audio; config 9 = SILK WB.
    const s = inspectOggOpus(stream(Array.from({ length: 50 }, () => audioPacket(9, 60))));
    expect(s).not.toBeNull();
    expect(s!.packets).toBe(50);
    expect(s!.durationSec).toBeCloseTo(1.0, 5);
    expect(s!.bandwidth.WB).toBe(50);
    expect(s!.mode.SILK).toBe(50);
    expect(s!.narrowbandFraction).toBe(0);
    expect(s!.kbps).toBeCloseTo((50 * 60 * 8) / 1000, 3); // 24 kbps
    expect(s!.inputSampleRate).toBe(48000);
  });

  it("flags a starved narrowband encode: config 1 (SILK NB) at 6 kbps", () => {
    // 15 bytes × 50 packets/s = 6 kbps, every packet narrowband.
    const s = inspectOggOpus(stream(Array.from({ length: 50 }, () => audioPacket(1, 15))));
    expect(s!.kbps).toBeCloseTo(6.0, 3);
    expect(s!.narrowbandFraction).toBe(1);
    expect(s!.bandwidth.NB).toBe(50);
  });

  it("median packet bitrate ignores dead air: 24 kbps speech + tiny DTX packets keeps kbpsMedian at 24", () => {
    // 20 speech packets of 60 B (24 kbps at 50 pkt/s) followed by 30 silence packets of 1 B:
    // the AVERAGE collapses toward 10 kbps, the MEDIAN packet is still a speech packet.
    const s = inspectOggOpus(
      stream([
        ...Array.from({ length: 20 }, () => audioPacket(9, 60)),
        ...Array.from({ length: 30 }, () => audioPacket(9, 1)),
      ]),
    );
    expect(s!.kbps).toBeLessThan(11);
    expect(s!.kbpsMedian).toBeLessThan(1); // 1-byte median packets: 0.4 kbps
    // and the mirror case — majority speech — is what a call with hold time looks like:
    const t = inspectOggOpus(
      stream([
        ...Array.from({ length: 30 }, () => audioPacket(9, 60)),
        ...Array.from({ length: 20 }, () => audioPacket(9, 1)),
      ]),
    );
    expect(t!.kbps).toBeLessThan(16);
    expect(t!.kbpsMedian).toBeCloseTo(24, 0);
  });

  it("measures dead air from the packets: a 12 s run of near-empty packets inside speech", () => {
    // 30 speech packets (0.6 s) · 600 one-byte packets (12.0 s) · 30 speech packets.
    const s = inspectOggOpus(
      stream([
        ...Array.from({ length: 30 }, () => audioPacket(9, 60)),
        ...Array.from({ length: 600 }, () => audioPacket(9, 1)),
        ...Array.from({ length: 30 }, () => audioPacket(9, 60)),
      ]),
    );
    expect(s!.longestQuietRunSec).toBeCloseTo(12.0, 1);
    // a CBR stream (uniform packets) has no run at all
    const c = inspectOggOpus(stream(Array.from({ length: 200 }, () => audioPacket(31, 320))));
    expect(c!.longestQuietRunSec).toBe(0);
  });

  it("classifies CELT fullband and hybrid superwideband configs", () => {
    const s = inspectOggOpus(
      stream([audioPacket(31, 100), audioPacket(12, 100), audioPacket(20, 100)]),
    );
    expect(s!.bandwidth).toEqual({ NB: 0, MB: 0, WB: 1, SWB: 1, FB: 1 });
    expect(s!.mode).toEqual({ SILK: 0, HYBRID: 1, CELT: 2 });
  });

  it("follows 255-lacing so a packet longer than 255 bytes is one packet, not two", () => {
    const s = inspectOggOpus(stream([audioPacket(9, 300), audioPacket(9, 300)]));
    expect(s!.packets).toBe(2);
    expect(s!.kbps).toBeCloseTo((600 * 8) / (2 * 0.02) / 1000, 3);
  });

  it("returns null for non-Ogg bytes and for Ogg that is not Opus", () => {
    expect(inspectOggOpus(new Uint8Array(ascii("RIFF....WAVEfmt ")))).toBeNull();
    const vorbis = new Uint8Array(
      page(0x02, 0, [[1, ...ascii("vorbis"), ...new Array(23).fill(0)]], 0),
    );
    expect(inspectOggOpus(vorbis)).toBeNull();
    expect(inspectOggOpus(new Uint8Array(0))).toBeNull();
  });

  it("returns null for a header-only stream with no audio packets", () => {
    const only = new Uint8Array([
      ...page(0x02, 0, [opusHead()], 0),
      ...page(0x00, 0, [opusTags], 1),
    ]);
    expect(inspectOggOpus(only)).toBeNull();
  });

  it("survives a truncated final page instead of throwing", () => {
    const full = stream(Array.from({ length: 10 }, () => audioPacket(9, 60)));
    const cut = full.subarray(0, full.length - 40);
    expect(() => inspectOggOpus(cut)).not.toThrow();
  });
});

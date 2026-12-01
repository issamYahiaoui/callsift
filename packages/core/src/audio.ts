// Container sniffing: reject non-audio bytes BEFORE any engine sees them, so a PDF
// can never come back as a confident "neutral/low" call analysis.
export type Sniff = { ok: true; container: string } | { ok: false; reason: string };

export function sniffAudioContainer(bytes: Uint8Array): Sniff {
  if (bytes.length === 0) return { ok: false, reason: "empty file" };
  if (bytes.length < 12) return { ok: false, reason: "file too small to be audio" };
  const ascii = (o: number, n: number) => String.fromCharCode(...bytes.subarray(o, o + n));

  if (ascii(0, 4) === "OggS") return { ok: true, container: "ogg" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return { ok: true, container: "wav" };
  if (ascii(0, 3) === "ID3") return { ok: true, container: "mp3" };
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return { ok: true, container: "mp3" }; // raw MPEG frame
  if (ascii(0, 4) === "fLaC") return { ok: true, container: "flac" };
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return { ok: true, container: "webm" }; // EBML
  if (ascii(4, 4) === "ftyp") return { ok: true, container: "m4a" }; // ISO BMFF
  if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return { ok: true, container: "aac" }; // ADTS

  const head = ascii(0, 8).replace(/[^\x20-\x7e]/g, "?");
  return { ok: false, reason: `not a recognized audio container (starts with "${head}")` };
}

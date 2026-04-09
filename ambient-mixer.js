/**
 * AmbientMixer — mixes low-volume ambient background audio into μ-law voice audio.
 *
 * Audio format: G.711 μ-law (mulaw), 8kHz, mono — the native format for
 * Twilio Media Streams. No external codec dependency; encode/decode is pure JS.
 *
 * HOW TO ADJUST VOLUME:
 *   AMBIENT_VOLUME is a linear amplitude scalar (0.0 – 1.0):
 *     0.04 = ~-28dB  → barely audible, almost subliminal
 *     0.08 = ~-22dB  → subtle background feel (default, recommended)
 *     0.15 = ~-16dB  → clearly present but not distracting
 *     0.25 = ~-12dB  → prominent background
 *
 * During silence (agent not speaking), getAmbientChunk() returns ambient-only
 * audio at the same AMBIENT_VOLUME level for a consistent listening experience.
 */

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const AMBIENT_VOLUME = 0.5;  // TEST: loud enough to confirm it's working — tune back to 0.08 after

// ── G.711 μ-law decode lookup table (built once at module load) ───────────────
// Maps each μ-law byte (0–255) → signed 16-bit PCM sample.
// Algorithm: ITU-T G.711 Appendix — sign-magnitude expansion.
const MULAW_DECODE = new Int16Array(256);
(function buildDecodeTable() {
  for (let i = 0; i < 256; i++) {
    // Invert all bits per G.711 spec
    let u = ~i & 0xFF;
    const sign = u & 0x80;
    const exponent = (u >> 4) & 0x07;
    const mantissa = u & 0x0F;
    // Reconstruct magnitude: shift mantissa up, add bias, apply exponent
    let magnitude = ((mantissa << 3) + 0x84) << exponent;
    magnitude -= 0x84;
    MULAW_DECODE[i] = sign ? -magnitude : magnitude;
  }
})();

// ── G.711 μ-law encode: signed 16-bit PCM → μ-law byte ───────────────────────
const MU = 255;
const PCM_MAX = 32767;
const LOG_MU_PLUS_1 = Math.log1p(MU);  // cached

export function encodeMulaw(sample) {
  // Clamp to valid PCM16 range
  sample = sample > PCM_MAX ? PCM_MAX : sample < -PCM_MAX ? -PCM_MAX : sample;
  const sign = sample < 0 ? 0x80 : 0;
  const abs = sample < 0 ? -sample : sample;
  // Compand using μ-law formula
  const compressed = Math.round(Math.log1p(MU * abs / PCM_MAX) / LOG_MU_PLUS_1 * 127);
  // Invert all bits per G.711 spec
  return (~(sign | compressed)) & 0xFF;
}

// ── AmbientMixer class ────────────────────────────────────────────────────────
export class AmbientMixer {
  /**
   * @param {Buffer} rawBuffer - Raw μ-law bytes at 8kHz mono
   */
  constructor(rawBuffer) {
    this.buffer = rawBuffer;
    this.position = 0;
  }

  /**
   * Load a pre-converted .raw μ-law file directly.
   * @param {string} filePath
   * @returns {AmbientMixer}
   */
  static loadRaw(filePath) {
    return new AmbientMixer(readFileSync(filePath));
  }

  /**
   * Load a random .raw file from a directory.
   * Falls back to the first file if randomisation yields none.
   * @param {string} dir - Path to directory containing .raw files
   * @returns {AmbientMixer}
   */
  static loadRandom(dir) {
    const files = readdirSync(dir).filter(f => f.endsWith('.raw'));
    if (files.length === 0) throw new Error(`No .raw files found in ${dir}`);
    const chosen = files[Math.floor(Math.random() * files.length)];
    return AmbientMixer.loadRaw(join(dir, chosen));
  }

  /**
   * Mix ambient audio into a voice buffer at AMBIENT_VOLUME.
   * Both input and output are μ-law encoded Buffers.
   *
   * Process per sample:
   *   1. μ-law decode both voice and ambient → linear PCM16
   *   2. Sum: voice + ambient * AMBIENT_VOLUME
   *   3. Clamp to Int16 range
   *   4. μ-law encode back → output byte
   *
   * @param {Buffer} voiceBuffer - μ-law encoded voice audio from ElevenLabs
   * @returns {Buffer} μ-law encoded mixed audio to send to Twilio
   */
  mixIntoVoice(voiceBuffer) {
    const len = voiceBuffer.length;
    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      const voicePcm = MULAW_DECODE[voiceBuffer[i]];
      const ambientPcm = MULAW_DECODE[this._nextByte()];
      const mixed = voicePcm + Math.round(ambientPcm * AMBIENT_VOLUME);
      out[i] = encodeMulaw(mixed);
    }
    return out;
  }

  /**
   * Mix PCM 8kHz Int16 samples (already downsampled from ElevenLabs PCM 16kHz)
   * with ambient audio, then encode to μ-law 8kHz for Twilio.
   * Use this path when ElevenLabs outputs pcm_16000 (the default).
   *
   * @param {Int16Array} pcm8kSamples - voice samples at 8kHz
   * @returns {Buffer} μ-law 8kHz Buffer
   */
  mixPcmIntoMulaw(pcm8kSamples) {
    const out = Buffer.allocUnsafe(pcm8kSamples.length);
    for (let i = 0; i < pcm8kSamples.length; i++) {
      const voicePcm = pcm8kSamples[i];
      const ambientPcm = MULAW_DECODE[this._nextByte()];
      const mixed = voicePcm + Math.round(ambientPcm * AMBIENT_VOLUME);
      out[i] = encodeMulaw(Math.max(-32768, Math.min(32767, mixed)));
    }
    return out;
  }

  /**
   * Return a chunk of ambient-only audio (volume-scaled) for silence fill.
   * Used when the agent is not speaking, to maintain subtle background presence.
   *
   * At 8kHz μ-law: 160 bytes = 20ms (one Twilio media packet interval).
   *
   * @param {number} lengthInBytes - Number of bytes to return (typically 160)
   * @returns {Buffer} μ-law encoded ambient chunk
   */
  getAmbientChunk(lengthInBytes) {
    const out = Buffer.allocUnsafe(lengthInBytes);
    for (let i = 0; i < lengthInBytes; i++) {
      const ambientPcm = MULAW_DECODE[this._nextByte()];
      out[i] = encodeMulaw(Math.round(ambientPcm * AMBIENT_VOLUME));
    }
    return out;
  }

  /**
   * Return the next byte from the ambient buffer, looping seamlessly (never used externally).
   * @returns {number} μ-law byte (0–255)
   */
  _nextByte() {
    const byte = this.buffer[this.position];
    this.position = (this.position + 1) % this.buffer.length;
    return byte;
  }
}

// ── Transcoding utilities (for ElevenLabs pcm_16000 ↔ Twilio ulaw_8000) ──────

/**
 * Downsample PCM 16kHz Int16LE Buffer → Int16Array of 8kHz samples.
 * Simple decimation: every other sample. Good enough for voice at 8kHz bandwidth.
 * @param {Buffer} buf - Int16 little-endian PCM at 16kHz from ElevenLabs
 * @returns {Int16Array} PCM samples at 8kHz
 */
export function downsample16to8(buf) {
  const outLen = Math.floor(buf.length / 4);  // 2 bytes/sample, keep 1 of every 2
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    out[i] = buf.readInt16LE(i * 4);
  }
  return out;
}

/**
 * Upsample μ-law 8kHz Buffer → PCM 16kHz Int16LE Buffer, for sending to ElevenLabs.
 * Decodes μ-law to PCM 8kHz, then linearly interpolates to 16kHz.
 * @param {Buffer} mulawBuf - μ-law encoded 8kHz audio from Twilio
 * @returns {Buffer} Int16LE PCM at 16kHz
 */
export function upsample8to16(mulawBuf) {
  const n = mulawBuf.length;
  const out = Buffer.allocUnsafe(n * 4);  // 2x samples, 2 bytes each = 4x bytes
  for (let i = 0; i < n; i++) {
    const a = MULAW_DECODE[mulawBuf[i]];
    const b = i + 1 < n ? MULAW_DECODE[mulawBuf[i + 1]] : a;
    out.writeInt16LE(a, i * 4);
    out.writeInt16LE(Math.round((a + b) / 2), i * 4 + 2);  // linear interp
  }
  return out;
}

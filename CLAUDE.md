# CLAUDE.md — Dann Campaign Calling Agent

## Project Overview

An **outbound voice calling dashboard** built by Shiza.ai for client Dann.
The agent calls voters on behalf of AFL-CIO union campaigns via ElevenLabs Conversational AI,
engages them conversationally, streams live transcripts to a browser dashboard,
and logs call outcomes (voter status, support level, vote intent, sentiment) in real time.

**Stack:** Node.js (Express) backend + vanilla HTML/CSS/JS frontend.
No React, no build step. Two source files + one audio utility module.

---

## Architecture

The server acts as a **custom audio proxy** between Twilio and ElevenLabs, enabling
ambient background mixing and full control over the audio pipeline.

```
Browser Dashboard          Server (server.js)              External Services
================          ==================              =================

POST /call ──────────> Twilio SDK creates call ──────> Twilio (outbound SIP)
                              |
                        Twilio answers call
                              |
                       GET /twiml/:token ────────────> Twilio fetches TwiML
                              |
                    <Connect><Stream> opens
                              |
                    /twilio-stream (WebSocket) <─────> Twilio Media Streams
                              |                        (bidirectional audio)
                              |
                    ElevenLabs ConvAI WS <───────────> ElevenLabs AI Agent
                    (wss://api.elevenlabs.io)          (voice synthesis + NLU)
                              |
                     Audio Pipeline:
                     - Voter audio: Twilio (mulaw 8k) ──> transcode ──> ElevenLabs (PCM 16k)
                     - Agent audio: ElevenLabs (PCM 16k) ──> transcode ──> playout queue ──> Twilio (mulaw 8k)
                     - Silence gaps: ambient fill (mulaw 8k) ──> Twilio
                              |
/call/:id/monitor <──── ElevenLabs Monitor WS ──────> ElevenLabs Monitoring
(WebSocket to browser)  (transcript, intent, tags)

POST /webhook/post-call <──────────────────────────── ElevenLabs Webhook
(final transcript + analysis)                         (fires when call ends)
```

### Call Flow (Step by Step)

1. Browser sends `POST /call` with voter context (name, phone, candidate, office, district)
2. Server generates a session token, calls `twilioClient.calls.create()` with a TwiML URL
3. Twilio places the outbound call; when answered, fetches `GET /twiml/:token`
4. TwiML response opens a bidirectional `<Connect><Stream>` to `/twilio-stream`
5. Server receives the Twilio WebSocket, looks up session via `<Parameter>` token
6. Server opens a second WebSocket to ElevenLabs Conversational AI, sends `dynamic_variables`
7. ElevenLabs returns `conversation_id` via `conversation_initiation_metadata` event
8. Server resolves the pending HTTP response with `{ success: true, conversation_id }`
9. Browser connects to `/call/:conversationId/monitor` for live transcript
10. Audio flows bidirectionally through the playout queue until the call ends
11. ElevenLabs fires `POST /webhook/post-call` with full transcript + analysis tags
12. Server pushes `call_ended` to connected browser WebSockets

---

## File Structure

```
afl-cio-agent/
├── CLAUDE.md                     ← this file
├── .env                          ← secrets (never committed)
├── .env.example                  ← template with empty values
├── .gitignore
├── package.json
├── package-lock.json
├── server.js                     ← entire backend (~560 lines)
├── ambient-mixer.js              ← G.711 codec, ambient mixing, transcoding (~195 lines)
├── shiza-logo-dark.png           ← branding asset
├── audio/
│   └── ambient/
│       ├── office-keyboard.raw   ← 30s mulaw 8kHz mono, loudness-normalized
│       └── office-room-tone.raw  ← 30s mulaw 8kHz mono, loudness-normalized
└── public/
    └── index.html                ← entire frontend (~1100 lines, embedded CSS+JS)
```

Source audio MP3s live in `audio-files/` (gitignored). The `.raw` files are generated via:
```bash
ffmpeg -i "INPUT.mp3" -t 30 \
  -af "afade=t=in:d=1,afade=t=out:st=29:d=1,loudnorm=I=-14:TP=-1:LRA=11" \
  -ar 8000 -ac 1 -f mulaw -acodec pcm_mulaw OUTPUT.raw
```

---

## Environment Variables

### Required (server exits if missing)

| Variable | Description |
|---|---|
| `ELEVENLABS_API_KEY` | ElevenLabs API key |
| `ELEVENLABS_AGENT_ID` | ElevenLabs Conversational AI agent UUID |
| `TWILIO_ACCOUNT_SID` | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | Twilio auth token |
| `TWILIO_PHONE_NUMBER` | Twilio phone number (e.g. `+19085551234`) |
| `BASE_URL` | Public HTTPS URL for webhooks (e.g. ngrok URL) |

### Optional

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4040` | HTTP server port |
| `ELEVENLABS_WEBHOOK_SECRET` | — | HMAC SHA256 secret for webhook signature verification |

---

## API Contracts

### POST /call

Triggers an outbound call. HTTP response is held open until ElevenLabs returns a `conversation_id` (up to 45s timeout).

**Request:**
```json
{
  "voter_name": "Sarah Mitchell",
  "phone_number": "+13125550194",
  "candidate_name": "Lisa Carter",
  "office": "State Senate",
  "district": "14th District",
  "agent_name": "Mike"
}
```

**Response (success):** `{ "success": true, "conversation_id": "conv_abc123" }`
**Response (error):** `{ "success": false, "error": "Missing required field: phone_number" }`

**Validation:**
- `voter_name`, `candidate_name`, `office`, `district` — non-empty strings
- `phone_number` — must start with `+`, at least 10 digits after prefix
- `agent_name` — optional, defaults to `"Sia"`

### GET /twiml/:token

Called by Twilio when the outbound call is answered. Returns TwiML XML that opens
a bidirectional media stream. Token is passed via `<Parameter>` (not query string,
because Twilio strips query strings from WebSocket URLs).

### POST /webhook/post-call

Receives post-call data from ElevenLabs. Stores in memory (last 50 calls).
Pushes `{ type: "call_ended", data: {...} }` to connected browser WebSockets.

If `ELEVENLABS_WEBHOOK_SECRET` is set, validates HMAC SHA256 signature.

### WebSocket /twilio-stream

Twilio Media Streams bidirectional audio proxy. Handles:
- Session token lookup from `msg.start.customParameters.token`
- ElevenLabs ConvAI WebSocket connection + audio bridging
- Playout queue (160 bytes / 20ms pacemaker)
- Ambient audio fill during silence

### WebSocket /call/:conversationId/monitor

Proxies ElevenLabs monitoring WebSocket to the browser. Forwards all events as-is:
- `agent_response_event` — agent transcript
- `user_transcription_event` — voter transcript
- `intent` / `classification` — real-time intent labels
- `call_ended` — injected by server when post-call webhook arrives

---

## Audio Pipeline

### The Problem

ElevenLabs sends TTS audio in large bursts (up to ~20KB = 2.5s of speech per message).
Twilio Media Streams expects exactly **160 bytes every 20ms** (G.711 mulaw, 8kHz, mono).
Sending the entire burst in one WebSocket message produces silence or jitter on the call.

### The Solution: Playout Queue

A single `setInterval(..., 20)` pacemaker drains audio at the correct rate:

```
ElevenLabs TTS burst ──> transcode to mulaw 8kHz ──> audioQueue[] (push)
                                                           |
                                                    playoutInterval (20ms)
                                                           |
                                              ┌─── queueBytes >= 160? ───┐
                                              │                          │
                                           (yes)                       (no)
                                              │                          │
                                     drain 160 bytes             mixer.getAmbientChunk(160)
                                              │                          │
                                              └──────── sendToTwilio ────┘
```

### Transcoding

ElevenLabs may output PCM 16kHz (default) or mulaw 8kHz. The format is detected
from `conversation_initiation_metadata_event.agent_output_audio_format`.

- **Agent audio (ElevenLabs → Twilio):** PCM 16kHz → `downsample16to8()` → `encodeMulaw()` → mulaw 8kHz
- **Voter audio (Twilio → ElevenLabs):** mulaw 8kHz → `upsample8to16()` (linear interpolation) → PCM 16kHz

All transcoding is pure JavaScript (no native modules). G.711 encode/decode tables
are in `ambient-mixer.js`.

### Ambient Mixing

`AmbientMixer` loads a random `.raw` file from `audio/ambient/` per call. It loops
seamlessly via modulo cursor. `AMBIENT_VOLUME` (in `ambient-mixer.js`) controls
the mix level:

| Value | Effect |
|---|---|
| `0.08` | ~-22dB, barely perceptible (production default) |
| `0.15` | ~-16dB, clearly present |
| `0.25` | ~-12dB, prominent |
| `0.50` | ~-6dB, loud (testing only) |

---

## Frontend State Machine

```
IDLE ──(click Call)──> CALLING ──(monitor WS opens)──> ACTIVE ──(call ends)──> ENDED
  |                       |                               |                      |
form editable        "Connecting..."              "End Call — 0:42"        show outcome tags
call btn enabled     btn disabled, shimmer        btn red, timer runs     enable Export/Next
```

State is a plain JS variable: `'idle' | 'calling' | 'active' | 'ended'`.
`setState(newState)` updates all DOM elements. No framework.

---

## Aesthetic Direction

Dark modern dashboard with purple-magenta gradient accents.

- **Background:** `#080910`
- **Cards:** `rgba(255,255,255,0.035)` with `backdrop-filter: blur`
- **Accent gradient:** `linear-gradient(84deg, #6645eb, #d445eb)`
- **Text primary:** `#f0eeff`
- **Text muted:** `#7a7999`
- **Error:** `#f05060`
- **Positive tags:** `#4ade80`
- **Neutral tags:** `#60a5fa`
- **Fonts:** `Space Grotesk` (body), `Inconsolata` (monospace/data)

Speaker badges: Agent = gradient pill, Voter = slate pill.
Outcome tags: color-coded pills (green/amber/red) based on sentiment keywords.

---

## Running Locally

```bash
npm install
cp .env.example .env    # fill in all required values
npm run dev             # starts with --watch for auto-reload
```

For webhooks during development, run ngrok and set `BASE_URL`:
```bash
ngrok http 4040
# Copy the https URL to .env BASE_URL
```

On startup the server logs:
```
Server running at http://localhost:4040
Webhook URL: https://xxxx.ngrok.io/webhook/post-call
```

---

## What NOT to Build

- No database, no auth, no login screen
- No React, Vue, Webpack, Vite, or any build tooling
- No multi-agent support (one agent, one config)
- No batch calling UI (future phase)
- No SMS sending, no CRM integration
- No Docker

---

## Code Style

- ES modules (`"type": "module"` in package.json)
- `async/await` everywhere, no raw `.then()` chains
- All env vars read at startup, never inline
- `console.error` for errors only; `console.log` for diagnostic prefixed tags (`[TWILIO]`, `[EL-WS]`, `[PLAYOUT]`, etc.)
- No TypeScript — plain JS
- Dependencies: `express`, `ws`, `dotenv`, `twilio` (no others)
- Comments only on non-obvious logic

---

## ElevenLabs Integration Notes

- **ConvAI WebSocket:** `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=AGENT_ID` with `xi-api-key` header
- **Initiation message:** `dynamic_variables` at **top level** of the `conversation_initiation_client_data` message (not nested under `conversation_config_override.agent.prompt.variables`)
- **First message:** Configured in the ElevenLabs agent dashboard, NOT overridden via WebSocket (override is blocked by agent config)
- **Audio format:** Read from `conversation_initiation_metadata_event.agent_output_audio_format` — defaults to `pcm_16000`
- **Monitoring:** `wss://api.elevenlabs.io/v1/convai/conversation/{id}/monitor?xi-api-key=KEY`

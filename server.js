import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { createHmac, timingSafeEqual, randomBytes } from 'crypto';
import twilio from 'twilio';
import { AmbientMixer, downsample16to8, upsample8to16, encodeMulaw } from './ambient-mixer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Env var validation ────────────────────────────────────────────────────────
const REQUIRED = [
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_AGENT_ID',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_NUMBER',
  'BASE_URL',
];
const missing = REQUIRED.filter(k => !process.env[k]);
if (missing.length > 0) {
  console.error(`Missing required environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const {
  ELEVENLABS_API_KEY,
  ELEVENLABS_AGENT_ID,
  ELEVENLABS_WEBHOOK_SECRET,
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_PHONE_NUMBER,
  PORT = '4040',
  BASE_URL,
} = process.env;

// ── Twilio client + session state ─────────────────────────────────────────────
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// Pending sessions: token → { resolve, reject, timer, callData }
// Each entry is created by POST /call and resolved when ElevenLabs WS
// delivers a conversation_id inside handleTwilioStream.
const pendingSessions = new Map();

// Load ambient mixer once at startup — picks a random .raw file from audio/ambient/
const ambientDir = join(__dirname, 'audio', 'ambient');

// ── In-memory call store (last 50) ────────────────────────────────────────────
const callStore = [];

// Tracks open browser WebSocket connections keyed by conversationId
// Each entry is a Set of browser WebSocket instances
const browserClients = new Map();

// ── Express setup ─────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(express.static(join(__dirname, 'public')));

// ── POST /call ────────────────────────────────────────────────────────────────
app.post('/call', async (req, res) => {
  const body = req.body || {};

  // Validate required string fields
  const requiredFields = ['voter_name', 'candidate_name', 'office', 'district'];
  for (const field of requiredFields) {
    if (!body[field] || typeof body[field] !== 'string' || body[field].trim() === '') {
      return res.status(400).json({ success: false, error: `Missing required field: ${field}` });
    }
  }

  // Validate phone number
  if (!body.phone_number || body.phone_number.trim() === '') {
    return res.status(400).json({ success: false, error: 'Missing required field: phone_number' });
  }

  const rawPhone = String(body.phone_number).trim();
  if (!rawPhone.startsWith('+')) {
    return res.status(400).json({ success: false, error: 'Phone number must start with + followed by country code' });
  }

  const digits = rawPhone.slice(1).replace(/\D/g, '');
  if (digits.length < 10) {
    return res.status(400).json({ success: false, error: 'Phone number must contain at least 10 digits' });
  }

  const agentName = (body.agent_name || 'Sia').trim();
  const callData = {
    voter_name: body.voter_name.trim(),
    agent_name: agentName,
    candidate_name: body.candidate_name.trim(),
    office: body.office.trim(),
    district: body.district.trim(),
    phone_number: rawPhone,
  };

  // Generate a session token that ties POST /call → TwiML fetch → WS handler
  const sessionToken = randomBytes(16).toString('hex');

  // This Promise resolves when handleTwilioStream receives the ElevenLabs
  // conversation_id from the conversation_initiation_metadata event.
  // The HTTP response is held open until then (up to 45s — allows for ringing).
  const conversationIdPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingSessions.delete(sessionToken);
      reject(new Error('Timeout: call not answered within 45 seconds'));
    }, 45_000);
    pendingSessions.set(sessionToken, { resolve, reject, timer, callData });
  });

  try {
    await twilioClient.calls.create({
      to: rawPhone,
      from: TWILIO_PHONE_NUMBER,
      url: `${BASE_URL}/twiml/${sessionToken}`,
      method: 'GET',
    });
  } catch (err) {
    pendingSessions.delete(sessionToken);
    console.error('Twilio call create failed:', err.message);
    return res.status(502).json({ success: false, error: `Twilio error: ${err.message}` });
  }

  try {
    const conversation_id = await conversationIdPromise;
    return res.json({ success: true, conversation_id });
  } catch (err) {
    console.error('Call session failed:', err.message);
    return res.status(502).json({ success: false, error: err.message });
  }
});

// ── GET /twiml/:token ─────────────────────────────────────────────────────────
// Twilio fetches this when the outbound call is answered.
// Returns TwiML that opens a bidirectional media stream to our WebSocket handler.
app.get('/twiml/:token', (req, res) => {
  const token = req.params.token;
  const session = pendingSessions.get(token);
  if (!session) {
    console.error(`[TWIML] ❌ Session not found for token ${token.slice(0, 8)}… — returning Hangup`);
    res.type('text/xml').send('<?xml version="1.0"?><Response><Hangup/></Response>');
    return;
  }
  // Pass token via <Parameter> — Twilio strips query strings from WebSocket URLs.
  // The token arrives in msg.start.customParameters.token inside handleTwilioStream.
  const wsUrl = `${BASE_URL.replace('https://', 'wss://')}/twilio-stream`;
  console.log(`[TWIML] ✅ Session found — returning Stream to ${wsUrl} (token via Parameter)`);
  res.type('text/xml').send(
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<Response><Connect><Stream url="${wsUrl}"><Parameter name="token" value="${token}"/></Stream></Connect></Response>`
  );
});

// ── POST /webhook/post-call ───────────────────────────────────────────────────
app.post('/webhook/post-call', (req, res) => {
  if (ELEVENLABS_WEBHOOK_SECRET) {
    const sig = req.headers['elevenlabs-signature'] || '';
    const expected = createHmac('sha256', ELEVENLABS_WEBHOOK_SECRET)
      .update(req.rawBody)
      .digest('hex');
    const provided = sig.replace(/^sha256=/, '');
    try {
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(provided, 'hex'))) {
        return res.status(401).json({ error: 'Invalid signature' });
      }
    } catch {
      return res.status(401).json({ error: 'Invalid signature' });
    }
  }

  const body = req.body || {};

  const record = {
    conversation_id: body.conversation_id,
    transcript: body.transcript || [],
    data_collection: body.analysis?.data_collection || {},
    call_successful: body.analysis?.call_successful ?? null,
  };

  callStore.unshift(record);
  if (callStore.length > 50) callStore.pop();

  // Push call_ended event to any connected browser clients for this conversation
  const clients = browserClients.get(record.conversation_id);
  if (clients) {
    const message = JSON.stringify({ type: 'call_ended', data: record });
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    }
  }

  res.json({ received: true });
});

// ── HTTP server + WebSocket proxy ─────────────────────────────────────────────
const httpServer = createServer(app);
const wss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  // Twilio Media Streams bidirectional audio proxy
  if (url.pathname === '/twilio-stream') {
    wss.handleUpgrade(request, socket, head, (ws) => handleTwilioStream(ws, url));
    return;
  }

  const match = url.pathname.match(/^\/call\/([^/]+)\/monitor$/);

  if (!match) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const conversationId = match[1];
  wss.handleUpgrade(request, socket, head, (browserWs) => {
    // Delay lets ElevenLabs establish the conversation stream before we connect
    setTimeout(() => handleMonitor(browserWs, conversationId), 3000);
  });
});

// ── Twilio Media Streams ↔ ElevenLabs Conversational AI audio proxy ───────────
// Called when Twilio opens a WebSocket to /twilio-stream?token=TOKEN after the
// outbound call is answered. This function:
//   1. Connects to ElevenLabs Conversational AI WebSocket
//   2. Sends the agent config + voter dynamic variables
//   3. Proxies audio bidirectionally (Twilio ↔ ElevenLabs)
//   4. Mixes ambient background audio into ElevenLabs TTS before sending to Twilio
//   5. Fills silence with low-volume ambient chunks every 20ms
function handleTwilioStream(twilioWs, _url) {
  // Session lookup is deferred to the 'start' event — Twilio strips query
  // strings from WebSocket URLs, so the token arrives in customParameters.
  console.log('[STREAM] ✅ Twilio WebSocket connected — waiting for start event');

  let token = null;
  let session = null;
  let streamSid = null;
  let playoutInterval = null;   // single 20ms pacemaker for all audio to Twilio
  let mixer = null;
  let elWs = null;
  // Populated from conversation_initiation_metadata — used to pick transcode path
  let elOutFmt = 'pcm_16000';
  let elInFmt  = 'pcm_16000';

  // Playout queue: μ-law 8kHz voice buffers waiting to be sent to Twilio at 20ms pace.
  // ElevenLabs sends large bursts; this queue drains them at exactly 160 bytes/20ms.
  const audioQueue = [];
  let queueOffset = 0;      // byte position within audioQueue[0]
  let queueBytes  = 0;      // total bytes across all queue entries

  // ── Twilio Media Stream events ────────────────────────────────────────────
  twilioWs.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.event === 'connected') {
      console.log('[TWILIO] connected');
    }

    if (msg.event === 'start') {
      streamSid = msg.start.streamSid;
      token = msg.start.customParameters?.token;
      console.log(`[TWILIO] start — streamSid=${streamSid} token=${token?.slice(0, 8)}…`);

      session = pendingSessions.get(token);
      if (!session) {
        console.error(`[STREAM] ❌ No session for token ${token?.slice(0, 8)}…`);
        twilioWs.close(1008, 'Unknown session');
        return;
      }
      console.log(`[STREAM] ✅ Session matched for voter: ${session.callData.voter_name}`);

      mixer = AmbientMixer.loadRandom(ambientDir);
      connectToElevenLabs();
      startPlayoutInterval();
    }

    if (msg.event === 'media') {
      // Voter audio (μ-law 8kHz from Twilio) → transcode if ElevenLabs expects PCM → forward
      if (elWs && elWs.readyState === WebSocket.OPEN) {
        let payload = msg.media.payload;  // base64 μ-law 8kHz
        if (elInFmt !== 'ulaw_8000') {
          // Upsample μ-law 8kHz → PCM 16kHz for ElevenLabs
          const pcm16k = upsample8to16(Buffer.from(payload, 'base64'));
          payload = pcm16k.toString('base64');
        }
        elWs.send(JSON.stringify({ type: 'user_audio_chunk', user_audio_chunk: payload }));
      }
    }

    if (msg.event === 'stop') {
      console.log('[TWILIO] stop — call ended');
      cleanup();
    }
  });

  twilioWs.on('close', (code) => {
    console.log(`[TWILIO] WS closed: code=${code}`);
    cleanup();
  });
  twilioWs.on('error', (err) => {
    console.error('[TWILIO] WS error:', err.message);
    cleanup();
  });

  // ── Connect to ElevenLabs Conversational AI WebSocket ──────────────────────
  function connectToElevenLabs() {
    console.log(`[EL-WS] Connecting to ElevenLabs agent ${ELEVENLABS_AGENT_ID}`);
    elWs = new WebSocket(
      `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=${ELEVENLABS_AGENT_ID}`,
      { headers: { 'xi-api-key': ELEVENLABS_API_KEY } }
    );

    elWs.on('open', () => {
      console.log('[EL-WS] ✅ Connected — sending initiation data');
      // dynamic_variables at top level — matches ElevenLabs native Twilio integration format.
      // first_message is NOT overridden here; it is set in the ElevenLabs agent dashboard.
      elWs.send(JSON.stringify({
        type: 'conversation_initiation_client_data',
        dynamic_variables: {
          voter_name: session.callData.voter_name,
          agent_name: session.callData.agent_name,
          candidate_name: session.callData.candidate_name,
          office: session.callData.office,
          district: session.callData.district,
        },
      }));
    });

    elWs.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      console.log(`[EL-MSG] type=${msg.type}`);

      // ── Get conversation_id + detect audio format ────────────────────────────
      if (msg.type === 'conversation_initiation_metadata') {
        const meta = msg.conversation_initiation_metadata_event;
        console.log(`[EL-MSG] metadata: conv_id=${meta?.conversation_id} out_fmt=${meta?.agent_output_audio_format} in_fmt=${meta?.user_input_audio_format}`);
        const convId = meta?.conversation_id;
        if (convId) {
          // Store audio formats reported by ElevenLabs so audio paths can transcode correctly
          elOutFmt = meta.agent_output_audio_format ?? 'pcm_16000';
          elInFmt  = meta.user_input_audio_format  ?? 'pcm_16000';
          console.log(`[CONV-ID] ✅ ${convId} | out=${elOutFmt} in=${elInFmt}`);
          clearTimeout(session.timer);
          session.resolve(convId);
        } else {
          console.error('[CONV-ID] ❌ No conversation_id in metadata:', JSON.stringify(msg));
        }
      }

      // ── ElevenLabs TTS audio → transcode if needed → Twilio ─────────────────
      if (msg.type === 'audio') {
        const audioB64 = msg.audio_event?.audio_base_64 ?? msg.audio;
        console.log(`[AUDIO] received — b64_len=${audioB64?.length ?? 'null'} streamSid=${streamSid ?? 'null'} wsState=${twilioWs.readyState}`);
        if (audioB64 && streamSid) {
          const inBuf = Buffer.from(audioB64, 'base64');
          let outBuf;
          if (elOutFmt === 'ulaw_8000') {
            outBuf = inBuf;
          } else {
            // PCM 16kHz → μ-law 8kHz
            const pcm8k = downsample16to8(inBuf);
            outBuf = Buffer.allocUnsafe(pcm8k.length);
            for (let i = 0; i < pcm8k.length; i++) {
              outBuf[i] = encodeMulaw(pcm8k[i]);
            }
          }
          console.log(`[AUDIO] queuing ${outBuf.length} bytes (queue was ${queueBytes})`);
          audioQueue.push(outBuf);
          queueBytes += outBuf.length;
        } else {
          if (!audioB64)   console.warn('[AUDIO] ⚠ no audio payload — check msg.audio_event field name');
          if (!streamSid)  console.warn('[AUDIO] ⚠ streamSid is null — start event not yet received');
        }
      }
    });

    elWs.on('unexpected-response', (_req, response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        console.error(`[EL-WS] ❌ Rejected: HTTP ${response.statusCode} — ${body}`);
        if (session?.reject) session.reject(new Error(`ElevenLabs rejected WebSocket: ${response.statusCode}`));
        cleanup();
      });
    });

    elWs.on('error', (err) => {
      console.error('[EL-WS] ❌ Error:', err.message);
      cleanup();
    });

    elWs.on('close', (code, reason) => {
      console.log(`[EL-WS] Closed: code=${code} reason=${reason}`);
      cleanup();
    });
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  function sendToTwilio(buf) {
    twilioWs.send(JSON.stringify({
      event: 'media',
      streamSid,
      media: { payload: buf.toString('base64') },
    }));
  }

  // Single 20ms pacemaker: drains the voice queue, or fills with ambient when empty.
  // Started once when the Twilio stream begins; never stopped until cleanup.
  function startPlayoutInterval() {
    if (playoutInterval) return;
    let tickVoice = 0, tickAmbient = 0;
    playoutInterval = setInterval(() => {
      if (!streamSid || twilioWs.readyState !== WebSocket.OPEN) return;
      const isVoice = queueBytes >= 160;
      if (isVoice) tickVoice++; else tickAmbient++;
      // Log stats every 5 seconds (250 ticks)
      if ((tickVoice + tickAmbient) % 250 === 0) {
        console.log(`[PLAYOUT] voice=${tickVoice} ambient=${tickAmbient} queueBytes=${queueBytes}`);
      }
      sendToTwilio(dequeueOrFill(160));
    }, 20);
    console.log('[PLAYOUT] interval started');
  }

  // Returns exactly `bytes` bytes of μ-law audio:
  // - If the voice queue has enough data, drains it (raw voice, no ambient mix yet).
  // - Otherwise returns ambient-only fill.
  function dequeueOrFill(bytes) {
    if (queueBytes < bytes) {
      // Voice queue empty — ambient fill (clears any partial leftover)
      audioQueue.length = 0;
      queueOffset = 0;
      queueBytes = 0;
      return mixer.getAmbientChunk(bytes);
    }
    const out = Buffer.allocUnsafe(bytes);
    let filled = 0;
    while (filled < bytes) {
      const buf = audioQueue[0];
      const avail = buf.length - queueOffset;
      const need = bytes - filled;
      if (avail <= need) {
        buf.copy(out, filled, queueOffset);
        filled += avail;
        audioQueue.shift();
        queueOffset = 0;
      } else {
        buf.copy(out, filled, queueOffset, queueOffset + need);
        queueOffset += need;
        filled = bytes;
      }
    }
    queueBytes -= bytes;
    return out;
  }

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(playoutInterval);
    playoutInterval = null;
    if (session) {
      clearTimeout(session.timer);
      pendingSessions.delete(token);
    }
    if (elWs && (elWs.readyState === WebSocket.OPEN || elWs.readyState === WebSocket.CONNECTING)) {
      elWs.close();
    }
    if (twilioWs.readyState === WebSocket.OPEN) {
      twilioWs.close();
    }
  }
}

function handleMonitor(browserWs, conversationId) {
  // Register this browser connection
  if (!browserClients.has(conversationId)) {
    browserClients.set(conversationId, new Set());
  }
  browserClients.get(conversationId).add(browserWs);

  // Connect upstream to ElevenLabs monitoring stream
  const elWsUrl = `wss://api.elevenlabs.io/v1/convai/conversation/${conversationId}/monitor?xi-api-key=${ELEVENLABS_API_KEY}`;
  let elWs;

  try {
    elWs = new WebSocket(elWsUrl);
  } catch (err) {
    console.error('Failed to create ElevenLabs WS:', err.message);
    if (browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(JSON.stringify({ type: 'monitor_error', message: 'Could not connect to monitoring stream' }));
    }
    return;
  }

  elWs.on('message', (data) => {
    if (browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(typeof data === 'string' ? data : data.toString());
    }
  });

  elWs.on('unexpected-response', (_req, res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      console.error(`ElevenLabs WS rejected: ${res.statusCode} ${res.statusMessage} — ${body}`);
    });
  });

  elWs.on('error', (err) => {
    console.error('ElevenLabs WS error:', err.message);
    if (browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(JSON.stringify({ type: 'monitor_error', message: 'Could not connect to monitoring stream' }));
    }
  });

  elWs.on('close', () => {
    // Notify browser the stream is interrupted — keep browser WS open for call_ended webhook
    if (browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(JSON.stringify({ type: 'monitor_closed', message: 'Transcript stream interrupted' }));
    }
  });

  browserWs.on('close', () => {
    // Clean up upstream connection and remove from tracking map
    if (elWs.readyState === WebSocket.OPEN || elWs.readyState === WebSocket.CONNECTING) {
      elWs.close();
    }
    const clients = browserClients.get(conversationId);
    if (clients) {
      clients.delete(browserWs);
      if (clients.size === 0) browserClients.delete(conversationId);
    }
  });

  browserWs.on('error', () => {
    if (elWs.readyState === WebSocket.OPEN || elWs.readyState === WebSocket.CONNECTING) {
      elWs.close();
    }
  });
}

// ── Start ─────────────────────────────────────────────────────────────────────
const port = parseInt(PORT, 10);
httpServer.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
  if (BASE_URL) {
    console.log(`Webhook URL: ${BASE_URL}/webhook/post-call`);
  } else {
    console.warn('BASE_URL not set — webhooks won\'t reach you');
  }
});

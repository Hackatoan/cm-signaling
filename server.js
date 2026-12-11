const WebSocket = require('ws');
const http = require('http');

const { version } = require('./package.json');
const STARTED_AT = Date.now();
// Opt-in: include live connection/peer counts in /health. Off by default so
// the public endpoint doesn't advertise how many users are online.
const HEALTH_STATS = process.env.HEALTH_STATS === '1';

const server = http.createServer((req, res) => {
    // Machine-readable health check for uptime monitors / deploy-drift checks.
    // Every other path keeps the original plain-text response.
    if (req.method === 'GET' && (req.url === '/health' || req.url.startsWith('/health?'))) {
        const body = { status: 'ok', version, uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000) };
        if (HEALTH_STATS) {
            body.connections = wss.clients.size;
            body.registeredPeers = peers.size;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
        return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('CM Signaling OK');
});

// Optional identity verification against cm-relay (the REST API that owns
// user accounts and bearer tokens). SECURITY: without this, 'register'
// accepts any client-supplied userId with no proof of ownership, so anyone
// who can reach this WebSocket endpoint can claim another user's signaling
// identity and receive their call-requests/offers/answers/ICE. Set RELAY_URL
// to turn on enforcement; left unset, behavior is unchanged from before this
// patch (see PR description for why this is opt-in rather than on by default).
const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/$/, '');
const RELAY_TIMEOUT_MS = 3_000;
if (!RELAY_URL) {
    console.warn('[CM-Signaling] RELAY_URL not set — register is UNAUTHENTICATED (any client can claim any userId). See README/PR notes before enabling in production.');
}

// Resolves to the caller's Canvas instance (a namespace for userId) on
// success, or null on failure. Canvas user IDs are only unique within one
// Canvas instance, so the instance has to be part of the peer key — otherwise
// the same numeric ID on two different instances maps to one signaling slot.
async function verifyOwnership(userId, token) {
    if (!RELAY_URL) return ''; // legacy/unconfigured: no verification, single namespace
    if (!token || typeof token !== 'string') return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    try {
        const res = await fetch(`${RELAY_URL}/api/me`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
        });
        if (!res.ok) return null;
        const body = await res.json();
        // Compare against canvasUserId, not relay's own `id` (a different
        // identity namespace) — canvasUserId is what call routing/userId
        // already means throughout this file.
        if (!body || body.canvasUserId == null || String(body.canvasUserId) !== String(userId)) return null;
        if (typeof body.canvasUrl !== 'string' || !body.canvasUrl) return null;
        return body.canvasUrl;
    } catch {
        return null; // fail closed: relay unreachable/erroring means we can't prove ownership
    } finally {
        clearTimeout(timer);
    }
}

const MAX_ID_LEN = 200;
const MAX_NAME_LEN = 100;
const truncate = (str, maxLen) => str.length > maxLen ? str.slice(0, maxLen) : str;

const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 }); // cap frame size: SDP/ICE messages are small; without this a client can send up to ws's 100MB default per-message, a cheap DoS lever on a public endpoint
const peers = new Map(); // peerKey(namespace, userId) -> { ws, name }
const peerKey = (ns, id) => `${ns}::${String(id)}`;

// Flood protection: cap how many signaling messages a single connection can
// send in a rolling window, so one misbehaving client can't spam another
// user with call-requests/ICE candidates.
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MSGS = 60;

// A connection that never registers still counts as "alive" to the
// heartbeat (compliant clients auto-answer ping with pong at the protocol
// level), so without this an unauthenticated socket could sit open
// indefinitely, holding a connection slot on a public endpoint for free.
const REGISTER_TIMEOUT_MS = 15_000;

wss.on('connection', (ws) => {
    let userId = null;
    // Cached alongside userId at register time so relay() doesn't need a
    // second peers.get() per message just to read back our own name.
    let userName = null;
    let userNs = null; // relay-verified Canvas instance for userId
    let peerId = null; // peerKey(userNs, userId)
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const registerTimer = setTimeout(() => {
        if (!userId) { try { ws.close(4001, 'Registration timeout'); } catch {} }
    }, REGISTER_TIMEOUT_MS);

    let msgCount = 0;
    let windowStart = Date.now();
    let failedRegisterAttempts = 0;
    // Only one register may be awaiting relay verification at a time.
    // Without this, a client can queue many registers before the first
    // verdict lands, so each one triggers its own outbound /api/me call and
    // the failed-attempt cap below is only checked after they've all gone out.
    let registerInFlight = false;

    const send = (data) => {
        try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); } catch {}
    };
    const relay = (to, payload) => {
        // Only route within the caller's own Canvas instance.
        const peer = peers.get(peerKey(userNs, to));
        if (peer?.ws.readyState === WebSocket.OPEN) {
            // Mutate the already-parsed message in place instead of spreading
            // it into a fresh object on every call. `payload` is always the
            // per-message object from JSON.parse(raw) and is never reused
            // after this, so there's no aliasing risk — this just avoids an
            // extra object allocation + property copy on the hottest path in
            // the server (every offer/answer/ice/call-* message goes through
            // relay(), and a single call can generate dozens of ICE hops).
            payload.from = userId;
            payload.fromName = userName;
            try { peer.ws.send(JSON.stringify(payload)); }
            catch {}
            return true;
        }
        return false;
    };

    const onMessage = async (raw) => {
        const now = Date.now();
        if (now - windowStart > RATE_WINDOW_MS) { windowStart = now; msgCount = 0; }
        if (++msgCount > RATE_MAX_MSGS) return;

        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        // Valid JSON isn't necessarily an object (e.g. `null`, a number); reading
        // .type off a non-object would throw inside this async handler.
        if (!msg || typeof msg !== 'object') return;

        switch (msg.type) {
            case 'register': {
                const candidateId = truncate(String(msg.userId ?? ''), MAX_ID_LEN);
                const candidateName = truncate(String(msg.name || candidateId), MAX_NAME_LEN);
                if (!candidateId || registerInFlight) return;
                registerInFlight = true;
                let ns;
                try { ns = await verifyOwnership(candidateId, msg.token); }
                finally { registerInFlight = false; }
                // The socket may have closed while we awaited the relay; its
                // close handler has already run, so registering now would
                // leave a dead entry that shadows the user's live connection.
                if (ws.readyState !== WebSocket.OPEN) return;
                if (ns == null) {
                    failedRegisterAttempts++;
                    send({ type: 'register-failed', reason: 'Unauthorized' });
                    if (failedRegisterAttempts >= 3) {
                        try { ws.close(4003, 'Too many failed register attempts'); } catch {}
                    }
                    return;
                }
                if (peerId && peers.get(peerId)?.ws === ws) peers.delete(peerId);
                userId = candidateId;
                userName = candidateName;
                userNs = ns;
                peerId = peerKey(ns, candidateId);
                peers.set(peerId, { ws, name: candidateName });
                clearTimeout(registerTimer);
                send({ type: 'registered', userId });
                break;
            }
            case 'call-request': {
                if (!userId) return;
                const to = truncate(String(msg.to || ''), MAX_ID_LEN);
                if (!relay(to, msg)) send({ type: 'call-failed', reason: 'User not available' });
                break;
            }
            case 'call-accepted':
            case 'call-declined':
            case 'call-ended':
            case 'offer':
            case 'answer':
            case 'ice': {
                if (!userId) return;
                const to = truncate(String(msg.to || ''), MAX_ID_LEN);
                relay(to, msg);
                break;
            }
        }
    };
    // Any throw inside the async handler (e.g. a field that can't be coerced
    // to a string) would otherwise be an unhandled rejection, which
    // terminates the whole process on Node 15+. Drop the message instead.
    ws.on('message', (raw) => {
        onMessage(raw).catch((err) => console.warn('[CM-Signaling] dropped bad message:', err?.message));
    });

    // Only remove the map entry if it still points at *this* socket — a user
    // reconnecting (e.g. a second tab) overwrites the entry with the new
    // socket, and the old socket's close/error must not evict it.
    const unregister = () => { clearTimeout(registerTimer); if (peerId && peers.get(peerId)?.ws === ws) peers.delete(peerId); };
    ws.on('close', unregister);
    ws.on('error', unregister);
});

// Detect and drop half-open connections (e.g. a laptop that went to sleep
// mid-call) that never sent a close frame — without this, a dead peer can
// sit in the map reporting as "available" until the OS-level TCP timeout,
// which can be minutes, so calls silently fail to connect.
const heartbeatInterval = setInterval(() => {
    for (const ws of wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
    }
}, 30_000);
wss.on('close', () => clearInterval(heartbeatInterval));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`[CM-Signaling] listening on :${PORT}`));

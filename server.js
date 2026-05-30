const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── CONFIGURATION ────────────────────────────────────────────────
// Change this password before deploying!
const ACCESS_PASSWORD = process.env.PASSWORD || 'mypassword123';
const PORT = process.env.PORT || 3000;

// Active sessions: sessionId -> { agentSocketId, controllerSocketId }
const sessions = new Map();
// Valid tokens after password auth
const validTokens = new Set();

// ─── ROUTES ───────────────────────────────────────────────────────

// Serve controller page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'controller.html'));
});

// Serve agent page
app.get('/agent', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'agent.html'));
});

// Password verification — returns a short-lived token
app.post('/auth', (req, res) => {
  const { password } = req.body;
  if (password === ACCESS_PASSWORD) {
    const token = uuidv4();
    validTokens.add(token);
    // Token expires after 5 minutes
    setTimeout(() => validTokens.delete(token), 5 * 60 * 1000);
    res.json({ ok: true, token });
  } else {
    res.status(401).json({ ok: false, message: 'Wrong password' });
  }
});

// ─── SOCKET.IO SIGNALING ──────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // Agent registers itself and gets a session ID to share
  socket.on('agent:register', ({ token }) => {
    if (!validTokens.has(token)) {
      socket.emit('error', 'Invalid or expired token');
      return;
    }
    const sessionId = uuidv4().slice(0, 8).toUpperCase();
    sessions.set(sessionId, { agentSocketId: socket.id, controllerSocketId: null });
    socket.sessionId = sessionId;
    socket.role = 'agent';
    socket.emit('agent:registered', { sessionId });
    console.log(`Agent registered with session: ${sessionId}`);
  });

  // Controller joins a session by ID
  socket.on('controller:join', ({ sessionId, token }) => {
    if (!validTokens.has(token)) {
      socket.emit('error', 'Invalid or expired token');
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      socket.emit('error', 'Session not found. Check the session ID.');
      return;
    }
    session.controllerSocketId = socket.id;
    socket.sessionId = sessionId;
    socket.role = 'controller';
    socket.emit('controller:joined', { sessionId });
    // Notify agent that controller joined
    io.to(session.agentSocketId).emit('controller:connected');
    console.log(`Controller joined session: ${sessionId}`);
  });

  // ── WebRTC signaling relay ──
  // Agent sends offer → forward to controller
  socket.on('webrtc:offer', (data) => {
    const session = sessions.get(socket.sessionId);
    if (session?.controllerSocketId) {
      io.to(session.controllerSocketId).emit('webrtc:offer', data);
    }
  });

  // Controller sends answer → forward to agent
  socket.on('webrtc:answer', (data) => {
    const session = sessions.get(socket.sessionId);
    if (session?.agentSocketId) {
      io.to(session.agentSocketId).emit('webrtc:answer', data);
    }
  });

  // ICE candidates relay (both directions)
  socket.on('webrtc:ice', (data) => {
    const session = sessions.get(socket.sessionId);
    if (!session) return;
    const targetId = socket.role === 'agent'
      ? session.controllerSocketId
      : session.agentSocketId;
    if (targetId) io.to(targetId).emit('webrtc:ice', data);
  });

  // ── Input relay: controller → agent ──
  socket.on('input:mouse', (data) => {
    const session = sessions.get(socket.sessionId);
    if (session?.agentSocketId) {
      io.to(session.agentSocketId).emit('input:mouse', data);
    }
  });

  socket.on('input:keyboard', (data) => {
    const session = sessions.get(socket.sessionId);
    if (session?.agentSocketId) {
      io.to(session.agentSocketId).emit('input:keyboard', data);
    }
  });

  // ── Clipboard relay ──
  socket.on('clipboard', (data) => {
    const session = sessions.get(socket.sessionId);
    if (!session) return;
    const targetId = socket.role === 'agent'
      ? session.controllerSocketId
      : session.agentSocketId;
    if (targetId) io.to(targetId).emit('clipboard', data);
  });

  // ── Disconnect cleanup ──
  socket.on('disconnect', () => {
    const sessionId = socket.sessionId;
    if (!sessionId) return;
    const session = sessions.get(sessionId);
    if (!session) return;

    if (socket.role === 'agent') {
      // Notify controller, delete session
      if (session.controllerSocketId) {
        io.to(session.controllerSocketId).emit('session:ended', 'Agent disconnected');
      }
      sessions.delete(sessionId);
      console.log(`Session ended: ${sessionId}`);
    } else if (socket.role === 'controller') {
      session.controllerSocketId = null;
      io.to(session.agentSocketId).emit('controller:disconnected');
      console.log(`Controller left session: ${sessionId}`);
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n✅ Remote Desktop server running`);
  console.log(`   Controller: http://localhost:${PORT}`);
  console.log(`   Agent:      http://localhost:${PORT}/agent`);
  console.log(`   Password:   ${ACCESS_PASSWORD}\n`);
  console.log(`   To change password: set PASSWORD env variable`);
  console.log(`   Example: PASSWORD=mySecret node server.js\n`);
});
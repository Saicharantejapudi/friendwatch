/**
 * FriendWatch - Real-Time Web-Based Watch Party Server
 * Built with Node.js, Express, Socket.io, PeerJS Server, and JWT Authentication.
 * 
 * Features:
 * - Hybrid Database Support: Cloud MongoDB Atlas with automatic Local JSON fallback
 * - User Registration & Login with bcrypt and JWT
 * - Room Management with strictly enforced 6-participant limit
 * - Role-Based Access Control: Room Host vs Audience permissions
 * - WebRTC & PeerJS integrated signaling mesh
 * - Screen Share state coordination (Host-exclusive)
 * - Real-time chat & system event announcements
 */

import express from 'express';
import http from 'http';
import { EventEmitter } from 'events';
import { Server as SocketIOServer } from 'socket.io';
import { ExpressPeerServer } from 'peer';
import cors from 'cors';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 5000;

// High-security fallback: generate cryptographically random 256-bit key if JWT_SECRET is not configured
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.warn('⚠️ WARNING: No JWT_SECRET found in environment. Generating a secure ephemeral 256-bit runtime key.');
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
}

const DEFAULT_MAX_PARTICIPANTS = 6;
const ABSOLUTE_MAX_PARTICIPANTS = 6;
const MIN_PARTICIPANTS = 2;
const MAX_PARTICIPANTS_PER_ROOM = 6;

// Clean 32-character unambiguous alphabet (no 0/O, no 1/I)
const CLEAN_ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateSecureRoomCode() {
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CLEAN_ROOM_CHARS[bytes[i] % CLEAN_ROOM_CHARS.length];
  }
  return `FW-${code}`;
}

const MONGO_URI = process.env.MONGO_URI || '';

// -------------------------------------------------------------
// 1. DATABASE LAYER (MONGODB ATLAS + LOCAL JSON FALLBACK)
// -------------------------------------------------------------
let isMongoConnected = false;

// Mongoose User Schema for Cloud MongoDB Atlas
const userSchema = new mongoose.Schema({
  customId: { type: String, unique: true, required: true },
  username: { type: String, unique: true, required: true, trim: true },
  email: { type: String, unique: true, required: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  createdAt: { type: Date, default: Date.now }
});

const UserModel = mongoose.models.User || mongoose.model('User', userSchema);

// Local JSON File Storage Fallback
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

if (!fs.existsSync(USERS_FILE)) {
  fs.writeFileSync(USERS_FILE, JSON.stringify([]), 'utf-8');
}

function readLocalUsers() {
  try {
    const content = fs.readFileSync(USERS_FILE, 'utf-8');
    return JSON.parse(content || '[]');
  } catch (err) {
    console.error('Error reading local users file:', err);
    return [];
  }
}

function writeLocalUsers(users) {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error writing local users file:', err);
  }
}

/**
 * Initialize Database Connection
 */
async function initializeDatabase() {
  if (MONGO_URI) {
    try {
      console.log('🍃 Connecting to Cloud MongoDB Atlas...');
      await mongoose.connect(MONGO_URI);
      isMongoConnected = true;
      console.log('✅ Connected to MongoDB Atlas Cloud Database successfully!');
    } catch (err) {
      console.warn('⚠️ Could not connect to MongoDB Atlas. Falling back to local storage (data/users.json). Error:', err.message);
      isMongoConnected = false;
    }
  } else {
    console.log('ℹ️ No MONGO_URI provided in .env. Using local persistent storage: data/users.json');
  }
}

initializeDatabase();

/**
 * Database Abstraction Methods
 */
async function dbFindUserByEmailOrUsername(emailOrUsername) {
  const target = emailOrUsername.toLowerCase().trim();

  if (isMongoConnected) {
    const user = await UserModel.findOne({
      $or: [
        { email: target },
        { username: { $regex: new RegExp(`^${target}$`, 'i') } }
      ]
    }).lean();

    if (user) {
      return {
        id: user.customId || user._id.toString(),
        username: user.username,
        email: user.email,
        passwordHash: user.passwordHash,
        createdAt: user.createdAt
      };
    }
    return null;
  }

  // Local JSON fallback
  const users = readLocalUsers();
  const user = users.find(
    u => u.email.toLowerCase() === target || u.username.toLowerCase() === target
  );
  return user || null;
}

async function dbFindUserById(userId) {
  if (isMongoConnected) {
    const user = await UserModel.findOne({
      $or: [{ customId: userId }, { _id: mongoose.isValidObjectId(userId) ? userId : null }]
    }).lean();

    if (user) {
      return {
        id: user.customId || user._id.toString(),
        username: user.username,
        email: user.email,
        createdAt: user.createdAt
      };
    }
    return null;
  }

  const users = readLocalUsers();
  const user = users.find(u => u.id === userId);
  return user || null;
}

async function dbCreateUser({ username, email, passwordHash }) {
  const customId = 'usr_' + Math.random().toString(36).substring(2, 9) + Date.now().toString(36);
  const normalizedEmail = email.toLowerCase().trim();
  const normalizedUsername = username.trim();

  if (isMongoConnected) {
    const newUser = await UserModel.create({
      customId,
      username: normalizedUsername,
      email: normalizedEmail,
      passwordHash,
      createdAt: new Date()
    });

    return {
      id: newUser.customId,
      username: newUser.username,
      email: newUser.email,
      createdAt: newUser.createdAt
    };
  }

  // Local JSON fallback
  const users = readLocalUsers();
  const newUser = {
    id: customId,
    username: normalizedUsername,
    email: normalizedEmail,
    passwordHash,
    createdAt: new Date().toISOString()
  };

  users.push(newUser);
  writeLocalUsers(users);

  return {
    id: newUser.id,
    username: newUser.username,
    email: newUser.email,
    createdAt: newUser.createdAt
  };
}

// -------------------------------------------------------------
// 2. EXPRESS & SOCKET.IO SETUP
// -------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  credentials: true
}));
app.use(express.json());

// Grace period before removing a temporarily disconnected user from a room (handles Wi-Fi/mobile lags)
const RECONNECT_GRACE_MS = 25000;

// Initialize Socket.io Server with multi-transport support.
// destroyUpgrade: false prevents Engine.IO from closing PeerJS WebSocket upgrades.
const io = new SocketIOServer(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
    credentials: true
  },
  transports: ['polling', 'websocket'],
  allowEIO3: true,
  destroyUpgrade: false,
  pingTimeout: 45000,
  pingInterval: 15000,
  connectTimeout: 30000
});

// Route WebSocket upgrade requests cleanly between Socket.IO (/socket.io) and PeerJS (/peerjs)
// so PeerJS's `ws` server never aborts Socket.IO WebSocket upgrades with HTTP 400.
const peerUpgradeProxy = new EventEmitter();
server.on('listening', () => peerUpgradeProxy.emit('listening'));
server.on('error', (err) => peerUpgradeProxy.emit('error', err));
server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0];
  if (pathname.startsWith('/peerjs')) {
    peerUpgradeProxy.emit('upgrade', req, socket, head);
  } else if (!pathname.startsWith('/socket.io')) {
    socket.destroy();
  }
});

// Mount integrated PeerJS Server
const peerServer = ExpressPeerServer(peerUpgradeProxy, {
  debug: process.env.NODE_ENV !== 'production',
  path: '/',
  proxied: true,
  alive_timeout: 90000
});
app.use('/peerjs', peerServer);

peerServer.on('connection', (client) => {
  console.log(`[PeerJS] Client connected with Peer ID: ${client.getId()}`);
});

peerServer.on('disconnect', (client) => {
  console.log(`[PeerJS] Client disconnected with Peer ID: ${client.getId()}`);
});

peerServer.on('error', (err) => {
  console.warn(`[PeerJS] Server notice:`, err?.message || err);
});

// In-Memory Room Map
const rooms = new Map();

// Build WebRTC ICE server list (supports optional TURN configuration via environment variables)
function getIceServers() {
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch (err) {
      console.warn('⚠️ Invalid ICE_SERVERS_JSON format, falling back to defaults:', err.message);
    }
  }

  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  if (process.env.TURN_URLS) {
    const urls = process.env.TURN_URLS.split(',').map(u => u.trim()).filter(Boolean);
    if (urls.length > 0) {
      const turnEntry = { urls };
      if (process.env.TURN_USERNAME) turnEntry.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turnEntry.credential = process.env.TURN_CREDENTIAL;
      servers.push(turnEntry);
    }
  }

  return servers;
}

/**
 * JWT Authentication Middleware
 */
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
}

// -------------------------------------------------------------
// 3. AUTHENTICATION REST API ROUTES
// -------------------------------------------------------------

/**
 * POST /api/auth/guest
 * Instant access without password or account creation
 */
app.post('/api/auth/guest', async (req, res) => {
  try {
    const { username } = req.body;
    if (!username || !username.trim()) {
      return res.status(400).json({ error: 'Display name is required' });
    }

    const guestId = 'guest_' + Math.random().toString(36).substring(2, 9) + Date.now().toString(36);
    const cleanUsername = username.trim();
    const guestUser = {
      id: guestId,
      username: cleanUsername,
      email: `${cleanUsername.toLowerCase().replace(/\s+/g, '_')}@guest.party`,
      isGuest: true,
      createdAt: new Date().toISOString()
    };

    const token = jwt.sign(
      { id: guestUser.id, username: guestUser.username, email: guestUser.email, isGuest: true },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    return res.status(200).json({
      message: 'Guest session created',
      user: guestUser,
      token
    });
  } catch (err) {
    console.error('Guest login error:', err);
    return res.status(500).json({ error: 'Failed to create guest session' });
  }
});

/**
 * POST /api/auth/register
 */
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Username, email, and password are required' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const existingUser = await dbFindUserByEmailOrUsername(email);
    if (existingUser) {
      return res.status(409).json({ error: 'User with that email or username already exists' });
    }

    const existingUsername = await dbFindUserByEmailOrUsername(username);
    if (existingUsername) {
      return res.status(409).json({ error: 'User with that username already exists' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const newUser = await dbCreateUser({ username, email, passwordHash });

    const token = jwt.sign(
      { id: newUser.id, username: newUser.username, email: newUser.email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(201).json({
      message: 'Registration successful',
      user: newUser,
      token
    });
  } catch (err) {
    console.error('Registration error:', err);
    return res.status(500).json({ error: 'Internal server error during registration' });
  }
});

/**
 * POST /api/auth/login
 */
app.post('/api/auth/login', async (req, res) => {
  try {
    const { emailOrUsername, password } = req.body;

    if (!emailOrUsername || !password) {
      return res.status(400).json({ error: 'Email/Username and password are required' });
    }

    const user = await dbFindUserByEmailOrUsername(emailOrUsername);
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, email: user.email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.json({
      message: 'Login successful',
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        createdAt: user.createdAt
      },
      token
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Internal server error during login' });
  }
});

/**
 * GET /api/auth/me
 */
app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    if (req.user.isGuest) {
      return res.json({
        user: {
          id: req.user.id,
          username: req.user.username,
          email: req.user.email,
          isGuest: true,
          createdAt: new Date().toISOString()
        }
      });
    }

    const user = await dbFindUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        createdAt: user.createdAt
      }
    });
  } catch (err) {
    console.error('Session validation error:', err);
    return res.status(500).json({ error: 'Failed to validate session' });
  }
});

/**
 * GET /api/ice-servers
 * Returns STUN/TURN ICE server configuration for WebRTC PeerJS connections
 */
app.get('/api/ice-servers', authenticateToken, (req, res) => {
  res.json({ iceServers: getIceServers() });
});

/**
 * GET /api/rooms/:roomId
 */
app.get('/api/rooms/:roomId', authenticateToken, (req, res) => {
  const { roomId } = req.params;
  const room = rooms.get(roomId);

  if (!room) {
    return res.status(404).json({ error: 'Room does not exist' });
  }

  const participantCount = room.participants.size;
  const max = room.maxParticipants || DEFAULT_MAX_PARTICIPANTS;
  return res.json({
    roomId: room.roomId,
    roomName: room.roomName,
    participantCount,
    maxParticipants: max,
    isFull: participantCount >= max,
    isLocked: !!room.isLocked,
    hostUsername: room.hostUsername,
    isScreenSharing: room.isScreenSharing
  });
});

// -------------------------------------------------------------
// 4. SOCKET.IO REAL-TIME SIGNALING & ROOM MANAGEMENT
// -------------------------------------------------------------

function findParticipantByUserId(room, userId) {
  for (const [sockId, participant] of room.participants.entries()) {
    if (participant.userId === userId) {
      return [sockId, participant];
    }
  }
  return null;
}

function clearDisconnectGrace(room, userId) {
  if (!room.disconnectTimers) return;
  const timer = room.disconnectTimers.get(userId);
  if (timer) {
    clearTimeout(timer);
    room.disconnectTimers.delete(userId);
  }
}

function destroyRoomIfEmpty(room) {
  if (room.participants.size === 0) {
    if (room.disconnectTimers) {
      for (const timer of room.disconnectTimers.values()) {
        clearTimeout(timer);
      }
      room.disconnectTimers.clear();
    }
    rooms.delete(room.roomId);
    console.log(`[Room Destroyed] Room ${room.roomId} is now empty and cleaned up.`);
    return true;
  }
  return false;
}

function createDefaultSyncedMedia() {
  return {
    active: false,
    type: null,
    url: null,
    videoId: null,
    isPlaying: false,
    currentTime: 0,
    playbackRate: 1,
    updatedAt: 0
  };
}

function getSyncedMediaSnapshot(room) {
  if (!room?.syncedMedia?.active) {
    return createDefaultSyncedMedia();
  }
  const m = room.syncedMedia;
  const elapsedSec = m.isPlaying && m.updatedAt
    ? Math.max(0, (Date.now() - m.updatedAt) / 1000) * (m.playbackRate || 1)
    : 0;
  return {
    ...m,
    currentTime: (m.currentTime || 0) + elapsedSec,
    updatedAt: Date.now()
  };
}

function clearSyncedMediaForRoom(room, { announce = false } = {}) {
  if (!room?.syncedMedia?.active) return;
  room.syncedMedia = createDefaultSyncedMedia();
  io.to(room.roomId).emit('synced-media-stopped');
  if (announce) {
    io.to(room.roomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: 'Synced video playback has ended.',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
  }
}

// Validates and classifies a host-provided watch-together URL into YouTube or direct HTML5 video
function parseSyncedMediaUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { error: 'Please enter a valid video URL.' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { error: 'Video URL is empty or too long.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'Please enter a valid http:// or https:// URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'Only http:// and https:// URLs are supported.' };
  }

  const host = parsed.hostname.toLowerCase();
  const isYoutubeHost =
    host === 'youtu.be' ||
    host === 'www.youtu.be' ||
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com' ||
    host === 'www.youtube-nocookie.com';

  if (isYoutubeHost) {
    let videoId = null;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (host.includes('youtu.be')) {
      videoId = segments[0] || null;
    } else if (parsed.searchParams.get('v')) {
      videoId = parsed.searchParams.get('v');
    } else if (['shorts', 'live', 'embed', 'v'].includes(segments[0])) {
      videoId = segments[1] || null;
    }

    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return { error: 'Could not extract a valid 11-character YouTube video ID from that link.' };
    }

    return {
      type: 'youtube',
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`
    };
  }

  return {
    type: 'video',
    videoId: null,
    url: parsed.toString()
  };
}

function finalizeParticipantDeparture(room, socketId, { announce = true } = {}) {
  if (!room) return;
  const leavingParticipant = room.participants.get(socketId);
  if (!leavingParticipant) {
    destroyRoomIfEmpty(room);
    return;
  }

  clearDisconnectGrace(room, leavingParticipant.userId);
  room.participants.delete(socketId);

  io.to(room.roomId).emit('user-left', {
    socketId,
    peerId: leavingParticipant.peerId,
    userId: leavingParticipant.userId,
    username: leavingParticipant.username,
    remainingCount: room.participants.size
  });

  if (announce) {
    io.to(room.roomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `${leavingParticipant.username} left the party.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
  }

  if (room.hostSocketId === socketId) {
    if (room.isScreenSharing) {
      room.isScreenSharing = false;
      room.screenSharingPeerId = null;
      io.to(room.roomId).emit('screen-share-stopped');
    }
    clearSyncedMediaForRoom(room, { announce: false });

    if (room.participants.size > 0) {
      const entries = Array.from(room.participants.entries());
      const preferred = entries.find(([, p]) => !p.isReconnecting) || entries[0];
      const [newHostSocketId, newHostInfo] = preferred;
      room.hostId = newHostInfo.userId;
      room.hostUsername = newHostInfo.username;
      room.hostSocketId = newHostSocketId;
      newHostInfo.isHost = true;

      io.to(room.roomId).emit('host-changed', {
        newHostSocketId,
        newHostUserId: newHostInfo.userId,
        newHostUsername: newHostInfo.username
      });

      io.to(room.roomId).emit('chat-message', {
        id: 'sys_' + Date.now(),
        isSystem: true,
        text: `${newHostInfo.username} is now the Host of the room.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      });
    } else {
      destroyRoomIfEmpty(room);
    }
  } else {
    destroyRoomIfEmpty(room);
  }
}

io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.headers?.token;
  if (!token) {
    return next(new Error('Authentication error: Missing token'));
  }

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      return next(new Error('Authentication error: Invalid token'));
    }
    socket.user = decoded;
    next();
  });
});

io.on('connection', (socket) => {
  console.log(`[Socket] User connected: ${socket.user.username} (${socket.id})`);
  socket.data.currentRoomId = null;

  socket.on('create-room', ({ roomName, maxParticipants }, callback) => {
    try {
      const roomId = generateSecureRoomCode();
      const parsedMax = parseInt(maxParticipants, 10);
      const capacity = (!isNaN(parsedMax) && parsedMax >= MIN_PARTICIPANTS && parsedMax <= ABSOLUTE_MAX_PARTICIPANTS)
        ? parsedMax
        : DEFAULT_MAX_PARTICIPANTS;

      const newRoom = {
        roomId,
        roomName: roomName || `${socket.user.username}'s Watch Party`,
        hostId: socket.user.id,
        hostUsername: socket.user.username,
        hostSocketId: socket.id,
        isScreenSharing: false,
        screenSharingPeerId: null,
        syncedMedia: createDefaultSyncedMedia(),
        participants: new Map(),
        pendingRequests: new Map(),
        disconnectTimers: new Map(),
        maxParticipants: capacity,
        isLocked: false,
        createdAt: new Date().toISOString()
      };

      rooms.set(roomId, newRoom);
      console.log(`[Room Created] Room ID: ${roomId} (Capacity: ${capacity}) by Host: ${socket.user.username}`);

      if (typeof callback === 'function') {
        callback({ success: true, roomId, roomName: newRoom.roomName, maxParticipants: capacity });
      }
    } catch (err) {
      console.error('Error creating room:', err);
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Failed to create room' });
      }
    }
  });

  socket.on('join-room', ({ roomId, peerId }, callback) => {
    try {
      const room = rooms.get(roomId);

      if (!room) {
        if (typeof callback === 'function') {
          return callback({ success: false, error: 'Room does not exist' });
        }
        return socket.emit('error', { message: 'Room does not exist' });
      }

      const existingEntry = findParticipantByUserId(room, socket.user.id);
      const isHost = (room.hostId === socket.user.id);
      const max = room.maxParticipants || DEFAULT_MAX_PARTICIPANTS;

      // Handle rapid rejoin / browser refresh by an existing participant without double-counting
      if (existingEntry) {
        const [oldSocketId, existingInfo] = existingEntry;
        const oldPeerId = existingInfo.peerId;
        clearDisconnectGrace(room, socket.user.id);

        if (oldSocketId !== socket.id) {
          room.participants.delete(oldSocketId);
          const oldSock = io.sockets.sockets.get(oldSocketId);
          if (oldSock) {
            oldSock.leave(roomId);
            oldSock.data.currentRoomId = null;
          }
        }

        const updatedInfo = {
          ...existingInfo,
          socketId: socket.id,
          peerId: peerId || existingInfo.peerId || null,
          isHost,
          isReconnecting: false
        };
        room.participants.set(socket.id, updatedInfo);
        socket.data.currentRoomId = roomId;
        socket.join(roomId);

        if (isHost) {
          room.hostSocketId = socket.id;
          // Fresh page join by host invalidates previous screen share stream
          if (room.isScreenSharing) {
            room.isScreenSharing = false;
            room.screenSharingPeerId = null;
            socket.to(roomId).emit('screen-share-stopped');
          }
        }

        console.log(`[User Re-joined] ${socket.user.username} replaced socket ${oldSocketId} -> ${socket.id} in ${roomId}`);

        if (typeof callback === 'function') {
          callback({
            success: true,
            status: 'admitted',
            roomId,
            roomName: room.roomName,
            isHost,
            maxParticipants: max,
            isLocked: !!room.isLocked,
            isScreenSharing: room.isScreenSharing,
            screenSharingPeerId: room.screenSharingPeerId,
            syncedMedia: getSyncedMediaSnapshot(room),
            participants: Array.from(room.participants.values())
          });
        }

        socket.to(roomId).emit('participant-reconnected', {
          oldSocketId,
          oldPeerId,
          participant: updatedInfo
        });
        return;
      }

      // 1. Security Check: Locked room
      if (room.isLocked && !isHost) {
        if (typeof callback === 'function') {
          return callback({
            success: false,
            error: 'This party has been locked by the host.'
          });
        }
        return socket.emit('error', { message: 'This party has been locked by the host.' });
      }

      // 2. Capacity Check: Maximum participants
      if (room.participants.size >= max) {
        console.warn(`[Room Full] User ${socket.user.username} rejected from room ${roomId} (Max ${max})`);
        if (typeof callback === 'function') {
          return callback({
            success: false,
            error: `Room is at maximum capacity (${max} participants allowed)`
          });
        }
        return socket.emit('error', { message: `Room is at maximum capacity (${max} participants allowed)` });
      }

      // 3. WAITING ROOM / HOST KNOCKING APPROVAL:
      // First 2 members (Host + 1st Friend, i.e. participants.size < 2 or isHost) enter directly without objection!
      // From 3rd member onwards (participants.size >= 2 and not host), host acceptance is strictly required.
      if (!isHost && room.participants.size >= 2) {
        console.log(`[Knock / Waiting Room] User ${socket.user.username} is knocking on room ${roomId} (Current count: ${room.participants.size})`);

        // Clean any stale pending request from same userId
        for (const [reqId, reqObj] of room.pendingRequests.entries()) {
          if (reqObj.userId === socket.user.id) {
            room.pendingRequests.delete(reqId);
          }
        }

        socket.data.currentRoomId = roomId;
        room.pendingRequests.set(socket.id, {
          socketId: socket.id,
          userId: socket.user.id,
          username: socket.user.username,
          peerId: peerId || null,
          socket,
          requestedAt: new Date().toISOString()
        });

        // Prompt the host in real-time
        if (room.hostSocketId) {
          io.to(room.hostSocketId).emit('join-request-received', {
            requestId: socket.id,
            userId: socket.user.id,
            username: socket.user.username,
            roomId: room.roomId
          });
        }

        if (typeof callback === 'function') {
          return callback({
            success: true,
            status: 'waiting_approval',
            roomId,
            roomName: room.roomName,
            hostUsername: room.hostUsername,
            maxParticipants: max
          });
        }
        return;
      }

      // 4. Direct Entry (Host or 2nd member)
      socket.data.currentRoomId = roomId;
      socket.join(roomId);

      if (isHost) {
        room.hostSocketId = socket.id;
      }

      const participantInfo = {
        socketId: socket.id,
        userId: socket.user.id,
        username: socket.user.username,
        peerId: peerId || null,
        isHost,
        isMuted: false,
        isCameraOff: false,
        isReconnecting: false,
        joinedAt: new Date().toISOString()
      };

      room.participants.set(socket.id, participantInfo);

      console.log(`[User Joined] ${socket.user.username} (${isHost ? 'HOST' : 'AUDIENCE'}) joined ${roomId} with PeerID: ${peerId}`);

      const existingParticipants = Array.from(room.participants.values());

      if (typeof callback === 'function') {
        callback({
          success: true,
          status: 'admitted',
          roomId,
          roomName: room.roomName,
          isHost,
          maxParticipants: max,
          isLocked: !!room.isLocked,
          isScreenSharing: room.isScreenSharing,
          screenSharingPeerId: room.screenSharingPeerId,
          participants: existingParticipants
        });
      }

      socket.to(roomId).emit('user-joined', {
        participant: participantInfo,
        participantsCount: room.participants.size
      });

      io.to(roomId).emit('chat-message', {
        id: 'sys_' + Date.now(),
        isSystem: true,
        text: `${socket.user.username} joined the party.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      });

      if (room.isScreenSharing && room.screenSharingPeerId) {
        socket.emit('screen-share-active', {
          hostUsername: room.hostUsername,
          peerId: room.screenSharingPeerId
        });
      }

    } catch (err) {
      console.error('Error joining room:', err);
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Could not join room' });
      }
    }
  });

  // Seamless silent room recovery after transient Socket.IO disconnect/reconnect
  socket.on('rejoin-room', ({ roomId, peerId }, callback) => {
    try {
      const room = rooms.get(roomId);
      if (!room) {
        if (typeof callback === 'function') callback({ success: false, error: 'Room has ended.' });
        return;
      }

      clearDisconnectGrace(room, socket.user.id);

      const existingEntry = findParticipantByUserId(room, socket.user.id);
      const max = room.maxParticipants || DEFAULT_MAX_PARTICIPANTS;

      if (existingEntry) {
        const [oldSocketId, existingInfo] = existingEntry;
        const oldPeerId = existingInfo.peerId;

        if (oldSocketId !== socket.id) {
          room.participants.delete(oldSocketId);
          const oldSock = io.sockets.sockets.get(oldSocketId);
          if (oldSock) {
            oldSock.leave(roomId);
            oldSock.data.currentRoomId = null;
          }
        }

        const isHost = room.hostId === socket.user.id;
        const updatedInfo = {
          ...existingInfo,
          socketId: socket.id,
          peerId: peerId || existingInfo.peerId || null,
          isHost,
          isReconnecting: false
        };
        room.participants.set(socket.id, updatedInfo);
        socket.data.currentRoomId = roomId;
        socket.join(roomId);

        if (isHost) {
          room.hostSocketId = socket.id;
          if (room.isScreenSharing && peerId) {
            room.screenSharingPeerId = peerId;
          }
        }

        console.log(`[Socket Rejoined] ${socket.user.username} restored in ${roomId} (${oldSocketId} -> ${socket.id})`);

        if (oldSocketId !== socket.id || (peerId && oldPeerId !== peerId)) {
          socket.to(roomId).emit('participant-reconnected', {
            oldSocketId,
            oldPeerId,
            participant: updatedInfo
          });
        }

        if (typeof callback === 'function') {
          callback({
            success: true,
            status: 'admitted',
            roomId: room.roomId,
            roomName: room.roomName,
            isHost,
            maxParticipants: max,
            isLocked: !!room.isLocked,
            isScreenSharing: room.isScreenSharing,
            screenSharingPeerId: room.screenSharingPeerId,
            syncedMedia: getSyncedMediaSnapshot(room),
            participants: Array.from(room.participants.values())
          });
        }
        return;
      }

      // Check if user was waiting in the lobby/knock queue
      for (const [reqId, reqObj] of room.pendingRequests.entries()) {
        if (reqObj.userId === socket.user.id) {
          room.pendingRequests.delete(reqId);
          socket.data.currentRoomId = roomId;
          room.pendingRequests.set(socket.id, {
            ...reqObj,
            socketId: socket.id,
            peerId: peerId || reqObj.peerId,
            socket
          });
          if (typeof callback === 'function') {
            callback({
              success: true,
              status: 'waiting_approval',
              roomId: room.roomId,
              roomName: room.roomName,
              hostUsername: room.hostUsername,
              maxParticipants: max
            });
          }
          return;
        }
      }

      // Grace period expired while offline: allow re-entry if room isn't full or locked
      if (!room.isLocked && room.participants.size < max) {
        const isHost = room.hostId === socket.user.id;
        socket.data.currentRoomId = roomId;
        socket.join(roomId);
        if (isHost) room.hostSocketId = socket.id;

        const participantInfo = {
          socketId: socket.id,
          userId: socket.user.id,
          username: socket.user.username,
          peerId: peerId || null,
          isHost,
          isMuted: false,
          isCameraOff: false,
          isReconnecting: false,
          joinedAt: new Date().toISOString()
        };
        room.participants.set(socket.id, participantInfo);

        socket.to(roomId).emit('user-joined', {
          participant: participantInfo,
          participantsCount: room.participants.size
        });

        if (typeof callback === 'function') {
          callback({
            success: true,
            status: 'admitted',
            roomId: room.roomId,
            roomName: room.roomName,
            isHost,
            maxParticipants: max,
            isLocked: !!room.isLocked,
            isScreenSharing: room.isScreenSharing,
            screenSharingPeerId: room.screenSharingPeerId,
            syncedMedia: getSyncedMediaSnapshot(room),
            participants: Array.from(room.participants.values())
          });
        }
        return;
      }

      if (typeof callback === 'function') {
        callback({ success: false, error: 'Unable to rejoin room (locked or full).' });
      }
    } catch (err) {
      console.error('Error rejoining room:', err);
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Failed to rejoin room.' });
      }
    }
  });

  // Explicit leave action from user clicking "Leave Party"
  socket.on('leave-room', () => {
    const roomId = socket.data.currentRoomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    socket.data.currentRoomId = null;
    socket.leave(roomId);

    if (!room) return;
    if (room.pendingRequests && room.pendingRequests.has(socket.id)) {
      room.pendingRequests.delete(socket.id);
      if (room.hostSocketId) {
        io.to(room.hostSocketId).emit('join-request-cancelled', { requestId: socket.id });
      }
    }
    finalizeParticipantDeparture(room, socket.id, { announce: true });
  });

  // Host accepts or rejects pending applicant from waiting room
  socket.on('respond-join-request', ({ requestId, approved }, callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Only the host can accept join requests.' });
      return;
    }

    const pending = room.pendingRequests.get(requestId);
    if (!pending) {
      if (typeof callback === 'function') callback({ success: false, error: 'Request no longer pending or applicant cancelled.' });
      return;
    }

    room.pendingRequests.delete(requestId);
    const targetSocket = pending.socket;
    const max = room.maxParticipants || DEFAULT_MAX_PARTICIPANTS;

    if (approved) {
      if (room.participants.size >= max) {
        targetSocket.emit('join-request-rejected', {
          reason: `Party reached its maximum capacity of ${max} people.`
        });
        if (typeof callback === 'function') callback({ success: false, error: 'Party is already at capacity.' });
        return;
      }

      targetSocket.data.currentRoomId = room.roomId;
      targetSocket.join(room.roomId);

      const participantInfo = {
        socketId: targetSocket.id,
        userId: pending.userId,
        username: pending.username,
        peerId: pending.peerId || null,
        isHost: false,
        isMuted: false,
        isCameraOff: false,
        isReconnecting: false,
        joinedAt: new Date().toISOString()
      };

      room.participants.set(targetSocket.id, participantInfo);
      console.log(`[Host Accepted] Host admitted ${pending.username} to ${room.roomId}`);

      targetSocket.emit('join-request-accepted', {
        success: true,
        status: 'admitted',
        roomId: room.roomId,
        roomName: room.roomName,
        isHost: false,
        maxParticipants: max,
        isLocked: !!room.isLocked,
        isScreenSharing: room.isScreenSharing,
        screenSharingPeerId: room.screenSharingPeerId,
        syncedMedia: getSyncedMediaSnapshot(room),
        participants: Array.from(room.participants.values())
      });

      targetSocket.to(room.roomId).emit('user-joined', {
        participant: participantInfo,
        participantsCount: room.participants.size
      });

      io.to(room.roomId).emit('chat-message', {
        id: 'sys_' + Date.now(),
        isSystem: true,
        text: `${pending.username} was admitted to the party by the host.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      });

      if (room.isScreenSharing && room.screenSharingPeerId) {
        targetSocket.emit('screen-share-active', {
          hostUsername: room.hostUsername,
          peerId: room.screenSharingPeerId
        });
      }

      if (typeof callback === 'function') callback({ success: true, approved: true });
    } else {
      console.log(`[Host Declined] Host rejected ${pending.username} from joining ${room.roomId}`);
      targetSocket.emit('join-request-rejected', {
        reason: 'The host declined your request to join this party.'
      });
      if (typeof callback === 'function') callback({ success: true, approved: false });
    }
  });

  // Applicant cancels their pending knock
  socket.on('cancel-join-request', () => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.pendingRequests.has(socket.id)) {
      room.pendingRequests.delete(socket.id);
      if (room.hostSocketId) {
        io.to(room.hostSocketId).emit('join-request-cancelled', { requestId: socket.id });
      }
    }
  });

  // Host security control: Kick participant
  socket.on('kick-participant', ({ targetSocketId }, callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Only the host can kick participants.' });
      return;
    }

    if (targetSocketId === socket.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Cannot kick yourself.' });
      return;
    }

    const targetParticipant = room.participants.get(targetSocketId);
    if (!targetParticipant) {
      if (typeof callback === 'function') callback({ success: false, error: 'Participant not found.' });
      return;
    }

    clearDisconnectGrace(room, targetParticipant.userId);
    room.participants.delete(targetSocketId);

    // Notify the kicked participant
    io.to(targetSocketId).emit('kicked-from-room', {
      message: 'You have been removed from the party by the host.'
    });

    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket) {
      targetSocket.leave(currentRoomId);
      targetSocket.data.currentRoomId = null;
    }

    // Broadcast left event
    socket.to(currentRoomId).emit('user-left', {
      socketId: targetSocketId,
      peerId: targetParticipant.peerId,
      userId: targetParticipant.userId,
      username: targetParticipant.username,
      remainingCount: room.participants.size
    });

    io.to(currentRoomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `${targetParticipant.username} was removed from the party by the host.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });

    if (typeof callback === 'function') callback({ success: true });
  });

  // Host control: Hand off host role to another participant without leaving
  socket.on('transfer-host', ({ targetSocketId }, callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Only the current host can transfer host role.' });
      return;
    }

    if (targetSocketId === socket.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'You are already the host.' });
      return;
    }

    const targetParticipant = room.participants.get(targetSocketId);
    if (!targetParticipant) {
      if (typeof callback === 'function') callback({ success: false, error: 'Participant not found.' });
      return;
    }

    const currentHostParticipant = room.participants.get(socket.id);
    if (currentHostParticipant) currentHostParticipant.isHost = false;
    targetParticipant.isHost = true;

    room.hostId = targetParticipant.userId;
    room.hostUsername = targetParticipant.username;
    room.hostSocketId = targetSocketId;

    if (room.isScreenSharing) {
      room.isScreenSharing = false;
      room.screenSharingPeerId = null;
      io.to(currentRoomId).emit('screen-share-stopped');
    }
    clearSyncedMediaForRoom(room, { announce: false });

    console.log(`[Host Transfer] ${socket.user.username} transferred host to ${targetParticipant.username} in ${currentRoomId}`);

    io.to(currentRoomId).emit('host-changed', {
      newHostSocketId: targetSocketId,
      newHostUserId: targetParticipant.userId,
      newHostUsername: targetParticipant.username
    });

    io.to(currentRoomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `${socket.user.username} made ${targetParticipant.username} the Host of the party.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });

    if (typeof callback === 'function') callback({ success: true });
  });

  // Host control: Force-mute a participant's microphone
  socket.on('host-mute-participant', ({ targetSocketId }, callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Only the host can mute participants.' });
      return;
    }

    if (targetSocketId === socket.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Cannot remote-mute yourself.' });
      return;
    }

    const targetParticipant = room.participants.get(targetSocketId);
    if (!targetParticipant) {
      if (typeof callback === 'function') callback({ success: false, error: 'Participant not found.' });
      return;
    }

    targetParticipant.isMuted = true;

    io.to(targetSocketId).emit('force-mute', {
      byHost: socket.user.username
    });

    io.to(currentRoomId).emit('participant-media-status', {
      socketId: targetSocketId,
      isMuted: true,
      isCameraOff: targetParticipant.isCameraOff
    });

    io.to(currentRoomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `Host ${socket.user.username} muted ${targetParticipant.username}.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });

    if (typeof callback === 'function') callback({ success: true });
  });

  // Host security control: Toggle lock room
  socket.on('toggle-lock-room', (callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) {
      if (typeof callback === 'function') callback({ success: false, error: 'Only the host can lock the room.' });
      return;
    }

    room.isLocked = !room.isLocked;
    console.log(`[Room Lock] Host ${socket.user.username} ${room.isLocked ? 'locked' : 'unlocked'} room ${currentRoomId}`);

    io.to(currentRoomId).emit('room-lock-changed', { isLocked: room.isLocked });

    io.to(currentRoomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `Host ${room.isLocked ? 'locked 🔒' : 'unlocked 🔓'} the party.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });

    if (typeof callback === 'function') callback({ success: true, isLocked: room.isLocked });
  });

  socket.on('update-peer-id', ({ peerId, roomId }) => {
    const targetRoomId = roomId || socket.data.currentRoomId;
    if (!targetRoomId) return;
    const room = rooms.get(targetRoomId);
    if (!room) return;

    const participant = room.participants.get(socket.id);
    if (participant) {
      const oldPeerId = participant.peerId;
      participant.peerId = peerId;
      if (room.hostId === socket.user.id && room.isScreenSharing) {
        room.screenSharingPeerId = peerId;
      }
      socket.to(targetRoomId).emit('peer-id-updated', {
        socketId: socket.id,
        oldPeerId,
        peerId
      });
    }
  });

  socket.on('start-screen-share', ({ screenPeerId }, callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) {
      console.warn(`[Permission Denied] Non-host ${socket.user.username} attempted to start screen share`);
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Permission Denied: Only Room Host can share screen.' });
      }
      return;
    }

    const wasAlreadySharing = room.isScreenSharing;
    if (room.syncedMedia?.active) {
      clearSyncedMediaForRoom(room, { announce: false });
    }
    room.isScreenSharing = true;
    room.screenSharingPeerId = screenPeerId;

    console.log(`[Screen Share Started] Host ${socket.user.username} in room ${currentRoomId} (Peer: ${screenPeerId})`);

    socket.to(currentRoomId).emit('screen-share-active', {
      hostUsername: socket.user.username,
      peerId: screenPeerId
    });

    if (!wasAlreadySharing) {
      io.to(currentRoomId).emit('chat-message', {
        id: 'sys_' + Date.now(),
        isSystem: true,
        text: `Host ${socket.user.username} started sharing their screen. Grab your popcorn!`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      });
    }

    if (typeof callback === 'function') {
      callback({ success: true });
    }
  });

  socket.on('stop-screen-share', () => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    if (room.hostId !== socket.user.id) return;

    room.isScreenSharing = false;
    room.screenSharingPeerId = null;

    console.log(`[Screen Share Stopped] Host ${socket.user.username} stopped sharing in ${currentRoomId}`);

    io.to(currentRoomId).emit('screen-share-stopped');

    io.to(currentRoomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `Screen sharing has ended.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
  });

  // Feature 7: Host-synced YouTube / direct video playback (zero-upload watch together)
  socket.on('set-synced-media', ({ url }, callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) {
      return callback?.({ success: false, error: 'You are not in an active room.' });
    }
    const room = rooms.get(currentRoomId);
    if (!room) {
      return callback?.({ success: false, error: 'Room not found.' });
    }
    if (room.hostId !== socket.user.id) {
      return callback?.({ success: false, error: 'Only the host can start synced video playback.' });
    }

    const parsed = parseSyncedMediaUrl(url);
    if (parsed.error) {
      return callback?.({ success: false, error: parsed.error });
    }

    // Stop active screen share first so the main stage cleanly switches to synced media
    if (room.isScreenSharing) {
      room.isScreenSharing = false;
      room.screenSharingPeerId = null;
      io.to(currentRoomId).emit('screen-share-stopped');
    }

    room.syncedMedia = {
      active: true,
      type: parsed.type,
      url: parsed.url,
      videoId: parsed.videoId,
      isPlaying: false,
      currentTime: 0,
      playbackRate: 1,
      updatedAt: Date.now()
    };

    const snapshot = getSyncedMediaSnapshot(room);
    console.log(`[Synced Media] Host ${socket.user.username} loaded ${parsed.type} in ${currentRoomId}`);

    io.to(currentRoomId).emit('synced-media-state', snapshot);
    io.to(currentRoomId).emit('chat-message', {
      id: 'sys_' + Date.now(),
      isSystem: true,
      text: `Host ${socket.user.username} loaded a synced ${parsed.type === 'youtube' ? 'YouTube video' : 'video stream'}.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });

    callback?.({ success: true, syncedMedia: snapshot });
  });

  socket.on('stop-synced-media', () => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room || room.hostId !== socket.user.id) return;

    clearSyncedMediaForRoom(room, { announce: true });
    console.log(`[Synced Media] Host ${socket.user.username} stopped synced video in ${currentRoomId}`);
  });

  socket.on('sync-media-action', ({ action, currentTime, isPlaying, playbackRate } = {}) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room || room.hostId !== socket.user.id || !room.syncedMedia?.active) return;

    if (typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime >= 0) {
      room.syncedMedia.currentTime = currentTime;
    }
    if (typeof isPlaying === 'boolean') {
      room.syncedMedia.isPlaying = isPlaying;
    } else if (action === 'play') {
      room.syncedMedia.isPlaying = true;
    } else if (action === 'pause') {
      room.syncedMedia.isPlaying = false;
    }
    if (typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate >= 0.25 && playbackRate <= 2) {
      room.syncedMedia.playbackRate = playbackRate;
    }
    room.syncedMedia.updatedAt = Date.now();

    socket.to(currentRoomId).emit('synced-media-update', {
      action: action || 'sync',
      currentTime: room.syncedMedia.currentTime,
      isPlaying: room.syncedMedia.isPlaying,
      playbackRate: room.syncedMedia.playbackRate,
      updatedAt: room.syncedMedia.updatedAt
    });
  });

  socket.on('request-synced-media-state', (callback) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return callback?.({ success: false });
    const room = rooms.get(currentRoomId);
    if (!room) return callback?.({ success: false });
    callback?.({ success: true, syncedMedia: getSyncedMediaSnapshot(room) });
  });

  socket.on('media-status-change', ({ isMuted, isCameraOff }) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const participant = room.participants.get(socket.id);
    if (participant) {
      if (typeof isMuted === 'boolean') participant.isMuted = isMuted;
      if (typeof isCameraOff === 'boolean') participant.isCameraOff = isCameraOff;

      socket.to(currentRoomId).emit('participant-media-status', {
        socketId: socket.id,
        isMuted: participant.isMuted,
        isCameraOff: participant.isCameraOff
      });
    }
  });

  socket.on('send-chat-message', ({ text }) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId || !text) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    // Rate limiting / chat flood prevention: 350ms cooldown
    const now = Date.now();
    if (socket._lastChatTime && now - socket._lastChatTime < 350) {
      return;
    }
    socket._lastChatTime = now;

    const trimmed = text.trim();
    if (!trimmed) return;
    // Length restriction (500 chars max)
    const sanitizedText = trimmed.slice(0, 500);

    const message = {
      id: 'msg_' + Date.now() + Math.random().toString(36).substring(2, 6),
      userId: socket.user.id,
      username: socket.user.username,
      isHost: room.hostId === socket.user.id,
      text: sanitizedText,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    io.to(currentRoomId).emit('chat-message', message);
  });

  // Live floating emoji reactions over the watch party player
  socket.on('send-reaction', ({ emoji }) => {
    const currentRoomId = socket.data.currentRoomId;
    if (!currentRoomId || !emoji || typeof emoji !== 'string') return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const now = Date.now();
    if (socket._lastReactionTime && now - socket._lastReactionTime < 150) {
      return;
    }
    socket._lastReactionTime = now;

    const sanitizedEmoji = emoji.trim().slice(0, 8);
    if (!sanitizedEmoji) return;

    io.to(currentRoomId).emit('reaction-received', {
      id: 'rxn_' + now + '_' + Math.random().toString(36).substring(2, 6),
      emoji: sanitizedEmoji,
      userId: socket.user.id,
      username: socket.user.username
    });
  });

  socket.on('disconnect', (reason) => {
    const currentRoomId = socket.data.currentRoomId;
    console.log(`[Socket] User disconnected: ${socket.user?.username} (${socket.id}), reason: ${reason}`);

    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    // Clean up from pending requests if user was in waiting room
    if (room.pendingRequests && room.pendingRequests.has(socket.id)) {
      room.pendingRequests.delete(socket.id);
      if (room.hostSocketId) {
        io.to(room.hostSocketId).emit('join-request-cancelled', { requestId: socket.id });
      }
    }

    const leavingParticipant = room.participants.get(socket.id);
    if (!leavingParticipant) {
      destroyRoomIfEmpty(room);
      return;
    }

    // Explicit disconnect from client -> remove immediately
    if (reason === 'client namespace disconnect') {
      finalizeParticipantDeparture(room, socket.id, { announce: true });
      return;
    }

    // Transient network lag / transport drop -> hold spot for RECONNECT_GRACE_MS before evicting
    leavingParticipant.isReconnecting = true;
    clearDisconnectGrace(room, leavingParticipant.userId);
    console.log(`[Grace Period] Holding ${leavingParticipant.username} in ${currentRoomId} for ${RECONNECT_GRACE_MS / 1000}s`);

    const timer = setTimeout(() => {
      const activeRoom = rooms.get(currentRoomId);
      if (!activeRoom) return;
      if (activeRoom.participants.has(socket.id)) {
        console.log(`[Grace Expired] Removing ${leavingParticipant.username} from ${currentRoomId}`);
        finalizeParticipantDeparture(activeRoom, socket.id, { announce: true });
      }
    }, RECONNECT_GRACE_MS);

    room.disconnectTimers.set(leavingParticipant.userId, timer);
  });
});

// Health check endpoint with database indicator
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    database: isMongoConnected ? 'mongodb-atlas' : 'local-json-storage',
    uptime: process.uptime(),
    activeRooms: rooms.size,
    timestamp: new Date().toISOString()
  });
});

// Serve frontend production build if available
const clientBuildPath = path.join(__dirname, 'client', 'dist');
if (fs.existsSync(clientBuildPath)) {
  app.use(express.static(clientBuildPath));
  app.get('*', (req, res) => {
    res.sendFile(path.join(clientBuildPath, 'index.html'));
  });
}

// Start Server
server.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🚀 FriendWatch Server running on http://localhost:${PORT}`);
  console.log(`📡 PeerJS signaling server mounted at /peerjs`);
  console.log(`👥 Max participants per room: ${MAX_PARTICIPANTS_PER_ROOM}`);
  console.log(`💾 Database Mode: ${isMongoConnected ? 'MongoDB Atlas (Cloud)' : 'Local Persistent Storage (data/users.json)'}`);
  console.log(`=======================================================`);
});

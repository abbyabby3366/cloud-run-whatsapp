// Polyfill for crypto if it's not global (needed for Baileys)
import crypto from "crypto";
import Redis from "ioredis";
if (typeof global.crypto === "undefined") {
  global.crypto = crypto.webcrypto;
}

import "dotenv/config";
import express from "express";
import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} from "baileys";
import { useRedisAuthStateWithHSet } from "baileys-redis-auth";
import qrcode from "qrcode";
import http from "http";
import { Server as SocketIoServer } from "socket.io";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import pino from "pino";
import fs from "fs";
import qrcodeTerminal from "qrcode-terminal";
import multer from "multer";
import { handleIncomingMessages } from "./jomrewards_api_send_message.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Multer configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, "uploads/");
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + "-" + file.originalname);
  },
});
const upload = multer({ storage: storage });

// Logger
const logger = pino({ level: "info" });

const app = express();
const server = http.createServer(app);
const io = new SocketIoServer(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

// Middleware
app.use(cors());
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));
app.use(express.static(path.join(__dirname, "public")));

let sock = null;
let qrCodeData = null;
let clientStatus = "disconnected";
let connectedNumber = null;
let lastStatusError = null;
let authRedisClient = null;
let isDeletingSession = false;
let isConnecting = false;
let connectionGeneration = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;

let cachedWaVersion = null;
let pendingVersionFetch = null;
const VERSION_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function clearCachedWaVersion() {
  cachedWaVersion = null;
}

async function getWaWebVersion() {
  if (cachedWaVersion && Date.now() - cachedWaVersion.fetchedAt < VERSION_CACHE_TTL_MS) {
    return cachedWaVersion.version;
  }

  if (pendingVersionFetch) {
    return pendingVersionFetch;
  }

  pendingVersionFetch = (async () => {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { version, isLatest, error } = await fetchLatestWaWebVersion({
        signal: AbortSignal.timeout(15_000),
      });
      if (isLatest) {
        cachedWaVersion = { version, fetchedAt: Date.now() };
        logger.info(`Fetched latest WhatsApp Web version: v${version.join(".")}`);
        return version;
      }
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }

    throw new Error(
      `Failed to fetch latest WhatsApp Web version: ${lastError?.message || String(lastError || "unknown error")}`,
    );
  })();

  try {
    return await pendingVersionFetch;
  } finally {
    pendingVersionFetch = null;
  }
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(delayMs) {
  clearReconnectTimer();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!isDeletingSession) {
      connectToWhatsApp();
    }
  }, delayMs);
}

// Redis configuration
const redisOptions = {
  host: process.env.REDIS_HOST || "localhost",
  port: parseInt(process.env.REDIS_PORT || "6379"),
  password: process.env.REDIS_PASSWORD || undefined,
};
const sessionId = process.env.BAILEYS_AUTH_ID || "baileys_session";

// Chatted personal contacts store (memory cache + Redis persistence)
const chattedContactsCache = new Map();

// Robust helper to extract ISO timestamp from Baileys timestamps (numbers, bigints, Long objects)
function extractTimestamp(rawTs) {
  if (!rawTs) return null;
  let val = 0;
  if (typeof rawTs === "number") {
    val = rawTs;
  } else if (typeof rawTs === "bigint") {
    val = Number(rawTs);
  } else if (typeof rawTs === "string" && !isNaN(Number(rawTs))) {
    val = Number(rawTs);
  } else if (typeof rawTs === "object" && rawTs !== null) {
    if (typeof rawTs.toNumber === "function") {
      try { val = rawTs.toNumber(); } catch (e) {}
    }
    if (!val && typeof rawTs.low === "number") {
      val = rawTs.low;
    }
  }
  if (val > 0) {
    // If timestamp in seconds (< 1e11), convert to milliseconds
    if (val < 1e11) val = val * 1000;
    const d = new Date(val);
    if (!isNaN(d.getTime()) && d.getFullYear() >= 2020) {
      return d.toISOString();
    }
  }
  return null;
}

async function recordChatContact({ number, name = "", timestamp = null, isRealMessage = false }) {
  if (!number) return;

  let raw = String(number).trim();
  // Exclude group chats, communities, newsletters, WhatsApp LID internal IDs (@lid), and broadcast status updates
  if (
    raw.endsWith("@g.us") ||
    raw.endsWith("@newsletter") ||
    raw.endsWith("@lid") ||
    raw.includes("status@broadcast")
  ) {
    return;
  }
  if (raw.endsWith("@s.whatsapp.net")) {
    raw = raw.split("@")[0];
  }
  const cleanNumber = raw.replace(/[^\d]/g, "");
  // Standard personal phone numbers are between 7 and 13 digits (LID internal IDs are 14-15 digits)
  if (!cleanNumber || cleanNumber.length < 7 || cleanNumber.length > 13) return;

  const redisKey = `${sessionId}:chatted_contacts`;

  let existing = chattedContactsCache.get(cleanNumber);
  const parsedTs = extractTimestamp(timestamp) || (typeof timestamp === "string" && timestamp.includes("T") ? timestamp : null);

  if (!existing) {
    existing = {
      number: cleanNumber,
      name: name || "",
      lastActive: parsedTs || null,
      messageCount: 1,
    };
  } else {
    if (parsedTs) {
      const newTime = new Date(parsedTs).getTime();
      const existingTime = existing.lastActive ? new Date(existing.lastActive).getTime() : 0;
      if (!existingTime || isNaN(existingTime) || (isRealMessage && newTime > existingTime) || newTime > existingTime) {
        existing.lastActive = parsedTs;
      }
    }
    if (name && (!existing.name || existing.name === "Unknown")) {
      existing.name = name;
    }
    existing.messageCount = (existing.messageCount || 0) + 1;
  }

  chattedContactsCache.set(cleanNumber, existing);

  if (authRedisClient) {
    try {
      await authRedisClient.hset(redisKey, cleanNumber, JSON.stringify(existing));
    } catch (err) {
      logger.warn({ err }, "Failed to save personal chat contact to Redis");
    }
  }
}

async function loadChattedContactsFromRedis() {
  if (!authRedisClient) return;
  try {
    const redisKey = `${sessionId}:chatted_contacts`;
    const data = await authRedisClient.hgetall(redisKey);
    if (data) {
      for (const [num, jsonStr] of Object.entries(data)) {
        try {
          // Filter out bad LIDs (>13 digits or invalid numbers) and purge them from Redis
          if (!num || num.length > 13 || num.length < 7) {
            await authRedisClient.hdel(redisKey, num);
            continue;
          }
          const parsed = JSON.parse(jsonStr);
          // Clean up old mass-imprinted server startup timestamps from earlier bug
          if (parsed.lastActive && parsed.lastActive.startsWith("2026-08-05T06:52")) {
            parsed.lastActive = null;
          }
          chattedContactsCache.set(num, parsed);
        } catch (e) {}
      }
      logger.info(`Loaded ${chattedContactsCache.size} personal chatted contacts from Redis`);
    }
  } catch (err) {
    logger.warn({ err }, "Error loading chatted contacts from Redis");
  }
}

async function connectToWhatsApp() {
  if (isConnecting || isDeletingSession) {
    logger.warn("Already attempting to connect or deleting session, ignoring request");
    return;
  }
  clearReconnectTimer();
  isConnecting = true;
  const gen = ++connectionGeneration;

  try {
    // Clean up any stale socket before opening a new one
    if (sock) {
      try {
        sock.ev?.removeAllListeners();
        sock.end(undefined);
      } catch (err) {
        logger.warn({ err }, "Error closing previous socket");
      }
      sock = null;
    }

    // Close previous Redis connection to prevent connection leak
    if (authRedisClient) {
      try {
        await authRedisClient.quit();
        logger.info("Previous auth Redis client closed");
      } catch (err) {
        logger.warn({ err }, "Error closing previous auth Redis client");
      }
      authRedisClient = null;
    }

    const { state, saveCreds, redis } = await useRedisAuthStateWithHSet(
      redisOptions,
      sessionId,
    );
    authRedisClient = redis;

    // Add error listener to prevent uncaught exception crashes from Redis connection issues
    redis.on("error", (err) => {
      logger.error({ err }, "Auth Redis client error");
    });

    const version = await getWaWebVersion();
    if (gen !== connectionGeneration || isDeletingSession) {
      isConnecting = false;
      try {
        await redis.quit();
      } catch {}
      if (authRedisClient === redis) {
        authRedisClient = null;
      }
      return;
    }

    logger.info(`Using live WhatsApp Web v${version.join(".")}`);

    const currentSock = makeWASocket({
      version,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: Browsers.macOS("Chrome"),
      logger,
    });
    sock = currentSock;

    currentSock.ev.on("creds.update", saveCreds);

    currentSock.ev.on("messages.upsert", async (m) => {
      if (gen !== connectionGeneration) return;
      try {
        for (const msg of m.messages || []) {
          if (!msg.message) continue;
          const remoteJid = msg.key?.remoteJid;
          if (!remoteJid || remoteJid.endsWith("@g.us") || remoteJid.endsWith("@newsletter") || remoteJid === "status@broadcast") {
            continue;
          }
          const num = remoteJid.split("@")[0];
          const pushName = msg.pushName || "";
          const ts = extractTimestamp(msg.messageTimestamp) || new Date().toISOString();
          await recordChatContact({ number: num, name: pushName, timestamp: ts, isRealMessage: true });
        }
      } catch (e) {
        logger.warn({ e }, "Error tracking contact in messages.upsert");
      }

      await handleIncomingMessages(currentSock, m);
    });

    currentSock.ev.on("messaging-history.sync", async (history) => {
      if (gen !== connectionGeneration) return;
      try {
        for (const msg of history.messages || []) {
          const jid = msg.key?.remoteJid;
          if (jid && jid.endsWith("@s.whatsapp.net")) {
            const num = jid.split("@")[0];
            const ts = extractTimestamp(msg.messageTimestamp);
            await recordChatContact({ number: num, name: msg.pushName || "", timestamp: ts, isRealMessage: true });
          }
        }
        for (const chat of history.chats || []) {
          if (chat.id && chat.id.endsWith("@s.whatsapp.net")) {
            const num = chat.id.split("@")[0];
            const ts = extractTimestamp(chat.conversationTimestamp);
            await recordChatContact({ number: num, name: chat.name || chat.notify || "", timestamp: ts, isRealMessage: true });
          }
        }
      } catch (e) {
        logger.warn({ e }, "Error in messaging-history.sync contact tracking");
      }
    });

    currentSock.ev.on("connection.update", async (update) => {
      if (gen !== connectionGeneration) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info("QR Code received");
        // Log QR in terminal
        qrcodeTerminal.generate(qr, { small: true });

        clientStatus = "qr_ready";
        lastStatusError = null;
        try {
          qrCodeData = await qrcode.toDataURL(qr);
          io.emit("qr", { qr: qrCodeData });
          io.emit("status", { status: clientStatus, sessionId });
        } catch (err) {
          logger.error("Error generating QR code:", err);
        }
      }

      if (connection === "close") {
        isConnecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const closeMessage = String(lastDisconnect?.error?.message || "").replace(/[<>]/g, "");
        if (statusCode === 405) {
          logger.warn("Received 405 Connection Failure — clearing cached WA Web version so next reconnect fetches the latest");
          clearCachedWaVersion();
        }
        const shouldReconnect =
          statusCode !== DisconnectReason.loggedOut && !isDeletingSession;
        logger.info(
          { error: lastDisconnect?.error, statusCode, reconnecting: shouldReconnect },
          "Connection closed",
        );
        clientStatus = "disconnected";
        qrCodeData = null;
        lastStatusError =
          statusCode === DisconnectReason.loggedOut
            ? "Session logged out (401). Click 'Delete Session & Reconnect' to pair a new QR code."
            : statusCode
              ? `Disconnected (code ${statusCode}${closeMessage ? `: ${closeMessage}` : ""})`
              : closeMessage || null;
        try {
          currentSock.ev?.removeAllListeners();
        } catch {}
        if (sock === currentSock) {
          sock = null;
        }
        io.emit("status", { status: clientStatus, sessionId, reason: lastStatusError });
        if (shouldReconnect) {
          const isRestartRequired = statusCode === DisconnectReason.restartRequired;
          const delay = isRestartRequired
            ? 500
            : Math.min(2000 * Math.pow(2, reconnectAttempts), 30000) + Math.floor(Math.random() * 1000);
          if (!isRestartRequired) {
            reconnectAttempts += 1;
          }
          logger.info(`Scheduling WhatsApp reconnect in ${delay}ms (attempt ${reconnectAttempts}, statusCode=${statusCode ?? "unknown"})`);
          scheduleReconnect(delay);
        }
      } else if (connection === "open") {
        isConnecting = false;
        reconnectAttempts = 0;
        lastStatusError = null;
        logger.info("WhatsApp connection opened successfully");
        clientStatus = "ready";
        qrCodeData = null;
        connectedNumber = currentSock.user?.id?.split(":")[0] || null;
        await loadChattedContactsFromRedis();
        try {
          await currentSock.sendPresenceUpdate("unavailable");
        } catch (err) {
          logger.warn({ err }, "Failed to set unavailable presence on connect");
        }
        io.emit("status", { status: clientStatus, connectedNumber, sessionId });
      }
    });
  } catch (err) {
    logger.error({ err }, "Failed to initialize WhatsApp connection");
    isConnecting = false;
    clientStatus = "disconnected";
    qrCodeData = null;
    lastStatusError = err?.message || "Failed to initialize WhatsApp connection";
    io.emit("status", { status: clientStatus, sessionId, error: lastStatusError });
    if (!isDeletingSession) {
      const delay = Math.min(5000 * Math.pow(2, reconnectAttempts), 30000);
      reconnectAttempts += 1;
      scheduleReconnect(delay);
    }
  }
}

// Delete session and reconnect
app.post("/api/delete-session", async (req, res) => {
  if (isDeletingSession) {
    return res.status(409).json({
      success: false,
      error: "Session deletion already in progress",
    });
  }

  let redis = null;
  try {
    logger.info(`Deleting session: ${sessionId}`);
    isDeletingSession = true;
    clearReconnectTimer();
    connectionGeneration += 1;
    reconnectAttempts = 0;
    isConnecting = false;

    // Close existing socket connection if any
    if (sock) {
      try {
        sock.ev?.removeAllListeners();
        sock.end(undefined);
      } catch (e) {
        logger.warn("Error closing socket:", e.message);
      }
      sock = null;
    }

    // Close the Baileys auth Redis client to free the connection
    if (authRedisClient) {
      try {
        await authRedisClient.quit();
        logger.info("Auth Redis client closed before session delete");
      } catch (e) {
        logger.warn("Error closing auth Redis client:", e.message);
      }
      authRedisClient = null;
    }

    clientStatus = "disconnected";
    connectedNumber = null;
    qrCodeData = null;
    lastStatusError = null;
    io.emit("status", { status: clientStatus, sessionId });

    // Connect to Redis and delete all keys for this session
    redis = new Redis({
      host: redisOptions.host,
      port: redisOptions.port,
      password: redisOptions.password,
    });

    // Add error listener to prevent uncaught exception crashes
    redis.on("error", (err) => {
      logger.error({ err }, "Delete session Redis client error");
    });

    // Delete the main hash key used by baileys-redis-auth
    const deleted = await redis.del(sessionId);
    logger.info(`Deleted Redis key '${sessionId}': ${deleted}`);

    // Also scan for any related keys (pattern: sessionId:*)
    let cursor = "0";
    let totalDeleted = deleted;
    do {
      const [nextCursor, keys] = await redis.scan(cursor, "MATCH", `${sessionId}:*`, "COUNT", 100);
      cursor = nextCursor;
      if (keys.length > 0) {
        const delCount = await redis.del(...keys);
        totalDeleted += delCount;
        logger.info(`Deleted ${delCount} related keys`);
      }
    } while (cursor !== "0");

    await redis.quit();
    redis = null;
    logger.info(`Total Redis keys deleted: ${totalDeleted}`);

    // Reconnect with fresh session
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      isDeletingSession = false;
      connectToWhatsApp();
    }, 1000);

    res.json({
      success: true,
      message: "Session deleted. Reconnecting with fresh QR code...",
      deletedKeys: totalDeleted,
    });
  } catch (error) {
    if (redis) {
      try {
        await redis.quit();
      } catch {}
    }
    isDeletingSession = false;
    logger.error("Error deleting session:", error);
    res.status(500).json({
      success: false,
      error: "Failed to delete session",
      details: error.message,
    });
  }
});

// API Routes
app.get("/api/status", (req, res) => {
  res.json({
    status: clientStatus,
    qrCodeAvailable: !!qrCodeData,
    connectedNumber: connectedNumber,
    sessionId: sessionId,
    error: lastStatusError,
    timestamp: new Date().toISOString(),
  });
});

app.get("/ping", (req, res) => {
  res.status(200).json({ status: "ok" });
});

app.get("/api/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    timestamp: new Date().toISOString(),
    whatsappStatus: clientStatus,
  });
});

app.get("/api/groups", async (req, res) => {
  try {
    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({ error: "WhatsApp client is not ready" });
    }

    const groups = await sock.groupFetchAllParticipating();
    const groupList = Object.values(groups).map((group) => ({
      id: group.id,
      subject: group.subject,
      isCommunity: group.isCommunity,
      isCommunityAnnouncement: group.isCommunityAnnounce,
    }));

    res.json({ success: true, groups: groupList });
  } catch (error) {
    logger.error("Error fetching groups:", error);
    res
      .status(500)
      .json({ error: "Failed to fetch groups", details: error.message });
  }
});

app.get("/api/contacts", async (req, res) => {
  try {
    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({ error: "WhatsApp client is not ready" });
    }

    const contacts = (await sock.store?.contacts) || {};
    const contactList = Object.values(contacts)
      .filter((contact) => contact.id && !contact.id.includes("@g.us")) // Filter out groups
      .map((contact) => ({
        id: contact.id,
        name:
          contact.name || contact.notify || contact.verifiedName || "Unknown",
        number: contact.id.split("@")[0],
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({ contacts: contactList });
  } catch (error) {
    logger.error("Error fetching contacts:", error);
    res
      .status(500)
      .json({ error: "Failed to fetch contacts", details: error.message });
  }
});

app.post("/api/send-message", upload.array("images"), async (req, res) => {
  console.log("Incoming POST request to /api/send-message:", req.body);
  try {
    const { number, message } = req.body;
    const files = req.files;

    if (!number) {
      return res.status(400).json({ error: "Number is required" });
    }

    if (!message && (!files || files.length === 0)) {
      return res.status(400).json({ error: "Message or images are required" });
    }

    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({ error: "WhatsApp client is not ready" });
    }

    // Format ID
    let formattedId = number.trim();

    // If it's already a group/community ID, leave it as is
    if (formattedId.endsWith("@g.us") || formattedId.endsWith("@newsletter")) {
      // Use as is
    } else {
      // Treat as a phone number
      formattedId = formattedId.replace(/[^\d]/g, "");
      if (!formattedId.endsWith("@s.whatsapp.net")) {
        formattedId += "@s.whatsapp.net";
      }
    }

    logger.info(`Sending message to: ${formattedId}`);

    // Send the text message first if it exists
    if (message) {
      await sock.sendMessage(formattedId, { text: message });
    }

    // Send each uploaded file (PDF/document vs image)
    if (files && files.length > 0) {
      for (const file of files) {
        const isPdf =
          file.mimetype === "application/pdf" ||
          (file.originalname && file.originalname.toLowerCase().endsWith(".pdf"));
        const isDoc =
          isPdf ||
          (file.mimetype && !file.mimetype.startsWith("image/"));

        if (isDoc) {
          await sock.sendMessage(formattedId, {
            document: { url: file.path },
            mimetype: file.mimetype || (isPdf ? "application/pdf" : "application/octet-stream"),
            fileName: file.originalname || "document.pdf",
            caption: req.body.caption || "",
          });
        } else {
          await sock.sendMessage(formattedId, {
            image: { url: file.path },
            caption: req.body.caption || "",
          });
        }
        // Delete the file after sending
        fs.unlinkSync(file.path);
      }
    }

    await recordChatContact({ number: formattedId });

    res.json({
      success: true,
      message: `Successfully sent ${message ? "message" : ""} ${files.length > 0 ? "and " + files.length + " image(s)" : ""}`,
    });
  } catch (error) {
    logger.error("Error sending message:", error);
    res
      .status(500)
      .json({ error: "Failed to send message", details: error.message });
  }
});

// External API endpoint for sending messages or documents (can be called from outside)
app.post("/api/external/send-message", async (req, res) => {
  try {
    const {
      number,
      message,
      caption,
      documentUrl,
      documentBase64,
      fileName,
      mimetype,
    } = req.body || {};

    if (!number) {
      return res.status(400).json({ error: "Number is required" });
    }

    if (!message && !documentUrl && !documentBase64) {
      return res.status(400).json({ error: "Message, documentUrl, or documentBase64 is required" });
    }

    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({ error: "WhatsApp client is not ready" });
    }

    // Format phone number or group JID
    let formattedId = String(number).trim();

    // If it's already a group/community ID, leave it as is
    if (formattedId.endsWith("@g.us") || formattedId.endsWith("@newsletter")) {
      // Use as is
    } else {
      // Treat as a phone number
      if (formattedId.startsWith("+")) {
        formattedId = formattedId.substring(1);
      }
      formattedId = formattedId.replace(/[^\d]/g, "");
      if (!formattedId.endsWith("@s.whatsapp.net")) {
        formattedId += "@s.whatsapp.net";
      }
    }

    logger.info(`Sending external message to: ${formattedId}`);

    let result;
    if (documentBase64 || documentUrl) {
      const cleanBase64 = typeof documentBase64 === "string"
        ? documentBase64.replace(/^data:[^;]+;base64,/, "")
        : null;
      const docPayload = cleanBase64
        ? Buffer.from(cleanBase64, "base64")
        : { url: String(documentUrl).trim() };

      result = await sock.sendMessage(formattedId, {
        document: docPayload,
        mimetype: mimetype || "application/pdf",
        fileName: fileName || "Menu.pdf",
        caption: caption !== undefined ? caption : (message || ""),
      });
    } else {
      result = await sock.sendMessage(formattedId, { text: message });
    }
    await recordChatContact({ number: formattedId });

    res.json({
      success: true,
      message: documentBase64 || documentUrl ? "Document sent successfully" : "Message sent successfully",
      messageId: result?.key?.id,
      recipient: number,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error("Error sending external message:", error);
    res
      .status(500)
      .json({ error: "Failed to send message", details: error.message });
  }
});

// Dedicated external endpoint for sending PDF / document attachments
app.post("/api/external/send-document", upload.single("document"), async (req, res) => {
  try {
    const {
      number,
      message,
      caption,
      documentUrl,
      documentBase64,
      fileName,
      mimetype,
    } = req.body || {};
    const uploadedFile = req.file;

    if (!number) {
      if (uploadedFile?.path && fs.existsSync(uploadedFile.path)) fs.unlinkSync(uploadedFile.path);
      return res.status(400).json({ error: "Number (or group JID) is required" });
    }

    if (!uploadedFile && !documentUrl && !documentBase64) {
      return res.status(400).json({
        error: "A document file, documentUrl, or documentBase64 is required",
      });
    }

    if (clientStatus !== "ready" || !sock) {
      if (uploadedFile?.path && fs.existsSync(uploadedFile.path)) fs.unlinkSync(uploadedFile.path);
      return res.status(400).json({ error: "WhatsApp client is not ready" });
    }

    let formattedId = String(number).trim();
    if (!formattedId.endsWith("@g.us") && !formattedId.endsWith("@newsletter")) {
      if (formattedId.startsWith("+")) formattedId = formattedId.substring(1);
      formattedId = formattedId.replace(/[^\d]/g, "");
      if (!formattedId.endsWith("@s.whatsapp.net")) formattedId += "@s.whatsapp.net";
    }

    logger.info(`Sending external document to: ${formattedId}`);

    let docPayload;
    let resolvedFileName = fileName || "DunDunMeals-Weekly-Menu.pdf";
    let resolvedMime = mimetype || "application/pdf";

    if (uploadedFile) {
      docPayload = { url: uploadedFile.path };
      resolvedFileName = fileName || uploadedFile.originalname || resolvedFileName;
      resolvedMime = mimetype || uploadedFile.mimetype || resolvedMime;
    } else if (documentBase64) {
      const cleanBase64 = String(documentBase64).replace(/^data:[^;]+;base64,/, "");
      docPayload = Buffer.from(cleanBase64, "base64");
    } else {
      docPayload = { url: String(documentUrl).trim() };
    }

    const result = await sock.sendMessage(formattedId, {
      document: docPayload,
      mimetype: resolvedMime,
      fileName: resolvedFileName,
      caption: caption !== undefined ? caption : (message || ""),
    });

    if (uploadedFile?.path && fs.existsSync(uploadedFile.path)) {
      fs.unlinkSync(uploadedFile.path);
    }

    await recordChatContact({ number: formattedId });

    res.json({
      success: true,
      message: "PDF document sent successfully",
      messageId: result?.key?.id,
      recipient: number,
      fileName: resolvedFileName,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
    logger.error("Error sending external document:", error);
    res
      .status(500)
      .json({ error: "Failed to send document", details: error.message });
  }
});

app.post("/otp", async (req, res) => {
  try {
    console.log("OTP webhook received:", req.body);

    // Extract data from testOTP structure
    const testOTP = req.body;
    console.log("Received testOTP:", JSON.stringify(testOTP, null, 2));

    const phoneNumber = testOTP.to;
    // Extract OTP from the first parameter of the first component (BODY)
    const otp =
      testOTP.extendedMessage?.whatsappCloudApiTemplateMessageObject
        ?.components?.[0]?.parameters?.[0]?.text;
    const sessionId = testOTP.sessionId || "test-session";

    console.log("Extracted phoneNumber:", phoneNumber);
    console.log("Extracted otp:", otp);

    if (!phoneNumber || !otp) {
      return res.status(400).json({
        success: false,
        error: "Invalid testOTP structure - missing to or OTP text",
        debug: {
          phoneNumber: phoneNumber,
          otp: otp,
          receivedBody: testOTP,
        },
      });
    }

    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({
        success: false,
        error: "WhatsApp client is not ready",
      });
    }

    // Format phone number (remove + if present and add @s.whatsapp.net suffix for Baileys)
    let formattedNumber = phoneNumber.replace("+", "").replace(/[^\d]/g, "");
    if (!formattedNumber.endsWith("@s.whatsapp.net")) {
      formattedNumber += "@s.whatsapp.net";
    }

    // Create OTP message with the specified format
    const otpMessage = `*${otp}* is your verification code. For your security, do not share this code.`;

    // Send OTP message
    const result = await sock.sendMessage(formattedNumber, {
      text: otpMessage,
    });
    await recordChatContact({ number: formattedNumber });

    console.log("OTP message sent successfully:", {
      sessionId,
      phoneNumber,
      otp,
      messageId: result.key.id,
    });

    res.json({
      success: true,
      messageId: result.key.id,
      sessionId: sessionId,
      otp: otp,
      phoneNumber: phoneNumber,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Error in OTP webhook:", error);
    res.status(500).json({
      success: false,
      error: "Failed to send OTP message",
      details: error.message,
    });
  }
});

app.post("/initiate", async (req, res) => {
  try {
    console.log("Initiate webhook received:", req.body);

    // Extract data from testData structure
    const testData = req.body;
    const phoneNumber = testData.phone_number;
    const sessionId = testData.sessionId || "test-session";
    const messageType = testData.messageType || "text";
    const mediaUrl = testData.message; // From the snippet, 'message' field is used for media URLs

    // Reservation details
    const fullName = testData.BP_fullname;
    const bpId = testData.BP_ID;
    const bookingId = testData.booking_id;
    const merchantName = testData.merchant_name;
    const commissionRate = testData.commission_rate;
    const reservationDate = testData.reservation_date;
    const reservationTime = testData.reservation_time;
    const numberOfGuests = testData.number_of_guests;
    const remarks = testData.remarks || "No special requests";

    if (!phoneNumber) {
      return res.status(400).json({
        success: false,
        error: "Phone number is required",
      });
    }

    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({
        success: false,
        error: "WhatsApp client is not ready",
      });
    }

    // Format phone number (remove + if present and add @s.whatsapp.net suffix for Baileys)
    let formattedNumber = phoneNumber.replace("+", "").replace(/[^\d]/g, "");
    if (!formattedNumber.endsWith("@s.whatsapp.net")) {
      formattedNumber += "@s.whatsapp.net";
    }

    // Create reservation confirmation message using the template
    const reservationMessage = `*Hi, ${fullName || "Guest"} (ID: ${bpId || "N/A"})*

Thank you for choosing Jio8 😎

To confirm the details of your reservation, please review the information below:

• Booking ID: ${bookingId || "N/A"}
• Merchant: ${merchantName || "N/A"}
• Commission Rate: ${commissionRate || "N/A"}
• Reservation Date: ${reservationDate || "N/A"}
• Reservation Time: ${reservationTime || "N/A"}
• Number of Guests: ${numberOfGuests || "N/A"}
• Remarks: ${remarks}

If the information above is correct, please reply "*Yes*" to proceed.

Jio8 Customer Support`;

    console.log(
      `[Initiate] Preparing to send ${messageType} message to ${formattedNumber}`,
    );
    console.log(`[Initiate] Message Content:\n${reservationMessage}`);

    let result;

    // Handle different message types using Baileys logic
    switch (messageType.toLowerCase()) {
      case "text":
        result = await sock.sendMessage(formattedNumber, {
          text: reservationMessage,
        });
        break;
      case "image":
        if (!mediaUrl) throw new Error("Image URL is required for image type");
        result = await sock.sendMessage(formattedNumber, {
          image: { url: mediaUrl },
          caption: reservationMessage,
        });
        break;
      case "document":
        if (!mediaUrl)
          throw new Error("Document URL is required for document type");
        result = await sock.sendMessage(formattedNumber, {
          document: { url: mediaUrl },
          mimetype: "application/pdf", // Defaulting to PDF
          fileName: "Reservation_Details.pdf",
          caption: reservationMessage,
        });
        break;
      default:
        result = await sock.sendMessage(formattedNumber, {
          text: reservationMessage,
        });
    }

    await recordChatContact({ number: formattedNumber, name: fullName });

    console.log("Initiate message sent successfully:", {
      sessionId,
      phoneNumber,
      messageType,
      fullName,
      bookingId,
      messageId: result.key.id,
    });

    res.json({
      success: true,
      messageId: result.key.id,
      sessionId: sessionId || null,
      messageType,
      bookingId: bookingId || null,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Error in Initiate webhook:", error);
    res.status(500).json({
      success: false,
      error: "Failed to send initiate message",
      details: error.message,
    });
  }
});

// Helper to format ISO timestamps into clean human-readable date/time strings
function formatDateTime(isoString) {
  if (!isoString) return "";
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return isoString;
  const pad = (n) => String(n).padStart(2, "0");
  const year = d.getFullYear();
  const month = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hours = pad(d.getHours());
  const minutes = pad(d.getMinutes());
  const seconds = pad(d.getSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

// CSV Export Endpoint for personal phone numbers that have chatted
app.get("/api/export-contacts-csv", async (req, res) => {
  try {
    await loadChattedContactsFromRedis();
    const contactsList = Array.from(chattedContactsCache.values());

    // Sort by last active date descending (most recent interaction first, nulls at bottom)
    contactsList.sort((a, b) => {
      const timeA = a.lastActive ? new Date(a.lastActive).getTime() : 0;
      const timeB = b.lastActive ? new Date(b.lastActive).getTime() : 0;
      return timeB - timeA;
    });

    const csvRows = [
      ["Phone Number", "Name", "Last Interaction Time", "Message Count"].join(","),
    ];

    for (const c of contactsList) {
      // Excel text formula syntax (""=""...+number""""") forces Excel to evaluate as text without 6.01E+11 scientific notation
      const formattedNum = `"=""+${c.number}"""`;
      const escapedName = `"${(c.name || "Unknown").replace(/"/g, '""')}"`;
      const lastInteraction = c.lastActive ? `"${formatDateTime(c.lastActive)}"` : '"null"';
      const count = c.messageCount || 1;

      csvRows.push(
        [formattedNum, escapedName, lastInteraction, count].join(","),
      );
    }

    // UTF-8 Byte Order Mark (\uFEFF) forces Excel to render UTF-8 symbols & Chinese characters correctly
    const bom = "\uFEFF";
    const csvContent = bom + csvRows.join("\r\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="whatsapp_chatted_contacts.csv"',
    );
    res.status(200).send(csvContent);
  } catch (error) {
    logger.error("Error generating contacts CSV:", error);
    res
      .status(500)
      .json({ error: "Failed to export contacts CSV", details: error.message });
  }
});

// Serve the main HTML page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Socket.IO connection handling
io.on("connection", (socket) => {
  socket.emit("status", { status: clientStatus, connectedNumber, sessionId, error: lastStatusError });
  if (qrCodeData) {
    socket.emit("qr", { qr: qrCodeData });
  }
});

// Global error handlers to prevent unhandled Redis errors from crashing the process
process.on("unhandledRejection", (reason, promise) => {
  logger.error({ reason }, "Unhandled Promise Rejection");
});

process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught Exception");
  // Only exit on truly fatal errors, not Redis client limits
  if (err.message && !err.message.includes("max number of clients reached")) {
    process.exit(1);
  }
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, "0.0.0.0", () => {
  logger.info(`Server running on http://0.0.0.0:${PORT}`);
  console.log(`Server running on port ${PORT}`);
  connectToWhatsApp();
});

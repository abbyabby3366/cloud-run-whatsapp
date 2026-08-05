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
  fetchLatestBaileysVersion,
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
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

let sock = null;
let qrCodeData = null;
let clientStatus = "disconnected";
let connectedNumber = null;
let authRedisClient = null;
let isDeletingSession = false;
let isConnecting = false;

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
  if (isConnecting) {
    logger.warn("Already attempting to connect to WhatsApp, ignoring request");
    return;
  }
  isConnecting = true;

  try {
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
    const { version, isLatest } = await fetchLatestBaileysVersion();

    logger.info(`Using Baileys v${version.join(".")}, isLatest: ${isLatest}`);

    sock = makeWASocket({
      version,
      printQRInTerminal: true,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: Browsers.macOS("Chrome"),
      logger,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("messages.upsert", async (m) => {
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

      await handleIncomingMessages(sock, m);
    });

    sock.ev.on("messaging-history.sync", async (history) => {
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

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info("QR Code received");
        // Log QR in terminal
        qrcodeTerminal.generate(qr, { small: true });

        clientStatus = "qr_ready";
        try {
          qrCodeData = await qrcode.toDataURL(qr);
          io.emit("qr", { qr: qrCodeData });
          io.emit("status", { status: clientStatus });
        } catch (err) {
          logger.error("Error generating QR code:", err);
        }
      }

      if (connection === "close") {
        isConnecting = false;
        const shouldReconnect =
          lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut && !isDeletingSession;
        logger.info(
          { error: lastDisconnect.error, reconnecting: shouldReconnect },
          "Connection closed",
        );
        clientStatus = "disconnected";
        io.emit("status", { status: clientStatus });
        if (shouldReconnect) {
          connectToWhatsApp();
        }
      } else if (connection === "open") {
        isConnecting = false;
        logger.info("WhatsApp connection opened successfully");
        clientStatus = "ready";
        qrCodeData = null;
        connectedNumber = sock.user.id.split(":")[0];
        await loadChattedContactsFromRedis();
        await sock.sendPresenceUpdate("unavailable");
        io.emit("status", { status: clientStatus, connectedNumber, sessionId });
      }
    });
  } catch (err) {
    logger.error({ err }, "Failed to initialize WhatsApp connection");
    isConnecting = false;
    // Retry connection after 5 seconds if initialization failed
    setTimeout(() => {
      connectToWhatsApp();
    }, 5000);
  }

  // We don't need any message handlers as per user request, just "send message" function.
}

// Delete session and reconnect
app.post("/api/delete-session", async (req, res) => {
  try {
    logger.info(`Deleting session: ${sessionId}`);
    isDeletingSession = true;

    // Close existing socket connection if any
    if (sock) {
      try {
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
    io.emit("status", { status: clientStatus, sessionId });

    // Connect to Redis and delete all keys for this session
    const redis = new Redis({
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
    logger.info(`Total Redis keys deleted: ${totalDeleted}`);

    // Reconnect with fresh session
    setTimeout(() => {
      isDeletingSession = false;
      connectToWhatsApp();
    }, 1000);

    res.json({
      success: true,
      message: "Session deleted. Reconnecting with fresh QR code...",
      deletedKeys: totalDeleted,
    });
  } catch (error) {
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

    // Send each image
    if (files && files.length > 0) {
      for (const file of files) {
        await sock.sendMessage(formattedId, {
          image: { url: file.path },
          caption: "", // You can choose to add a caption here if needed
        });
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

// External API endpoint for sending messages (can be called from outside)
app.post("/api/external/send-message", async (req, res) => {
  try {
    const { number, message } = req.body;

    if (!number) {
      return res.status(400).json({ error: "Number is required" });
    }

    if (!message) {
      return res.status(400).json({ error: "Message is required" });
    }

    if (clientStatus !== "ready" || !sock) {
      return res.status(400).json({ error: "WhatsApp client is not ready" });
    }

    // Format phone number or group JID
    let formattedId = number.trim();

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

    // Send the message
    const result = await sock.sendMessage(formattedId, { text: message });
    await recordChatContact({ number: formattedId });

    res.json({
      success: true,
      message: "Message sent successfully",
      messageId: result.key.id,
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
  socket.emit("status", { status: clientStatus, connectedNumber, sessionId });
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

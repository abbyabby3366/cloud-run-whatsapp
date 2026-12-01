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
app.use(express.json());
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
      await handleIncomingMessages(currentSock, m);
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
server.listen(PORT, () => {
  logger.info(`Server running on http://localhost:${PORT}`);
  console.log("Server running on http://localhost:8080");
  connectToWhatsApp();
});

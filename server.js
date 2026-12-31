const crypto = require("crypto");
const { promisify } = require("util");
const express = require("express");
const path = require("path");
require("dotenv").config();

const { GoogleGenAI } = require("@google/genai");
const { Pool } = require("pg");

const app = express();
const port = process.env.PORT || 3000;
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_AI_KEY });
const pool = process.env.DATABASE_URL
    ? new Pool({ connectionString: process.env.DATABASE_URL })
    : null;
const scrypt = promisify(crypto.scrypt);
const AUTH_COOKIE = "auth_token";
const AUTH_TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
const FREE_CHAT_LIMIT = 100;
const CHAT_UNLOCK_PRICE_USD = 10;
const FAL_QUEUE_BASE_URL = "https://queue.fal.run";
const FAL_VIDEO_TIMEOUT_MS = 5 * 60 * 1000;
const FAL_POLL_INTERVAL_MS = 2000;

app.set("trust proxy", 1);
app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(__dirname, "public")));

let schemaPromise;

async function ensureSchema() {
    if (!pool) {
        throw new Error("DATABASE_URL is not configured.");
    }

    if (!schemaPromise) {
        schemaPromise = pool.query(`
            CREATE TABLE IF NOT EXISTS yes_ai_users (
                id UUID PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                unlimited_chat BOOLEAN NOT NULL DEFAULT FALSE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            ALTER TABLE yes_ai_users
                ADD COLUMN IF NOT EXISTS unlimited_chat BOOLEAN NOT NULL DEFAULT FALSE;

            CREATE TABLE IF NOT EXISTS yes_ai_chat_usage (
                user_id UUID PRIMARY KEY REFERENCES yes_ai_users(id) ON DELETE CASCADE,
                window_started_at TIMESTAMPTZ,
                messages_used INTEGER NOT NULL DEFAULT 0 CHECK (messages_used >= 0),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS yes_ai_conversations (
                id UUID PRIMARY KEY,
                user_id UUID NOT NULL REFERENCES yes_ai_users(id) ON DELETE CASCADE,
                title TEXT NOT NULL DEFAULT 'New chat',
                messages JSONB NOT NULL DEFAULT '[]'::jsonb,
                version INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS yes_ai_billing_orders (
                id UUID PRIMARY KEY,
                user_id UUID NOT NULL REFERENCES yes_ai_users(id),
                plan_key TEXT NOT NULL,
                amount NUMERIC(12, 2) NOT NULL,
                currency TEXT NOT NULL,
                tx_ref TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'paid', 'failed')),
                transaction_id TEXT UNIQUE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS yes_ai_admin_activity (
                id UUID PRIMARY KEY,
                user_id UUID REFERENCES yes_ai_users(id) ON DELETE SET NULL,
                conversation_id UUID,
                event_type TEXT NOT NULL,
                outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failed')),
                prompt TEXT NOT NULL,
                response TEXT NOT NULL DEFAULT '',
                error_message TEXT NOT NULL DEFAULT '',
                ip_address INET,
                user_agent TEXT NOT NULL DEFAULT '',
                browser TEXT NOT NULL DEFAULT 'Unknown',
                platform TEXT NOT NULL DEFAULT 'Unknown',
                device_type TEXT NOT NULL DEFAULT 'Unknown',
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE INDEX IF NOT EXISTS yes_ai_admin_activity_created_at_idx
                ON yes_ai_admin_activity (created_at DESC);
        `).catch(error => {
            schemaPromise = null;
            throw error;
        });
    }

    return schemaPromise;
}

function authSecretIsConfigured() {
    return typeof process.env.AUTH_JWT_SECRET === "string"
        && Buffer.byteLength(process.env.AUTH_JWT_SECRET) >= 32;
}

async function ensureAuthInfrastructure(res) {
    const missingConfiguration = [];
    if (!authSecretIsConfigured()) {
        missingConfiguration.push("AUTH_JWT_SECRET (at least 32 characters)");
    }
    if (!pool) {
        missingConfiguration.push("DATABASE_URL");
    }
    if (missingConfiguration.length > 0) {
        res.status(503).json({
            error: `Server setup is incomplete. Set ${missingConfiguration.join(" and ")} in .env.`
        });
        return false;
    }

    try {
        await ensureSchema();
        return true;
    } catch (error) {
        console.error("Database initialization error:", error.message);
        res.status(503).json({ error: "Database is unavailable." });
        return false;
    }
}

function formatChatUsage(row) {
    const used = Number(row.messages_used);
    return {
        unlimited: false,
        limit: FREE_CHAT_LIMIT,
        used,
        remaining: Math.max(0, FREE_CHAT_LIMIT - used),
        resetsAt: row.resets_at ? new Date(row.resets_at).toISOString() : null
    };
}

async function getChatUsage(userId) {
    await pool.query(
        `INSERT INTO yes_ai_chat_usage (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
    );
    await pool.query(
        `UPDATE yes_ai_chat_usage
         SET window_started_at = NULL, messages_used = 0, updated_at = NOW()
         WHERE user_id = $1
           AND window_started_at <= NOW() - INTERVAL '72 hours'`,
        [userId]
    );
    const result = await pool.query(
        `SELECT messages_used, window_started_at + INTERVAL '72 hours' AS resets_at
         FROM yes_ai_chat_usage
         WHERE user_id = $1`,
        [userId]
    );
    return formatChatUsage(result.rows[0]);
}

async function reserveChatPrompt(userId) {
    await pool.query(
        `INSERT INTO yes_ai_chat_usage (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
    );
    const result = await pool.query(
        `UPDATE yes_ai_chat_usage
         SET window_started_at = CASE
                 WHEN window_started_at IS NULL OR window_started_at <= NOW() - INTERVAL '72 hours'
                 THEN NOW()
                 ELSE window_started_at
             END,
             messages_used = CASE
                 WHEN window_started_at IS NULL OR window_started_at <= NOW() - INTERVAL '72 hours'
                 THEN 1
                 ELSE messages_used + 1
             END,
             updated_at = NOW()
         WHERE user_id = $1
           AND (
               window_started_at IS NULL
               OR window_started_at <= NOW() - INTERVAL '72 hours'
               OR messages_used < $2
           )
         RETURNING messages_used,
                   window_started_at::text AS window_started_at,
                   window_started_at + INTERVAL '72 hours' AS resets_at`,
        [userId, FREE_CHAT_LIMIT]
    );
    return result.rows[0] || null;
}

async function refundChatPrompt(userId, windowStartedAt) {
    await pool.query(
        `UPDATE yes_ai_chat_usage
         SET messages_used = GREATEST(messages_used - 1, 0),
             window_started_at = CASE WHEN messages_used = 1 THEN NULL ELSE window_started_at END,
             updated_at = NOW()
         WHERE user_id = $1 AND window_started_at = $2`,
        [userId, windowStartedAt]
    );
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const derivedKey = await scrypt(password, salt, 64, { maxmem: 64 * 1024 * 1024 });
    return `scrypt$${salt.toString("hex")}$${derivedKey.toString("hex")}`;
}

async function verifyPassword(password, storedHash) {
    const parts = storedHash.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt" || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) {
        return false;
    }

    const expected = Buffer.from(parts[2], "hex");
    const actual = await scrypt(password, Buffer.from(parts[1], "hex"), expected.length, { maxmem: 64 * 1024 * 1024 });
    return crypto.timingSafeEqual(actual, expected);
}

function signAuthToken(user) {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
        sub: user.id,
        email: user.email,
        iat: now,
        exp: now + AUTH_TOKEN_LIFETIME_SECONDS
    })).toString("base64url");
    const signingInput = `${header}.${payload}`;
    const signature = crypto.createHmac("sha256", process.env.AUTH_JWT_SECRET)
        .update(signingInput)
        .digest("base64url");
    return `${signingInput}.${signature}`;
}

function verifyAuthToken(token) {
    const parts = token.split(".");
    if (parts.length !== 3) {
        return null;
    }

    const signingInput = `${parts[0]}.${parts[1]}`;
    const expected = crypto.createHmac("sha256", process.env.AUTH_JWT_SECRET)
        .update(signingInput)
        .digest();
    const actual = Buffer.from(parts[2], "base64url");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        return null;
    }

    try {
        const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (header.alg !== "HS256"
            || typeof payload.sub !== "string"
            || typeof payload.email !== "string"
            || !Number.isInteger(payload.exp)
            || payload.exp <= Math.floor(Date.now() / 1000)) {
            return null;
        }
        return { id: payload.sub, email: payload.email };
    } catch {
        return null;
    }
}

function setAuthCookie(res, token) {
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader(
        "Set-Cookie",
        `${AUTH_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${AUTH_TOKEN_LIFETIME_SECONDS}${secure}`
    );
}

function readAuthCookie(req) {
    const cookieHeader = req.headers.cookie || "";
    for (const part of cookieHeader.split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0 || part.slice(0, separator).trim() !== AUTH_COOKIE) {
            continue;
        }
        try {
            return decodeURIComponent(part.slice(separator + 1).trim());
        } catch {
            return null;
        }
    }
    return null;
}

class FalVideoError extends Error {
    constructor(message, statusCode = 502) {
        super(message);
        this.statusCode = statusCode;
    }
}

class ImageGenerationError extends Error {
    constructor(message, statusCode = 502) {
        super(message);
        this.statusCode = statusCode;
    }
}

function getFalVideoModel() {
    const model = process.env.FAL_VIDEO_MODEL || "fal-ai/minimax/video-01-live";
    if (!/^[a-z0-9-]+\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/i.test(model)) {
        throw new FalVideoError("FAL_VIDEO_MODEL is invalid.", 503);
    }
    return model;
}

async function parseFalResponse(response) {
    const rawText = await response.text();
    let data = {};
    if (rawText) {
        try {
            data = JSON.parse(rawText);
        } catch {
            throw new FalVideoError(`Fal.ai returned an invalid response (HTTP ${response.status}).`);
        }
    }
    return data;
}

function getFalErrorMessage(data, fallback) {
    if (typeof data.detail === "string") {
        return data.detail;
    }
    if (typeof data.error === "string") {
        return data.error;
    }
    if (Array.isArray(data.detail) && data.detail[0]?.msg) {
        return data.detail[0].msg;
    }
    return fallback;
}

function validateFalQueueUrl(url) {
    if (typeof url !== "string") {
        throw new FalVideoError("Fal.ai did not return a valid request URL.");
    }

    const parsed = new URL(url);
    if (parsed.protocol !== "https:"
        || !["queue.fal.run", "queue.falrun.com"].includes(parsed.hostname)) {
        throw new FalVideoError("Fal.ai returned an invalid request URL.");
    }
    return parsed.toString();
}

async function generateFalVideo(prompt) {
    if (!process.env.FAL_KEY) {
        throw new FalVideoError("FAL_KEY is not configured in .env.", 503);
    }

    const model = getFalVideoModel();
    const submitRes = await fetch(`${FAL_QUEUE_BASE_URL}/${model}`, {
        method: "POST",
        headers: {
            Authorization: `Key ${process.env.FAL_KEY}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            prompt,
            enable_safety_checker: true,
            prompt_optimizer: true
        }),
        signal: AbortSignal.timeout(30_000)
    });
    const submitData = await parseFalResponse(submitRes);
    if (!submitRes.ok) {
        throw new FalVideoError(
            getFalErrorMessage(submitData, "Fal.ai could not start video generation.")
        );
    }

    const statusUrl = validateFalQueueUrl(submitData.status_url);
    const responseUrl = validateFalQueueUrl(submitData.response_url);
    const deadline = Date.now() + FAL_VIDEO_TIMEOUT_MS;

    while (Date.now() < deadline) {
        const statusRes = await fetch(statusUrl, {
            headers: { Authorization: `Key ${process.env.FAL_KEY}` },
            signal: AbortSignal.timeout(30_000)
        });
        const statusData = await parseFalResponse(statusRes);
        if (!statusRes.ok) {
            throw new FalVideoError(
                getFalErrorMessage(statusData, "Fal.ai could not check video generation status.")
            );
        }

        if (statusData.status === "COMPLETED") {
            if (statusData.error) {
                throw new FalVideoError(statusData.error);
            }

            const resultRes = await fetch(responseUrl, {
                headers: { Authorization: `Key ${process.env.FAL_KEY}` },
                signal: AbortSignal.timeout(30_000)
            });
            const resultData = await parseFalResponse(resultRes);
            if (!resultRes.ok) {
                throw new FalVideoError(
                    getFalErrorMessage(resultData, "Fal.ai could not retrieve the generated video.")
                );
            }

            const videoUrl = resultData.video?.url;
            if (typeof videoUrl !== "string" || !/^https:\/\/.+/i.test(videoUrl)) {
                throw new FalVideoError("Fal.ai returned a video without a valid URL.");
            }
            return videoUrl;
        }

        if (statusData.status !== "IN_QUEUE" && statusData.status !== "IN_PROGRESS") {
            throw new FalVideoError("Fal.ai returned an unexpected video generation status.");
        }

        await new Promise(resolve => setTimeout(resolve, FAL_POLL_INTERVAL_MS));
    }

    throw new FalVideoError("Fal.ai video generation timed out.", 504);
}

async function requireAuth(req, res, next) {
    if (!(await ensureAuthInfrastructure(res))) {
        return;
    }

    const token = readAuthCookie(req);
    const user = token ? verifyAuthToken(token) : null;
    if (!user) {
        return res.status(401).json({ error: "Authentication required." });
    }

    try {
        const result = await pool.query(
            "SELECT id, email, unlimited_chat FROM yes_ai_users WHERE id = $1",
            [user.id]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({ error: "Authentication required." });
        }
        req.user = {
            id: result.rows[0].id,
            email: result.rows[0].email,
            unlimitedChat: result.rows[0].unlimited_chat
        };
        return next();
    } catch (error) {
        console.error("Authentication lookup error:", error.message);
        return res.status(503).json({ error: "Could not verify your account right now." });
    }
}

function normalizeEmail(email) {
    return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function isAdminEmail(email) {
    const adminEmail = normalizeEmail(process.env.ADMIN_EMAIL);
    return adminEmail.length > 0 && normalizeEmail(email) === adminEmail;
}

function requireAdmin(req, res, next) {
    if (!normalizeEmail(process.env.ADMIN_EMAIL)) {
        return res.status(503).json({ error: "Admin access is not configured. Set ADMIN_EMAIL on the server." });
    }
    if (!isAdminEmail(req.user.email)) {
        return res.status(403).json({ error: "Administrator access required." });
    }
    res.setHeader("Cache-Control", "no-store");
    return next();
}

function getClientDetails(req) {
    const userAgent = String(req.get("user-agent") || "").slice(0, 1000);
    let browser = "Unknown";
    let match = userAgent.match(/Edg\/([\d.]+)/i);
    if (match) {
        browser = `Edge ${match[1]}`;
    } else {
        match = userAgent.match(/(?:Chrome|CriOS)\/([\d.]+)/i);
        if (match) {
            browser = `Chrome ${match[1]}`;
        } else {
            match = userAgent.match(/(?:Firefox|FxiOS)\/([\d.]+)/i);
            if (match) {
                browser = `Firefox ${match[1]}`;
            } else {
                match = userAgent.match(/Version\/([\d.]+).*Safari/i);
                if (match) {
                    browser = `Safari ${match[1]}`;
                }
            }
        }
    }

    let platform = "Unknown";
    if (/Android/i.test(userAgent)) {
        platform = "Android";
    } else if (/(?:iPhone|iPad|iPod)/i.test(userAgent)) {
        platform = "iOS";
    } else if (/Windows/i.test(userAgent)) {
        platform = "Windows";
    } else if (/Macintosh|Mac OS/i.test(userAgent)) {
        platform = "macOS";
    } else if (/Linux/i.test(userAgent)) {
        platform = "Linux";
    }

    let deviceType = "Desktop";
    if (/iPad|Tablet/i.test(userAgent) || (/Android/i.test(userAgent) && !/Mobile/i.test(userAgent))) {
        deviceType = "Tablet";
    } else if (/Mobi|iPhone|iPod|Android/i.test(userAgent)) {
        deviceType = "Mobile";
    }

    return {
        ipAddress: req.ip || null,
        userAgent,
        browser,
        platform,
        deviceType
    };
}

async function recordAdminActivity(req, activity) {
    const client = getClientDetails(req);
    try {
        await pool.query(
            `INSERT INTO yes_ai_admin_activity
                (id, user_id, conversation_id, event_type, outcome, prompt, response,
                 error_message, ip_address, user_agent, browser, platform, device_type)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
                crypto.randomUUID(),
                activity.userId || (req.user ? req.user.id : null),
                activity.conversationId,
                activity.eventType,
                activity.outcome,
                activity.prompt,
                activity.response || "",
                activity.errorMessage || "",
                client.ipAddress,
                client.userAgent,
                client.browser,
                client.platform,
                client.deviceType
            ]
        );
    } catch (error) {
        console.error("Admin activity logging error:", error.message);
    }
}

function isValidEmail(email) {
    return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function setUserSession(res, user) {
    setAuthCookie(res, signAuthToken(user));
    return res.json({ user: { id: user.id, email: user.email } });
}

app.post("/api/auth/register", async (req, res) => {
    if (!(await ensureAuthInfrastructure(res))) {
        return;
    }

    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    if (!isValidEmail(email) || typeof password !== "string" || password.length < 8 || password.length > 128) {
        return res.status(400).json({ error: "Enter a valid email and a password between 8 and 128 characters." });
    }

    let client;
    let transactionStarted = false;
    try {
        const passwordHash = await hashPassword(password);
        const userId = crypto.randomUUID();
        client = await pool.connect();
        await client.query("BEGIN");
        transactionStarted = true;

        const result = await client.query(
            `INSERT INTO yes_ai_users (id, email, password_hash)
             VALUES ($1, $2, $3)
             ON CONFLICT (email) DO NOTHING
             RETURNING id, email, unlimited_chat`,
            [userId, email, passwordHash]
        );
        if (result.rows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;
            return res.status(409).json({ error: "An account with that email already exists." });
        }

        await client.query(
            "INSERT INTO yes_ai_chat_usage (user_id) VALUES ($1)",
            [userId]
        );
        await client.query("COMMIT");
        transactionStarted = false;

        await recordAdminActivity(req, {
            userId: result.rows[0].id,
            eventType: "signup",
            outcome: "success",
            prompt: "Account registered."
        });
        return setUserSession(res, result.rows[0]);
    } catch (error) {
        if (client && transactionStarted) {
            await client.query("ROLLBACK").catch(rollbackError => {
                console.error("Registration rollback error:", rollbackError.message);
            });
        }
        console.error("Registration error:", error.message);
        return res.status(500).json({ error: "Could not create your account." });
    } finally {
        if (client) {
            client.release();
        }
    }
});

app.post("/api/auth/login", async (req, res) => {
    if (!(await ensureAuthInfrastructure(res))) {
        return;
    }

    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    if (!isValidEmail(email) || typeof password !== "string" || password.length > 128) {
        return res.status(400).json({ error: "Enter a valid email and password." });
    }

    try {
        const result = await pool.query(
            "SELECT id, email, password_hash FROM yes_ai_users WHERE email = $1",
            [email]
        );
        const user = result.rows[0];
        if (!user || !(await verifyPassword(password, user.password_hash))) {
            return res.status(401).json({ error: "Email or password is incorrect." });
        }
        await recordAdminActivity(req, {
            userId: user.id,
            eventType: "login",
            outcome: "success",
            prompt: "Successful sign-in."
        });
        return setUserSession(res, user);
    } catch (error) {
        console.error("Login error:", error.message);
        return res.status(500).json({ error: "Could not sign in." });
    }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
    await recordAdminActivity(req, {
        eventType: "session",
        outcome: "success",
        prompt: "Authenticated session check."
    });
    return res.json({ user: req.user, isAdmin: isAdminEmail(req.user.email) });
});

app.post("/api/auth/logout", (req, res) => {
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `${AUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
    return res.json({ success: true });
});

app.get("/api/chat/quota", requireAuth, async (req, res) => {
    if (req.user.unlimitedChat) {
        return res.json({ unlimited: true, limit: null, used: 0, remaining: null, resetsAt: null });
    }

    try {
        return res.json(await getChatUsage(req.user.id));
    } catch (error) {
        console.error("Chat quota error:", error.message);
        return res.status(500).json({ error: "Could not load your free chat limit." });
    }
});

app.get("/api/chat/conversations", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, title, updated_at
             FROM yes_ai_conversations
             WHERE user_id = $1
             ORDER BY updated_at DESC
             LIMIT 100`,
            [req.user.id]
        );
        return res.json({ conversations: result.rows });
    } catch (error) {
        console.error("Conversation list error:", error.message);
        return res.status(500).json({ error: "Could not load recent chats." });
    }
});

app.post("/api/chat/conversations", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `INSERT INTO yes_ai_conversations (id, user_id)
             VALUES ($1, $2)
             RETURNING id, title, updated_at`,
            [crypto.randomUUID(), req.user.id]
        );
        return res.status(201).json({ conversation: result.rows[0] });
    } catch (error) {
        console.error("Conversation creation error:", error.message);
        return res.status(500).json({ error: "Could not start a new chat." });
    }
});

app.get("/api/chat/conversations/:id", requireAuth, async (req, res) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
        return res.status(400).json({ error: "Invalid chat ID." });
    }

    try {
        const result = await pool.query(
            `SELECT id, title, messages, updated_at
             FROM yes_ai_conversations
             WHERE id = $1 AND user_id = $2`,
            [req.params.id, req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: "Chat not found." });
        }
        return res.json({ conversation: result.rows[0] });
    } catch (error) {
        console.error("Conversation load error:", error.message);
        return res.status(500).json({ error: "Could not load this chat." });
    }
});

app.get("/api/admin/overview", requireAuth, requireAdmin, async (req, res) => {
    try {
        const [users, conversations, activity, payments, recentUsers, recentActivity, recentConversations, recentPayments] = await Promise.all([
            pool.query(
                `SELECT COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS new_last_7_days
                 FROM yes_ai_users`
            ),
            pool.query(
                `SELECT COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE updated_at >= NOW() - INTERVAL '24 hours')::int AS active_last_24_hours
                 FROM yes_ai_conversations`
            ),
            pool.query(
                `SELECT COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS last_24_hours,
                        COUNT(*) FILTER (WHERE outcome = 'failed')::int AS failed
                 FROM yes_ai_admin_activity`
            ),
            pool.query(
                `SELECT COUNT(*) FILTER (WHERE status = 'paid')::int AS paid,
                        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
                        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
                        COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0)::numeric AS revenue
                 FROM yes_ai_billing_orders`
            ),
            pool.query(
                `SELECT u.id, u.email, u.created_at, latest_activity.ip_address,
                        latest_activity.browser, latest_activity.platform,
                        latest_activity.device_type, latest_activity.created_at AS last_seen_at
                 FROM yes_ai_users u
                 LEFT JOIN LATERAL (
                     SELECT ip_address, browser, platform, device_type, created_at
                     FROM yes_ai_admin_activity
                     WHERE user_id = u.id
                     ORDER BY created_at DESC
                     LIMIT 1
                 ) latest_activity ON TRUE
                 ORDER BY u.created_at DESC
                 LIMIT 100`
            ),
            pool.query(
                `SELECT a.id, u.email, a.event_type, a.outcome, a.prompt, a.response,
                        a.error_message, a.ip_address, a.user_agent, a.browser, a.platform,
                        a.device_type, a.created_at
                 FROM yes_ai_admin_activity a
                 LEFT JOIN yes_ai_users u ON u.id = a.user_id
                 ORDER BY a.created_at DESC
                 LIMIT 100`
            ),
            pool.query(
                `SELECT c.id, c.title, u.email, jsonb_array_length(c.messages) AS message_count,
                        c.updated_at
                 FROM yes_ai_conversations c
                 JOIN yes_ai_users u ON u.id = c.user_id
                 ORDER BY c.updated_at DESC
                 LIMIT 100`
            ),
            pool.query(
                `SELECT o.id, u.email, o.status, o.amount, o.currency, o.created_at
                 FROM yes_ai_billing_orders o
                 JOIN yes_ai_users u ON u.id = o.user_id
                 ORDER BY o.created_at DESC
                 LIMIT 100`
            )
        ]);

        return res.json({
            stats: {
                users: users.rows[0],
                conversations: conversations.rows[0],
                activity: activity.rows[0],
                payments: payments.rows[0]
            },
            recentUsers: recentUsers.rows,
            recentActivity: recentActivity.rows,
            recentConversations: recentConversations.rows,
            recentPayments: recentPayments.rows
        });
    } catch (error) {
        console.error("Admin overview error:", error.message);
        return res.status(500).json({ error: "Could not load the admin dashboard." });
    }
});

app.get("/api/admin/conversations/:id", requireAuth, requireAdmin, async (req, res) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
        return res.status(400).json({ error: "Invalid chat ID." });
    }

    try {
        const result = await pool.query(
            `SELECT c.id, c.title, c.messages, c.created_at, c.updated_at, u.email
             FROM yes_ai_conversations c
             JOIN yes_ai_users u ON u.id = c.user_id
             WHERE c.id = $1`,
            [req.params.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: "Chat not found." });
        }
        const conversation = result.rows[0];
        return res.json({
            conversation: {
                id: conversation.id,
                title: conversation.title,
                email: conversation.email,
                createdAt: conversation.created_at,
                updatedAt: conversation.updated_at,
                messages: conversation.messages.map(message => ({
                    role: message.role,
                    text: message.text,
                    asImage: Boolean(message.image),
                    hasVideo: Boolean(message.video)
                }))
            }
        });
    } catch (error) {
        console.error("Admin conversation error:", error.message);
        return res.status(500).json({ error: "Could not load this chat history." });
    }
});

app.post("/api/chat", requireAuth, async (req, res) => {
    const userMessage = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!userMessage || userMessage.length > 10000) {
        return res.status(400).json({ error: "Enter a message up to 10,000 characters." });
    }
    const conversationId = req.body?.conversationId;
    if (typeof conversationId !== "string"
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
        return res.status(400).json({ error: "A valid chat ID is required." });
    }

    const imageCommandMatch = userMessage.match(
        /^(?:\/(?:image|imagine)|(?:generate|create|draw|make|show|give\s+me)\s+(?:an?\s+)?(?:image|picture|photo|pic|illustration)\s+(?:of\s+)?|(?:image|picture|photo)\s+of\s+)\s*(.+)$/i
    );
    const videoCommandMatch = userMessage.match(
        /^(?:\/video|(?:generate|create|make|render|show|give\s+me)\s+(?:an?\s+)?(?:video|clip|animation)\s+(?:of\s+)?|(?:video|clip)\s+of\s+)\s*(.+)$/i
    );
    const eventType = imageCommandMatch
        ? "image_generation"
        : videoCommandMatch
            ? "video_generation"
            : "chat";
    let activityOutcome = "failed";
    let activityResponse = "";
    let activityError = "";
    let reservedWindowStartedAt;
    try {
        const conversationResult = await pool.query(
            `SELECT messages, title, version
             FROM yes_ai_conversations
             WHERE id = $1 AND user_id = $2`,
            [conversationId, req.user.id]
        );
        const conversation = conversationResult.rows[0];
        if (!conversation) {
            return res.status(404).json({ error: "Chat not found." });
        }

        const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
        const contents = messages.slice(-10).map(item => {
            if (!item || (item.role !== "user" && item.role !== "model") || typeof item.text !== "string") {
                throw new Error("Stored chat history is invalid.");
            }
            return { role: item.role, parts: [{ text: item.text }] };
        });
        contents.push({ role: "user", parts: [{ text: userMessage }] });

        let usage = { unlimited: true, limit: null, used: 0, remaining: null, resetsAt: null };
        if (!req.user.unlimitedChat) {
            const reservedUsage = await reserveChatPrompt(req.user.id);
            if (!reservedUsage) {
                const freeUsage = await getChatUsage(req.user.id);
                activityError = "Free chat limit reached.";
                await recordAdminActivity(req, {
                    conversationId,
                    eventType,
                    outcome: activityOutcome,
                    prompt: userMessage,
                    errorMessage: activityError
                });
                return res.status(429).json({
                    error: "You’ve reached the free chat limit. Your chats will be available again within 72-hour or you upgrade to start using unlimited chat",
                    usage: freeUsage
                });
            }
            reservedWindowStartedAt = reservedUsage.window_started_at;
            usage = formatChatUsage(reservedUsage);
        }

        let reply = "";
        let imageUrl = null;
        let videoUrl = null;

        if (imageCommandMatch) {
            const imagePrompt = imageCommandMatch[1].trim();
            const missingImageConfig = [];
            if (!process.env.CF_ACCOUNT_ID) {
                missingImageConfig.push("CF_ACCOUNT_ID");
            }
            if (!process.env.CF_API_TOKEN) {
                missingImageConfig.push("CF_API_TOKEN");
            }
            if (missingImageConfig.length > 0) {
                throw new ImageGenerationError(
                    `Image generation is not configured on this server. Add ${missingImageConfig.join(" and ")} to the hosting environment.`,
                    503
                );
            }

            const cfRes = await fetch(
                `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${process.env.CF_API_TOKEN}`,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({ prompt: imagePrompt })
                }
            );

            const cfData = await cfRes.json();
            if (!cfRes.ok || !cfData.success || !cfData.result?.image) {
                console.error("Cloudflare image error:", cfData.errors || cfData);
                throw new ImageGenerationError(
                    "Cloudflare image generation failed. Check the Cloudflare account ID, API token, Workers AI permissions, and server logs."
                );
            }

            imageUrl = `data:image/png;base64,${cfData.result.image}`;
            reply = `Here is your generated image for: "${imagePrompt}"`;
        } else if (videoCommandMatch) {
            const videoPrompt = videoCommandMatch[1].trim();
            videoUrl = await generateFalVideo(videoPrompt);
            reply = `Here is your generated video for: "${videoPrompt}"`;
        } else {
            const response = await ai.models.generateContent({
                model: "gemini-3.5-flash-lite",
                contents: contents,
                config: {
                    systemInstruction: "Your name is GEMA. You are an advanced AI assistant specializing in coding, programming, and web development. Only state your name or introduce yourself if the user explicitly asks for your name (e.g., 'What is your name?', 'Who are you?'). For normal questions, just answer directly without introducing yourself."
                }
            });
            reply = response.text || "I couldn't generate a response.";
        }

        const savedMessages = [
            ...messages,
            { role: "user", text: userMessage },
            {
                role: "model",
                text: reply,
                ...(imageUrl ? { image: imageUrl } : {}),
                ...(videoUrl ? { video: videoUrl } : {})
            }
        ].slice(-200);

        const title = conversation.title === "New chat"
            ? userMessage.replace(/\s+/g, " ").slice(0, 60)
            : conversation.title;

        const saveResult = await pool.query(
            `UPDATE yes_ai_conversations
             SET title = $1, messages = $2::jsonb, version = version + 1, updated_at = NOW()
             WHERE id = $3 AND user_id = $4 AND version = $5
             RETURNING id`,
            [title, JSON.stringify(savedMessages), conversationId, req.user.id, conversation.version]
        );
        if (saveResult.rows.length === 0) {
            if (reservedWindowStartedAt) {
                await refundChatPrompt(req.user.id, reservedWindowStartedAt).catch(refundError => {
                    console.error("Chat quota refund error:", refundError.message);
                });
                reservedWindowStartedAt = null;
            }
            await recordAdminActivity(req, {
                conversationId,
                eventType,
                outcome: activityOutcome,
                prompt: userMessage,
                errorMessage: "This chat changed in another tab."
            });
            return res.status(409).json({ error: "This chat changed in another tab. Reload it and try again." });
        }
        reservedWindowStartedAt = null;
        activityOutcome = "success";
        activityResponse = reply;
        await recordAdminActivity(req, {
            conversationId,
            eventType,
            outcome: activityOutcome,
            prompt: userMessage,
            response: activityResponse
        });
        return res.json({
            message: reply,
            image: imageUrl,
            video: videoUrl,
            usage,
            conversation: { id: conversationId, title }
        });
    } catch (error) {
        if (reservedWindowStartedAt) {
            await refundChatPrompt(req.user.id, reservedWindowStartedAt).catch(refundError => {
                console.error("Chat quota refund error:", refundError.message);
            });
        }
        console.error("Chat error:", error.message);
        activityError = error instanceof FalVideoError
            ? error.message
            : error instanceof Error
                ? error.message
                : "Unknown chat error.";
        await recordAdminActivity(req, {
            conversationId,
            eventType,
            outcome: activityOutcome,
            prompt: userMessage,
            errorMessage: activityError
        });
        if (error instanceof FalVideoError || error instanceof ImageGenerationError) {
            return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({ error: "Failed to communicate with AI service." });
    }
});

app.post("/api/billing/initialize", requireAuth, async (req, res) => {
    if (req.user.unlimitedChat) {
        return res.status(409).json({ error: "Unlimited chat is already active on your account." });
    }
    if (!process.env.FLW_SECRET_KEY) {
        return res.status(503).json({ error: "Flutterwave key is not configured." });
    }

    const txRef = `yesai-${crypto.randomUUID()}`;
    try {
        await pool.query(
            `INSERT INTO yes_ai_billing_orders (id, user_id, plan_key, amount, currency, tx_ref)
             VALUES ($1, $2, 'lifetime_chat', $3, 'USD', $4)`,
            [crypto.randomUUID(), req.user.id, CHAT_UNLOCK_PRICE_USD, txRef]
        );

        const appUrl = (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
        const response = await fetch("https://api.flutterwave.com/v3/payments", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                tx_ref: txRef,
                amount: CHAT_UNLOCK_PRICE_USD,
                currency: "USD",
                redirect_url: `${appUrl}/checkout-result.html`,
                customer: {
                    email: req.user.email,
                    name: req.user.email.split("@")[0]
                },
                customizations: {
                    title: "YES AI Chat",
                    description: "One-time payment for lifetime unlimited chat access."
                }
            })
        });

        const data = await response.json();
        if (!response.ok || data.status !== "success" || !data.data?.link) {
            await pool.query(
                "UPDATE yes_ai_billing_orders SET status = 'failed', updated_at = NOW() WHERE tx_ref = $1",
                [txRef]
            );
            throw new Error(data.message || "Failed to initialize Flutterwave payment.");
        }

        return res.json({ authorizationUrl: data.data.link });
    } catch (error) {
        console.error("Flutterwave init error:", error.message);
        return res.status(500).json({ error: "Could not start checkout." });
    }
});

app.post("/api/billing/verify-flw", requireAuth, async (req, res) => {
    const transactionId = req.body?.transaction_id;
    if (typeof transactionId !== "string" || !transactionId) {
        return res.status(400).json({ error: "Missing transaction ID." });
    }
    if (!process.env.FLW_SECRET_KEY) {
        return res.status(503).json({ error: "Flutterwave key is not configured." });
    }

    let client;
    let transactionStarted = false;
    try {
        const verifyRes = await fetch(
            `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
            {
                headers: {
                    Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
                    "Content-Type": "application/json"
                }
            }
        );
        const verifyData = await verifyRes.json();
        if (!verifyRes.ok || verifyData.status !== "success" || verifyData.data?.status !== "successful") {
            return res.status(400).json({ error: "Payment was not completed." });
        }

        const tx = verifyData.data;
        if (typeof tx.tx_ref !== "string") {
            return res.status(400).json({ error: "Payment reference is invalid." });
        }

        client = await pool.connect();
        await client.query("BEGIN");
        transactionStarted = true;
        const orderResult = await client.query(
            `SELECT id, plan_key, amount, currency, status, transaction_id
             FROM yes_ai_billing_orders
             WHERE tx_ref = $1 AND user_id = $2
             FOR UPDATE`,
            [tx.tx_ref, req.user.id]
        );
        const order = orderResult.rows[0];
        if (!order) {
            await client.query("ROLLBACK");
            transactionStarted = false;
            return res.status(400).json({ error: "Payment does not belong to this account." });
        }

        if (order.status === "paid") {
            await client.query("ROLLBACK");
            transactionStarted = false;
            if (order.transaction_id === transactionId && order.plan_key === "lifetime_chat") {
                return res.json({
                    success: true,
                    unlimited: true,
                    alreadyProcessed: true
                });
            }
            return res.status(400).json({ error: "This payment order has already been processed." });
        }

        const paidAmount = Number(tx.amount);
        if (order.plan_key !== "lifetime_chat"
            || order.status !== "pending"
            || tx.currency !== order.currency
            || !Number.isFinite(paidAmount)
            || paidAmount < Number(order.amount)) {
            await client.query("ROLLBACK");
            transactionStarted = false;
            return res.status(400).json({ error: "Payment amount, currency, or order status mismatch." });
        }

        await client.query(
            "UPDATE yes_ai_users SET unlimited_chat = TRUE WHERE id = $1",
            [req.user.id]
        );
        await client.query(
            `UPDATE yes_ai_billing_orders
             SET status = 'paid', transaction_id = $1, updated_at = NOW()
             WHERE id = $2`,
            [transactionId, order.id]
        );
        await client.query("COMMIT");
        transactionStarted = false;

        return res.json({ success: true, unlimited: true });
    } catch (error) {
        if (client && transactionStarted) {
            await client.query("ROLLBACK").catch(rollbackError => {
                console.error("Flutterwave verification rollback error:", rollbackError.message);
            });
        }
        console.error("Flutterwave verify error:", error.message);
        return res.status(500).json({ error: "Failed to verify payment." });
    } finally {
        if (client) {
            client.release();
        }
    }
});

if (pool) {
    pool.on("error", error => {
        console.error("Unexpected PostgreSQL pool error:", error.message);
    });
}

app.listen(port, () => {
    console.log(`Chat app running at http://localhost:${port}`);
});
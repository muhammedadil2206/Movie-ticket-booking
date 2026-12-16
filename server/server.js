import express from "express";
import cors from "cors";
import nodemailer from "nodemailer";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import fetch from "node-fetch";
import rateLimit from "express-rate-limit";
import cookieParser from "cookie-parser";
import { createGoogleClient } from "./google.js";

dotenv.config();

const app = express();
// Visitors reach this server through Vercel's /api rewrite and then Render's proxy: two hops, so the
// visitor's own address (used for rate limits) is the second entry from the right.
app.set("trust proxy", 2);
app.use(cors());
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser(process.env.JWT_SECRET));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
app.use(express.static(path.join(__dirname, "../public")));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

const requiredEnv = ["ADMIN_EMAIL", "ADMIN_APP_PASSWORD", "MONGO_URI", "JWT_SECRET"];
requiredEnv.forEach((key) => {
  if (!process.env[key]) {
    console.warn(`⚠️  Missing ${key} in environment variables.`);
  }
});

if (!process.env.MONGO_URI) {
  console.error('❌ MONGO_URI is required in the environment.');
  process.exit(1);
}

if (!process.env.JWT_SECRET) {
  console.error('❌ JWT_SECRET is required in the environment.');
  process.exit(1);
}

const TMDB_API_KEY = process.env.TMDB_API_KEY || "d4787a064f506d5c77cd7de2b0cd91eb";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";

if (!TMDB_API_KEY) {
  console.warn("⚠️ TMDB_API_KEY is not set. Movie listings will fail.");
}

// The website's address: used for links in emails and to send people back after Google sign-in.
const FRONTEND_URL = (process.env.FRONTEND_URL || `http://localhost:${process.env.PORT || 5000}`).replace(/\/+$/, "");

// Keep the server up when the database is unreachable (no crash loop on Render) and retry.
const connectToMongo = () =>
  mongoose
    // MONGO_DB_NAME is optional (e.g. a separate database for local testing).
    .connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000, dbName: process.env.MONGO_DB_NAME || undefined })
    .then(() => console.log("✅ Connected to MongoDB"))
    .catch((error) => {
      console.error("❌ MongoDB connection failed, retrying in 30s:", error.message);
      setTimeout(connectToMongo, 30_000);
    });
connectToMongo();

const DB_STATES = ["disconnected", "connected", "connecting", "disconnecting"];
app.get("/api/health", (req, res) => {
  const database = DB_STATES[mongoose.connection.readyState] || "unknown";
  // Always 200 so Render keeps the server up; "database" says whether MongoDB is reachable.
  res.json({ ok: true, database });
});

const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true, lowercase: true },
  phone: { type: String, default: "" },
  passwordHash: { type: String }, // empty for people who only use Google sign-in
  googleId: { type: String, unique: true, sparse: true },
  usernameLower: { type: String, lowercase: true, unique: true, sparse: true },
  createdAt: { type: Date, default: Date.now },
});

const contactSchema = new mongoose.Schema(
  {
    enquiryType: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, required: true, lowercase: true },
    phone: { type: String },
    preferredDate: { type: String },
    groupSize: { type: String },
    message: { type: String, required: true },
    source: { type: String, default: "website" },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true }
);

const pendingSignupSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true },
    name: { type: String, required: true },
    phone: { type: String },
    passwordHash: { type: String, required: true },
    otp: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

pendingSignupSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 60 });

const notificationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    email: { type: String, required: true, lowercase: true },
    name: { type: String, required: true },
    movieId: { type: String, required: true },
    movieTitle: { type: String, required: true },
    releaseDate: { type: String, default: "TBA" },
  },
  { timestamps: true }
);

// Forgot password: a 6-digit code is emailed; only its hash is kept, for 15 minutes, 5 tries.
const passwordResetSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
passwordResetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// One row per sold seat. The unique index means a seat can only be sold once per showing,
// even when two people pay at the same moment.
const seatSaleSchema = new mongoose.Schema(
  {
    showKey: { type: String, required: true }, // movieId|theatreId|date|time
    seat: { type: String, required: true },
    bookingId: { type: mongoose.Schema.Types.ObjectId, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  },
  { timestamps: true }
);
seatSaleSchema.index({ showKey: 1, seat: 1 }, { unique: true });
const SeatSale = mongoose.model("SeatSale", seatSaleSchema);

// The seat map and prices the seat page shows (rows D-F are premium).
const SEAT_ROWS = { A: 12, B: 12, C: 12, D: 10, E: 10, F: 8 };
const PREMIUM_ROWS = new Set(["D", "E", "F"]);
const SEAT_PRICES = { standard: 95, premium: 145 };
const THEATRE_IDS = new Set(["marina", "citywalk", "palm", "difc", "dubaihills", "bluewaters", "festivalcity"]);
const isSeat = (id) => {
  const match = /^([A-F])([0-9]{1,2})$/.exec(id);
  return Boolean(match) && Number(match[2]) >= 1 && Number(match[2]) <= SEAT_ROWS[match[1]];
};
const seatPrice = (id) => (PREMIUM_ROWS.has(id[0]) ? SEAT_PRICES.premium : SEAT_PRICES.standard);
// Checks which showing is meant; returns its key, or null if anything is off.
const showKeyFor = ({ movieId, theatreId, date, showtime }) => {
  if (!/^[0-9]{1,10}$/.test(String(movieId || ""))) return null;
  if (!THEATRE_IDS.has(theatreId)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return null;
  if (!/^\d{2}:\d{2}$/.test(String(showtime || ""))) return null;
  return `${movieId}|${theatreId}|${date}|${showtime}`;
};

const User = mongoose.model("User", userSchema);
const PasswordReset = mongoose.model("PasswordReset", passwordResetSchema);
const ContactMessage = mongoose.model("ContactMessage", contactSchema);
const PendingSignup = mongoose.model("PendingSignup", pendingSignupSchema);
const NotificationRequest = mongoose.model("NotificationRequest", notificationSchema);

// Sending email. Render's free plan blocks Gmail's SMTP ports, so when BREVO_API_KEY is set every
// email goes through Brevo's web API (HTTPS), as in Shelfmark. Without it (e.g. locally) Gmail is used.
// Both give up after 10 seconds, so a page never waits forever.
const EMAIL_TIMEOUT_MS = 10_000;

const parseAddress = (value = "") => {
  const match = value.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return match ? { name: match[1].replace(/^"|"$/g, ""), email: match[2] } : { name: "", email: value.trim() };
};

const gmailTransport = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.ADMIN_EMAIL,
    pass: process.env.ADMIN_APP_PASSWORD,
  },
  connectionTimeout: EMAIL_TIMEOUT_MS,
  greetingTimeout: EMAIL_TIMEOUT_MS,
  socketTimeout: EMAIL_TIMEOUT_MS,
});

const brevoTransport = {
  async sendMail({ from, to, subject, text, html }) {
    const fromAddress = parseAddress(from);
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": process.env.BREVO_API_KEY,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        // The sender must be confirmed in Brevo (Senders, Domains & Dedicated IPs → Senders).
        sender: {
          name: fromAddress.name || "HeimeShow",
          email: process.env.BREVO_SENDER || fromAddress.email || process.env.ADMIN_EMAIL,
        },
        to: [{ email: to }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Brevo answered ${res.status}: ${body.slice(0, 200)}`);
    }
  },
};

// Resend's web API, as in Shelfmark. RESEND_FROM must be on a domain verified in Resend
// (e.g. HeimeShow <heimeshow@adilitlab.xyz>); with onboarding@resend.dev Resend only delivers
// to the Resend account's own address.
const resendTransport = {
  async sendMail({ from, to, subject, text, html }) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || from,
        to: [to],
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Resend answered ${res.status}: ${body.slice(0, 200)}`);
    }
  },
};

const EMAIL_VIA = process.env.RESEND_API_KEY ? "Resend" : process.env.BREVO_API_KEY ? "Brevo" : "Gmail";
const transporter = { Resend: resendTransport, Brevo: brevoTransport, Gmail: gmailTransport }[EMAIL_VIA];
console.log(`✉️  Emails are sent through ${EMAIL_VIA}.`);

const requireUser = async (req, res) => {
  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ ok: false, error: "Not authenticated." });
    return null;
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (!user) {
      res.status(401).json({ ok: false, error: "User not found." });
      return null;
    }
    return user;
  } catch (error) {
    console.error("Auth check failed", error);
    res.status(401).json({ ok: false, error: "Invalid or expired token." });
    return null;
  }
};

app.get("/api/tmdb/*", rateLimit({ windowMs: 60_000, max: 60 }), async (req, res) => {
  if (!TMDB_API_KEY) {
    return res.status(500).json({ ok: false, error: "TMDB API key missing on server." });
  }

  const pathFragment = req.params[0];
  if (!pathFragment) {
    return res.status(400).json({ ok: false, error: "Missing TMDB path." });
  }

  const search = new URLSearchParams(req.query);
  if (!search.has("api_key")) {
    search.set("api_key", TMDB_API_KEY);
  }

  const upstreamUrl = `${TMDB_BASE_URL}/${pathFragment}${search.size ? `?${search.toString()}` : ""}`;

  try {
    const response = await fetch(upstreamUrl);
    const payload = await response.json();
    if (!response.ok) {
      return res.status(response.status).json(payload);
    }
    res.json(payload);
  } catch (error) {
    console.error("TMDB proxy failed", error);
    res.status(502).json({ ok: false, error: "Unable to reach TMDB." });
  }
});

const OTP_EXPIRY_MS = 10 * 60 * 1000;
const RESET_EXPIRY_MS = 15 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const MIN_PASSWORD_LENGTH = 8;

const generateOtp = () => String(crypto.randomInt(100000, 1000000));
const hashCode = (code) => crypto.createHash("sha256").update(`${process.env.JWT_SECRET}:${code}`).digest("hex");
const sameCode = (code, hash) => {
  const a = Buffer.from(hashCode(String(code).trim()));
  const b = Buffer.from(hash || "");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const isEmail = (value) => typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) && value.length <= 254;

// Anything a visitor typed is escaped before it goes into an email's HTML.
const escapeHtml = (value = "") =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many attempts. Please wait a few minutes and try again." },
});
const emailLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 8,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many emails requested. Please wait a few minutes and try again." },
});

const buildOtpEmail = (name, otp) => `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>HeimeShow OTP</title>
    <style>
      body { margin:0; background:#050505; color:#f7f6f2; font-family:'Montserrat',Arial,sans-serif; }
      .wrapper { max-width:520px; margin:0 auto; padding:32px 24px; background:linear-gradient(160deg, rgba(17,17,17,.95), rgba(32,22,15,.9)); border-radius:24px; border:1px solid rgba(255,206,148,.25); }
      h1 { font-size:24px; letter-spacing:0.12em; text-transform:uppercase; color:#ffd166; margin:0 0 14px; }
      p { color:rgba(247,244,236,.84); line-height:1.7; }
      .otp { margin:24px 0; font-size:34px; letter-spacing:0.35em; text-align:center; color:#ffffff; font-weight:700; }
    </style>
  </head>
  <body>
    <div class="wrapper">
      <h1>Verification Code</h1>
      <p>Hello ${escapeHtml(String(name || "").split(" ")[0]) || "there"},</p>
      <p>Use the six-digit code below to complete your HeimeShow account. The code expires in 10 minutes.</p>
      <div class="otp">${otp}</div>
      <p>If you didn’t request this, you can ignore the email.</p>
      <p style="margin-top:24px;">— HeimeShow Concierge</p>
    </div>
  </body>
</html>`;

const sendOtp = async ({ name, email, otp }) => {
  await transporter.sendMail({
    from: process.env.EMAIL_FROM || `HeimeShow Concierge <${process.env.ADMIN_EMAIL}>`,
    to: email,
    subject: "Your HeimeShow Verification Code",
    text: `Your HeimeShow verification code is ${otp}. It expires in 10 minutes.`,
    html: buildOtpEmail(name, otp),
  });
};

const enquiryTemplate = (fields) => {
  const { enquiryType, name, email, phone, preferredDate, groupSize, message } = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, escapeHtml(value ?? "")])
  );
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>HeimeShow Enquiry</title>
    <style>
      body { margin:0; background:#050505; color:#f7f6f2; font-family:'Montserrat',Arial,sans-serif; }
      .wrapper { padding:32px 24px; max-width:640px; margin:0 auto; background:linear-gradient(160deg, rgba(17,17,17,.95), rgba(37,28,19,.9)); border:1px solid rgba(255,206,148,.25); border-radius:24px; }
      h1 { font-size:24px; margin:0 0 16px; letter-spacing:0.08em; text-transform:uppercase; color:#ffd166; }
      p { color:rgba(247,244,236,.88); line-height:1.7; margin:0; }
      .meta { margin:24px 0; border-top:1px solid rgba(255,206,148,.25); border-bottom:1px solid rgba(255,206,148,.25); padding:16px 0; display:grid; gap:12px; }
      .meta div { display:flex; justify-content:space-between; font-size:14px; color:rgba(247,244,236,.9); }
      .meta span:first-child { text-transform:uppercase; letter-spacing:0.06em; color:rgba(255,214,166,.9); }
      .message { margin-top:24px; font-size:15px; line-height:1.7; white-space:pre-wrap; color:#ffffff; }
      .cta { margin-top:32px; text-align:center; }
      .cta a { display:inline-block; padding:12px 28px; border-radius:999px; background:linear-gradient(135deg,#ff8c1a,#ffd166); color:#100a03; font-weight:700; text-decoration:none; letter-spacing:0.04em; }
    </style>
  </head>
  <body>
    <div class="wrapper">
      <h1>New HeimeShow Enquiry</h1>
      <p>Someone submitted an enquiry via the website. Details below:</p>
      <div class="meta">
        <div><span>Enquiry Type</span><span>${enquiryType}</span></div>
        <div><span>Name</span><span>${name}</span></div>
        <div><span>Email</span><span>${email}</span></div>
        <div><span>Phone</span><span>${phone || "N/A"}</span></div>
        <div><span>Preferred Date</span><span>${preferredDate || "N/A"}</span></div>
        <div><span>Group Size</span><span>${groupSize || "N/A"}</span></div>
      </div>
      <div class="message">${message.replace(/\n/g, "<br />")}</div>
      <div class="cta"><a href="mailto:${email}" target="_blank" rel="noopener">Reply to ${name}</a></div>
    </div>
  </body>
</html>`;
};

const signToken = (user) =>
  jwt.sign(
    {
      sub: user._id.toString(),
      email: user.email,
    },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );

const sanitizeUser = (user) => ({
  id: user._id.toString(),
  name: user.name,
  email: user.email,
  phone: user.phone,
  createdAt: user.createdAt,
});

const extractToken = (req) => {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  return null;
};

app.post("/api/signup/request", emailLimiter, async (req, res) => {
  const { name, email, phone, password } = req.body || {};

  if (!name || !email || !password) {
    return res.status(400).json({ ok: false, error: "Name, email, and password are required." });
  }
  if (!isEmail(email)) {
    return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
  }
  if (String(password).length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      return res.status(409).json({
        ok: false,
        error: "An account with that email already exists. Sign in, or use “Forgot password?” to set a new password.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const otp = generateOtp();

    await sendOtp({ name, email: normalizedEmail, otp });

    await PendingSignup.findOneAndUpdate(
      { email: normalizedEmail },
      {
        name,
        phone: phone || "",
        passwordHash,
        otp: hashCode(otp),
        attempts: 0,
        expiresAt: new Date(Date.now() + OTP_EXPIRY_MS),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    res.json({ ok: true, message: "Verification code sent." });
  } catch (error) {
    console.error("OTP email failed", error);
    res.status(500).json({ ok: false, error: "Unable to send verification code." });
  }
});

app.post("/api/signup/verify", authLimiter, async (req, res) => {
  const { email, otp } = req.body || {};
  if (!email || !otp) {
    return res.status(400).json({ ok: false, error: "Email and OTP are required." });
  }

  try {
    const normalizedEmail = String(email).trim().toLowerCase();
    const submittedOtp = String(otp).trim();

    const pending = await PendingSignup.findOne({ email: normalizedEmail });

    if (!pending) {
      return res.status(400).json({ ok: false, error: "OTP expired or invalid." });
    }

    if (pending.expiresAt.getTime() < Date.now()) {
      await PendingSignup.deleteOne({ email: normalizedEmail });
      return res.status(400).json({ ok: false, error: "OTP expired or invalid." });
    }

    if (pending.attempts >= MAX_CODE_ATTEMPTS) {
      await PendingSignup.deleteOne({ email: normalizedEmail });
      return res.status(400).json({ ok: false, error: "Too many wrong codes. Please request a new code." });
    }

    if (!sameCode(submittedOtp, pending.otp)) {
      await PendingSignup.updateOne({ email: normalizedEmail }, { $inc: { attempts: 1 } });
      return res.status(400).json({ ok: false, error: "OTP expired or invalid." });
    }

    let user = await User.findOne({ email: normalizedEmail });

    try {
      if (user) {
        if (!user.usernameLower) {
          user.usernameLower = normalizedEmail;
          await user.save();
        }
        console.log("User already exists:", user.email);
      }

      if (!user) {
        console.log("Creating new user:", normalizedEmail);
        const fallbackPasswordHash = pending.passwordHash || (await bcrypt.hash(Math.random().toString(36), 12));
        user = await User.create({
          name: pending.name || "HeimeShow Guest",
          email: normalizedEmail,
          phone: pending.phone || "",
          passwordHash: fallbackPasswordHash,
          usernameLower: normalizedEmail,
        });
      }

      if (!user || !user._id) {
        console.error("User creation returned null or missing _id for", normalizedEmail);
        return res.status(500).json({ ok: false, error: "Unable to create user." });
      }

      await PendingSignup.deleteOne({ email: normalizedEmail });

      const token = signToken(user);
      console.log("✅ Signup verified successfully:", normalizedEmail);
      return res.status(200).json({ ok: true, message: "Signup verified", token, user: sanitizeUser(user) });
    } catch (err) {
      console.error("Signup verify failed Error:", err);
      return res.status(500).json({ ok: false, error: "Unable to create user." });
    }

  } catch (error) {
    console.error("Signup verify failed:", error);
    res.status(500).json({ ok: false, error: "Unable to verify the code." });
  }
});

app.post("/api/signin", authLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ ok: false, error: "Email and password are required." });
  }

  try {
    const user = await User.findOne({ email: String(email).trim().toLowerCase() });
    if (!user) {
      return res.status(400).json({ ok: false, error: "Invalid email or password." });
    }
    if (!user.passwordHash) {
      return res.status(400).json({
        ok: false,
        error: "This account uses Google sign-in. Continue with Google, or use “Forgot password?” to add a password.",
      });
    }

    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) {
      return res.status(400).json({ ok: false, error: "Invalid email or password." });
    }

    const token = signToken(user);
    res.json({ ok: true, token, user: sanitizeUser(user) });
  } catch (error) {
    console.error("Sign in failed", error);
    res.status(500).json({ ok: false, error: "Unable to sign in." });
  }
});

// ---- Forgot password: email a 6-digit code, then set a new password with it ----
const buildResetEmail = (name, code) => `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Reset your HeimeShow password</title>
    <style>
      body { margin:0; background:#050505; color:#f7f6f2; font-family:'Montserrat',Arial,sans-serif; }
      .wrapper { max-width:520px; margin:0 auto; padding:32px 24px; background:linear-gradient(160deg, rgba(17,17,17,.95), rgba(32,22,15,.9)); border-radius:24px; border:1px solid rgba(255,206,148,.25); }
      h1 { font-size:24px; letter-spacing:0.12em; text-transform:uppercase; color:#ffd166; margin:0 0 14px; }
      p { color:rgba(247,244,236,.84); line-height:1.7; }
      .otp { margin:24px 0; font-size:34px; letter-spacing:0.35em; text-align:center; color:#ffffff; font-weight:700; }
    </style>
  </head>
  <body>
    <div class="wrapper">
      <h1>Password Reset</h1>
      <p>Hello ${escapeHtml(String(name || "").split(" ")[0]) || "there"},</p>
      <p>Use this code on the HeimeShow sign-in page to choose a new password. It expires in 15 minutes.</p>
      <div class="otp">${code}</div>
      <p>If you didn’t ask to reset your password, you can ignore this email; your password stays the same.</p>
      <p style="margin-top:24px;">— HeimeShow Concierge</p>
    </div>
  </body>
</html>`;

const RESET_SENT = "If an account exists for that email, we’ve sent a 6-digit reset code. Check your inbox and spam folder.";

app.post("/api/password/forgot", emailLimiter, async (req, res) => {
  const { email } = req.body || {};
  if (!isEmail(email)) {
    return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
  }
  const normalizedEmail = email.trim().toLowerCase();
  try {
    const user = await User.findOne({ email: normalizedEmail });
    // Same answer whether or not the account exists, so nobody can test which emails are registered.
    if (!user) return res.json({ ok: true, message: RESET_SENT });

    const existing = await PasswordReset.findOne({ email: normalizedEmail });
    if (existing && Date.now() - existing.updatedAt.getTime() < 60_000) {
      return res.status(429).json({ ok: false, error: "A code was just sent. Please wait a minute before asking for another." });
    }

    const code = generateOtp();
    await transporter.sendMail({
      from: process.env.EMAIL_FROM || `HeimeShow Concierge <${process.env.ADMIN_EMAIL}>`,
      to: normalizedEmail,
      subject: "Your HeimeShow password reset code",
      text: `Your HeimeShow password reset code is ${code}. It expires in 15 minutes. If you didn't ask for this, ignore this email.`,
      html: buildResetEmail(user.name, code),
    });
    await PasswordReset.findOneAndUpdate(
      { email: normalizedEmail },
      { codeHash: hashCode(code), attempts: 0, expiresAt: new Date(Date.now() + RESET_EXPIRY_MS) },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ok: true, message: RESET_SENT });
  } catch (error) {
    console.error("Password reset email failed", error);
    res.status(500).json({ ok: false, error: "Unable to send the reset code. Please try again shortly." });
  }
});

app.post("/api/password/reset", authLimiter, async (req, res) => {
  const { email, code, password } = req.body || {};
  if (!isEmail(email) || !code || !password) {
    return res.status(400).json({ ok: false, error: "Email, code and new password are required." });
  }
  if (String(password).length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  const normalizedEmail = email.trim().toLowerCase();
  const invalid = () => res.status(400).json({ ok: false, error: "That code is invalid or has expired. Request a new one." });
  try {
    const reset = await PasswordReset.findOne({ email: normalizedEmail });
    if (!reset || reset.expiresAt.getTime() < Date.now()) return invalid();
    if (reset.attempts >= MAX_CODE_ATTEMPTS) {
      await PasswordReset.deleteOne({ email: normalizedEmail });
      return res.status(400).json({ ok: false, error: "Too many wrong codes. Please request a new code." });
    }
    if (!sameCode(code, reset.codeHash)) {
      await PasswordReset.updateOne({ email: normalizedEmail }, { $inc: { attempts: 1 } });
      return invalid();
    }
    const user = await User.findOne({ email: normalizedEmail });
    if (!user) return invalid();

    user.passwordHash = await bcrypt.hash(String(password), 12);
    await user.save();
    await PasswordReset.deleteOne({ email: normalizedEmail });
    res.json({ ok: true, message: "Password updated. You’re signed in.", token: signToken(user), user: sanitizeUser(user) });
  } catch (error) {
    console.error("Password reset failed", error);
    res.status(500).json({ ok: false, error: "Unable to reset the password. Please try again." });
  }
});

// ---- Continue with Google (same flow as Shelfmark) ----
const google =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI
    ? createGoogleClient({
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        redirectUri: process.env.GOOGLE_REDIRECT_URI,
      })
    : null;
const GOOGLE_COOKIE = "g_oauth";
const GOOGLE_PATH = "/api/auth/google";
const googleFailed = (res, reason) => res.redirect(303, `${FRONTEND_URL}/auth.html?error=${reason}`);

// Which ways to sign in are switched on (the page hides Google until it is set up).
app.get("/api/auth/options", (req, res) => {
  res.json({ ok: true, google: Boolean(google), password: true });
});

app.get("/api/auth/google", rateLimit({ windowMs: 15 * 60_000, max: 30 }), (req, res) => {
  if (!google) return googleFailed(res, "google_unavailable");
  const { url, state, nonce, verifier } = google.start();
  res.cookie(GOOGLE_COOKIE, JSON.stringify({ state, nonce, verifier }), {
    httpOnly: true,
    secure: req.secure,
    sameSite: "lax",
    signed: true,
    path: GOOGLE_PATH,
    maxAge: 10 * 60_000,
  });
  res.redirect(303, url);
});

app.get("/api/auth/google/callback", async (req, res) => {
  let saved = null;
  try {
    saved = JSON.parse(req.signedCookies?.[GOOGLE_COOKIE] || "null");
  } catch {
    saved = null;
  }
  res.clearCookie(GOOGLE_COOKIE, { path: GOOGLE_PATH });
  if (!google) return googleFailed(res, "google_unavailable");
  if (req.query.error) return googleFailed(res, "google_cancelled");
  if (!saved || typeof req.query.state !== "string" || req.query.state !== saved.state || typeof req.query.code !== "string") {
    console.warn("Google sign-in failed: state mismatch");
    return googleFailed(res, "google_failed");
  }
  try {
    const profile = await google.finish({ code: req.query.code, verifier: saved.verifier, nonce: saved.nonce });
    if (!profile.email || !profile.emailVerified) return googleFailed(res, "google_email_unverified");
    const email = profile.email.toLowerCase();
    let user = await User.findOne({ $or: [{ googleId: profile.sub }, { email }] });
    if (!user) {
      user = await User.create({ name: profile.name || email.split("@")[0], email, googleId: profile.sub });
    } else if (!user.googleId) {
      // Google has confirmed this email, so link it to the existing email + password account.
      user.googleId = profile.sub;
      await user.save();
    }
    // The token goes in the #fragment, which browsers never send to any server.
    res.redirect(303, `${FRONTEND_URL}/auth.html#token=${encodeURIComponent(signToken(user))}`);
  } catch (error) {
    console.error("Google sign-in failed:", error.message);
    googleFailed(res, "google_failed");
  }
});

app.get("/api/me", async (req, res) => {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ ok: false, error: "Not authenticated." });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (!user) {
      return res.status(401).json({ ok: false, error: "User not found." });
    }

    res.json({ ok: true, user: sanitizeUser(user) });
  } catch (error) {
    console.error("Token verification failed", error);
    res.status(401).json({ ok: false, error: "Invalid or expired token." });
  }
});

app.post("/api/enquiry", emailLimiter, async (req, res) => {
  let { enquiryType, name, email, phone, preferredDate, groupSize, message, metadata = {} } = req.body || {};

  if (!enquiryType || !name || !email || !message) {
    return res.status(400).json({ ok: false, error: "Missing required fields." });
  }
  if (!isEmail(email)) {
    return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
  }

  // A ticket booking belongs to the signed-in member, so it shows in their account.
  let bookingUser = null;
  if (enquiryType === "Ticket Payment") {
    bookingUser = await requireUser(req, res);
    if (!bookingUser) return;
    email = bookingUser.email;
    name = bookingUser.name || name;
    if (!metadata || typeof metadata !== "object") metadata = {};

    const showKey = showKeyFor({
      movieId: metadata.movieId,
      theatreId: metadata.theatreId,
      date: metadata.dateIso,
      showtime: metadata.showtime,
    });
    const seats = Array.isArray(metadata.seats) ? [...new Set(metadata.seats.map(String))] : [];
    if (!showKey) {
      return res.status(400).json({ ok: false, error: "That showing isn’t valid. Please choose your showtime again." });
    }
    if (!seats.length || seats.length > 10 || !seats.every(isSeat)) {
      return res.status(400).json({ ok: false, error: "Please choose between 1 and 10 valid seats." });
    }
    // The price is worked out here, not taken from the page.
    metadata = { ...metadata, seats, total: seats.reduce((sum, id) => sum + seatPrice(id), 0), showKey };

    const bookingId = new mongoose.Types.ObjectId();
    try {
      await SeatSale.insertMany(
        seats.map((seat) => ({ showKey, seat, bookingId, userId: bookingUser._id })),
        { ordered: true }
      );
    } catch (error) {
      await SeatSale.deleteMany({ bookingId });
      if (error?.code === 11000 || error?.writeErrors) {
        const taken = (await SeatSale.find({ showKey, seat: { $in: seats } }).lean()).map((row) => row.seat);
        return res.status(409).json({
          ok: false,
          error: `Sorry, ${taken.join(", ") || "one of your seats"} ${taken.length === 1 ? "was" : "were"} just booked by someone else. Please pick other seats.`,
          taken,
        });
      }
      console.error("Seat reservation failed", error);
      return res.status(500).json({ ok: false, error: "Unable to reserve your seats. Please try again." });
    }
    metadata.bookingId = bookingId;
  }

  const plainBody = `Type: ${enquiryType}
Name: ${name}
Email: ${email}
Phone: ${phone || "N/A"}
Preferred Date: ${preferredDate || "N/A"}
Group Size: ${groupSize || "N/A"}

Message:
${message}
`;

  try {
    let source = "website";
    if (req.headers.referer) {
      try {
        source = new URL(req.headers.referer).pathname || "website";
      } catch (parseError) {
        source = "website";
      }
    }

    const stored = await ContactMessage.create({
      ...(bookingUser ? { _id: metadata.bookingId } : {}),
      enquiryType,
      name,
      email,
      phone: phone || "",
      preferredDate: preferredDate || "",
      groupSize: groupSize || "",
      message,
      source,
      metadata: bookingUser ? { ...metadata, bookingId: undefined, userId: bookingUser._id.toString() } : req.body.metadata || null,
    });

    // A booking is kept even if an email fails to send; the member still sees it in their account.
    const sendMail = (options) =>
      bookingUser
        ? transporter.sendMail(options).catch((error) => console.error("Booking email failed:", error.message))
        : transporter.sendMail(options);

    await sendMail({
      from: process.env.EMAIL_FROM || `HeimeShow Concierge <${process.env.ADMIN_EMAIL}>`,
      to: process.env.ADMIN_EMAIL,
      subject: `HeimeShow Enquiry: ${enquiryType}`,
      text: plainBody,
      html: enquiryTemplate({ enquiryType, name, email, phone, preferredDate, groupSize, message }),
    });

    if (enquiryType === 'Ticket Payment' && email) {
      const safe = (value) => escapeHtml(value);
      const {
        movieTitle = 'HeimeShow Feature',
        theatreName = 'HeimeShow Theatre',
        showtime = 'TBA',
        dateReadable = preferredDate || 'TBA',
        seats = [],
        total = '—',
        format: formatLabel = 'Premium Experience',
        method: paymentMethod = 'Card',
      } = metadata;

      const qrData = encodeURIComponent(
        `HeimeShow Booking | ${movieTitle} | ${theatreName} | ${dateReadable} ${showtime} | Seats: ${Array.isArray(seats) ? seats.join(', ') : seats}`
      );

      const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=140x140&data=${qrData}`;

      const detailHtml = `
        <p><strong>Movie:</strong> ${safe(movieTitle)}</p>
        <p><strong>Theatre:</strong> ${safe(theatreName)}</p>
        <p><strong>Date:</strong> ${safe(dateReadable)}</p>
        <p><strong>Showtime:</strong> ${safe(showtime)}</p>
        <p><strong>Format:</strong> ${safe(formatLabel)}</p>
        <p><strong>Seats:</strong> ${safe(Array.isArray(seats) ? seats.join(', ') : seats || '—')}</p>
        <p><strong>Total:</strong> AED ${safe(total)}</p>
        <p><strong>Payment Method:</strong> ${safe(paymentMethod)}</p>
      `;

      const invoiceHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Your HeimeShow Booking</title>
    <style>
      body { margin:0; background:#050505; color:#f7f6f2; font-family:'Montserrat',Arial,sans-serif; }
      .wrap { max-width:600px; margin:0 auto; padding:34px 28px; background:linear-gradient(160deg, rgba(18,18,18,.96), rgba(40,26,18,.9)); border-radius:28px; border:1px solid rgba(255,214,102,.25); }
      h1 { font-size:24px; text-transform:uppercase; letter-spacing:.14em; color:#ffd166; margin:0 0 18px; }
      .summary { margin:24px 0; border:1px solid rgba(255,214,102,.25); border-radius:18px; padding:18px; background:rgba(12,12,12,.85); color:#ffffff; }
      .summary p { margin:0 0 10px; color:#ffffff; }
      .qr { display:flex; align-items:center; gap:18px; margin-top:24px; padding:14px 16px; border:1px solid rgba(255,214,102,.25); border-radius:16px; background:rgba(12,12,12,.75); }
      .qr img { width:120px; height:120px; border-radius:14px; }
      .cta { margin-top:26px; display:inline-block; padding:12px 28px; border-radius:999px; background:linear-gradient(135deg,#ff8c1a,#ffd166); color:#120a04; font-weight:700; letter-spacing:.08em; text-decoration:none; }
    </style>
  </head>
  <body>
    <div class="wrap">
      <h1>Booking Confirmed</h1>
      <p>Hi ${safe(name || 'Guest')},</p>
      <p>Thank you for securing your seats at HeimeShow. Our concierge will ring you shortly to finalise hospitality preferences and arrival timing.</p>
      <div class="summary">
        ${detailHtml}
      </div>
      <div class="qr">
        <img src="${qrUrl}" alt="HeimeShow QR" />
        <p style="margin:0; color:rgba(247,244,236,.78);">Present this QR code at the concierge lounge for express check-in.</p>
      </div>
      <p>For any adjustments WhatsApp +971 52 902 1184 or reply to this email.</p>
      <a class="cta" href="${FRONTEND_URL}/account.html">View My Booking</a>
      <p style="margin-top:26px; font-size:13px; color:rgba(247,244,236,.55);">HeimeShow Concierge · Dubai Marina</p>
    </div>
  </body>
</html>`;

      await sendMail({
        from: process.env.EMAIL_FROM || `HeimeShow Concierge <${process.env.ADMIN_EMAIL}>`,
        to: email,
        subject: 'Your HeimeShow Booking Receipt',
        text: message,
        html: invoiceHtml,
      });
    }

    res.json({ ok: true, enquiryId: stored._id, reference: stored._id.toString().slice(-6).toUpperCase() });
  } catch (error) {
    if (bookingUser && metadata.bookingId) {
      await SeatSale.deleteMany({ bookingId: metadata.bookingId }).catch(() => {});
    }
    console.error("Enquiry email failed", error);
    res.status(500).json({ ok: false, error: "Email failed." });
  }
});

async function fetchFromTmdb(endpoint, params = {}) {
  const url = new URL(`${TMDB_BASE_URL}${endpoint}`);
  url.searchParams.set("api_key", TMDB_API_KEY);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, value);
    }
  });

  const response = await fetch(url.toString(), {
    headers: {
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const message = `TMDB request failed (${response.status})`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  return response.json();
}

app.get('/api/movies/now-playing', async (req, res) => {
  try {
    const page = Number.parseInt(req.query.page, 10) || 1;
    const region = req.query.region || 'AE';
    const data = await fetchFromTmdb('/movie/now_playing', {
      language: 'en-US',
      page,
      region,
    });
    res.json(data);
  } catch (error) {
    console.error('Now playing fetch failed', error);
    res.status(error.status || 500).json({ ok: false, error: 'Unable to load now playing titles.' });
  }
});

app.get('/api/movies/coming-soon', async (req, res) => {
  try {
    const page = Number.parseInt(req.query.page, 10) || 1;
    const region = req.query.region || 'AE';
    const data = await fetchFromTmdb('/movie/upcoming', {
      language: 'en-US',
      page,
      region,
    });
    res.json(data);
  } catch (error) {
    console.error('Upcoming fetch failed', error);
    res.status(error.status || 500).json({ ok: false, error: 'Unable to load upcoming titles.' });
  }
});

app.get('/api/movies/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const data = await fetchFromTmdb(`/movie/${id}`, {
      language: 'en-US',
      append_to_response: 'credits,videos,release_dates,similar,watch/providers',
    });
    res.json(data);
  } catch (error) {
    console.error('Movie detail fetch failed', error);
    res.status(error.status || 500).json({ ok: false, error: 'Unable to load that feature.' });
  }
});

// Seats already sold for one showing (the seat page greys them out).
app.get("/api/seats", rateLimit({ windowMs: 60_000, limit: 60 }), async (req, res) => {
  const showKey = showKeyFor({
    movieId: req.query.movieId,
    theatreId: req.query.theatreId,
    date: req.query.date,
    showtime: req.query.showtime,
  });
  if (!showKey) return res.status(400).json({ ok: false, error: "Unknown showing." });
  try {
    const rows = await SeatSale.find({ showKey }).select("seat -_id").lean();
    res.json({ ok: true, taken: rows.map((row) => row.seat) });
  } catch (error) {
    console.error("Seat lookup failed", error);
    res.status(500).json({ ok: false, error: "Unable to load seat availability." });
  }
});

// The signed-in member's ticket bookings, newest first (shown on the account page).
app.get("/api/bookings", async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    const rows = await ContactMessage.find({
      enquiryType: "Ticket Payment",
      $or: [{ "metadata.userId": user._id.toString() }, { email: user.email }],
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const bookings = rows.map((row) => ({
      id: row._id.toString(),
      reference: row._id.toString().slice(-6).toUpperCase(),
      movieId: row.metadata?.movieId || "",
      movieTitle: row.metadata?.movieTitle || "HeimeShow Feature",
      theatreName: row.metadata?.theatreName || "",
      dateIso: row.metadata?.dateIso || row.preferredDate || "",
      dateReadable: row.metadata?.dateReadable || row.preferredDate || "",
      showtime: row.metadata?.showtime || "",
      format: row.metadata?.format || "",
      seats: Array.isArray(row.metadata?.seats) ? row.metadata.seats : [],
      total: row.metadata?.total ?? null,
      method: row.metadata?.method || "",
      createdAt: row.createdAt,
    }));
    res.json({ ok: true, bookings });
  } catch (error) {
    console.error("Bookings lookup failed", error);
    res.status(500).json({ ok: false, error: "Unable to load your bookings." });
  }
});

app.post('/api/notify', emailLimiter, async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;

  const { movieId, movieTitle, releaseDate } = req.body || {};
  if (!movieId || !movieTitle) {
    return res.status(400).json({ ok: false, error: 'Movie details are required.' });
  }

  try {
    await NotificationRequest.create({
      userId: user._id,
      email: user.email,
      name: user.name,
      movieId,
      movieTitle,
      releaseDate: releaseDate || 'TBA',
    });

    const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>HeimeShow Premiere Alert</title>
    <style>
      body { margin:0; background:#050505; color:#f7f6f2; font-family:'Montserrat',Arial,sans-serif; }
      .wrap { max-width: 560px; margin:0 auto; padding:32px 26px; background:linear-gradient(160deg, rgba(18,18,18,.96), rgba(40,26,18,.92)); border-radius:28px; border:1px solid rgba(255,214,102,.24); }
      h1 { font-size:24px; text-transform:uppercase; letter-spacing:.16em; color:#ffd166; margin:0 0 18px; }
      p { line-height:1.7; color:rgba(247,244,236,.85); }
      .cta { margin-top:24px; display:inline-block; padding:12px 28px; border-radius:999px; background:linear-gradient(135deg,#ff8c1a,#ffd166); color:#120a04; font-weight:700; letter-spacing:.08em; text-decoration:none; }
    </style>
  </head>
  <body>
    <div class="wrap">
      <h1>Premiere Alert Set</h1>
      <p>Hi ${escapeHtml((user.name || '').split(' ')[0]) || 'there'},</p>
      <p>We’ll notify you the moment <strong>${escapeHtml(movieTitle)}</strong> opens at HeimeShow Dubai${releaseDate ? ` – currently slated for <strong>${escapeHtml(releaseDate)}</strong>` : ''}.</p>
      <p>Expect a tailored concierge invite with lounge availability, hospitality pairings, and early-access seat maps.</p>
      <a class="cta" href="${FRONTEND_URL}/now-showing.html">View Current Lineup</a>
      <p style="margin-top:32px; font-size:13px; color:rgba(247,244,236,.55);">HeimeShow Concierge · Dubai Marina · +971 52 902 1184</p>
    </div>
  </body>
</html>`;

    await transporter.sendMail({
      from: process.env.EMAIL_FROM || `HeimeShow Concierge <${process.env.ADMIN_EMAIL}>`,
      to: user.email,
      subject: `We’ll alert you when ${String(movieTitle).slice(0, 120)} premieres`,
      text: `We will notify you when ${movieTitle} premieres in Dubai. Current target: ${releaseDate || 'TBA'}.`,
      html,
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('Notify request failed', error);
    res.status(500).json({ ok: false, error: 'Unable to schedule notification.' });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`🚀 HeimeShow API listening on port ${PORT}`);
});

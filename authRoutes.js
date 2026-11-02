const express = require("express");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const pool = require("./db");
const { signToken, requireAuth } = require("./auth");

const router = express.Router();

// Brute-force protection: 20 attempts / 15 min per IP on login+register
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many attempts, try again later" },
});

const USERNAME_RE = /^[a-zA-Z0-9_.]{3,30}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const BCRYPT_ROUNDS = 12;

// Used so login takes similar time whether or not the user exists
const DUMMY_HASH = bcrypt.hashSync("dummy-password", BCRYPT_ROUNDS);

const publicUser = (u) => ({
  id: u.id,
  username: u.username,
  email: u.email,
  created_at: u.created_at,
});

// POST /auth/register  { username, email, password }
router.post("/register", authLimiter, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim();
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();
    const password = String(req.body.password || "");

    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({
        error: 'Username must be 3-30 characters: letters, digits, "_" or "."',
      });
    }
    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ error: "Invalid email address" });
    }
    if (password.length < 8 || password.length > 72) {
      // bcrypt ignores everything past 72 bytes
      return res
        .status(400)
        .json({ error: "Password must be 8-72 characters" });
    }

    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const { rows } = await pool.query(
      `INSERT INTO users (username, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, username, email, created_at`,
      [username, email, hash],
    );
    const user = rows[0];
    res.status(201).json({ token: signToken(user.id), user: publicUser(user) });
  } catch (err) {
    if (err.code === "23505") {
      return res
        .status(409)
        .json({ error: "Username or email already exists" });
    }
    next(err);
  }
});

// POST /auth/login  { identifier, password }   (identifier = username OR email)
router.post("/login", authLimiter, async (req, res, next) => {
  try {
    const identifier = String(req.body.identifier || "").trim();
    const password = String(req.body.password || "");
    if (!identifier || !password) {
      return res
        .status(400)
        .json({ error: "identifier and password are required" });
    }

    const { rows } = await pool.query(
      `SELECT id, username, email, created_at, password_hash
       FROM users
       WHERE LOWER(username) = LOWER($1) OR email = LOWER($1)
       LIMIT 1`,
      [identifier],
    );
    const user = rows[0];

    const ok = await bcrypt.compare(
      password,
      user?.password_hash || DUMMY_HASH,
    );
    if (!user || !user.password_hash || !ok) {
      return res
        .status(401)
        .json({ error: "Wrong username/email or password" });
    }

    res.json({ token: signToken(user.id), user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

// GET /auth/me  -> current user (used by the app to restore a session)
router.get("/me", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, username, email, created_at FROM users WHERE id = $1`,
      [req.user.id],
    );
    if (!rows.length)
      return res.status(401).json({ error: "User no longer exists" });
    res.json({ user: publicUser(rows[0]) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

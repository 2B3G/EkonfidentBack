require("dotenv").config();
const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const pool = require("./db");

const app = express();
app.use(cors());
app.use(express.json());

// ---------- Photo upload setup ----------
const UPLOAD_DIR = path.join(__dirname, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MIME_EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      cb(null, unique + MIME_EXT[file.mimetype]);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    if (MIME_EXT[file.mimetype]) return cb(null, true);
    cb(new Error("Only JPEG, PNG or WebP images are allowed"));
  },
});

app.use("/uploads", express.static(UPLOAD_DIR));

// ---------- Helpers ----------
const normalizePlate = (p) => String(p).toUpperCase().replace(/[\s-]/g, "");

const withPhotoUrl = (req, row) => ({
  ...row,
  photo_url: `${req.protocol}://${req.get("host")}/${process.platform == "linux" ? "ekonfident/" : ""}uploads/${row.photo_path}`,
});

const removeFile = (file) => {
  if (file) fs.unlink(file.path, () => {});
};

// ---------- USERS ----------

// Register: { login, password }
app.post("/register", async (req, res, next) => {
  try {
    const login = String(req.body.login || "").trim();
    const password = String(req.body.password || "");
    if (!login || !password) {
      return res.status(400).json({ error: "login and password are required" });
    }
    const { rows } = await pool.query(
      `INSERT INTO users (username, password) VALUES ($1, $2)
       RETURNING id, username AS login`,
      [login, password],
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === "23505")
      return res.status(409).json({ error: "Login already taken" });
    next(err);
  }
});

// Login: { login, password }
app.post("/login", async (req, res, next) => {
  try {
    const login = String(req.body.login || "").trim();
    const password = String(req.body.password || "");
    const { rows } = await pool.query(
      `SELECT id, username AS login FROM users WHERE username = $1 AND password = $2`,
      [login, password],
    );
    if (!rows.length)
      return res.status(401).json({ error: "Wrong login or password" });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// Check if a user exists: GET /users/exists?username=bob  or  ?email=bob@x.com
// (declared before /users/:id so "exists" isn't treated as an id)
app.get("/users/exists", async (req, res, next) => {
  try {
    const { username, email } = req.query;
    if (!username && !email) {
      return res
        .status(400)
        .json({ error: "Provide username or email as a query parameter" });
    }
    const { rows } = await pool.query(
      `SELECT id FROM users
       WHERE ($1::text IS NOT NULL AND username = $1)
          OR ($2::text IS NOT NULL AND email = $2)
       LIMIT 1`,
      [username || null, email ? email.toLowerCase() : null],
    );
    res.json({ exists: rows.length > 0, id: rows[0]?.id ?? null });
  } catch (err) {
    next(err);
  }
});

// Get a user's data
app.get("/users/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id))
      return res.status(400).json({ error: "Invalid user id" });

    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.created_at,
              COUNT(c.id)::int AS comment_count
       FROM users u
       LEFT JOIN comments c ON c.user_id = u.id
       WHERE u.id = $1
       GROUP BY u.id`,
      [id],
    );
    if (!rows.length) return res.status(404).json({ error: "User not found" });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// ---------- COMMENTS ----------

// Add a comment (multipart/form-data; photo field name: "photo")
app.post("/comments", upload.single("photo"), async (req, res, next) => {
  try {
    const { user_id, comment, license_plate, latitude, longitude } = req.body;
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);

    if (
      !user_id ||
      !comment ||
      !license_plate ||
      Number.isNaN(lat) ||
      Number.isNaN(lng)
    ) {
      removeFile(req.file);
      return res.status(400).json({
        error:
          "user_id, comment, license_plate, latitude and longitude are required",
      });
    }
    if (!req.file) {
      return res.status(400).json({ error: "photo is required" });
    }

    const { rows } = await pool.query(
      `INSERT INTO comments (user_id, comment, license_plate, latitude, longitude, photo_path)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        user_id,
        comment.trim(),
        normalizePlate(license_plate),
        lat,
        lng,
        req.file.filename,
      ],
    );
    res.status(201).json(withPhotoUrl(req, rows[0]));
  } catch (err) {
    removeFile(req.file);
    if (err.code === "23503")
      return res.status(404).json({ error: "User not found" });
    next(err);
  }
});

// Get comments, newest first. Optional filters: ?license_plate= (partial match, e.g. "WZ12")  ?user_id=  ?limit=  ?offset=
app.get("/comments", async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const offset = parseInt(req.query.offset, 10) || 0;
    const plate = req.query.license_plate
      ? normalizePlate(req.query.license_plate)
      : null;
    const userId = req.query.user_id ? parseInt(req.query.user_id, 10) : null;

    const { rows } = await pool.query(
      `SELECT c.*, u.username
       FROM comments c
       JOIN users u ON u.id = c.user_id
       WHERE ($1::text IS NULL OR strpos(c.license_plate, $1) > 0)
         AND ($2::int  IS NULL OR c.user_id = $2)
       ORDER BY c.created_at DESC
       LIMIT $3 OFFSET $4`,
      [plate, userId, limit, offset],
    );
    res.json(rows.map((r) => withPhotoUrl(req, r)));
  } catch (err) {
    next(err);
  }
});

// All report locations for the map markers (lightweight: no text/photos).
// Must be declared before /comments/:id so "locations" isn't treated as an id.
app.get("/comments/locations", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, latitude, longitude
       FROM comments
       ORDER BY created_at DESC
       LIMIT 5000`,
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// Get a single comment
app.get("/comments/:id", async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id))
      return res.status(400).json({ error: "Invalid comment id" });

    const { rows } = await pool.query(
      `SELECT c.*, u.username
       FROM comments c JOIN users u ON u.id = c.user_id
       WHERE c.id = $1`,
      [id],
    );
    if (!rows.length)
      return res.status(404).json({ error: "Comment not found" });
    res.json(withPhotoUrl(req, rows[0]));
  } catch (err) {
    next(err);
  }
});

// ---------- Error handling ----------
app.use((err, req, res, next) => {
  if (
    err instanceof multer.MulterError ||
    err.message?.startsWith("Only JPEG")
  ) {
    return res.status(400).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`API listening on port ${PORT}`));


require("dotenv").config();

const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL تنظیم نشده است.");
}

if (!process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET تنظیم نشده است.");
}

if (!process.env.ADMIN_PASSWORD) {
  throw new Error("ADMIN_PASSWORD تنظیم نشده است.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false }
});

app.use(helmet({
  contentSecurityPolicy: false
}));

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

app.use(session({
  store: new PgSession({
    pool,
    tableName: "user_sessions",
    createTableIfMissing: true
  }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 12
  }
}));

app.use(express.static(path.join(__dirname, "public")));

function requireStudent(req, res, next) {
  if (req.session.studentId) return next();
  res.status(401).json({ error: "ابتدا وارد حساب شوید." });
}

function requireAdmin(req, res, next) {
  if (req.session.isAdmin) return next();
  res.status(401).json({ error: "دسترسی مدیریت لازم است." });
}

function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
}

// صفحه اصلی
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ورود مدیر
app.post("/api/admin/login", (req, res) => {
  const { password } = req.body;

  if (
    typeof password !== "string" ||
    password !== process.env.ADMIN_PASSWORD
  ) {
    return res.status(401).json({ error: "رمز مدیریت اشتباه است." });
  }

  req.session.isAdmin = true;
  res.json({ success: true });
});

// خروج مدیر
app.post("/api/admin/logout", requireAdmin, (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

// ورود دانش‌آموز
app.post("/api/student/register", asyncRoute(async (req, res) => {
  const { name, family, username, password } = req.body;

  if (![name, family, username, password].every(
    value => typeof value === "string" && value.trim()
  )) {
    return res.status(400).json({ error: "همه فیلدها الزامی هستند." });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: "رمز عبور باید حداقل ۸ کاراکتر باشد." });
  }

  const cleanUsername = username.trim().toLowerCase();

  const exists = await pool.query(
    "SELECT id FROM students WHERE username = $1",
    [cleanUsername]
  );

  if (exists.rowCount) {
    return res.status(409).json({ error: "این نام کاربری قبلاً ثبت شده است." });
  }

  const hash = await bcrypt.hash(password, 12);

  const result = await pool.query(
    `INSERT INTO students (name, family, username, password_hash)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, family, username`,
    [name.trim(), family.trim(), cleanUsername, hash]
  );

  req.session.studentId = result.rows[0].id;

  res.json({ success: true, student: result.rows[0] });
}));

app.post("/api/student/login", asyncRoute(async (req, res) => {
  const { username, password } = req.body;

  const result = await pool.query(
    "SELECT * FROM students WHERE username = $1",
    [String(username || "").trim().toLowerCase()]
  );

  if (!result.rowCount) {
    return res.status(401).json({ error: "اطلاعات ورود صحیح نیست." });
  }

  const student = result.rows[0];
  const valid = await bcrypt.compare(
    String(password || ""),
    student.password_hash
  );

  if (!valid) {
    return res.status(401).json({ error: "اطلاعات ورود صحیح نیست." });
  }

  req.session.studentId = student.id;

  res.json({
    success: true,
    student: {
      id: student.id,
      name: student.name,
      family: student.family,
      username: student.username
    }
  });
}));

app.post("/api/student/logout", requireStudent, (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

// اطلاعات دانش‌آموز
app.get("/api/student/me", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT id, name, family, username FROM students WHERE id = $1",
    [req.session.studentId]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "دانش‌آموز پیدا نشد." });
  }

  res.json(result.rows[0]);
}));

// فهرست آزمون‌های فعال
app.get("/api/exams", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, title, description, start_at, end_at, duration_minutes
     FROM exams
     WHERE status = 'active'
     ORDER BY start_at ASC`
  );

  res.json(result.rows);
}));

// ساخت آزمون
app.post("/api/admin/exams", requireAdmin, asyncRoute(async (req, res) => {
  const {
    title,
    description,
    duration_minutes,
    questions,
    start_at,
    end_at
  } = req.body;

  if (
    typeof title !== "string" ||
    !title.trim() ||
    !Array.isArray(questions) ||
    questions.length === 0
  ) {
    return res.status(400).json({ error: "اطلاعات آزمون ناقص است." });
  }

  if (!Number.isInteger(duration_minutes) || duration_minutes < 1) {
    return res.status(400).json({ error: "زمان آزمون معتبر نیست." });
  }

  for (const q of questions) {
    if (
      typeof q.text !== "string" ||
      !Array.isArray(q.options) ||
      q.options.length !== 4 ||
      !Number.isInteger(q.answer) ||
      q.answer < 0 ||
      q.answer > 3
    ) {
      return res.status(400).json({ error: "ساختار سؤال‌ها معتبر نیست." });
    }
  }

  const result = await pool.query(
    `INSERT INTO exams
     (title, description, duration_minutes, questions, start_at, end_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, title, duration_minutes, status`,
    [
      title.trim(),
      description || "",
      duration_minutes,
      JSON.stringify(questions),
      start_at || null,
      end_at || null
    ]
  );

  res.json({ success: true, exam: result.rows[0] });
}));

// فعال یا غیرفعال کردن آزمون
app.patch("/api/admin/exams/:id/status", requireAdmin, asyncRoute(async (req, res) => {
  const { status } = req.body;

  if (!["active", "inactive", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "وضعیت نامعتبر است." });
  }

  const result = await pool.query(
    "UPDATE exams SET status = $1 WHERE id = $2 RETURNING id, status",
    [status, req.params.id]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "آزمون پیدا نشد." });
  }

  res.json({ success: true, exam: result.rows[0] });
}));

// شروع آزمون
app.post("/api/exams/:id/start", requireStudent, asyncRoute(async (req, res) => {
  const examResult = await pool.query(
    "SELECT * FROM exams WHERE id = $1 AND status = 'active'",
    [req.params.id]
  );

  if (!examResult.rowCount) {
    return res.status(404).json({ error: "آزمون در دسترس نیست." });
  }

  const exam = examResult.rows[0];
  const now = new Date();

  if (exam.start_at && now < new Date(exam.start_at)) {
    return res.status(403).json({ error: "زمان شروع آزمون نرسیده است." });
  }

  if (exam.end_at && now > new Date(exam.end_at)) {
    return res.status(403).json({ error: "مهلت ورود به آزمون تمام شده است." });
  }

  const existing = await pool.query(
    "SELECT * FROM attempts WHERE exam_id = $1 AND student_id = $2",
    [exam.id, req.session.studentId]
  );

  if (existing.rowCount) {
    const attempt = existing.rows[0];

    if (attempt.submitted_at) {
      return res.status(409).json({ error: "این آزمون قبلاً تحویل داده شده است." });
    }

    return res.json({
      attemptId: attempt.id,
      deadline: attempt.deadline,
      questions: exam.questions.map(({ text, options }, index) => ({
        index,
        text,
        options
      }))
    });
  }

  const deadline = new Date(
    now.getTime() + exam.duration_minutes * 60 * 1000
  );

  const attempt = await pool.query(
    `INSERT INTO attempts (exam_id, student_id, deadline, answers)
     VALUES ($1, $2, $3, '{}')
     RETURNING id, deadline`,
    [exam.id, req.session.studentId, deadline]
  );

  res.json({
    attemptId: attempt.rows[0].id,
    deadline: attempt.rows[0].deadline,
    questions: exam.questions.map(({ text, options }, index) => ({
      index,
      text,
      options
    }))
  });
}));

// ذخیره پاسخ‌ها
app.post("/api/attempts/:id/save", requireStudent, asyncRoute(async (req, res) => {
  const { answers } = req.body;

  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return res.status(400).json({ error: "پاسخ‌ها معتبر نیستند." });
  }

  const result = await pool.query(
    `UPDATE attempts
     SET answers = $1
     WHERE id = $2 AND student_id = $3
       AND submitted_at IS NULL AND deadline > NOW()
     RETURNING id`,
    [
      JSON.stringify(answers),
      req.params.id,
      req.session.studentId
    ]
  );

  if (!result.rowCount) {
    return res.status(403).json({ error: "امکان ذخیره پاسخ‌ها وجود ندارد." });
  }

  res.json({ success: true });
}));

// تحویل و تصحیح آزمون
app.post("/api/attempts/:id/submit", requireStudent, asyncRoute(async (req, res) => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT a.*, e.questions
       FROM attempts a
       JOIN exams e ON e.id = a.exam_id
       WHERE a.id = $1 AND a.student_id = $2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) {
      throw new Error("آزمون پیدا نشد.");
    }

    const attempt = result.rows[0];

    if (attempt.submitted_at) {
      throw new Error("آزمون قبلاً تحویل داده شده است.");
    }

    const answers = req.body.answers || attempt.answers || {};
    const questions = attempt.questions;

    let correct = 0;
    let wrong = 0;
    let unanswered = 0;

    questions.forEach((question, index) => {
      const answer = answers[index];

      if (answer === undefined || answer === null || answer === "") {
        unanswered++;
      } else if (Number(answer) === Number(question.answer)) {
        correct++;
      } else {
        wrong++;
      }
    });

    const total = questions.length;
    const score = total ? (correct / total) * 20 : 0;

    await client.query(
      `UPDATE attempts
       SET answers = $1,
           correct = $2,
           wrong = $3,
           unanswered = $4,
           score = $5,
           submitted_at = NOW()
       WHERE id = $6`,
      [
        JSON.stringify(answers),
        correct,
        wrong,
        unanswered,
        score,
        attempt.id
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      correct,
      wrong,
      unanswered,
      score: Number(score.toFixed(2)),
      total
    });
  } catch (error) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: error.message });
  } finally {
    client.release();
  }
}));

// مشاهده نتایج مدیریت
app.get("/api/admin/results", requireAdmin, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
       s.name,
       s.family,
       s.username,
       e.title AS exam_title,
       a.correct,
       a.wrong,
       a.unanswered,
       a.score,
       a.submitted_at,
       RANK() OVER (
         PARTITION BY a.exam_id
         ORDER BY a.score DESC, a.submitted_at ASC
       ) AS rank
     FROM attempts a
     JOIN students s ON s.id = a.student_id
     JOIN exams e ON e.id = a.exam_id
     WHERE a.submitted_at IS NOT NULL
     ORDER BY e.title, rank`
  );

  res.json(result.rows);
}));

// مشاهده نتیجه شخصی
app.get("/api/student/results", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
       e.title AS exam_title,
       a.correct,
       a.wrong,
       a.unanswered,
       a.score,
       a.submitted_at,
       RANK() OVER (
         PARTITION BY a.exam_id
         ORDER BY a.score DESC, a.submitted_at ASC
       ) AS rank
     FROM attempts a
     JOIN exams e ON e.id = a.exam_id
     WHERE a.student_id = $1 AND a.submitted_at IS NOT NULL
     ORDER BY a.submitted_at DESC`,
    [req.session.studentId]
  );

  res.json(result.rows);
}));

// مدیریت خطاها
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "خطای داخلی سرور رخ داد." });
});

app.listen(PORT, () => {
  console.log(`Patogh Darsi running on port ${PORT}`);
});

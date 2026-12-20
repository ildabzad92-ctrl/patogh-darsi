
require("dotenv").config();

const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 10000;

if (!process.env.DATABASE_URL ||
    !process.env.SESSION_SECRET ||
    !process.env.ADMIN_PASSWORD) {
  throw new Error("DATABASE_URL، SESSION_SECRET و ADMIN_PASSWORD الزامی هستند.");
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

app.use(express.json({ limit: "2mb" }));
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
    maxAge: 12 * 60 * 60 * 1000
  }
}));

app.use(express.static(path.join(__dirname, "public")));

function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
}

function requireAdmin(req, res, next) {
  if (!req.session.isAdmin) {
    return res.status(401).json({ error: "ابتدا وارد پنل مدیریت شوید." });
  }
  next();
}

function requireStudent(req, res, next) {
  if (!req.session.studentId) {
    return res.status(401).json({ error: "ابتدا وارد حساب شوید." });
  }
  next();
}

function cleanQuestion(q) {
  return {
    text: q.text,
    options: q.options
  };
}

function validBooklet(booklet) {
  return booklet &&
    Array.isArray(booklet.questions) &&
    booklet.questions.length > 0 &&
    booklet.questions.every(q =>
      typeof q.text === "string" &&
      Array.isArray(q.options) &&
      q.options.length === 4 &&
      q.options.every(o => typeof o === "string") &&
      Number.isInteger(q.answer) &&
      q.answer >= 0 &&
      q.answer <= 3
    );
}

// راه‌اندازی پایگاه داده
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS students (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      family TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exams (
      id BIGSERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'inactive',
      start_at TIMESTAMPTZ,
      entry_deadline TIMESTAMPTZ,
      booklet1 JSONB NOT NULL,
      booklet2 JSONB NOT NULL,
      booklet1_duration INTEGER NOT NULL DEFAULT 60,
      booklet2_duration INTEGER NOT NULL DEFAULT 25,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS exam_attempts (
      id BIGSERIAL PRIMARY KEY,
      exam_id BIGINT NOT NULL REFERENCES exams(id),
      student_id BIGINT NOT NULL REFERENCES students(id),
      current_booklet INTEGER NOT NULL DEFAULT 1,
      booklet1_started_at TIMESTAMPTZ,
      booklet1_deadline TIMESTAMPTZ,
      booklet1_answers JSONB NOT NULL DEFAULT '{}',
      booklet1_result JSONB,
      booklet2_started_at TIMESTAMPTZ,
      booklet2_deadline TIMESTAMPTZ,
      booklet2_answers JSONB NOT NULL DEFAULT '{}',
      booklet2_result JSONB,
      submitted_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(exam_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      sid VARCHAR NOT NULL PRIMARY KEY,
      sess JSON NOT NULL,
      expire TIMESTAMP(6) NOT NULL
    );

    CREATE INDEX IF NOT EXISTS attempts_exam_idx
      ON exam_attempts(exam_id);

    CREATE INDEX IF NOT EXISTS attempts_student_idx
      ON exam_attempts(student_id);
  `);

  console.log("Database initialized.");
}

// ورود مدیر
app.post("/api/admin/login", (req, res) => {
  if (typeof req.body.password !== "string" ||
      req.body.password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: "رمز مدیریت اشتباه است." });
  }

  req.session.isAdmin = true;
  res.json({ success: true });
});

app.post("/api/admin/logout", requireAdmin, (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

// ثبت‌نام دانش‌آموز
app.post("/api/student/register", asyncRoute(async (req, res) => {
  const { name, family, username, password } = req.body;

  if (![name, family, username, password].every(
    v => typeof v === "string" && v.trim()
  )) {
    return res.status(400).json({ error: "تمام اطلاعات را وارد کنید." });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: "رمز عبور باید حداقل ۸ کاراکتر باشد." });
  }

  const hash = await bcrypt.hash(password, 12);

  try {
    const result = await pool.query(
      `INSERT INTO students(name,family,username,password_hash)
       VALUES($1,$2,$3,$4)
       RETURNING id,name,family,username`,
      [name.trim(), family.trim(), username.trim().toLowerCase(), hash]
    );

    req.session.studentId = result.rows[0].id;
    res.json({ success: true, student: result.rows[0] });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "نام کاربری تکراری است." });
    }
    throw error;
  }
}));

// ورود دانش‌آموز
app.post("/api/student/login", asyncRoute(async (req, res) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  const result = await pool.query(
    "SELECT * FROM students WHERE username=$1",
    [username]
  );

  if (!result.rowCount ||
      !(await bcrypt.compare(password, result.rows[0].password_hash))) {
    return res.status(401).json({ error: "نام کاربری یا رمز اشتباه است." });
  }

  req.session.studentId = result.rows[0].id;

  res.json({
    success: true,
    student: {
      id: result.rows[0].id,
      name: result.rows[0].name,
      family: result.rows[0].family
    }
  });
}));

app.get("/api/student/me", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT id,name,family,username FROM students WHERE id=$1",
    [req.session.studentId]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "حساب پیدا نشد." });
  }

  res.json(result.rows[0]);
}));

app.post("/api/student/logout", requireStudent, (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

// ساخت آزمون دو دفترچه‌ای
app.post("/api/admin/exams", requireAdmin, asyncRoute(async (req, res) => {
  const {
    title,
    description,
    start_at,
    entry_deadline,
    booklet1,
    booklet2
  } = req.body;

  if (!title || !validBooklet(booklet1) || !validBooklet(booklet2)) {
    return res.status(400).json({
      error: "عنوان و سؤالات معتبر هر دو دفترچه الزامی است."
    });
  }

  const result = await pool.query(
    `INSERT INTO exams
    (title,description,start_at,entry_deadline,booklet1,booklet2,
     booklet1_duration,booklet2_duration)
    VALUES($1,$2,$3,$4,$5,$6,60,25)
    RETURNING id,title,status,booklet1_duration,booklet2_duration`,
    [
      title.trim(),
      description || "",
      start_at || null,
      entry_deadline || null,
      JSON.stringify(booklet1),
      JSON.stringify(booklet2)
    ]
  );

  res.json({ success: true, exam: result.rows[0] });
}));

// فهرست آزمون‌ها
app.get("/api/exams", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id,title,description,start_at,entry_deadline,
      booklet1_duration,booklet2_duration
     FROM exams
     WHERE status='active'
     ORDER BY start_at NULLS FIRST`
  );

  res.json(result.rows);
}));

// تغییر وضعیت آزمون
app.patch("/api/admin/exams/:id/status", requireAdmin, asyncRoute(async (req, res) => {
  const status = req.body.status;

  if (!["active", "inactive", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "وضعیت نامعتبر است." });
  }

  const result = await pool.query(
    "UPDATE exams SET status=$1 WHERE id=$2 RETURNING id,status",
    [status, req.params.id]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "آزمون پیدا نشد." });
  }

  res.json({ success: true });
}));

// دریافت اطلاعات امن دفترچه
app.get("/api/attempts/:id/current", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT a.*,e.booklet1,e.booklet2
     FROM exam_attempts a
     JOIN exams e ON e.id=a.exam_id
     WHERE a.id=$1 AND a.student_id=$2`,
    [req.params.id, req.session.studentId]
  );

  if (!result.rowCount) {
    return res.status(404).json({ error: "آزمون پیدا نشد." });
  }

  const a = result.rows[0];

  if (a.submitted_at) {
    return res.status(409).json({ error: "آزمون تحویل شده است." });
  }

  const booklet = a.current_booklet;
  const deadline = booklet === 1 ? a.booklet1_deadline : a.booklet2_deadline;

  if (!deadline) {
    return res.status(409).json({ error: "این دفترچه هنوز شروع نشده است." });
  }

  const questions = booklet === 1 ? a.booklet1 : a.booklet2;
  const answers = booklet === 1 ? a.booklet1_answers : a.booklet2_answers;

  res.json({
    attemptId: a.id,
    booklet,
    deadline,
    serverTime: new Date(),
    questions: questions.map((q, index) => ({
      index,
      ...cleanQuestion(q)
    })),
    answers
  });
}));

// شروع آزمون و دفترچه اول
app.post("/api/exams/:id/start", requireStudent, asyncRoute(async (req, res) => {
  const examResult = await pool.query(
    "SELECT * FROM exams WHERE id=$1 AND status='active'",
    [req.params.id]
  );

  if (!examResult.rowCount) {
    return res.status(404).json({ error: "آزمون فعال نیست." });
  }

  const exam = examResult.rows[0];
  const now = new Date();

  if (exam.start_at && now < new Date(exam.start_at)) {
    return res.status(403).json({ error: "هنوز زمان شروع آزمون نرسیده است." });
  }

  if (exam.entry_deadline && now > new Date(exam.entry_deadline)) {
    return res.status(403).json({ error: "مهلت ورود به آزمون تمام شده است." });
  }

  let attempt = await pool.query(
    "SELECT * FROM exam_attempts WHERE exam_id=$1 AND student_id=$2",
    [exam.id, req.session.studentId]
  );

  if (attempt.rowCount) {
    const a = attempt.rows[0];

    if (a.submitted_at) {
      return res.status(409).json({ error: "این آزمون قبلاً تحویل شده است." });
    }

    return res.json({
      attemptId: a.id,
      currentBooklet: a.current_booklet
    });
  }

  const deadline = new Date(now.getTime() + 60 * 60 * 1000);

  attempt = await pool.query(
    `INSERT INTO exam_attempts
     (exam_id,student_id,current_booklet,booklet1_started_at,booklet1_deadline)
     VALUES($1,$2,1,NOW(),$3)
     RETURNING id,current_booklet,booklet1_deadline`,
    [exam.id, req.session.studentId, deadline]
  );

  res.json({
    attemptId: attempt.rows[0].id,
    currentBooklet: 1,
    deadline: attempt.rows[0].booklet1_deadline
  });
}));

// ذخیره خودکار پاسخ‌ها
app.put("/api/attempts/:id/answers", requireStudent, asyncRoute(async (req, res) => {
  const { answers } = req.body;

  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return res.status(400).json({ error: "پاسخ‌ها معتبر نیستند." });
  }

  const result = await pool.query(
    `UPDATE exam_attempts
     SET booklet1_answers =
       CASE WHEN current_booklet=1 THEN $1 ELSE booklet1_answers END,
         booklet2_answers =
       CASE WHEN current_booklet=2 THEN $1 ELSE booklet2_answers END
     WHERE id=$2 AND student_id=$3 AND submitted_at IS NULL
       AND (
         (current_booklet=1 AND booklet1_deadline>NOW())
         OR
         (current_booklet=2 AND booklet2_deadline>NOW())
       )
     RETURNING id`,
    [
      JSON.stringify(answers),
      req.params.id,
      req.session.studentId
    ]
  );

  if (!result.rowCount) {
    return res.status(403).json({ error: "زمان ذخیره پاسخ به پایان رسیده است." });
  }

  res.json({ success: true, savedAt: new Date() });
}));

// تصحیح یک دفترچه
function gradeBooklet(questions, answers) {
  let correct = 0;
  let wrong = 0;
  let unanswered = 0;

  const details = questions.map((q, index) => {
    const given = answers[index];
    let status = "unanswered";

    if (given === undefined || given === null || given === "") {
      unanswered++;
    } else if (Number(given) === Number(q.answer)) {
      correct++;
      status = "correct";
    } else {
      wrong++;
      status = "wrong";
    }

    return {
      question: index + 1,
      selected: given === undefined ? null : Number(given),
      correctAnswer: q.answer,
      status
    };
  });

  return {
    correct,
    wrong,
    unanswered,
    total: questions.length,
    percent: questions.length
      ? Number((correct / questions.length * 100).toFixed(2))
      : 0,
    details
  };
}

// تحویل دفترچه اول و شروع دفترچه دوم
app.post("/api/attempts/:id/booklet1/submit", requireStudent, asyncRoute(async (req, res) => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT a.*,e.booklet1,e.booklet2
       FROM exam_attempts a JOIN exams e ON e.id=a.exam_id
       WHERE a.id=$1 AND a.student_id=$2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) throw new Error("آزمون پیدا نشد.");

    const a = result.rows[0];

    if (a.submitted_at || a.current_booklet !== 1) {
      throw new Error("وضعیت دفترچه معتبر نیست.");
    }

    const answers = req.body.answers || a.booklet1_answers || {};
    const graded = gradeBooklet(a.booklet1, answers);

    const now = new Date();
    const deadline = new Date(now.getTime() + 25 * 60 * 1000);

    await client.query(
      `UPDATE exam_attempts
       SET booklet1_answers=$1,
           booklet1_result=$2,
           current_booklet=2,
           booklet2_started_at=NOW(),
           booklet2_deadline=$3
       WHERE id=$4`,
      [
        JSON.stringify(answers),
        JSON.stringify(graded),
        deadline,
        a.id
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      booklet1Result: graded,
      currentBooklet: 2,
      booklet2Deadline: deadline
    });
  } catch (error) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: error.message });
  } finally {
    client.release();
  }
}));

// تحویل نهایی دفترچه دوم و کل آزمون
app.post("/api/attempts/:id/booklet2/submit", requireStudent, asyncRoute(async (req, res) => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT a.*,e.booklet1,e.booklet2
       FROM exam_attempts a JOIN exams e ON e.id=a.exam_id
       WHERE a.id=$1 AND a.student_id=$2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) throw new Error("آزمون پیدا نشد.");

    const a = result.rows[0];

    if (a.submitted_at || a.current_booklet !== 2) {
      throw new Error("وضعیت دفترچه معتبر نیست.");
    }

    const answers = req.body.answers || a.booklet2_answers || {};
    const graded = gradeBooklet(a.booklet2, answers);

    await client.query(
      `UPDATE exam_attempts
       SET booklet2_answers=$1,
           booklet2_result=$2,
           submitted_at=NOW()
       WHERE id=$3`,
      [JSON.stringify(answers), JSON.stringify(graded), a.id]
    );

    await client.query("COMMIT");

    const totalCorrect =
      (a.booklet1_result?.correct || 0) + graded.correct;

    const totalQuestions = a.booklet1.length + a.booklet2.length;

    const score = totalQuestions
      ? Number((totalCorrect / totalQuestions * 20).toFixed(2))
      : 0;

    res.json({
      success: true,
      booklet1: a.booklet1_result,
      booklet2: graded,
      totalCorrect,
      totalWrong:
        (a.booklet1_result?.wrong || 0) + graded.wrong,
      totalUnanswered:
        (a.booklet1_result?.unanswered || 0) + graded.unanswered,
      totalQuestions,
      score,
      percent: totalQuestions
        ? Number((totalCorrect / totalQuestions * 100).toFixed(2))
        : 0
    });
  } catch (error) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: error.message });
  } finally {
    client.release();
  }
}));

// کارنامه دانش‌آموز و رتبه
app.get("/api/student/results", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
      e.id AS exam_id,
      e.title,
      a.booklet1_result,
      a.booklet2_result,
      a.submitted_at,
      RANK() OVER (
        PARTITION BY a.exam_id
        ORDER BY
          (
            COALESCE((a.booklet1_result->>'correct')::int,0) +
            COALESCE((a.booklet2_result->>'correct')::int,0)
          ) DESC,
          a.submitted_at ASC
      ) AS rank
     FROM exam_attempts a
     JOIN exams e ON e.id=a.exam_id
     WHERE a.student_id=$1 AND a.submitted_at IS NOT NULL
     ORDER BY a.submitted_at DESC`,
    [req.session.studentId]
  );

  res.json(result.rows);
}));

// فهرست شرکت‌کنندگان و نتایج مدیر
app.get("/api/admin/results", requireAdmin, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
      e.title,
      s.name,
      s.family,
      s.username,
      a.booklet1_result,
      a.booklet2_result,
      a.submitted_at,
      RANK() OVER (
        PARTITION BY a.exam_id
        ORDER BY
          (
            COALESCE((a.booklet1_result->>'correct')::int,0) +
            COALESCE((a.booklet2_result->>'correct')::int,0)
          ) DESC,
          a.submitted_at ASC
      ) AS rank
     FROM exam_attempts a
     JOIN exams e ON e.id=a.exam_id
     JOIN students s ON s.id=a.student_id
     ORDER BY e.title,rank`
  );

  res.json(result.rows);
}));

// جزئیات آزمون‌ها برای مدیر
app.get("/api/admin/exams", requireAdmin, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id,title,description,status,start_at,entry_deadline,
      booklet1_duration,booklet2_duration,created_at
     FROM exams ORDER BY created_at DESC`
  );

  res.json(result.rows);
}));

// خطای عمومی
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "خطای داخلی سرور رخ داد." });
});

initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log("PATOGH DARSI RUNNING ON " + PORT);
    });
  })
  .catch(error => {
    console.error("Database startup failed:", error);
    process.exit(1);
  });

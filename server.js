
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

const REQUIRED_ENV = [
  "DATABASE_URL",
  "SESSION_SECRET",
  "ADMIN_PASSWORD"
];

for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    throw new Error(`متغیر محیطی ${key} تنظیم نشده است.`);
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false }
});

const BOOKLET1_MINUTES = 60;
const BOOKLET2_MINUTES = 25;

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
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function requireAdmin(req, res, next) {
  if (!req.session.isAdmin) {
    return res.status(401).json({
      error: "ابتدا وارد پنل مدیریت شوید."
    });
  }

  next();
}

function requireStudent(req, res, next) {
  if (!req.session.studentId) {
    return res.status(401).json({
      error: "ابتدا وارد حساب کاربری شوید."
    });
  }

  next();
}

function validId(value) {
  return /^\d+$/.test(String(value || ""));
}

function makeDeadline(minutes) {
  return new Date(Date.now() + minutes * 60 * 1000);
}

function cleanQuestion(question) {
  return {
    text: question.text,
    options: question.options
  };
}

function getQuestions(booklet) {
  if (Array.isArray(booklet)) return booklet;
  if (booklet && Array.isArray(booklet.questions)) {
    return booklet.questions;
  }
  return [];
}

function validBooklet(booklet) {
  const questions = getQuestions(booklet);

  return Boolean(
    questions.length > 0 &&
    questions.every(question =>
      question &&
      typeof question.text === "string" &&
      question.text.trim().length > 0 &&
      Array.isArray(question.options) &&
      question.options.length === 4 &&
      question.options.every(option => typeof option === "string") &&
      Number.isInteger(question.answer) &&
      question.answer >= 0 &&
      question.answer <= 3
    )
  );
}

function validateAnswers(answers, questions) {
  if (
    !answers ||
    typeof answers !== "object" ||
    Array.isArray(answers)
  ) {
    return false;
  }

  for (const [key, value] of Object.entries(answers)) {
    if (!/^\d+$/.test(key)) return false;

    const index = Number(key);
    const selected = Number(value);

    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= questions.length ||
      !Number.isInteger(selected) ||
      selected < 0 ||
      selected > 3
    ) {
      return false;
    }
  }

  return true;
}

function gradeBooklet(booklet, answers = {}) {
  const questions = getQuestions(booklet);

  let correct = 0;
  let wrong = 0;
  let unanswered = 0;

  const details = questions.map((question, index) => {
    const given = answers[index];
    let status = "unanswered";

    if (given === undefined || given === null || given === "") {
      unanswered++;
    } else if (Number(given) === Number(question.answer)) {
      correct++;
      status = "correct";
    } else {
      wrong++;
      status = "wrong";
    }

    return {
      question: index + 1,
      selected: given === undefined ? null : Number(given),
      correctAnswer: question.answer,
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

function calculateFinalResult(
  booklet1,
  booklet2,
  result1,
  result2
) {
  const questions1 = getQuestions(booklet1);
  const questions2 = getQuestions(booklet2);

  const totalCorrect =
    (result1?.correct || 0) + (result2?.correct || 0);

  const totalWrong =
    (result1?.wrong || 0) + (result2?.wrong || 0);

  const totalUnanswered =
    (result1?.unanswered || 0) + (result2?.unanswered || 0);

  const totalQuestions = questions1.length + questions2.length;

  const percent = totalQuestions
    ? Number((totalCorrect / totalQuestions * 100).toFixed(2))
    : 0;

  return {
    totalCorrect,
    totalWrong,
    totalUnanswered,
    totalQuestions,
    percent,
    score: Number((percent * 20 / 100).toFixed(2))
  };
}

// -------------------------
// ساخت پایگاه داده
// -------------------------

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

// -------------------------
// ورود و خروج مدیریت
// -------------------------

app.post("/api/admin/login", asyncRoute(async (req, res) => {
  const password = req.body.password;

  if (
    typeof password !== "string" ||
    password !== process.env.ADMIN_PASSWORD
  ) {
    return res.status(401).json({
      error: "رمز مدیریت اشتباه است."
    });
  }

  req.session.regenerate(error => {
    if (error) {
      return res.status(500).json({
        error: "خطا در ایجاد نشست مدیریت."
      });
    }

    req.session.isAdmin = true;

    req.session.save(saveError => {
      if (saveError) {
        return res.status(500).json({
          error: "ذخیره نشست انجام نشد."
        });
      }

      res.json({ success: true });
    });
  });
}));

app.post("/api/admin/logout", requireAdmin, (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

// -------------------------
// ثبت نام دانش آموز
// -------------------------

app.post("/api/student/register", asyncRoute(async (req, res) => {
  const { name, family, username, password } = req.body;

  if (![name, family, username, password].every(
    value => typeof value === "string" && value.trim()
  )) {
    return res.status(400).json({
      error: "تمام اطلاعات را وارد کنید."
    });
  }

  if (
    name.trim().length > 80 ||
    family.trim().length > 80 ||
    username.trim().length > 40
  ) {
    return res.status(400).json({
      error: "طول اطلاعات واردشده بیش از حد مجاز است."
    });
  }

  if (password.length < 8) {
    return res.status(400).json({
      error: "رمز عبور باید حداقل ۸ کاراکتر باشد."
    });
  }

  const hash = await bcrypt.hash(password, 12);

  try {
    const result = await pool.query(
      `INSERT INTO students(name, family, username, password_hash)
       VALUES($1, $2, $3, $4)
       RETURNING id, name, family, username`,
      [
        name.trim(),
        family.trim(),
        username.trim().toLowerCase(),
        hash
      ]
    );

    req.session.studentId = result.rows[0].id;

    req.session.save(error => {
      if (error) {
        return res.status(500).json({
          error: "ذخیره ورود انجام نشد."
        });
      }

      res.json({
        success: true,
        student: result.rows[0]
      });
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "این نام کاربری قبلاً ثبت شده است."
      });
    }

    throw error;
  }
}));

// -------------------------
// ورود دانش آموز
// -------------------------

app.post("/api/student/login", asyncRoute(async (req, res) => {
  const username = String(req.body.username || "")
    .trim()
    .toLowerCase();

  const password = String(req.body.password || "");

  const result = await pool.query(
    "SELECT * FROM students WHERE username=$1",
    [username]
  );

  if (
    !result.rowCount ||
    !(await bcrypt.compare(
      password,
      result.rows[0].password_hash
    ))
  ) {
    return res.status(401).json({
      error: "نام کاربری یا رمز عبور اشتباه است."
    });
  }

  req.session.regenerate(error => {
    if (error) {
      return res.status(500).json({
        error: "خطا در ایجاد نشست."
      });
    }

    req.session.studentId = result.rows[0].id;

    req.session.save(saveError => {
      if (saveError) {
        return res.status(500).json({
          error: "ذخیره ورود انجام نشد."
        });
      }

      res.json({
        success: true,
        student: {
          id: result.rows[0].id,
          name: result.rows[0].name,
          family: result.rows[0].family
        }
      });
    });
  });
}));

app.get("/api/student/me", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, family, username
     FROM students
     WHERE id=$1`,
    [req.session.studentId]
  );

  if (!result.rowCount) {
    return res.status(404).json({
      error: "حساب کاربری پیدا نشد."
    });
  }

  res.json(result.rows[0]);
}));

app.post("/api/student/logout", requireStudent, (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

// -------------------------
// مدیریت آزمون‌ها
// -------------------------

app.post("/api/admin/exams", requireAdmin, asyncRoute(async (req, res) => {
  const {
    title,
    description,
    start_at,
    entry_deadline,
    booklet1,
    booklet2
  } = req.body;

  if (
    typeof title !== "string" ||
    !title.trim() ||
    !validBooklet(booklet1) ||
    !validBooklet(booklet2)
  ) {
    return res.status(400).json({
      error: "عنوان و سؤالات معتبر هر دو دفترچه الزامی است."
    });
  }

  const result = await pool.query(
    `INSERT INTO exams (
      title,
      description,
      start_at,
      entry_deadline,
      booklet1,
      booklet2,
      booklet1_duration,
      booklet2_duration
    )
    VALUES($1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING id, title, status, booklet1_duration, booklet2_duration`,
    [
      title.trim(),
      description || "",
      start_at || null,
      entry_deadline || null,
      JSON.stringify(booklet1),
      JSON.stringify(booklet2),
      BOOKLET1_MINUTES,
      BOOKLET2_MINUTES
    ]
  );

  res.json({
    success: true,
    exam: result.rows[0]
  });
}));

app.get("/api/admin/exams", requireAdmin, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
      id, title, description, status,
      start_at, entry_deadline,
      booklet1_duration, booklet2_duration,
      created_at
     FROM exams
     ORDER BY created_at DESC`
  );

  res.json(result.rows);
}));

app.patch("/api/admin/exams/:id/status", requireAdmin, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) {
    return res.status(400).json({
      error: "شناسه آزمون معتبر نیست."
    });
  }

  const status = req.body.status;

  if (!["active", "inactive", "cancelled"].includes(status)) {
    return res.status(400).json({
      error: "وضعیت آزمون معتبر نیست."
    });
  }

  const result = await pool.query(
    `UPDATE exams
     SET status=$1
     WHERE id=$2
     RETURNING id, status`,
    [status, req.params.id]
  );

  if (!result.rowCount) {
    return res.status(404).json({
      error: "آزمون پیدا نشد."
    });
  }

  res.json({
    success: true,
    exam: result.rows[0]
  });
}));

// -------------------------
// فهرست آزمون‌های دانش‌آموز
// -------------------------

app.get("/api/exams", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
      id, title, description,
      start_at, entry_deadline,
      booklet1_duration, booklet2_duration
     FROM exams
     WHERE status='active'
     ORDER BY start_at NULLS FIRST`
  );

  res.json(result.rows);
}));

// -------------------------
// شروع آزمون
// -------------------------

app.post("/api/exams/:id/start", requireStudent, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) {
    return res.status(400).json({
      error: "شناسه آزمون معتبر نیست."
    });
  }

  const examResult = await pool.query(
    `SELECT *
     FROM exams
     WHERE id=$1 AND status='active'`,
    [req.params.id]
  );

  if (!examResult.rowCount) {
    return res.status(404).json({
      error: "آزمون فعال نیست."
    });
  }

  const exam = examResult.rows[0];
  const now = new Date();

  if (exam.start_at && now < new Date(exam.start_at)) {
    return res.status(403).json({
      error: "هنوز زمان شروع آزمون نرسیده است."
    });
  }

  if (
    exam.entry_deadline &&
    now > new Date(exam.entry_deadline)
  ) {
    return res.status(403).json({
      error: "مهلت ورود به آزمون تمام شده است."
    });
  }

  const existing = await pool.query(
    `SELECT id, current_booklet, submitted_at
     FROM exam_attempts
     WHERE exam_id=$1 AND student_id=$2`,
    [exam.id, req.session.studentId]
  );

  if (existing.rowCount) {
    const attempt = existing.rows[0];

    if (attempt.submitted_at) {
      return res.status(409).json({
        error: "این آزمون قبلاً تحویل داده شده است."
      });
    }

    return res.json({
      attemptId: attempt.id,
      currentBooklet: attempt.current_booklet
    });
  }

  const deadline = makeDeadline(
    Number(exam.booklet1_duration || BOOKLET1_MINUTES)
  );

  try {
    const inserted = await pool.query(
      `INSERT INTO exam_attempts (
        exam_id,
        student_id,
        current_booklet,
        booklet1_started_at,
        booklet1_deadline
      )
      VALUES($1, $2, 1, NOW(), $3)
      RETURNING id, current_booklet, booklet1_deadline`,
      [exam.id, req.session.studentId, deadline]
    );

    res.json({
      attemptId: inserted.rows[0].id,
      currentBooklet: 1,
      deadline: inserted.rows[0].booklet1_deadline
    });
  } catch (error) {
    if (error.code === "23505") {
      const existingAttempt = await pool.query(
        `SELECT id, current_booklet
         FROM exam_attempts
         WHERE exam_id=$1 AND student_id=$2`,
        [exam.id, req.session.studentId]
      );

      return res.json({
        attemptId: existingAttempt.rows[0].id,
        currentBooklet: existingAttempt.rows[0].current_booklet
      });
    }

    throw error;
  }
}));

 
// -------------------------
// نهایی‌سازی آزمون
// -------------------------

async function finalizeAttempt(client, attempt) {
  if (attempt.submitted_at) return;

  const result1 = attempt.booklet1_result ||
    gradeBooklet(
      attempt.booklet1,
      attempt.booklet1_answers || {}
    );

  const result2 = gradeBooklet(
    attempt.booklet2,
    attempt.booklet2_answers || {}
  );

  await client.query(
    `UPDATE exam_attempts
     SET booklet1_result=$1,
         booklet2_result=$2,
         submitted_at=NOW()
     WHERE id=$3 AND submitted_at IS NULL`,
    [
      JSON.stringify(result1),
      JSON.stringify(result2),
      attempt.id
    ]
  );
}

// -------------------------
// دریافت دفترچه فعلی
// -------------------------

app.get("/api/attempts/:id/current", requireStudent, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) {
    return res.status(400).json({
      error: "شناسه آزمون معتبر نیست."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT
        a.*,
        e.title,
        e.booklet1,
        e.booklet2,
        e.booklet1_duration,
        e.booklet2_duration
       FROM exam_attempts a
       JOIN exams e ON e.id=a.exam_id
       WHERE a.id=$1 AND a.student_id=$2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "آزمون پیدا نشد."
      });
    }

    const attempt = result.rows[0];

    if (attempt.submitted_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "آزمون قبلاً تحویل شده است."
      });
    }

    let booklet = Number(attempt.current_booklet);
    let deadline = booklet === 1
      ? attempt.booklet1_deadline
      : attempt.booklet2_deadline;

    let answers = booklet === 1
      ? attempt.booklet1_answers
      : attempt.booklet2_answers;

    if (
      booklet === 1 &&
      deadline &&
      new Date(deadline).getTime() <= Date.now()
    ) {
      const result1 = gradeBooklet(
        attempt.booklet1,
        attempt.booklet1_answers || {}
      );

      deadline = makeDeadline(
        Number(attempt.booklet2_duration || BOOKLET2_MINUTES)
      );

      await client.query(
        `UPDATE exam_attempts
         SET booklet1_result=$1,
             current_booklet=2,
             booklet2_started_at=NOW(),
             booklet2_deadline=$2
         WHERE id=$3`,
        [
          JSON.stringify(result1),
          deadline,
          attempt.id
        ]
      );

      booklet = 2;
      answers = {};
    }

    if (
      booklet === 2 &&
      deadline &&
      new Date(deadline).getTime() <= Date.now()
    ) {
      await finalizeAttempt(client, attempt);
      await client.query("COMMIT");

      return res.status(409).json({
        error: "زمان آزمون به پایان رسیده است. آزمون ثبت شد.",
        completed: true
      });
    }

    if (!deadline) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "زمان دفترچه مشخص نیست."
      });
    }

    await client.query("COMMIT");

    const questions = getQuestions(
      booklet === 1 ? attempt.booklet1 : attempt.booklet2
    );

    res.json({
      attemptId: attempt.id,
      examTitle: attempt.title,
      booklet,
      deadline,
      serverTime: new Date(),
      questions: questions.map((question, index) => ({
        index,
        ...cleanQuestion(question)
      })),
      answers: answers || {}
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// -------------------------
// ذخیره پاسخ‌ها
// -------------------------

app.put("/api/attempts/:id/answers", requireStudent, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) {
    return res.status(400).json({
      error: "شناسه آزمون معتبر نیست."
    });
  }

  const answers = req.body.answers;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT
        a.*,
        e.booklet1,
        e.booklet2
       FROM exam_attempts a
       JOIN exams e ON e.id=a.exam_id
       WHERE a.id=$1 AND a.student_id=$2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "آزمون پیدا نشد."
      });
    }

    const attempt = result.rows[0];

    if (attempt.submitted_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "آزمون تحویل شده است."
      });
    }

    const booklet = Number(attempt.current_booklet);
    const questions = getQuestions(
      booklet === 1 ? attempt.booklet1 : attempt.booklet2
    );

    const deadline = booklet === 1
      ? attempt.booklet1_deadline
      : attempt.booklet2_deadline;

    if (!deadline || new Date(deadline).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        error: "زمان ذخیره پاسخ‌ها به پایان رسیده است."
      });
    }

    if (!validateAnswers(answers, questions)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "ساختار پاسخ‌ها معتبر نیست."
      });
    }

    const column = booklet === 1
      ? "booklet1_answers"
      : "booklet2_answers";

    await client.query(
      `UPDATE exam_attempts
       SET ${column}=$1
       WHERE id=$2`,
      [JSON.stringify(answers), attempt.id]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      savedAt: new Date()
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// -------------------------
// تحویل دفترچه اول
// -------------------------

app.post("/api/attempts/:id/booklet1/submit", requireStudent, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) {
    return res.status(400).json({
      error: "شناسه آزمون معتبر نیست."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT
        a.*,
        e.booklet1,
        e.booklet2,
        e.booklet2_duration
       FROM exam_attempts a
       JOIN exams e ON e.id=a.exam_id
       WHERE a.id=$1 AND a.student_id=$2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "آزمون پیدا نشد."
      });
    }

    const attempt = result.rows[0];

    if (attempt.submitted_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "آزمون قبلاً تحویل شده است."
      });
    }

    if (Number(attempt.current_booklet) !== 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "دفترچه اول قبلاً تحویل شده است."
      });
    }

    const questions = getQuestions(attempt.booklet1);
    const answers = req.body.answers === undefined
      ? (attempt.booklet1_answers || {})
      : req.body.answers;

    if (!validateAnswers(answers, questions)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "پاسخ‌های ارسالی معتبر نیستند."
      });
    }

    const result1 = gradeBooklet(
      attempt.booklet1,
      answers
    );

    const deadline2 = makeDeadline(
      Number(attempt.booklet2_duration || BOOKLET2_MINUTES)
    );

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
        JSON.stringify(result1),
        deadline2,
        attempt.id
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "دفترچه اول تحویل شد. دفترچه دوم آغاز شد.",
      currentBooklet: 2,
      deadline: deadline2
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// -------------------------
// تحویل دفترچه دوم
// -------------------------

app.post("/api/attempts/:id/booklet2/submit", requireStudent, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) {
    return res.status(400).json({
      error: "شناسه آزمون معتبر نیست."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT
        a.*,
        e.booklet1,
        e.booklet2
       FROM exam_attempts a
       JOIN exams e ON e.id=a.exam_id
       WHERE a.id=$1 AND a.student_id=$2
       FOR UPDATE`,
      [req.params.id, req.session.studentId]
    );

    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "آزمون پیدا نشد."
      });
    }

    const attempt = result.rows[0];

    if (attempt.submitted_at) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: "آزمون قبلاً تحویل شده است."
      });
    }

    if (Number(attempt.current_booklet) !== 2) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "هنوز نوبت دفترچه دوم نیست."
      });
    }

    const questions = getQuestions(attempt.booklet2);
    const answers = req.body.answers === undefined
      ? (attempt.booklet2_answers || {})
      : req.body.answers;

    if (!validateAnswers(answers, questions)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "پاسخ‌های ارسالی معتبر نیستند."
      });
    }

    const result2 = gradeBooklet(
      attempt.booklet2,
      answers
    );

    const result1 = attempt.booklet1_result ||
      gradeBooklet(
        attempt.booklet1,
        attempt.booklet1_answers || {}
      );

    await client.query(
      `UPDATE exam_attempts
       SET booklet1_result=$1,
           booklet2_answers=$2,
           booklet2_result=$3,
           submitted_at=NOW()
       WHERE id=$4`,
      [
        JSON.stringify(result1),
        JSON.stringify(answers),
        JSON.stringify(result2),
        attempt.id
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "آزمون با موفقیت تحویل شد."
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// -------------------------
// نتایج دانش آموز
// -------------------------

app.get("/api/student/results", requireStudent, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
      a.id AS attempt_id,
      a.exam_id,
      a.booklet1,
      a.booklet2,
      a.booklet1_result,
      a.booklet2_result,
      a.submitted_at,
      e.title AS exam_title
     FROM exam_attempts a
     JOIN exams e ON e.id=a.exam_id
     WHERE a.student_id=$1
       AND a.submitted_at IS NOT NULL
     ORDER BY a.submitted_at DESC`,
    [req.session.studentId]
  );

  const results = result.rows.map(row => {
    const finalResult = calculateFinalResult(
      row.booklet1,
      row.booklet2,
      row.booklet1_result,
      row.booklet2_result
    );

    return {
      attemptId: row.attempt_id,
      examId: row.exam_id,
      examTitle: row.exam_title,
      submittedAt: row.submitted_at,
      booklet1Result: row.booklet1_result,
      booklet2Result: row.booklet2_result,
      ...finalResult
    };
  });

  res.json(results);
}));

// -------------------------
// نتایج و رتبه بندی مدیریت
// -------------------------

app.get("/api/admin/results", requireAdmin, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
      a.id AS attempt_id,
      a.exam_id,
      a.booklet1,
      a.booklet2,
      a.booklet1_result,
      a.booklet2_result,
      a.submitted_at,
      s.id AS student_id,
      s.name,
      s.family,
      s.username,
      e.title AS exam_title
     FROM exam_attempts a
     JOIN students s ON s.id=a.student_id
     JOIN exams e ON e.id=a.exam_id
     WHERE a.submitted_at IS NOT NULL
     ORDER BY a.exam_id, a.submitted_at ASC`
  );

  const rows = result.rows.map(row => ({
    attemptId: row.attempt_id,
    examId: row.exam_id,
    examTitle: row.exam_title,
    studentId: row.student_id,
    name: row.name,
    family: row.family,
    username: row.username,
    submittedAt: row.submitted_at,
    ...calculateFinalResult(
      row.booklet1,
      row.booklet2,
      row.booklet1_result,
      row.booklet2_result
    )
  }));

  const groups = {};

  for (const row of rows) {
    if (!groups[row.examId]) {
      groups[row.examId] = [];
    }

    groups[row.examId].push(row);
  }

  for (const group of Object.values(groups)) {
    group.sort((a, b) =>
      b.score - a.score ||
      b.totalCorrect - a.totalCorrect ||
      new Date(a.submittedAt) - new Date(b.submittedAt)
    );

    group.forEach((row, index) => {
      row.rank = index + 1;
    });
  }

  res.json(rows);
}));

// -------------------------
// صفحه اصلی و خطاها
// -------------------------

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "Exam server is running."
  });
});

app.use((req, res) => {
  res.status(404).json({
    error: "مسیر موردنظر پیدا نشد."
  });
});

app.use((error, req, res, next) => {
  console.error("Server error:", error);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    error: "خطای داخلی سرور رخ داد."
  });
});

// -------------------------
// اجرای سرور
// -------------------------

async function startServer() {
  try {
    await initializeDatabase();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Exam server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Database startup failed:", error);
    process.exit(1);
  }
}

startServer();

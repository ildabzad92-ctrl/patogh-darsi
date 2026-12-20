"use strict";

require("dotenv").config();

const express = require("express");
const session = require("express-session");
const helmet = require("helmet");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!ADMIN_PASSWORD) {
  console.error("ADMIN_PASSWORD is missing.");
  process.exit(1);
}

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error("SESSION_SECRET must contain at least 32 characters.");
  process.exit(1);
}

// -------------------------
// تنظیمات اصلی
// -------------------------

app.disable("x-powered-by");

app.use(helmet({
  contentSecurityPolicy: false
}));

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use(session({
  name: "patogh_admin_session",
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 8 * 60 * 60 * 1000
  }
}));

app.use(express.static(path.join(__dirname, "public")));

// -------------------------
// حافظه موقت سرور
// -------------------------

const exams = new Map();
const attempts = new Map();

// -------------------------
// ابزارهای عمومی
// -------------------------

function makeId() {
  return crypto.randomUUID();
}

function normalizeName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function validDate(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return undefined;
  }

  return date.toISOString();
}

function sendError(res, status, message) {
  return res.status(status).json({
    success: false,
    error: message
  });
}

function requireAdmin(req, res, next) {
  if (!req.session || req.session.isAdmin !== true) {
    return sendError(res, 401, "ابتدا وارد پنل مدیریت شوید.");
  }

  next();
}

// -------------------------
// اعتبارسنجی سؤال‌ها
// -------------------------

function normalizeQuestions(input) {
  const questions = Array.isArray(input)
    ? input
    : input?.questions;

  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("دفترچه باید حداقل یک سؤال داشته باشد.");
  }

  if (questions.length > 200) {
    throw new Error("تعداد سؤال‌ها نمی‌تواند بیشتر از ۲۰۰ باشد.");
  }

  return questions.map((question, index) => {
    if (!question || typeof question !== "object") {
      throw new Error(`ساختار سؤال شماره ${index + 1} اشتباه است.`);
    }

    const text = String(question.text || "").trim();

    if (!text || text.length > 3000) {
      throw new Error(`متن سؤال شماره ${index + 1} معتبر نیست.`);
    }

    if (
      !Array.isArray(question.options) ||
      question.options.length !== 4
    ) {
      throw new Error(
        `سؤال شماره ${index + 1} باید دقیقاً چهار گزینه داشته باشد.`
      );
    }

    const options = question.options.map(option => {
      const value = String(option || "").trim();

      if (!value || value.length > 1000) {
        throw new Error(
          `گزینه‌های سؤال شماره ${index + 1} معتبر نیستند.`
        );
      }

      return value;
    });

    const answer = Number(question.answer);

    if (
      !Number.isInteger(answer) ||
      answer < 0 ||
      answer > 3
    ) {
      throw new Error(
        `پاسخ صحیح سؤال شماره ${index + 1} باید عددی بین ۰ تا ۳ باشد.`
      );
    }

    return {
      text,
      options,
      answer
    };
  });
}

// -------------------------
// تصحیح دفترچه
// -------------------------

function gradeBooklet(questions, answers) {
  let correct = 0;
  let wrong = 0;
  let unanswered = 0;

  const details = questions.map((question, index) => {
    const given = answers?.[index];

    if (given === undefined || given === null || given === "") {
      unanswered++;

      return {
        question: index + 1,
        status: "unanswered"
      };
    }

    if (Number(given) === question.answer) {
      correct++;

      return {
        question: index + 1,
        status: "correct"
      };
    }

    wrong++;

    return {
      question: index + 1,
      status: "wrong"
    };
  });

  const total = questions.length;
  const percent = total
    ? Math.round((correct / total) * 10000) / 100
    : 0;

  return {
    correct,
    wrong,
    unanswered,
    total,
    percent,
    details
  };
}

function calculateResult(attempt) {
  const first = attempt.booklet1Result;
  const second = attempt.booklet2Result;

  const totalCorrect = first.correct + second.correct;
  const totalWrong = first.wrong + second.wrong;
  const totalUnanswered =
    first.unanswered + second.unanswered;

  const totalQuestions = first.total + second.total;

  const percent = totalQuestions
    ? Math.round(
        (totalCorrect / totalQuestions) * 10000
      ) / 100
    : 0;

  return {
    totalCorrect,
    totalWrong,
    totalUnanswered,
    totalQuestions,
    percent,
    score: Math.round((percent / 5) * 100) / 100
  };
}

// -------------------------
// بررسی زمان آزمون
// -------------------------

function canEnterExam(exam) {
  if (exam.status !== "active") {
    return false;
  }

  const now = Date.now();

  if (
    exam.start_at &&
    now < new Date(exam.start_at).getTime()
  ) {
    return false;
  }

  if (
    exam.entry_deadline &&
    now > new Date(exam.entry_deadline).getTime()
  ) {
    return false;
  }

  return true;
}

// -------------------------
// پیدا کردن آزمون و شرکت‌کننده
// -------------------------

function getAttempt(req, res) {
  const attempt = attempts.get(req.params.id);

  if (!attempt) {
    sendError(res, 404, "آزمون یا شناسه شرکت‌کننده پیدا نشد.");
    return null;
  }

  return attempt;
}

function publicQuestions(questions) {
  return questions.map(question => ({
    text: question.text,
    options: question.options
  }));
}

// -------------------------
// شروع دفترچه دوم
// -------------------------

function startSecondBooklet(attempt) {
  if (attempt.currentBooklet === 2) {
    return;
  }

  attempt.currentBooklet = 2;

  attempt.booklet2StartedAt = new Date().toISOString();

  attempt.booklet2Deadline = new Date(
    Date.now() + 25 * 60 * 1000
  ).toISOString();
}

// -------------------------
// پایان آزمون
// -------------------------

function finalizeAttempt(attempt) {
  if (attempt.submittedAt) {
    return;
  }

  const exam = exams.get(attempt.examId);

  if (!exam) {
    return;
  }

  if (!attempt.booklet1Result) {
    attempt.booklet1Result = gradeBooklet(
      exam.booklet1,
      attempt.booklet1Answers
    );
  }

  if (!attempt.booklet2Result) {
    attempt.booklet2Result = gradeBooklet(
      exam.booklet2,
      attempt.booklet2Answers
    );
  }

  attempt.result = calculateResult(attempt);
  attempt.submittedAt = new Date().toISOString();
  attempt.currentBooklet = 3;
}

// -------------------------
// محاسبه رتبه
// -------------------------

function getRank(attempt) {
  if (!attempt.result) {
    return null;
  }

  const sameExam = [...attempts.values()]
    .filter(item =>
      item.examId === attempt.examId &&
      item.result
    );

  sameExam.sort((a, b) => {
    if (b.result.score !== a.result.score) {
      return b.result.score - a.result.score;
    }

    if (b.result.totalCorrect !== a.result.totalCorrect) {
      return b.result.totalCorrect - a.result.totalCorrect;
    }

    return new Date(a.submittedAt) - new Date(b.submittedAt);
  });

  return sameExam.findIndex(
    item => item.id === attempt.id
  ) + 1;
}

// -------------------------
// مسیر اصلی و وضعیت سرور
// -------------------------

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    status: "running",
    storage: "memory"
  });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/admin.html", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// -------------------------
// نمایش آزمون‌های فعال برای دانش‌آموز
// -------------------------

app.get("/api/exams", (req, res) => {
  const availableExams = [...exams.values()]
    .filter(exam => exam.status === "active")
    .map(exam => ({
      id: exam.id,
      title: exam.title,
      description: exam.description,
      status: exam.status,
      start_at: exam.start_at,
      entry_deadline: exam.entry_deadline,
      booklet1_duration: 60,
      booklet2_duration: 25,
      canEnter: canEnterExam(exam)
    }));

  res.json(availableExams);
});

// -------------------------
// ورود مدیر
// -------------------------

app.post("/api/admin/login", (req, res) => {
  const password = String(req.body.password || "");

  if (password !== ADMIN_PASSWORD) {
    return sendError(res, 401, "رمز عبور مدیریت اشتباه است.");
  }

  req.session.regenerate(error => {
    if (error) {
      return sendError(res, 500, "ورود انجام نشد.");
    }

    req.session.isAdmin = true;

    req.session.save(saveError => {
      if (saveError) {
        return sendError(res, 500, "ذخیره نشست انجام نشد.");
      }

      res.json({
        success: true,
        message: "ورود مدیر موفق بود."
      });
    });
  });
});

app.post("/api/admin/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("patogh_admin_session");

    res.json({
      success: true,
      message: "از پنل مدیریت خارج شدید."
    });
  });
});
// -------------------------
// ایجاد آزمون توسط مدیر
// -------------------------

app.post("/api/admin/exams", requireAdmin, (req, res) => {
  try {
    const title = String(req.body.title || "").trim();
    const description = String(req.body.description || "").trim();

    if (!title || title.length > 200) {
      return sendError(res, 400, "عنوان آزمون معتبر نیست.");
    }

    if (description.length > 2000) {
      return sendError(res, 400, "توضیحات بیش از حد طولانی است.");
    }

    const startAt = validDate(req.body.start_at);
    const entryDeadline = validDate(req.body.entry_deadline);

    if (startAt === undefined || entryDeadline === undefined) {
      return sendError(res, 400, "تاریخ واردشده معتبر نیست.");
    }

    if (
      startAt &&
      entryDeadline &&
      new Date(entryDeadline) < new Date(startAt)
    ) {
      return sendError(
        res,
        400,
        "مهلت ورود نمی‌تواند قبل از زمان شروع باشد."
      );
    }

    const booklet1 = normalizeQuestions(req.body.booklet1);
    const booklet2 = normalizeQuestions(req.body.booklet2);

    const exam = {
      id: makeId(),
      title,
      description,
      start_at: startAt,
      entry_deadline: entryDeadline,
      booklet1,
      booklet2,
      status: "active",
      createdAt: new Date().toISOString()
    };

    exams.set(exam.id, exam);

    res.status(201).json({
      success: true,
      message: "آزمون با موفقیت ایجاد شد.",
      exam: {
        id: exam.id,
        title: exam.title,
        status: exam.status
      }
    });

  } catch (error) {
    sendError(res, 400, error.message);
  }
});

// -------------------------
// فهرست آزمون‌های پنل مدیریت
// -------------------------

app.get("/api/admin/exams", requireAdmin, (req, res) => {
  const result = [...exams.values()].map(exam => ({
    id: exam.id,
    title: exam.title,
    description: exam.description,
    start_at: exam.start_at,
    entry_deadline: exam.entry_deadline,
    status: exam.status,
    createdAt: exam.createdAt,
    booklet1Questions: exam.booklet1.length,
    booklet2Questions: exam.booklet2.length
  }));

  res.json(result);
});

// -------------------------
// تغییر وضعیت آزمون
// -------------------------

app.patch(
  "/api/admin/exams/:id/status",
  requireAdmin,
  (req, res) => {
    const exam = exams.get(req.params.id);

    if (!exam) {
      return sendError(res, 404, "آزمون پیدا نشد.");
    }

    const allowed = ["active", "inactive", "cancelled"];
    const status = String(req.body.status || "");

    if (!allowed.includes(status)) {
      return sendError(res, 400, "وضعیت انتخاب‌شده معتبر نیست.");
    }

    exam.status = status;

    res.json({
      success: true,
      message: "وضعیت آزمون تغییر کرد."
    });
  }
);

// -------------------------
// شروع آزمون توسط دانش‌آموز
// -------------------------

app.post("/api/exams/:id/start", (req, res) => {
  const exam = exams.get(req.params.id);

  if (!exam) {
    return sendError(res, 404, "آزمون پیدا نشد.");
  }

  if (!canEnterExam(exam)) {
    return sendError(
      res,
      403,
      "در حال حاضر امکان ورود به این آزمون وجود ندارد."
    );
  }

  const name = String(req.body.name || "").trim();
  const family = String(req.body.family || "").trim();

  if (
    !name ||
    !family ||
    name.length > 100 ||
    family.length > 100
  ) {
    return sendError(
      res,
      400,
      "نام و نام خانوادگی را به‌درستی وارد کنید."
    );
  }

  const normalizedName = normalizeName(name);
  const normalizedFamily = normalizeName(family);

  // جلوگیری از شروع مجدد با همان نام و نام خانوادگی
  const previous = [...attempts.values()].find(item =>
    item.examId === exam.id &&
    item.normalizedName === normalizedName &&
    item.normalizedFamily === normalizedFamily
  );

  if (previous) {
    if (previous.submittedAt) {
      return sendError(
        res,
        409,
        "با این نام و نام خانوادگی قبلاً در این آزمون شرکت کرده‌اید."
      );
    }

    return res.json({
      success: true,
      attemptId: previous.id,
      currentBooklet: previous.currentBooklet
    });
  }

  const now = new Date();

  const attempt = {
    id: makeId(),
    examId: exam.id,
    name,
    family,
    normalizedName,
    normalizedFamily,

    currentBooklet: 1,

    booklet1Answers: {},
    booklet2Answers: {},

    booklet1StartedAt: now.toISOString(),
    booklet1Deadline: new Date(
      now.getTime() + 60 * 60 * 1000
    ).toISOString(),

    booklet2StartedAt: null,
    booklet2Deadline: null,

    booklet1Result: null,
    booklet2Result: null,

    result: null,
    submittedAt: null
  };

  attempts.set(attempt.id, attempt);

  res.status(201).json({
    success: true,
    attemptId: attempt.id,
    currentBooklet: 1,
    deadline: attempt.booklet1Deadline
  });
});

// -------------------------
// دریافت دفترچه فعلی
// -------------------------

app.get("/api/attempts/:id/current", (req, res) => {
  const attempt = getAttempt(req, res);

  if (!attempt) return;

  if (attempt.submittedAt) {
    return sendError(res, 409, "این آزمون قبلاً ثبت نهایی شده است.");
  }

  const exam = exams.get(attempt.examId);

  if (!exam) {
    return sendError(res, 404, "اطلاعات آزمون پیدا نشد.");
  }

  // اگر زمان دفترچه اول تمام شده باشد
  if (
    attempt.currentBooklet === 1 &&
    Date.now() >= new Date(attempt.booklet1Deadline).getTime()
  ) {
    attempt.booklet1Result = gradeBooklet(
      exam.booklet1,
      attempt.booklet1Answers
    );

    startSecondBooklet(attempt);
  }

  // اگر زمان دفترچه دوم تمام شده باشد
  if (
    attempt.currentBooklet === 2 &&
    Date.now() >= new Date(attempt.booklet2Deadline).getTime()
  ) {
    finalizeAttempt(attempt);

    return sendError(
      res,
      409,
      "زمان آزمون تمام شده و پاسخ‌ها ثبت نهایی شده‌اند."
    );
  }

  const isFirst = attempt.currentBooklet === 1;

  const questions = isFirst
    ? exam.booklet1
    : exam.booklet2;

  const answers = isFirst
    ? attempt.booklet1Answers
    : attempt.booklet2Answers;

  const deadline = isFirst
    ? attempt.booklet1Deadline
    : attempt.booklet2Deadline;

  res.json({
    success: true,
    examTitle: exam.title,
    booklet: attempt.currentBooklet,
    questions: publicQuestions(questions),
    answers,
    deadline
  });
});

// -------------------------
// ذخیره پاسخ‌ها
// -------------------------

app.put("/api/attempts/:id/answers", (req, res) => {
  const attempt = getAttempt(req, res);

  if (!attempt) return;

  if (attempt.submittedAt) {
    return sendError(res, 409, "آزمون ثبت نهایی شده است.");
  }

  const exam = exams.get(attempt.examId);

  if (!exam) {
    return sendError(res, 404, "آزمون پیدا نشد.");
  }

  const isFirst = attempt.currentBooklet === 1;

  if (!isFirst && attempt.currentBooklet !== 2) {
    return sendError(res, 409, "دفترچه فعالی وجود ندارد.");
  }

  const deadline = isFirst
    ? attempt.booklet1Deadline
    : attempt.booklet2Deadline;

  if (Date.now() >= new Date(deadline).getTime()) {
    return sendError(res, 409, "زمان این دفترچه به پایان رسیده است.");
  }

  const questions = isFirst
    ? exam.booklet1
    : exam.booklet2;

  const incoming = req.body.answers;

  if (
    !incoming ||
    typeof incoming !== "object" ||
    Array.isArray(incoming)
  ) {
    return sendError(res, 400, "ساختار پاسخ‌ها معتبر نیست.");
  }

  const cleanAnswers = {};

  for (const [key, value] of Object.entries(incoming)) {
    const index = Number(key);
    const answer = Number(value);

    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= questions.length
    ) {
      return sendError(res, 400, "شماره سؤال معتبر نیست.");
    }

    if (
      !Number.isInteger(answer) ||
      answer < 0 ||
      answer > 3
    ) {
      return sendError(res, 400, "شماره گزینه معتبر نیست.");
    }

    cleanAnswers[index] = answer;
  }

  if (isFirst) {
    attempt.booklet1Answers = cleanAnswers;
  } else {
    attempt.booklet2Answers = cleanAnswers;
  }

  res.json({
    success: true,
    message: "پاسخ‌ها ذخیره شدند."
  });
});

// -------------------------
// ثبت دفترچه اول
// -------------------------

app.post("/api/attempts/:id/booklet1/submit", (req, res) => {
  const attempt = getAttempt(req, res);

  if (!attempt) return;

  if (attempt.submittedAt) {
    return sendError(res, 409, "آزمون قبلاً ثبت نهایی شده است.");
  }

  if (attempt.currentBooklet !== 1) {
    return sendError(res, 409, "دفترچه اول قبلاً ثبت شده است.");
  }

  const exam = exams.get(attempt.examId);

  if (!exam) {
    return sendError(res, 404, "آزمون پیدا نشد.");
  }

  // اگر هنوز زمان باقی است، آخرین پاسخ‌ها ذخیره شوند
  if (Date.now() < new Date(attempt.booklet1Deadline).getTime()) {
    const incoming = req.body.answers;

    if (
      incoming &&
      typeof incoming === "object" &&
      !Array.isArray(incoming)
    ) {
      const cleanAnswers = {};

      for (const [key, value] of Object.entries(incoming)) {
        const index = Number(key);
        const answer = Number(value);

        if (
          Number.isInteger(index) &&
          index >= 0 &&
          index < exam.booklet1.length &&
          Number.isInteger(answer) &&
          answer >= 0 &&
          answer <= 3
        ) {
          cleanAnswers[index] = answer;
        }
      }

      attempt.booklet1Answers = cleanAnswers;
    }
  }

  attempt.booklet1Result = gradeBooklet(
    exam.booklet1,
    attempt.booklet1Answers
  );

  startSecondBooklet(attempt);

  res.json({
    success: true,
    message: "دفترچه اول ثبت شد.",
    currentBooklet: 2,
    deadline: attempt.booklet2Deadline
  });
});

// -------------------------
// ثبت دفترچه دوم و پایان آزمون
// -------------------------

app.post("/api/attempts/:id/booklet2/submit", (req, res) => {
  const attempt = getAttempt(req, res);

  if (!attempt) return;

  if (attempt.submittedAt) {
    return sendError(res, 409, "آزمون قبلاً ثبت نهایی شده است.");
  }

  if (attempt.currentBooklet !== 2) {
    return sendError(res, 409, "ابتدا باید دفترچه اول را ثبت کنید.");
  }

  const exam = exams.get(attempt.examId);

  if (!exam) {
    return sendError(res, 404, "آزمون پیدا نشد.");
  }

  if (Date.now() < new Date(attempt.booklet2Deadline).getTime()) {
    const incoming = req.body.answers;

    if (
      incoming &&
      typeof incoming === "object" &&
      !Array.isArray(incoming)
    ) {
      const cleanAnswers = {};

      for (const [key, value] of Object.entries(incoming)) {
        const index = Number(key);
        const answer = Number(value);

        if (
          Number.isInteger(index) &&
          index >= 0 &&
          index < exam.booklet2.length &&
          Number.isInteger(answer) &&
          answer >= 0 &&
          answer <= 3
        ) {
          cleanAnswers[index] = answer;
        }
      }

      attempt.booklet2Answers = cleanAnswers;
    }
  }

  attempt.booklet2Result = gradeBooklet(
    exam.booklet2,
    attempt.booklet2Answers
  );

  finalizeAttempt(attempt);

  res.json({
    success: true,
    message: "آزمون با موفقیت ثبت نهایی شد.",
    result: attempt.result,
    rank: getRank(attempt)
  });
});

// -------------------------
// مشاهده نتیجه شرکت‌کننده
// -------------------------

app.get("/api/attempts/:id/result", (req, res) => {
  const attempt = getAttempt(req, res);

  if (!attempt) return;

  if (!attempt.submittedAt || !attempt.result) {
    return sendError(res, 409, "هنوز نتیجه آزمون آماده نیست.");
  }

  const exam = exams.get(attempt.examId);

  res.json({
    success: true,
    examTitle: exam?.title || "آزمون",
    name: attempt.name,
    family: attempt.family,
    score: attempt.result.score,
    percent: attempt.result.percent,
    totalCorrect: attempt.result.totalCorrect,
    totalWrong: attempt.result.totalWrong,
    totalUnanswered: attempt.result.totalUnanswered,
    totalQuestions: attempt.result.totalQuestions,
    rank: getRank(attempt),
    submittedAt: attempt.submittedAt
  });
});

// -------------------------
// -------------------------
// دریافت نتایج برای پنل مدیریت
// -------------------------

app.get("/api/admin/results", requireAdmin, (req, res) => {
  const rows = [...attempts.values()]
    .filter(attempt => attempt.submittedAt && attempt.result)
    .map(attempt => {
      const exam = exams.get(attempt.examId);

      return {
        id: attempt.id,
        examId: attempt.examId,
        examTitle: exam ? exam.title : "آزمون حذف‌شده",
        name: attempt.name,
        family: attempt.family,
        rank: getRank(attempt),
        score: attempt.result.score,
        percent: attempt.result.percent,
        totalCorrect: attempt.result.totalCorrect,
        totalWrong: attempt.result.totalWrong,
        totalUnanswered: attempt.result.totalUnanswered,
        totalQuestions: attempt.result.totalQuestions,
        submittedAt: attempt.submittedAt
      };
    });

  rows.sort((a, b) => {
    if (a.examId !== b.examId) {
      return a.examTitle.localeCompare(b.examTitle, "fa");
    }
    return a.rank - b.rank;
  });

  res.json(rows);
});

// -------------------------
// مدیریت خطاها
// -------------------------

app.use((req, res) => {
  sendError(res, 404, "مسیر موردنظر پیدا نشد.");
});

app.use((error, req, res, next) => {
  console.error("Server error:", error);

  if (res.headersSent) {
    return next(error);
  }

  sendError(res, 500, "خطای داخلی سرور رخ داد.");
});

// -------------------------
// راه‌اندازی سرور
// -------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Patogh Darsi running on port ${PORT}`);
  console.log("Storage mode: temporary memory storage");
});

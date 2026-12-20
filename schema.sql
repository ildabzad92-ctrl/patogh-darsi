
CREATE TABLE IF NOT EXISTS students (
    id BIGSERIAL PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    family VARCHAR(100) NOT NULL,
    username VARCHAR(80) UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS exams (
    id BIGSERIAL PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    description TEXT DEFAULT '',
    status VARCHAR(20) NOT NULL DEFAULT 'inactive'
        CHECK (status IN ('active', 'inactive', 'cancelled')),
    start_at TIMESTAMPTZ,
    entry_deadline TIMESTAMPTZ,

    booklet1 JSONB NOT NULL,
    booklet2 JSONB NOT NULL,

    booklet1_duration INTEGER NOT NULL DEFAULT 60
        CHECK (booklet1_duration = 60),

    booklet2_duration INTEGER NOT NULL DEFAULT 25
        CHECK (booklet2_duration = 25),

    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS exam_attempts (
    id BIGSERIAL PRIMARY KEY,
    exam_id BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,

    current_booklet INTEGER NOT NULL DEFAULT 1
        CHECK (current_booklet IN (1, 2)),

    booklet1_started_at TIMESTAMPTZ,
    booklet1_deadline TIMESTAMPTZ,
    booklet1_answers JSONB NOT NULL DEFAULT '{}'::jsonb,
    booklet1_result JSONB,

    booklet2_started_at TIMESTAMPTZ,
    booklet2_deadline TIMESTAMPTZ,
    booklet2_answers JSONB NOT NULL DEFAULT '{}'::jsonb,
    booklet2_result JSONB,

    submitted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE (exam_id, student_id)
);

CREATE TABLE IF NOT EXISTS user_sessions (
    sid VARCHAR NOT NULL PRIMARY KEY,
    sess JSON NOT NULL,
    expire TIMESTAMP(6) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_exam_attempts_exam
ON exam_attempts(exam_id);

CREATE INDEX IF NOT EXISTS idx_exam_attempts_student
ON exam_attempts(student_id);

CREATE INDEX IF NOT EXISTS idx_exam_attempts_submitted
ON exam_attempts(submitted_at);

CREATE INDEX IF NOT EXISTS idx_exams_status
ON exams(status);

CREATE INDEX IF NOT EXISTS idx_students_username
ON students(username);

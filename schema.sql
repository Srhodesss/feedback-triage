PRAGMA foreign_keys = ON;

-- Core feedback submissions table
CREATE TABLE feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_text TEXT NOT NULL,
    source TEXT,
    source_ref TEXT,
    reporter_name TEXT,
    reporter_email TEXT,
    status TEXT DEFAULT 'new',
    priority INTEGER DEFAULT 3,
    assigned_to TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Attachments stored in R2
CREATE TABLE attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id INTEGER NOT NULL,
    r2_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL,
    FOREIGN KEY (feedback_id) REFERENCES feedback(id) ON DELETE CASCADE
);

-- AI analysis results
CREATE TABLE ai_analysis (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id INTEGER NOT NULL UNIQUE,
    summary TEXT,
    sentiment TEXT,
    category TEXT,
    subcategory TEXT,
    suggested_priority INTEGER,
    suggested_routing TEXT,
    confidence_score REAL,
    model_used TEXT,
    analyzed_at INTEGER NOT NULL,
    FOREIGN KEY (feedback_id) REFERENCES feedback(id) ON DELETE CASCADE
);

-- Triage audit log
CREATE TABLE triage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id INTEGER NOT NULL,
    action_type TEXT NOT NULL,
    action_value TEXT,
    performed_by TEXT,
    performed_at INTEGER NOT NULL,
    FOREIGN KEY (feedback_id) REFERENCES feedback(id) ON DELETE CASCADE
);

-- Tags
CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    color TEXT,
    created_at INTEGER NOT NULL
);

-- Feedback ↔ Tags (many-to-many)
CREATE TABLE feedback_tags (
    feedback_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (feedback_id, tag_id),
    FOREIGN KEY (feedback_id) REFERENCES feedback(id) ON DELETE CASCADE,
    FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
);

-- Indexes
CREATE INDEX idx_feedback_status ON feedback(status);
CREATE INDEX idx_feedback_priority ON feedback(priority);
CREATE INDEX idx_feedback_created_at ON feedback(created_at DESC);
CREATE INDEX idx_feedback_assigned_to ON feedback(assigned_to);
CREATE INDEX idx_triage_log_feedback_id ON triage_log(feedback_id);
CREATE INDEX idx_triage_log_performed_at ON triage_log(performed_at DESC);
CREATE INDEX idx_feedback_status_priority ON feedback(status, priority);

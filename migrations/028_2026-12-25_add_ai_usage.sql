-- AI use per call, and the model an instructor chose for an activity.

-- One row per AI call: counts, times and estimated cost. Never a prompt, an
-- answer, or a student. No foreign keys, so the month's total stays right when
-- a run, activity or course is deleted. Written by server/ai/usage.js.
CREATE TABLE IF NOT EXISTS ai_usage (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  created_at DATETIME NOT NULL COMMENT 'UTC',
  course_id INT NULL,
  activity_id INT NULL,
  activity_instance_id INT NULL,
  job VARCHAR(32) NOT NULL COMMENT 'answer_check, code_check, ai_block, grading, practice, trial, summary, create, revise',
  provider VARCHAR(16) NOT NULL COMMENT 'openai or anthropic',
  model VARCHAR(100) NOT NULL,
  input_tokens INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'whole prompt, cached parts included',
  cached_tokens INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'part of input read from the cache',
  cache_write_tokens INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'part of input stored in the cache',
  output_tokens INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'thinking included',
  cost_usd DECIMAL(12,6) NULL COMMENT 'estimate; NULL = price not known',
  duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
  outcome VARCHAR(16) NOT NULL COMMENT 'ok, limit, unusable, refused, timeout, error',
  is_fallback TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'answered by AI_FALLBACK_MODEL',
  PRIMARY KEY (id),
  KEY idx_ai_usage_created (created_at),
  KEY idx_ai_usage_activity (course_id, activity_id, activity_instance_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- No row = the server's default model (AI_MODEL in server/.env).
CREATE TABLE IF NOT EXISTS activity_ai_models (
  course_id INT NOT NULL,
  activity_id INT NOT NULL,
  model VARCHAR(100) NOT NULL,
  set_by_user_id INT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, activity_id),
  CONSTRAINT fk_ai_models_course FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
  CONSTRAINT fk_ai_models_activity FOREIGN KEY (activity_id) REFERENCES pogil_activities(id) ON DELETE CASCADE,
  CONSTRAINT fk_ai_models_user FOREIGN KEY (set_by_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

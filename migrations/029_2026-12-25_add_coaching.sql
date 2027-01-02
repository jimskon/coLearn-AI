-- Group coaching (server/coaching/): the time each group has worked on a
-- question group, what the AI noted about its answers, and what it was told.
--
--   coaching_groups   the current state, one row per run and question group
--   coaching_replies  every reply, for the teacher's review and research

CREATE TABLE IF NOT EXISTS coaching_groups (
  activity_instance_id INT NOT NULL,
  group_num INT NOT NULL,
  section_key VARCHAR(64) NULL,
  planned_seconds INT NOT NULL,
  active_seconds DECIMAL(10,1) NOT NULL DEFAULT 0,
  last_tick_at DATETIME(3) NULL,
  last_activity_at DATETIME(3) NULL,
  checks INT NOT NULL DEFAULT 0,
  last_check_at DATETIME(3) NULL,
  last_answers MEDIUMTEXT NULL,
  notes MEDIUMTEXT NULL,
  reply_kind VARCHAR(20) NULL,
  reply_text TEXT NULL,
  reply_for INT NULL,
  can_continue TINYINT(1) NOT NULL DEFAULT 0,
  follow_up_asked TINYINT(1) NOT NULL DEFAULT 0,
  finished_by VARCHAR(10) NULL,
  finished_at DATETIME(3) NULL,
  PRIMARY KEY (activity_instance_id, group_num),
  CONSTRAINT coaching_groups_run FOREIGN KEY (activity_instance_id)
    REFERENCES activity_instances (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS coaching_replies (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  activity_instance_id INT NOT NULL,
  group_num INT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  check_trigger VARCHAR(10) NOT NULL,
  stage VARCHAR(10) NOT NULL,
  active_seconds DECIMAL(10,1) NOT NULL,
  planned_seconds INT NOT NULL,
  strength VARCHAR(10) NULL,
  reply_kind VARCHAR(20) NOT NULL,
  reply_text TEXT NULL,
  notes MEDIUMTEXT NULL,
  PRIMARY KEY (id),
  KEY coaching_replies_run (activity_instance_id, group_num, id),
  CONSTRAINT coaching_replies_run_fk FOREIGN KEY (activity_instance_id)
    REFERENCES activity_instances (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

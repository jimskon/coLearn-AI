-- Which students of a class are part of its research (server/research/participants.js).
-- One row per student somebody has decided about: included = 0 leaves every run
-- the student was in out of research statistics and exports. No row means nobody
-- has decided yet, and research on the class waits until someone does.

CREATE TABLE IF NOT EXISTS research_students (
  course_id INT NOT NULL,
  user_id INT NOT NULL,
  included TINYINT(1) NOT NULL,
  decided_by INT NULL,
  decided_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, user_id),
  KEY research_students_user (user_id),
  CONSTRAINT research_students_course_fk FOREIGN KEY (course_id)
    REFERENCES courses (id) ON DELETE CASCADE,
  CONSTRAINT research_students_user_fk FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT research_students_decided_by_fk FOREIGN KEY (decided_by)
    REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- View as student (server/courses/testStudent.js): each class's test student,
-- the account an instructor acts as while looking at the class as a student.
-- Nobody can log in with it. Its runs are sandbox runs, so rosters, results
-- and research leave them out.

CREATE TABLE IF NOT EXISTS test_students (
  course_id INT NOT NULL,
  user_id INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id),
  UNIQUE KEY test_students_user (user_id),
  CONSTRAINT test_students_course_fk FOREIGN KEY (course_id)
    REFERENCES courses (id) ON DELETE CASCADE,
  CONSTRAINT test_students_user_fk FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

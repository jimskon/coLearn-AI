-- People who help teach a class (server/courses/staff.js). The role counts in
-- that class only: the same person can be a student in another one.
-- courses.instructor_id stays the class's own instructor and has no row here.
-- What each role may do: server/middleware/access.js.

CREATE TABLE IF NOT EXISTS course_staff (
  course_id INT NOT NULL,
  user_id INT NOT NULL,
  role ENUM('co-instructor', 'ta') NOT NULL,
  added_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, user_id),
  KEY course_staff_user (user_id),
  CONSTRAINT course_staff_course_fk FOREIGN KEY (course_id)
    REFERENCES courses (id) ON DELETE CASCADE,
  CONSTRAINT course_staff_user_fk FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT course_staff_added_by_fk FOREIGN KEY (added_by)
    REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

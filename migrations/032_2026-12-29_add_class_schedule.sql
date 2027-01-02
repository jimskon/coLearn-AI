-- A class's schedule (server/courses/schedule.js).
--
--   course_units   the units of a class, in order
--   course_items   what a class has set for an activity: its unit and place,
--                  whether students see it, when it opens and is due, and a
--                  test's time limit. Kept apart from the groups, so it can be
--                  set before there are any. No row: nothing was set here yet,
--                  and the groups' own values count.

CREATE TABLE IF NOT EXISTS course_units (
  id INT NOT NULL AUTO_INCREMENT,
  course_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY course_units_course (course_id, position),
  CONSTRAINT course_units_course_fk FOREIGN KEY (course_id)
    REFERENCES courses (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS course_items (
  course_id INT NOT NULL,
  activity_id INT NOT NULL,
  unit_id INT NULL,
  position INT NULL,
  hidden TINYINT(1) NOT NULL DEFAULT 0,
  opens_at DATETIME NULL,
  due_at DATETIME NULL,
  minutes INT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, activity_id),
  KEY course_items_unit (unit_id),
  CONSTRAINT course_items_course_fk FOREIGN KEY (course_id)
    REFERENCES courses (id) ON DELETE CASCADE,
  CONSTRAINT course_items_activity_fk FOREIGN KEY (activity_id)
    REFERENCES pogil_activities (id) ON DELETE CASCADE,
  CONSTRAINT course_items_unit_fk FOREIGN KEY (unit_id)
    REFERENCES course_units (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Until now the app added these itself, when a due date was first used.
ALTER TABLE activity_instances
  ADD COLUMN IF NOT EXISTS assignment_due_at DATETIME NULL,
  ADD COLUMN IF NOT EXISTS submitted_late TINYINT(1) NOT NULL DEFAULT 0;

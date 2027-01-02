-- When the student of a run typed the test's access code. The server gives out
-- the questions of a test with a code only after that.
ALTER TABLE activity_instances
  ADD COLUMN IF NOT EXISTS test_code_entered_at DATETIME NULL
  COMMENT 'UTC. NULL means the access code, if the test has one, is still to be entered';

-- Whoever has answers in a test got past its code before this was recorded.
UPDATE activity_instances ai
   SET ai.test_code_entered_at = UTC_TIMESTAMP()
 WHERE ai.test_access_code IS NOT NULL
   AND ai.test_code_entered_at IS NULL
   AND (EXISTS (SELECT 1 FROM responses r WHERE r.activity_instance_id = ai.id)
     OR EXISTS (SELECT 1 FROM response_drafts d WHERE d.activity_instance_id = ai.id));

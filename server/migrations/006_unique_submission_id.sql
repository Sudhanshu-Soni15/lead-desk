-- Normalize blank/ASCII-whitespace-only submission IDs to NULL and trim remaining non-NULL values.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND TRIM(submission_id, CHAR(9, 10, 11, 12, 13, 32)) = '';

UPDATE leads
SET submission_id = TRIM(submission_id, CHAR(9, 10, 11, 12, 13, 32))
WHERE submission_id IS NOT NULL
  AND submission_id != TRIM(submission_id, CHAR(9, 10, 11, 12, 13, 32));

-- Preserve all historical leads: keep submission_id on the earliest record per group
-- and clear it on later duplicates before adding the unique index.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM leads AS earlier
    WHERE earlier.submission_id = leads.submission_id
      AND (
        earlier.created_at < leads.created_at
        OR (earlier.created_at = leads.created_at AND earlier.id < leads.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads(submission_id)
WHERE submission_id IS NOT NULL;

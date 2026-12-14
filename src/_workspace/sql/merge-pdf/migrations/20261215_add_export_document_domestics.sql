-- Apply once before deploying the API with Export Documents > Document / Domestics.
-- Adds the two workflows to the job check. Existing rows are not changed.
-- Document numbers ED26-0001 and Domestics numbers D26-0001 use MERGE_PDF_FILE_SEQUENCE,
-- their sequence rows are created on first use, like Import (I26-).
ALTER TABLE MERGE_PDF_JOB
  DROP CHECK CK_MERGE_PDF_JOB_WORKFLOW,
  ADD CONSTRAINT CK_MERGE_PDF_JOB_WORKFLOW CHECK (WORKFLOW IN ('COMBINATION', 'GENERAL', 'EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC'));

-- One Export reservation contains every invoice for the same index and HAWB.
-- Source JSON retains each individual invoice and every source column.
-- Preserve all existing revisions, audit fields, cancellation states and PDFs.
-- This migration only expands storage; it does not consolidate existing jobs.
ALTER TABLE MERGE_PDF_EXPORT_RECORD
  MODIFY COLUMN INVOICE_NO TEXT NOT NULL;

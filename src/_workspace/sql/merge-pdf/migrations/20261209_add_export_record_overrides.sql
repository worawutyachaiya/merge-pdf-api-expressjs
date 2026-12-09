-- Deploy with the API that preserves Export manual edits on workbook updates.
-- Original HAWB and SOURCE_DATA remain the workbook identity/source. Revisions
-- retain all manual edits and audit columns; the existing unique identity hash
-- also prevents two active sets from sharing the effective index + HAWB.
ALTER TABLE MERGE_PDF_EXPORT_RECORD
  ADD COLUMN HAWB_OVERRIDE VARCHAR(255) NULL AFTER HAWB,
  ADD COLUMN INVOICE_ADDITIONS JSON NULL AFTER INVOICE_NO,
  ADD COLUMN INVOICE_REMOVALS JSON NULL AFTER INVOICE_ADDITIONS;

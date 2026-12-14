-- Deploy with the API that filters Export documents by Invoice Date and MER No.
-- Both values are derived from SOURCE_DATA when Export Record is imported:
--   INVOICE_DATE: the set's Inv Date (all invoices in a set share one date).
--   REMARK:       distinct non-empty values of the workbook's Remark column (holds the MER No.).
-- DECLARATION_NO_OVERRIDE: เลขที่ใบขนสินค้า typed by a user; NULL shows the number read from the ใบขน Status04 PDF.
-- Apply once, then fill existing rows with Api/scripts/backfill-export-record-search-fields.ts.
-- Rows that are not backfilled simply do not match these two filters.
ALTER TABLE MERGE_PDF_EXPORT_RECORD
  ADD COLUMN INVOICE_DATE DATE NULL AFTER INVOICE_REMOVALS,
  ADD COLUMN REMARK TEXT NULL AFTER INVOICE_DATE,
  ADD COLUMN DECLARATION_NO_OVERRIDE VARCHAR(255) NULL AFTER REMARK,
  ADD KEY IX_MERGE_PDF_EXPORT_RECORD_INVOICE_DATE (INVOICE_DATE);

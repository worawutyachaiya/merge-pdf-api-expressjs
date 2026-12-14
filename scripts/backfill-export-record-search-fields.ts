// Fill MERGE_PDF_EXPORT_RECORD.INVOICE_DATE and REMARK for rows saved before
// migration 20261214_add_export_record_search_fields.sql.
//
// Run from Api after applying the migration:
//   npx cross-env NODE_ENV=development tsx scripts/backfill-export-record-search-fields.ts          (dry run)
//   npx cross-env NODE_ENV=development tsx scripts/backfill-export-record-search-fields.ts --apply  (write)
//
// Both values are derived from the row's own SOURCE_DATA, so the row is updated
// in place (no new revision) and UPDATE_DATE is preserved. Only rows whose
// INVOICE_DATE is still NULL are touched, so the script can be repeated safely.
import type { RowDataPacket } from 'mysql2/promise'
import { loadEnvironmentVariables } from '../src/config/env'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { exportRecordInvoiceDate, exportRecordRemark } from '../src/_workspace/services/merge-pdf/ExportRecordGrouping'
import type { ExportRecordWorkbook } from '../src/_workspace/types/merge-pdf/ExportRecord'

interface PendingRow extends RowDataPacket {
  MERGE_PDF_EXPORT_RECORD_ID: number
  REVISION_NO: number
  SOURCE_DATA: ExportRecordWorkbook | string
}

const pendingSql = `SELECT
    MERGE_PDF_EXPORT_RECORD_ID
  , REVISION_NO
  , SOURCE_DATA
FROM
    MERGE_PDF_EXPORT_RECORD
WHERE
    INVOICE_DATE IS NULL
    AND (MERGE_PDF_EXPORT_RECORD_ID, REVISION_NO) > (?, ?)
ORDER BY
    MERGE_PDF_EXPORT_RECORD_ID
  , REVISION_NO
LIMIT
    100`

const updateSql = `UPDATE MERGE_PDF_EXPORT_RECORD
SET
    INVOICE_DATE = ?
  , REMARK = ?
  , UPDATE_DATE = UPDATE_DATE
WHERE
    MERGE_PDF_EXPORT_RECORD_ID = ?
    AND REVISION_NO = ?
    AND INVOICE_DATE IS NULL`

const main = async () => {
  loadEnvironmentVariables()
  const apply = process.argv.includes('--apply')
  let cursor: [number, number] = [0, 0]
  let found = 0
  let updated = 0
  let withoutDate = 0
  for (;;) {
    const rows = await MySQLExecute.queryParams<PendingRow[]>(pendingSql, cursor)
    if (!rows.length) break
    for (const row of rows) {
      found++
      const source = typeof row.SOURCE_DATA === 'string' ? (JSON.parse(row.SOURCE_DATA) as ExportRecordWorkbook) : row.SOURCE_DATA
      const invoiceDate = exportRecordInvoiceDate(source)
      const remark = exportRecordRemark(source)
      if (!invoiceDate) withoutDate++
      if (apply && (invoiceDate || remark)) {
        await MySQLExecute.queryParams(updateSql, [invoiceDate, remark, row.MERGE_PDF_EXPORT_RECORD_ID, row.REVISION_NO])
        updated++
      }
    }
    const last = rows[rows.length - 1]
    cursor = [last.MERGE_PDF_EXPORT_RECORD_ID, last.REVISION_NO]
  }
  console.log(`${apply ? 'Updated' : 'Dry run:'} ${apply ? updated : found} of ${found} Export Record rows without INVOICE_DATE.`)
  if (withoutDate) console.log(`${withoutDate} rows have no readable Inv Date in SOURCE_DATA; they will not match the Invoice Date filter.`)
  if (!apply) console.log('Re-run with --apply to write the values.')
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Backfill failed')
    process.exit(1)
  })

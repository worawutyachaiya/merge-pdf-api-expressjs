import type { ExportRecordPreviewInput, ExportRecordImportInput } from '@src/_workspace/types/merge-pdf/ExportRecordInput'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { MySQLExecute } from '@src/businessData/dbExecute'
import { ExportRecordSQL } from '@src/_workspace/sql/merge-pdf/ExportRecordSQL'
import { readExportRecordWorkbook } from './ExportRecordWorkbook'
import { exportRecordInvoiceDate, exportRecordKey, formatExportIndex, reserveExportRecord } from './ExportRecordGrouping'
import { ExportRecordDataService } from './ExportRecordDataService'
import { MergePdfDataService } from './MergePdfDataService'
import { replaceActiveRecords } from './RecordRevisionService'
import { getAuditEmployeeCode } from './AuditActor'
import { isExportDocument } from './DocumentWorkflow'
import { effectiveExportInvoices, invoiceOverrideList } from './ExportRecordOverrides'
import type { ExistingExportRecord, ExportRecordReservation } from '@src/_workspace/types/merge-pdf/ExportRecord'

export class ExportRecordImportError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400
  ) {
    super(message)
  }
}

export const exportIdentityHash = (record: Pick<ExportRecordReservation, 'index'>): Buffer => createHash('sha256').update(exportRecordKey(record)).digest()

const parse = (fileName: string, bytes: Buffer) => {
  if (!isExportDocument()) throw new ExportRecordImportError('Export Record import is available only in Export Control', 404)
  if (!/\.xlsx$/i.test(fileName) || fileName.length > 255) throw new ExportRecordImportError('Select an .xlsx Export Record workbook')
  try {
    return reserveExportRecord(readExportRecordWorkbook(bytes))
  } catch (error) {
    throw new ExportRecordImportError(error instanceof Error ? error.message : 'Unable to read Export Record')
  }
}

const matchReservations = (reservations: ExportRecordReservation[], saved: ExistingExportRecord[]) => {
  const byKey = new Map<string, ExistingExportRecord[]>()
  for (const row of saved) {
    const source = typeof row.SOURCE_DATA === 'string' ? (JSON.parse(row.SOURCE_DATA) as ExistingExportRecord['SOURCE_DATA']) : row.SOURCE_DATA
    if (typeof source === 'string') continue
    const rawNo = (source.shipmentRow ?? source.rows[0])?.cells[source.identityColumns.index]?.value
    const number = Number(rawNo)
    const invoiceDate = exportRecordInvoiceDate(source)
    // Monthly reservations keep their original index. Match their source No. and
    // invoice year to the annual identity, even when Ship Date was in another year.
    const annual = /^E\d{2}-(\d{4,})$/.exec(row.INDEX_CODE)
    const legacyYear = /^E(\d{2})-/.exec(row.INDEX_CODE)?.[1]
    const year = invoiceDate?.slice(0, 4) ?? (legacyYear ? `20${legacyYear}` : null)
    const index =
      annual && Number(annual[1]) === number ? row.INDEX_CODE : Number.isSafeInteger(number) && number > 0 && year ? formatExportIndex(year, String(number)) : row.INDEX_CODE
    const key = exportRecordKey({ index })
    byKey.set(key, [...(byKey.get(key) ?? []), row])
  }
  return reservations.map((record) => ({ record, matches: byKey.get(exportRecordKey(record)) ?? [] }))
}

const ambiguousIssue = (record: ExportRecordReservation) => ({
  rowNumber: record.data.rows[0].rowNumber,
  message: `Multiple existing reservations use index ${record.index}. Cancel the duplicate draft before importing.`,
})

export const ExportRecordImportService = {
  preview: async (dataItem: ExportRecordPreviewInput) => {
    const { fileName, bytes } = dataItem
    const { reservations, issues } = parse(fileName, bytes)
    const matched = matchReservations(reservations, await ExportRecordDataService.matching(reservations))
    const duplicateCount = matched.filter(({ matches }) => matches.length > 0).length
    for (const { record, matches } of matched) if (matches.length > 1) issues.push(ambiguousIssue(record))
    return {
      draftCount: reservations.length,
      duplicateCount,
      newCount: reservations.length - duplicateCount,
      rowCount: reservations.reduce((count, row) => count + row.data.rows.length, 0),
      issues,
      drafts: matched.map(({ record, matches }) => ({
        index: matches[0]?.INDEX_CODE ?? record.index,
        number: record.number,
        invoiceDate: record.invoiceDate,
        hawb: record.hawb,
        invoice: record.invoice,
        invoices: record.invoices,
        rowCount: record.data.rows.length,
        firstRow: record.data.rows[0].rowNumber,
        duplicate: matches.length > 0,
        existingStatus: matches[0] ? (matches[0].INUSE !== 1 ? 'CANCELLED' : matches[0].STATUS) : null,
      })),
    }
  },
  import: async (dataItem: ExportRecordImportInput) => {
    const { fileName, bytes, updateExistingDrafts = false } = dataItem
    const { reservations, issues } = parse(fileName, bytes)
    if (issues.length) throw new ExportRecordImportError(`Correct the workbook before importing. Row ${issues[0].rowNumber}: ${issues[0].message}`)
    if (!reservations.length) throw new ExportRecordImportError('Export Record has no valid drafts to reserve')
    const actor = getAuditEmployeeCode()
    const sourceHash = createHash('sha256').update(bytes).digest()
    const sorted = reservations.map((record) => ({ record, hash: exportIdentityHash(record) })).sort((left, right) => Buffer.compare(left.hash, right.hash))
    try {
      return await MySQLExecute.withTransaction(async (conn) => {
        const result = { created: 0, updated: 0, unchanged: 0, existing: 0, completed: 0, cancelled: 0 }
        const matched = matchReservations(reservations, await ExportRecordDataService.matching(reservations, conn))
        for (const { record, matches } of matched) if (matches.length > 1) throw new ExportRecordImportError(ambiguousIssue(record).message, 409)
        const byKey = new Map(matched.map(({ record, matches }) => [exportRecordKey(record), matches]))
        const creates: { code: string; record: ExportRecordReservation; hash: Buffer }[] = []
        for (const { record, hash } of sorted) {
          const matches = byKey.get(exportRecordKey(record)) ?? []
          const existing = matches[0]
          if (existing) {
            if (existing.INUSE !== 1) {
              result.cancelled++
              continue
            }
            if (existing.STATUS !== 'DRAFT') {
              result.completed++
              continue
            }
            const saved: unknown = typeof existing.SOURCE_DATA === 'string' ? JSON.parse(existing.SOURCE_DATA) : existing.SOURCE_DATA
            if (isDeepStrictEqual(saved, record.data)) {
              result.unchanged++
              continue
            }
            if (!updateExistingDrafts) {
              result.existing++
              continue
            }
            const invoices = effectiveExportInvoices(record.invoices, invoiceOverrideList(existing.INVOICE_ADDITIONS), invoiceOverrideList(existing.INVOICE_REMOVALS))
            if (!invoices.length)
              throw new ExportRecordImportError(`No invoices remain in ${existing.INDEX_CODE} after applying manual edits. Review the draft before updating Excel.`)
            const invoiceSummary = invoices.map((invoice) => invoice.number).join(', ')
            if (Buffer.byteLength(invoiceSummary, 'utf8') > 65535) throw new ExportRecordImportError(`Invoice list is too long in ${existing.INDEX_CODE}`)
            await replaceActiveRecords(
              conn,
              'MERGE_PDF_EXPORT_RECORD',
              ExportRecordSQL.whereRecord(),
              [existing.MERGE_PDF_EXPORT_RECORD_ID],
              {
                // UAT: HAWB จาก Excel คือค่าล่าสุด จึงแทนค่าที่เคยแก้ในระบบ (ล้าง override)
                HAWB: record.hawb,
                HAWB_OVERRIDE: null,
                INVOICE_NO: invoiceSummary,
                INVOICE_DATE: record.invoiceDate,
                REMARK: record.remark,
                IDENTITY_SHA256: exportIdentityHash({ index: existing.INDEX_CODE }),
                SOURCE_FILE_NAME: fileName,
                SOURCE_SHA256: sourceHash,
                SOURCE_SHEET_NAME: record.data.sheetName,
                SOURCE_DATA: JSON.stringify(record.data),
              },
              actor
            )
            await MergePdfDataService.bumpJob(conn, existing.MERGE_PDF_JOB_ID)
            result.updated++
            continue
          }
          creates.push({ code: randomUUID(), record, hash })
        }
        if (creates.length) await ExportRecordDataService.insertReservations(conn, creates, { fileName, sourceHash, actor })
        result.created = creates.length
        return result
      })
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      if (code === 'ER_DUP_ENTRY') throw new ExportRecordImportError('Duplicate index. Review existing reservations; no partial changes were saved.', 409)
      if (code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT')
        throw new ExportRecordImportError('Export Record changed during another import. Retry the workbook; no partial changes were saved.', 409)
      throw error
    }
  },
}

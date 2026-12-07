import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { MySQLExecute } from '@src/businessData/dbExecute'
import { ExportRecordSQL } from '@src/_workspace/sql/merge-pdf/ExportRecordSQL'
import { readExportRecordWorkbook } from './ExportRecordWorkbook'
import { reserveExportRecord } from './ExportRecordGrouping'
import { ExportRecordDataService } from './ExportRecordDataService'
import { MergePdfDataService } from './MergePdfDataService'
import { replaceActiveRecords } from './RecordRevisionService'
import { getAuditEmployeeCode } from './AuditActor'
import { isExportDocument } from './DocumentWorkflow'
import type { ExportRecordReservation } from '@src/_workspace/types/merge-pdf/ExportRecord'

export class ExportRecordImportError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400
  ) {
    super(message)
  }
}

export const exportIdentityHash = (record: Pick<ExportRecordReservation, 'index' | 'hawb' | 'invoice'>): Buffer =>
  createHash('sha256')
    .update(JSON.stringify([record.index, record.hawb.toUpperCase(), record.invoice.toUpperCase()]))
    .digest()

const parse = (fileName: string, bytes: Buffer) => {
  if (!isExportDocument()) throw new ExportRecordImportError('Export Record import is available only in Export Control', 404)
  if (!/\.xlsx$/i.test(fileName) || fileName.length > 255) throw new ExportRecordImportError('Select an .xlsx Export Record workbook')
  try {
    return reserveExportRecord(readExportRecordWorkbook(bytes))
  } catch (error) {
    throw new ExportRecordImportError(error instanceof Error ? error.message : 'Unable to read Export Record')
  }
}

export const ExportRecordImportService = {
  preview: (fileName: string, bytes: Buffer) => {
    const { reservations, issues } = parse(fileName, bytes)
    return {
      draftCount: reservations.length,
      rowCount: reservations.reduce((count, row) => count + row.data.rows.length, 0),
      issues,
      drafts: reservations.map((row) => ({
        index: row.index,
        number: row.number,
        shipDate: row.shipDate,
        hawb: row.hawb,
        invoice: row.invoice,
        rowCount: row.data.rows.length,
        firstRow: row.data.rows[0].rowNumber,
      })),
    }
  },
  import: async (fileName: string, bytes: Buffer, updateExistingDrafts = false) => {
    const { reservations, issues } = parse(fileName, bytes)
    if (issues.length) throw new ExportRecordImportError(`Correct the workbook before importing. Row ${issues[0].rowNumber}: ${issues[0].message}`)
    if (!reservations.length) throw new ExportRecordImportError('Export Record has no valid drafts to reserve')
    const actor = getAuditEmployeeCode()
    const sourceHash = createHash('sha256').update(bytes).digest()
    const sorted = reservations.map((record) => ({ record, hash: exportIdentityHash(record) })).sort((left, right) => Buffer.compare(left.hash, right.hash))
    try {
      return await MySQLExecute.withTransaction(async (conn) => {
        const result = { created: 0, updated: 0, unchanged: 0, existing: 0, completed: 0, cancelled: 0 }
        for (const { record, hash } of sorted) {
          const existing = await ExportRecordDataService.findIdentity(conn, hash)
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
            await replaceActiveRecords(
              conn,
              'MERGE_PDF_EXPORT_RECORD',
              ExportRecordSQL.whereRecord(),
              [existing.MERGE_PDF_EXPORT_RECORD_ID],
              {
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
          const jobId = await MergePdfDataService.insertJob(conn, randomUUID(), record.index, record.invoice)
          await conn.execute(ExportRecordSQL.insert(), [
            jobId,
            record.index,
            record.hawb,
            record.invoice,
            hash,
            fileName,
            sourceHash,
            record.data.sheetName,
            JSON.stringify(record.data),
            actor,
            actor,
          ])
          result.created++
        }
        return result
      })
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      if (code === 'ER_DUP_ENTRY' || code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT')
        throw new ExportRecordImportError('Export Record changed during another import. Retry the workbook; no partial changes were saved.', 409)
      throw error
    }
  },
}

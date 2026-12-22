import type { PoolConnection, RowDataPacket } from 'mysql2/promise'
import { MySQLExecute } from '@src/businessData/dbExecute'
import { ExportRecordSQL } from '@src/_workspace/sql/merge-pdf/ExportRecordSQL'
import type { ExistingExportRecord, ExportRecordReservation, ExportRecordSnapshot } from '@src/_workspace/types/merge-pdf/ExportRecord'
import { exportRecordInvoices } from './ExportRecordGrouping'
import { DEFAULT_STAMP_FONT_SIZE } from './StampCoordinates'
import { effectiveExportInvoices, invoiceOverrideList } from './ExportRecordOverrides'
import { replaceActiveRecords } from './RecordRevisionService'

interface ReservationInsert {
  code: string
  record: ExportRecordReservation
  hash: Buffer
}

interface ImportSource {
  fileName: string
  sourceHash: Buffer
  actor: string
}

export const ExportRecordDataService = {
  insertReservations: async (conn: PoolConnection, items: ReservationInsert[], source: ImportSource): Promise<void> => {
    // Keep all batches in the caller's transaction. Read IDs back by UUID rather
    // than assuming AUTO_INCREMENT values are consecutive or returned in order.
    let batch: (ReservationInsert & { json: string })[] = []
    let bytes = 0
    const flush = async () => {
      if (!batch.length) return
      await conn.query(
        ExportRecordSQL.insertJobs(batch.length),
        batch.flatMap(({ code, record }) => [code, record.index, DEFAULT_STAMP_FONT_SIZE, source.actor, source.actor])
      )
      const [jobs] = await conn.query<(RowDataPacket & { JOB_ID: number; JOB_CODE: string })[]>(
        ExportRecordSQL.insertedJobs(batch.length),
        batch.map(({ code }) => code)
      )
      const ids = new Map(jobs.map((job) => [job.JOB_CODE, job.JOB_ID]))
      const values = batch.flatMap(({ code, record, hash, json }) => {
        const jobId = ids.get(code)
        if (jobId === undefined) throw new Error('Unable to resolve a newly reserved Export draft')
        return [
          jobId,
          record.index,
          record.hawb,
          record.invoice,
          hash,
          source.fileName,
          source.sourceHash,
          record.data.sheetName,
          json,
          record.invoiceDate,
          record.remark,
          source.actor,
          source.actor,
        ]
      })
      await conn.query(ExportRecordSQL.insert(batch.length), values)
      batch = []
      bytes = 0
    }
    for (const item of items) {
      const json = JSON.stringify(item.record.data)
      const size = Buffer.byteLength(json, 'utf8') + Buffer.byteLength(item.record.invoice, 'utf8') + Buffer.byteLength(item.record.remark ?? '', 'utf8') + 1024
      if (batch.length && (batch.length >= 100 || bytes + size > 1024 * 1024)) await flush()
      batch.push({ ...item, json })
      bytes += size
    }
    await flush()
  },
  byJob: async (jobId: number, conn?: PoolConnection): Promise<ExportRecordSnapshot | undefined> => {
    const sql = ExportRecordSQL.byJob(!!conn)
    const [row] = conn
      ? (await conn.query<(RowDataPacket & ExportRecordSnapshot)[]>(sql, [jobId]))[0]
      : await MySQLExecute.queryParams<(RowDataPacket & ExportRecordSnapshot)[]>(sql, [jobId])
    if (!row) return undefined
    const source = typeof row.SOURCE_DATA === 'string' ? JSON.parse(row.SOURCE_DATA) : row.SOURCE_DATA
    const invoices = exportRecordInvoices(source)
    const additions = invoiceOverrideList(row.INVOICE_ADDITIONS)
    const removals = invoiceOverrideList(row.INVOICE_REMOVALS)
    return {
      ...row,
      SOURCE_DATA: source,
      SOURCE_INVOICES: invoices,
      INVOICE_ADDITIONS: additions,
      INVOICE_REMOVALS: removals,
      INVOICES: effectiveExportInvoices(invoices, additions, removals),
    }
  },
  revise: async (conn: PoolConnection, jobId: number, changes: Record<string, unknown>, actor: string): Promise<void> => {
    const changed = await replaceActiveRecords(conn, 'MERGE_PDF_EXPORT_RECORD', ExportRecordSQL.whereJob(), [jobId], changes, actor)
    if (changed !== 1) throw new Error('Active Export Record not found')
  },
  /** Export Data: effective records of the given jobs, keyed by job ID. */
  byJobs: async (jobIds: readonly number[]): Promise<Map<number, ExportRecordSnapshot>> => {
    const records = new Map<number, ExportRecordSnapshot>()
    for (let offset = 0; offset < jobIds.length; offset += 200) {
      const ids = jobIds.slice(offset, offset + 200)
      const rows = await MySQLExecute.queryParams<(RowDataPacket & ExportRecordSnapshot & { MERGE_PDF_JOB_ID: number })[]>(ExportRecordSQL.byJobs(ids.length), ids)
      for (const row of rows) {
        const source = typeof row.SOURCE_DATA === 'string' ? JSON.parse(row.SOURCE_DATA) : row.SOURCE_DATA
        const invoices = exportRecordInvoices(source)
        records.set(row.MERGE_PDF_JOB_ID, {
          ...row,
          SOURCE_DATA: source,
          INVOICES: effectiveExportInvoices(invoices, invoiceOverrideList(row.INVOICE_ADDITIONS), invoiceOverrideList(row.INVOICE_REMOVALS)),
        })
      }
    }
    return records
  },
  // หาจาก Index (HAWB อาจถูกเปลี่ยนใน Excel) และจาก HAWB สำหรับ Index รายเดือนแบบเก่าที่ต้องคำนวณเลขใหม่ฝั่ง JS
  // งานที่ถูกยกเลิกยังคืนมาด้วย (INUSE ของ job) ให้ผู้เรียกตัดสินใจเอง
  byIndexes: async (indexes: readonly string[]): Promise<ExistingExportRecord[]> => {
    const unique = [...new Set(indexes)].sort()
    const rows: ExistingExportRecord[] = []
    for (let offset = 0; offset < unique.length; offset += 200) {
      const batch = unique.slice(offset, offset + 200)
      rows.push(...(await MySQLExecute.queryParams<(RowDataPacket & ExistingExportRecord)[]>(ExportRecordSQL.matching(batch.length), batch)))
    }
    return rows
  },
  matching: async (identities: readonly { index: string; hawb: string }[], conn?: PoolConnection): Promise<ExistingExportRecord[]> => {
    const keys = [...new Map(identities.map(({ index, hawb }) => [`${index}\u0000${hawb.trim().toUpperCase()}`, { index, hawb: hawb.trim().toUpperCase() }])).values()]
    const matches = new Map<number, ExistingExportRecord>()
    for (let offset = 0; offset < keys.length; offset += 200) {
      const batch = keys.slice(offset, offset + 200)
      const indexes = [...new Set(batch.map(({ index }) => index))].sort()
      const hawbs = [...new Set(batch.map(({ hawb }) => hawb))].sort()
      const sql = ExportRecordSQL.matching(indexes.length, !!conn, hawbs.length)
      const params = [...indexes, ...hawbs]
      const rows = conn
        ? (await conn.query<(RowDataPacket & ExistingExportRecord)[]>(sql, params))[0]
        : await MySQLExecute.queryParams<(RowDataPacket & ExistingExportRecord)[]>(sql, params)
      for (const row of rows) matches.set(row.MERGE_PDF_EXPORT_RECORD_ID, row)
    }
    return [...matches.values()]
  },
}

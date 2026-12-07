import type { PoolConnection, RowDataPacket } from 'mysql2/promise'
import { MySQLExecute } from '@src/businessData/dbExecute'
import { ExportRecordSQL } from '@src/_workspace/sql/merge-pdf/ExportRecordSQL'
import type { ExistingExportRecord, ExportRecordSnapshot } from '@src/_workspace/types/merge-pdf/ExportRecord'
import { exportRecordInvoices } from './ExportRecordGrouping'

export const ExportRecordDataService = {
  byJob: async (jobId: number): Promise<ExportRecordSnapshot | undefined> => {
    const [row] = await MySQLExecute.queryParams<(RowDataPacket & ExportRecordSnapshot)[]>(ExportRecordSQL.byJob(), [jobId])
    if (!row) return undefined
    const source = typeof row.SOURCE_DATA === 'string' ? JSON.parse(row.SOURCE_DATA) : row.SOURCE_DATA
    return { ...row, SOURCE_DATA: source, INVOICES: exportRecordInvoices(source) }
  },
  matching: async (identities: readonly { hawb: string }[], conn?: PoolConnection): Promise<ExistingExportRecord[]> => {
    const hawbs = [...new Set(identities.map(({ hawb }) => hawb.trim().toUpperCase()))].sort()
    const matches = new Map<number, ExistingExportRecord>()
    for (let offset = 0; offset < hawbs.length; offset += 200) {
      const batch = hawbs.slice(offset, offset + 200)
      const sql = ExportRecordSQL.matching(batch.length, !!conn)
      const params = batch
      const rows = conn ? (await conn.query<(RowDataPacket & ExistingExportRecord)[]>(sql, params))[0]
        : await MySQLExecute.queryParams<(RowDataPacket & ExistingExportRecord)[]>(sql, params)
      for (const row of rows) matches.set(row.MERGE_PDF_EXPORT_RECORD_ID, row)
    }
    return [...matches.values()]
  },
}

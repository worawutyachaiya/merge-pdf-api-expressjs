import type { PoolConnection, RowDataPacket } from 'mysql2/promise'
import { MySQLExecute } from '@src/businessData/dbExecute'
import { ExportRecordSQL } from '@src/_workspace/sql/merge-pdf/ExportRecordSQL'
import type { ExportRecordSnapshot } from '@src/_workspace/types/merge-pdf/ExportRecord'

export const ExportRecordDataService = {
  byJob: async (jobId: number): Promise<ExportRecordSnapshot | undefined> => {
    const [row] = await MySQLExecute.queryParams<(RowDataPacket & ExportRecordSnapshot)[]>(ExportRecordSQL.byJob(), [jobId])
    if (!row) return undefined
    return { ...row, SOURCE_DATA: typeof row.SOURCE_DATA === 'string' ? JSON.parse(row.SOURCE_DATA) : row.SOURCE_DATA }
  },
  findIdentity: async (conn: PoolConnection, hash: Buffer) => {
    const [rows] = await conn.query<
      (RowDataPacket & {
        MERGE_PDF_EXPORT_RECORD_ID: number
        MERGE_PDF_JOB_ID: number
        SOURCE_DATA: unknown
        STATUS: string
        INUSE: number
      })[]
    >(ExportRecordSQL.findIdentity(), [hash])
    return rows[0]
  },
}

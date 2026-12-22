import { getDocumentWorkflow, isExportFamily, isGeneralDocument, requiredCategoryCodes } from './DocumentWorkflow'
import { EXPORT_DOCUMENT_TYPES } from './ExportDocumentTypes'
import { SettingsSQL } from '@src/_workspace/sql/settings/SettingsSQL'
import type { DocumentOrderRow } from '@src/_workspace/types/settings/Settings'
import { RecordRevisionSQL, revisionSql } from '@src/_workspace/sql/merge-pdf/RecordRevisionSQL'
import { MergePdfSQL } from '@src/_workspace/sql/merge-pdf/MergePdfSQL'
import { getAuditEmployeeCode } from '@src/_workspace/services/merge-pdf/AuditActor'
import { FileSequenceInactiveError, ImportCodeExistsError, formatImportCode } from '@src/_workspace/services/merge-pdf/ImportFileName'
import { rotatePageCovers } from './PageAnnotations'
import { DEFAULT_STAMP_FONT_SIZE, type StampCoordinates } from './StampCoordinates'
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

import { MySQLExecute } from '@src/businessData/dbExecute'
import { replaceActiveRecords } from '@src/_workspace/services/merge-pdf/RecordRevisionService'
import type {
  DocumentStatusSummary,
  DocumentSummary,
  MergePdfDashboardJob,
  JobSummary,
  MergePdfDashboardSummary,
  PageClassification,
  PageSummary,
  PublicationSummary,
} from '@src/_workspace/types/merge-pdf/MergePdf'

interface JobRow extends RowDataPacket, JobSummary {}
interface DocumentRow extends RowDataPacket, DocumentSummary {}
interface PageRow extends RowDataPacket, PageSummary {}
interface PublicationRow extends RowDataPacket, PublicationSummary {}
interface BlobRow extends RowDataPacket {
  DOCUMENT_ID: number
  NORMALIZED_PDF_BYTES: Buffer
}
interface BinaryRow extends RowDataPacket {
  OUTPUT_PDF_BYTES: Buffer
  OUTPUT_FILE_NAME: string
}
interface PendingRow extends BinaryRow {
  PUBLICATION_ID: number
  NETWORK_PATH: string | null
}
interface PublishedRow extends PublicationRow {
  OUTPUT_PDF_BYTES: Buffer
  OUTPUT_SHA256: Buffer
}
interface PageSourceRow extends RowDataPacket {
  SOURCE_PAGE_NUMBER: number
  ROTATION_DEGREES: number
  DESKEW_DEGREES: number
  CONTENT_SCALE_PERCENT: number
  CONTENT_OFFSET_X: number
  CONTENT_OFFSET_Y: number
  NORMALIZED_PDF_BYTES: Buffer
}
interface PageThumbnailRow extends RowDataPacket {
  DOCUMENT_ID: number
  SOURCE_PAGE_NUMBER: number
  ROTATION_DEGREES: number
  PDF_PAGE_COUNT: number
}
interface CountRow extends RowDataPacket {
  NEXT_VALUE: number
}
interface FileSequenceRow extends CountRow {
  INUSE: number
}
interface JobCodeRow extends RowDataPacket {
  JOB_CODE: string
}

// Export Record search fields. Dates are calendar days (YYYY-MM-DD), inclusive.
export interface ExportListFilters {
  invoiceDateFrom?: string | null
  invoiceDateTo?: string | null
  merNo?: string
}

// Monthly codes from before the annual sequence (I26-1201 = December, number 01)
// share the I26- prefix. Skip any number an earlier job already uses so the
// annual sequence never reuses a code or overwrites its published PDF.
const firstFreeImportNumber = (prefix: string, start: number, used: ReadonlySet<string>): number => {
  let value = Math.max(1, start)
  while (used.has(formatImportCode(prefix, value))) value++
  return value
}
interface TotalRow extends RowDataPacket {
  TOTAL: number
}
interface DashboardStatsRow extends RowDataPacket {
  DRAFT_COUNT: number
  COMPLETED_COUNT: number
}
interface DashboardJobRow extends RowDataPacket, MergePdfDashboardJob {}
interface CategoryIdRow extends RowDataPacket {
  CATEGORY_ID: number
  CATEGORY_CODE?: string
}
interface ImportEntrySourceRow extends RowDataPacket {
  JOB_ID: number
  DOCUMENT_ID: number
  SOURCE_PAGE_NUMBER: number
}
interface DocumentStatusRow extends RowDataPacket {
  JOB_ID: number
  CATEGORY_ID: number
  PAGE_COUNT: number
  UNCLASSIFIED_PAGE_COUNT: number
}

export const MergePdfDataService = {
  getDetectionCategoryMap: async (): Promise<ReadonlyMap<number, number> | undefined> => {
    if (!isExportFamily()) return undefined
    const rows = await MySQLExecute.queryParams<DocumentOrderRow[]>(SettingsSQL.documentOrder())
    const ids = new Map<number, number>()
    for (const type of EXPORT_DOCUMENT_TYPES) {
      const row = rows.find((category) => category.CATEGORY_CODE === type.code)
      if (!row) throw new Error('Export document types are not configured. Apply the six-document Export migration first.')
      ids.set(type.id, row.CATEGORY_ID)
    }
    return ids
  },
  getNextImportNumber: async (prefix: string): Promise<{ value: number; active: boolean }> => {
    const [[row], used] = await Promise.all([
      MySQLExecute.queryParams<FileSequenceRow[]>(MergePdfSQL.getNextImportNumber(), [prefix]),
      MySQLExecute.queryParams<JobCodeRow[]>(MergePdfSQL.importCodesWithPrefix(), [`${prefix}%`]),
    ])
    return {
      value: firstFreeImportNumber(prefix, row?.NEXT_VALUE ?? 1, new Set(used.map((job) => job.JOB_CODE))),
      active: !row || row.INUSE === 1,
    }
  },
  getDocumentStatuses: async (jobIds: readonly number[]): Promise<Map<number, DocumentStatusSummary>> => {
    const summaries = new Map<number, DocumentStatusSummary>()
    if (!jobIds.length) return summaries
    const rows = await MySQLExecute.queryParams<DocumentStatusRow[]>(MergePdfSQL.getDocumentStatuses(jobIds), jobIds)
    for (const row of rows) {
      const summary: DocumentStatusSummary = summaries.get(row.JOB_ID) ?? { DOCUMENT_PAGE_COUNTS: {}, UNCLASSIFIED_PAGE_COUNT: 0 }
      if (Number(row.PAGE_COUNT) > 0) summary.DOCUMENT_PAGE_COUNTS[row.CATEGORY_ID] = Number(row.PAGE_COUNT)
      summary.UNCLASSIFIED_PAGE_COUNT += Number(row.UNCLASSIFIED_PAGE_COUNT)
      summaries.set(row.JOB_ID, summary)
    }
    return summaries
  },
  getDashboardSummary: async (
    from: string | null,
    to: string | null,
    createdBy: string,
    updatedFrom: string | null,
    updatedTo: string | null,
    updatedBy: string
  ): Promise<MergePdfDashboardSummary> => {
    const [stats] = await MySQLExecute.queryParams<DashboardStatsRow[]>(MergePdfSQL.dashboardStats(), [
      createdBy,
      `%${createdBy}%`,
      from,
      from,
      to,
      to,
      updatedBy,
      `%${updatedBy}%`,
      updatedFrom,
      updatedFrom,
      updatedTo,
      updatedTo,
    ])
    return {
      draftCount: Number(stats?.DRAFT_COUNT ?? 0),
      completedCount: Number(stats?.COMPLETED_COUNT ?? 0),
    }
  },
  getDashboardStatusJobs: async (
    from: string | null,
    to: string | null,
    createdBy: string,
    updatedFrom: string | null,
    updatedTo: string | null,
    updatedBy: string,
    status: 'DRAFT' | 'COMPLETED'
  ): Promise<MergePdfDashboardJob[]> =>
    MySQLExecute.queryParams<DashboardJobRow[]>(MergePdfSQL.dashboardStatusJobs(), [
      status,
      createdBy,
      `%${createdBy}%`,
      from,
      from,
      to,
      to,
      updatedBy,
      `%${updatedBy}%`,
      updatedFrom,
      updatedFrom,
      updatedTo,
      updatedTo,
    ]),

  getRequiredCategoryIds: async (conn: PoolConnection): Promise<number[]> => {
    const codes = requiredCategoryCodes()
    if (codes) {
      // Export Document / Domestics: a fixed rule over the shared Export types; a disabled type is not required.
      if (!codes.length) return []
      const [rows] = await conn.query<CategoryIdRow[]>(MergePdfSQL.getEnabledCategoryIds())
      return rows.filter((row) => row.CATEGORY_CODE && codes.includes(row.CATEGORY_CODE)).map((row) => row.CATEGORY_ID)
    }
    const [rows] = await conn.query<CategoryIdRow[]>(MergePdfSQL.getEnabledCategoryIds(true))
    return rows.map((row) => row.CATEGORY_ID)
  },

  getEnabledCategoryIds: async (conn?: PoolConnection): Promise<Set<number>> => {
    const sql = MergePdfSQL.getEnabledCategoryIds()
    const rows = conn ? (await conn.query<CategoryIdRow[]>(sql))[0] : await MySQLExecute.queryParams<CategoryIdRow[]>(sql)
    return new Set(rows.map((row) => row.CATEGORY_ID))
  },

  getImportEntrySources: (jobIds: number[]): Promise<ImportEntrySourceRow[]> =>
    jobIds.length ? MySQLExecute.queryParams<ImportEntrySourceRow[]>(MergePdfSQL.getImportEntrySources(jobIds.length), jobIds) : Promise.resolve([]),

  listJobs: async (
    search: string,
    status: 'ALL' | 'DRAFT' | 'COMPLETED',
    page: number,
    pageSize: number,
    titleFilter: string,
    updateByFilter: string,
    sortBy: 'JOB_TITLE' | 'STATUS' | 'DOCUMENT_COUNT' | 'PAGE_COUNT' | 'UPDATE_DATE' | 'UPDATE_BY',
    sortDesc: boolean,
    includingCancelled = false,
    createdBy = '',
    createDateFrom: string | null = null,
    createDateTo: string | null = null,
    updatedBy = '',
    updateDateFrom: string | null = null,
    updateDateTo: string | null = null,
    countTotal = true,
    exportFilters: ExportListFilters = {}
  ): Promise<{ rows: JobRow[]; total: number }> => {
    const { invoiceDateFrom = null, invoiceDateTo = null, merNo = '' } = exportFilters
    const params = [
      includingCancelled ? 1 : 0,
      includingCancelled ? 1 : 0,
      search,
      `%${search}%`,
      `%${search}%`,
      `%${search}%`,
      status,
      status,
      titleFilter,
      `%${titleFilter}%`,
      updateByFilter,
      `%${updateByFilter}%`,
      createdBy,
      `%${createdBy}%`,
      createDateFrom,
      createDateFrom,
      createDateTo,
      createDateTo,
      updatedBy,
      `%${updatedBy}%`,
      updateDateFrom,
      updateDateFrom,
      updateDateTo,
      updateDateTo,
      invoiceDateFrom,
      invoiceDateTo,
      merNo,
      invoiceDateFrom,
      invoiceDateFrom,
      invoiceDateTo,
      invoiceDateTo,
      merNo,
      `%${merNo}%`,
    ]
    const [rows, counts] = await Promise.all([
      MySQLExecute.queryParams<JobRow[]>(MergePdfSQL.listJobs(sortBy, sortDesc), [...params, pageSize, (page - 1) * pageSize]),
      countTotal ? MySQLExecute.queryParams<TotalRow[]>(MergePdfSQL.countJobs(), params) : [],
    ])
    return { rows, total: counts[0]?.TOTAL ?? 0 }
  },

  getJob: async (jobId: number, conn?: PoolConnection): Promise<JobRow | undefined> => {
    const sql = MergePdfSQL.getJob()
    const rows = conn ? (await conn.query<JobRow[]>(sql, [jobId]))[0] : await MySQLExecute.queryParams<JobRow[]>(sql, [jobId])
    return rows[0]
  },

  lockJob: async (conn: PoolConnection, jobId: number): Promise<JobRow | undefined> => {
    const [rows] = await conn.query<JobRow[]>(MergePdfSQL.lockJob(), [jobId])
    return rows[0]
  },

  getDocuments: async (jobId: number, conn?: PoolConnection): Promise<DocumentRow[]> => {
    const sql = MergePdfSQL.getDocuments()
    return conn ? (await conn.query<DocumentRow[]>(sql, [jobId]))[0] : MySQLExecute.queryParams<DocumentRow[]>(sql, [jobId])
  },

  getPages: async (jobId: number, conn?: PoolConnection): Promise<PageRow[]> => {
    const sql = MergePdfSQL.getPages()
    return conn ? (await conn.query<PageRow[]>(sql, [jobId]))[0] : MySQLExecute.queryParams<PageRow[]>(sql, [jobId])
  },

  getPublications: (jobId: number): Promise<PublicationRow[]> => MySQLExecute.queryParams<PublicationRow[]>(MergePdfSQL.getPublications(), [jobId]),

  getDocumentPdf: async (documentId: number): Promise<Buffer | undefined> => {
    const rows = await MySQLExecute.queryParams<BlobRow[]>(MergePdfSQL.getDocumentPdf(), [documentId])
    return rows[0]?.NORMALIZED_PDF_BYTES
  },

  getOriginalDocument: async (jobId: number, documentId: number) => {
    const [row] = await MySQLExecute.queryParams<(RowDataPacket & { ORIGINAL_FILE_NAME: string; SOURCE_MIME: string; ORIGINAL_BYTES: Buffer })[]>(
      MergePdfSQL.getOriginalDocument(),
      [jobId, documentId]
    )
    return row
  },

  getDeletionPublications: async (conn: PoolConnection, jobId: number) => {
    const [rows] = await conn.query<PublishedRow[]>(MergePdfSQL.getDeletionPublications(), [jobId])
    return rows
  },

  getPagePdfSource: async (jobId: number, pageId: number): Promise<PageSourceRow | undefined> => {
    const rows = await MySQLExecute.queryParams<PageSourceRow[]>(MergePdfSQL.getPagePdfSource(), [jobId, pageId])
    return rows[0]
  },

  getPageThumbnailSource: async (jobId: number, pageId: number): Promise<PageThumbnailRow | undefined> => {
    const rows = await MySQLExecute.queryParams<PageThumbnailRow[]>(MergePdfSQL.getPageThumbnailSource(), [jobId, pageId])
    return rows[0]
  },

  getPublicationPdf: async (jobId: number, publicationId: number): Promise<BinaryRow | undefined> => {
    const rows = await MySQLExecute.queryParams<BinaryRow[]>(MergePdfSQL.getPublicationPdf(), [jobId, publicationId])
    return rows[0]
  },

  getPendingPublication: async (jobId: number): Promise<PendingRow | undefined> => {
    const rows = await MySQLExecute.queryParams<PendingRow[]>(MergePdfSQL.getPendingPublication(), [jobId])
    return rows[0]
  },

  getLatestPublished: async (jobId: number, conn?: PoolConnection): Promise<PublishedRow | undefined> => {
    const sql = MergePdfSQL.getLatestPublished()
    const rows = conn ? (await conn.query<PublishedRow[]>(sql, [jobId]))[0] : await MySQLExecute.queryParams<PublishedRow[]>(sql, [jobId])
    return rows[0]
  },

  assignImportCode: async (conn: PoolConnection, jobId: number, prefix: string, requestedNumber?: number): Promise<string> => {
    const employeeCode = getAuditEmployeeCode()
    // A duplicate leaves the first revision unchanged and takes an exclusive allocation lock.
    // INSERT IGNORE would take shared locks and deadlock concurrent allocations.
    await conn.query(MergePdfSQL.ensureFileSequence(), [prefix, employeeCode, employeeCode])
    const [rows] = await conn.query<FileSequenceRow[]>(MergePdfSQL.lockFileSequence(), [prefix])
    if (rows[0].INUSE !== 1) throw new FileSequenceInactiveError(`Annual file sequence ${prefix} is inactive. Contact your administrator.`)
    // The sequence row lock above serializes allocations for this year.
    const [used] = await conn.query<JobCodeRow[]>(MergePdfSQL.importCodesWithPrefix(), [`${prefix}%`])
    const usedCodes = new Set(used.map((job) => job.JOB_CODE))
    const value = requestedNumber ?? firstFreeImportNumber(prefix, rows[0].NEXT_VALUE, usedCodes)
    const code = formatImportCode(prefix, value)
    // Temporary manual numbering: a used or cancelled number is never reused, and the sequence never moves backwards.
    if (requestedNumber !== undefined && usedCodes.has(code)) throw new ImportCodeExistsError(`Document number ${code} has already been used.`)
    const nextValue = Math.max(rows[0].NEXT_VALUE, value + 1)
    if (nextValue !== rows[0].NEXT_VALUE)
      await replaceActiveRecords(conn, 'MERGE_PDF_FILE_SEQUENCE', MergePdfSQL.whereFileSequence(), [prefix], { NEXT_VALUE: nextValue }, employeeCode)
    await replaceActiveRecords(conn, 'MERGE_PDF_JOB', MergePdfSQL.whereJob(), [jobId], { MERGE_PDF_JOB_CODE: code, MERGE_PDF_JOB_TITLE: code }, employeeCode)
    return code
  },

  insertJob: async (conn: PoolConnection, code: string, title: string, reference: string | null): Promise<number> => {
    const employeeCode = getAuditEmployeeCode()
    const [result] = await conn.query<ResultSetHeader>(MergePdfSQL.insertJob(), [
      code,
      title,
      reference,
      DEFAULT_STAMP_FONT_SIZE,
      getDocumentWorkflow(),
      employeeCode,
      employeeCode,
    ])
    return result.insertId
  },

  updateJob: async (conn: PoolConnection, jobId: number, title: string, reference: string | null): Promise<void> => {
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_JOB',
      MergePdfSQL.whereJob(),
      [jobId],
      { MERGE_PDF_JOB_TITLE: title, MERGE_PDF_JOB_REFERENCE: reference, ROW_VERSION: revisionSql(MergePdfSQL.incrementRowVersion()) },
      getAuditEmployeeCode()
    )
  },

  updateStampCoordinates: async (conn: PoolConnection, jobId: number, coordinates: StampCoordinates): Promise<void> => {
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_JOB',
      MergePdfSQL.whereJob(),
      [jobId],
      {
        STAMP_X: coordinates.x,
        STAMP_Y: coordinates.y,
        ...(coordinates.fontSize !== undefined ? { STAMP_FONT_SIZE: coordinates.fontSize } : {}),
        ...(coordinates.style !== undefined ? { STAMP_STYLE: JSON.stringify(coordinates.style) } : {}),
      },
      getAuditEmployeeCode()
    )
  },

  bumpJob: async (conn: PoolConnection, jobId: number): Promise<void> => {
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_JOB',
      MergePdfSQL.whereJob(),
      [jobId],
      { STATUS: revisionSql(MergePdfSQL.savedJobStatus()), ROW_VERSION: revisionSql(MergePdfSQL.incrementRowVersion()) },
      getAuditEmployeeCode()
    )
  },

  // UAT Export: เอกสารที่ Complete แล้วกลับเป็น Draft ได้ ไฟล์ที่ publish ไว้ยังอยู่ และจะถูกแทนที่เมื่อ Complete ใหม่
  // ต้องล้าง LAST_COMPLETE_DATE ด้วย เพราะทุกกฎในระบบถือว่ามีค่านี้ = Completed
  reopenAsDraft: async (conn: PoolConnection, jobId: number): Promise<void> => {
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_JOB',
      MergePdfSQL.whereJob(),
      [jobId],
      { STATUS: 'DRAFT', ROW_VERSION: revisionSql(MergePdfSQL.incrementRowVersion()), LAST_COMPLETE_DATE: null },
      getAuditEmployeeCode()
    )
  },

  updateHawb: async (conn: PoolConnection, jobId: number, hawb: string | null): Promise<void> => {
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_JOB',
      MergePdfSQL.whereJob(),
      [jobId],
      { HAWB_OVERRIDE: hawb, ROW_VERSION: revisionSql(MergePdfSQL.incrementRowVersion()) },
      getAuditEmployeeCode()
    )
  },

  softDeleteDraft: async (conn: PoolConnection, jobId: number): Promise<void> => MergePdfDataService.softDeleteJob(conn, jobId, true),

  softDeleteJob: async (conn: PoolConnection, jobId: number, draftOnly = false): Promise<void> => {
    const [result] = await conn.query<ResultSetHeader>(MergePdfSQL.softDeleteJob(), [getAuditEmployeeCode(), jobId, draftOnly ? 1 : 0])
    if (result.affectedRows !== 1) throw new Error('Active document not found')
  },

  restoreJob: async (conn: PoolConnection, jobId: number, expectedVersion: number): Promise<void> => {
    const [jobs] = await conn.query<(RowDataPacket & { ROW_VERSION: number; INUSE: number; IS_CURRENT: number; UPDATE_DATE: Date; UPDATE_BY: string })[]>(
      MergePdfSQL.lockLatestJobRevision(),
      [jobId]
    )
    const job = jobs[0]
    if (!job || job.INUSE !== 0 || job.ROW_VERSION !== expectedVersion) throw new Error('Cancelled document changed. Reload and try again')
    const actor = getAuditEmployeeCode()
    // Earlier releases also cancelled active child rows. Recover only that delete
    // operation's snapshot, leaving pages removed before cancellation untouched.
    if (job.IS_CURRENT === 0) {
      for (const table of ['MERGE_PDF_DOCUMENT', 'MERGE_PDF_PAGE', 'MERGE_PDF_PUBLICATION'] as const) {
        const [rows] = await conn.query<RowDataPacket[]>(MergePdfSQL.lockCancelledChildRevisions(table), [jobId, job.UPDATE_DATE, job.UPDATE_BY])
        if (rows.length) {
          const replacement = RecordRevisionSQL.insertReplacement(table, rows, {}, actor)
          await conn.query(replacement.sql, replacement.params)
        }
      }
    }
    await conn.query(MergePdfSQL.retireCancelledJobRevision(), [jobId, job.REVISION_NO])
    const replacement = RecordRevisionSQL.insertReplacement('MERGE_PDF_JOB', [job], { ROW_VERSION: job.ROW_VERSION + 1 }, actor)
    await conn.query(replacement.sql, replacement.params)
  },

  insertDocument: async (
    conn: PoolConnection,
    input: {
      jobId: number
      categoryId: number
      uploadOrder: number
      fileName: string
      sourceType: string
      sourceMime: string
      original: Buffer
      normalized: Buffer
      originalHash: Buffer
      normalizedHash: Buffer
      pageCount: number
      entryStatusCode: string | null
      entryStatusSource?: 'USER' | 'DOCUMENT' | null
      description?: string | null
    }
  ): Promise<number> => {
    const [result] = await conn.execute<ResultSetHeader>(MergePdfSQL.insertDocument(), [
      input.jobId,
      input.categoryId,
      input.uploadOrder,
      input.fileName,
      input.sourceType,
      input.sourceMime,
      input.original.length,
      input.originalHash,
      input.normalized.length,
      input.normalizedHash,
      input.pageCount,
      input.entryStatusCode,
      input.entryStatusCode ? (input.entryStatusSource ?? 'USER') : null,
      input.categoryId === 10 ? (input.description ?? null) : null,
      getAuditEmployeeCode(),
      getAuditEmployeeCode(),
    ])
    // mysql2's prepared binary serializer fails on larger PDF Buffers. Each BASE64
    // update stays below the development server's 64 MiB packet limit.
    await conn.query<ResultSetHeader>(MergePdfSQL.writeOriginalDocumentBytes(), [input.original.toString('base64'), result.insertId])
    await conn.query<ResultSetHeader>(MergePdfSQL.writeNormalizedDocumentBytes(), [input.normalized.toString('base64'), result.insertId])
    return result.insertId
  },

  nextUploadOrder: async (conn: PoolConnection, jobId: number): Promise<number> => {
    const [rows] = await conn.query<CountRow[]>(MergePdfSQL.nextUploadOrder(), [jobId])
    return rows[0].NEXT_VALUE
  },

  nextPageOrder: async (conn: PoolConnection, jobId: number): Promise<number> => {
    const [rows] = await conn.query<CountRow[]>(MergePdfSQL.nextPageOrder(), [jobId])
    return rows[0].NEXT_VALUE
  },

  insertPages: async (
    conn: PoolConnection,
    jobId: number,
    documentId: number,
    count: number,
    firstOrder: number,
    classifications?: readonly PageClassification[],
    description: string | null = null,
    categoryId = 10
  ): Promise<void> => {
    if (classifications && classifications.length !== count) throw new Error('Page classification count mismatch')
    for (let index = 0; index < count; index += 1) {
      const classification = classifications?.[index]
      await conn.query<ResultSetHeader>(MergePdfSQL.insertPages(), [
        jobId,
        documentId,
        classification?.categoryId ?? null,
        classification?.source ?? null,
        classification?.confidence ?? null,
        index + 1,
        firstOrder + index,
        (classification?.categoryId ?? categoryId) === 10 ? description : null,
        getAuditEmployeeCode(),
        getAuditEmployeeCode(),
      ])
    }
  },

  updatePageCategory: async (conn: PoolConnection, jobId: number, pageId: number, categoryId: number): Promise<number> => {
    return replaceActiveRecords(
      conn,
      'MERGE_PDF_PAGE',
      MergePdfSQL.whereJobPage(),
      [jobId, pageId],
      { MERGE_PDF_CATEGORY_ID: categoryId, CLASSIFICATION_SOURCE: 'USER', CLASSIFICATION_CONFIDENCE: null, ...(categoryId === 10 ? {} : { DESCRIPTION: null }) },
      getAuditEmployeeCode()
    )
  },

  updatePageDetails: async (
    conn: PoolConnection,
    jobId: number,
    pageId: number,
    changes: {
      CATEGORY_ID: number
      CLASSIFICATION_SOURCE: string | null
      CLASSIFICATION_CONFIDENCE: number | null
      ROTATION_DEGREES: number
      DESKEW_DEGREES: number
      CONTENT_SCALE_PERCENT: number
      CONTENT_OFFSET_X: number
      CONTENT_OFFSET_Y: number
      EDITOR_ANNOTATIONS?: PageSummary['EDITOR_ANNOTATIONS']
      DESCRIPTION: string | null
    }
  ): Promise<void> => {
    const { CATEGORY_ID: categoryId, EDITOR_ANNOTATIONS: annotations, ...fields } = changes
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_PAGE',
      MergePdfSQL.whereJobPage(),
      [jobId, pageId],
      {
        ...fields,
        MERGE_PDF_CATEGORY_ID: categoryId,
        DESCRIPTION: categoryId === 10 ? fields.DESCRIPTION : null,
        ...(annotations !== undefined ? { EDITOR_ANNOTATIONS: JSON.stringify(annotations ?? []) } : {}),
      },
      getAuditEmployeeCode()
    )
  },

  updateDocumentMetadata: async (
    conn: PoolConnection,
    jobId: number,
    documentId: number,
    changes: { DESCRIPTION: string | null; ENTRY_STATUS_CODE: string | null; ENTRY_STATUS_SOURCE: string | null }
  ): Promise<void> => {
    await replaceActiveRecords(conn, 'MERGE_PDF_DOCUMENT', MergePdfSQL.whereJobDocument(), [jobId, documentId], changes, getAuditEmployeeCode())
  },

  rotatePage: async (conn: PoolConnection, jobId: number, pageId: number, delta: 90 | 270, annotations?: PageSummary['EDITOR_ANNOTATIONS']): Promise<number> => {
    return replaceActiveRecords(
      conn,
      'MERGE_PDF_PAGE',
      MergePdfSQL.whereJobPage(),
      [jobId, pageId],
      {
        ROTATION_DEGREES: revisionSql(MergePdfSQL.rotatePage(), delta),
        ...(annotations?.some((item) => item.kind === 'cover') ? { EDITOR_ANNOTATIONS: JSON.stringify(rotatePageCovers(annotations, delta)) } : {}),
      },
      getAuditEmployeeCode()
    )
  },

  softDeletePage: async (conn: PoolConnection, jobId: number, pageId: number): Promise<number | undefined> => {
    const [rows] = await conn.query<(RowDataPacket & { DOCUMENT_ID: number })[]>(MergePdfSQL.lockPageDocument(), [jobId, pageId])
    if (!rows[0]) return undefined
    await conn.query<ResultSetHeader>(MergePdfSQL.softDeletePage(), [getAuditEmployeeCode(), jobId, pageId])
    return rows[0].DOCUMENT_ID
  },

  countActiveDocumentPages: async (conn: PoolConnection, documentId: number): Promise<number> => {
    const [rows] = await conn.query<CountRow[]>(MergePdfSQL.countActiveDocumentPages(), [documentId])
    return rows[0].NEXT_VALUE
  },

  reorderPages: async (conn: PoolConnection, jobId: number, ids: readonly number[]): Promise<void> => {
    if (!ids.length) return
    const order = MergePdfSQL.pageSortOrder(ids)
    const orderParams = ids.flatMap((id, index) => [id, index + 1])
    // Retire the whole reordered group before inserting, so swaps never require temporary positions.
    await replaceActiveRecords(conn, 'MERGE_PDF_PAGE', MergePdfSQL.whereJobPages(ids), [jobId, ...ids], { SORT_ORDER: revisionSql(order, ...orderParams) }, getAuditEmployeeCode())
  },

  softDeleteDocument: async (conn: PoolConnection, jobId: number, documentId: number): Promise<number> => {
    const [result] = await conn.query<ResultSetHeader>(MergePdfSQL.softDeleteDocument(), [getAuditEmployeeCode(), jobId, documentId])
    if (result.affectedRows === 1) {
      await conn.query<ResultSetHeader>(MergePdfSQL.softDeleteDocumentPages(), [getAuditEmployeeCode(), jobId, documentId])
    }
    return result.affectedRows
  },

  updateEntryStatus: async (conn: PoolConnection, jobId: number, documentId: number, statusCode: string | null): Promise<number> => {
    return replaceActiveRecords(
      conn,
      'MERGE_PDF_DOCUMENT',
      MergePdfSQL.whereImportEntryDocument(),
      [jobId, documentId, jobId],
      { ENTRY_STATUS_CODE: statusCode, ENTRY_STATUS_SOURCE: statusCode ? 'USER' : null },
      getAuditEmployeeCode()
    )
  },

  clearEntryStatus: async (conn: PoolConnection, jobId: number, documentId: number): Promise<number> => {
    return replaceActiveRecords(
      conn,
      'MERGE_PDF_DOCUMENT',
      MergePdfSQL.whereJobDocument(),
      [jobId, documentId],
      { ENTRY_STATUS_CODE: null, ENTRY_STATUS_SOURCE: null },
      getAuditEmployeeCode()
    )
  },

  getAllPdfBytes: async (conn: PoolConnection, jobId: number): Promise<BlobRow[]> => {
    const [rows] = await conn.query<BlobRow[]>(MergePdfSQL.getAllPdfBytes(), [jobId])
    return rows
  },

  allocateNextPublicationVersion: async (conn: PoolConnection, jobId: number): Promise<number> => {
    await conn.query<ResultSetHeader>(MergePdfSQL.retireFailedPublications(), [getAuditEmployeeCode(), jobId])
    const [rows] = await conn.query<CountRow[]>(MergePdfSQL.nextPublicationVersion(), [jobId])
    return rows[0].NEXT_VALUE
  },

  insertPublication: async (
    conn: PoolConnection,
    jobId: number,
    version: number,
    fileName: string,
    bytes: Buffer,
    hash: Buffer,
    pageCount: number,
    targetPath: string | null = null
  ): Promise<number> => {
    const [result] = await conn.execute<ResultSetHeader>(MergePdfSQL.insertPublication(), [
      jobId,
      version,
      fileName,
      bytes.length,
      hash,
      pageCount,
      targetPath,
      getAuditEmployeeCode(),
      getAuditEmployeeCode(),
    ])
    await conn.query<ResultSetHeader>(MergePdfSQL.writePublicationBytes(), [bytes.toString('base64'), result.insertId])
    await replaceActiveRecords(conn, 'MERGE_PDF_JOB', MergePdfSQL.whereJob(), [jobId], { STATUS: 'COMPLETING' }, getAuditEmployeeCode())
    return result.insertId
  },

  finishPublication: async (conn: PoolConnection, jobId: number, publicationId: number, networkPath: string | null): Promise<void> => {
    const completed = isGeneralDocument() || !!networkPath
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_PUBLICATION',
      MergePdfSQL.whereJobPublication(),
      [jobId, publicationId],
      {
        STATUS: completed ? 'PUBLISHED' : 'FAILED',
        NETWORK_PATH: networkPath,
        PUBLISH_DATE: completed ? new Date() : null,
        FAILURE_CODE: completed ? null : 'NETWORK_WRITE_FAILED',
      },
      getAuditEmployeeCode()
    )
    if (completed) {
      await conn.query(MergePdfSQL.retireOtherPublications(), [getAuditEmployeeCode(), jobId, publicationId])
    }
    await replaceActiveRecords(
      conn,
      'MERGE_PDF_JOB',
      MergePdfSQL.whereJob(),
      [jobId],
      {
        STATUS: revisionSql(MergePdfSQL.completedJobStatus(), completed ? 1 : null),
        ROW_VERSION: revisionSql(MergePdfSQL.incrementRowVersion()),
        LAST_COMPLETE_DATE: revisionSql(MergePdfSQL.completionTimestamp(), completed ? 1 : null),
      },
      getAuditEmployeeCode()
    )
  },
}

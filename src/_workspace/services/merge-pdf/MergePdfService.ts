import type {
  MergePdfSaveEditorInput,
  MergePdfCompleteEditorInput,
  MergePdfSaveEditorDraftInput,
  MergePdfNextCodeInput,
  MergePdfBatchPagesInput,
  MergePdfListInput,
  MergePdfExportDataInput,
  MergePdfDashboardInput,
  MergePdfDashboardStatusJobsInput,
  MergePdfDetailInput,
  MergePdfUpdateHawbInput,
  MergePdfUpdateExportRecordInput,
  MergePdfUpdateDeclarationNoInput,
  MergePdfCreateInput,
  MergePdfSaveDraftInput,
  MergePdfDeleteDraftInput,
  MergePdfDeleteJobInput,
  MergePdfRestoreJobInput,
  MergePdfCategoryPdfInput,
  MergePdfAddDocumentInput,
  MergePdfAddCombinedDocumentInput,
  MergePdfBulkExportUploadInput,
  MergePdfBulkExportUploadResult,
  MergePdfUpdatePageCategoryInput,
  MergePdfRotatePageInput,
  MergePdfRemovePageInput,
  MergePdfRemoveDocumentInput,
  MergePdfUpdateEntryStatusInput,
  MergePdfReorderInput,
  MergePdfCompleteInput,
  MergePdfDocumentPdfInput,
  MergePdfOriginalDocumentInput,
  MergePdfPagePdfInput,
  MergePdfPublicationPdfInput,
} from '@src/_workspace/types/merge-pdf/MergePdfInput'
import { getDocumentWorkflow, isExportDocument, isExportFamily, isGeneralDocument, requiresEntryStatus04, sendsEmailDigest } from './DocumentWorkflow'
import { createHash, randomUUID } from 'node:crypto'
import type { PoolConnection } from 'mysql2/promise'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { readFile, unlink } from 'node:fs/promises'

import { MySQLExecute } from '@src/businessData/dbExecute'
import { MergePdfDataService as repo } from '@src/_workspace/services/merge-pdf/MergePdfDataService'
import type { JobDetail, JobSummary, PageClassification } from '@src/_workspace/types/merge-pdf/MergePdf'

import { extractPage, mergePages, normalizeFile, stampDocumentName, type NormalizedFile } from './PdfEngine'
import { checkOutputDirectory, isSavedAt, publicationDirectory, publicationSharePath, publishPdf } from './PublicationStorage'
import { FileSequenceInactiveError, ImportCodeExistsError, formatImportCode, getImportPrefix, parseManualImportCode, prefixForYear, isImportCode } from './ImportFileName'
import { summarizeDocumentPages } from './DocumentStatus'
import { removePublishedPdfs } from './PublicationDeletion'
import { classifyCombinedPdf } from './CombinedPdfClassification'
import { detectEntryStatus04 } from './EntryStatusDetection'
import { detectHawb } from './HawbDetection'
import { detectDeclarationNumber } from './DeclarationNumberDetection'
import { applyEditorChanges, prepareEditorUploads, type PreparedEditorChanges } from './EditorChanges'
import { jobStampCoordinates } from './StampCoordinates'
import { pageLayout } from './PageLayout'
import { EmailDigestService } from '@src/_workspace/services/email-settings/EmailDigestService'
import { ExportRecordDataService } from './ExportRecordDataService'
import { exportIndex, exportPdfFileName } from './ExportPublication'
import { exportDataWorkbook, sortExportDataSets } from './ExportData'

// Export All covers at most this many documents in one file.
const EXPORT_DATA_LIMIT = 5000
import { effectiveExportInvoices, exportInvoiceChanges } from './ExportRecordOverrides'
import { exportRecordKey } from './ExportRecordGrouping'
import { getAuditEmployeeCode } from './AuditActor'

export class MergePdfError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    // รายการปัญหาทีละไฟล์ ให้หน้าจอแสดงครบในครั้งเดียว
    readonly issues: string[] = []
  ) {
    super(message)
  }
}

const assertEditable = (job: JobSummary | undefined, expectedVersion: number): JobSummary => {
  if (!job) throw new MergePdfError('Job not found', 404)
  if (job.ROW_VERSION !== expectedVersion) throw new MergePdfError('Job changed. Reload and try again', 409)
  if (job.STATUS === 'COMPLETING') throw new MergePdfError('Job is being completed', 409)
  return job
}

export const BULK_EXPORT_UPLOAD_LIMIT = 20

// รับชื่อไฟล์เช่น "e26-0993.pdf" หรือมีช่องว่าง แต่ต้องเป็นรูปแบบ Index เท่านั้น เพื่อไม่ให้ไฟล์ชื่อแปลกไปลงงานผิด
export const bulkUploadIndex = (fileName: string): string | undefined => {
  const index = path.basename(fileName, path.extname(fileName)).trim().toUpperCase()
  return /^[A-Z]+\d{2}-\d{4,}$/.test(index) ? index : undefined
}

const bulkUploadError = (issues: string[]) =>
  new MergePdfError(`Nothing was saved. Fix ${issues.length === 1 ? 'this file' : `these ${issues.length} problems`} and upload again: ${issues.join('; ')}`, 400, issues)

const sha256 = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest()

// Source PDFs are immutable. Cache only the extracted value, never the PDF bytes.
type SourcePageDetector = (bytes: Buffer, page: number) => Promise<string | null>
const sourcePageValues = (detect: SourcePageDetector) => {
  const cache = new Map<string, Promise<string | null>>()
  return (documentId: number, page: number) => {
    const key = `${documentId}:${page}`
    const cached = cache.get(key)
    if (cached) return cached
    const detection = repo
      .getDocumentPdf(documentId)
      .then((bytes) => {
        if (bytes) return detect(bytes, page)
        cache.delete(key)
        return null
      })
      .catch(() => {
        cache.delete(key)
        return null
      })
    cache.set(key, detection)
    // Only short strings are kept, so the cache can cover every document a filter walks through.
    if (cache.size > 5000) cache.delete(cache.keys().next().value!)
    return detection
  }
}
const sourceHawb = sourcePageValues(detectHawb)
const sourceDeclarationNumber = sourcePageValues(detectDeclarationNumber)
const declarationKey = (value: string | null | undefined) =>
  (value ?? '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]/gu, '')

// Reads a value from the first entry (ใบขน) page of each job, four PDFs at a time.
const detectFromEntryPages = async (jobIds: number[], read: (documentId: number, page: number) => Promise<string | null>) => {
  const sources = await repo.getImportEntrySources(jobIds)
  const values = new Map<number, string | null>()
  for (let i = 0; i < sources.length; i += 4) {
    await Promise.all(
      sources.slice(i, i + 4).map(async (source) => {
        values.set(source.JOB_ID, await read(source.DOCUMENT_ID, source.SOURCE_PAGE_NUMBER))
      })
    )
  }
  return values
}

const getDetectedHawb = (jobs: readonly JobSummary[]) =>
  detectFromEntryPages(
    jobs.filter((job) => job.INUSE === 1 && job.HAWB_OVERRIDE === null).map((job) => job.JOB_ID),
    sourceHawb
  )

type JobWithHawb = JobSummary & {
  HAWB: string | null
  DECLARATION_NO?: string | null
  /** MANUAL: typed by a user. PDF: read from the ใบขน Status04 page. null: none (scanned or missing). */
  DECLARATION_NO_SOURCE?: 'MANUAL' | 'PDF' | null
}

// Export search result: เลขที่ใบขนสินค้า. A value typed by a user wins; otherwise it is
// read from the ใบขน Status04 page. A scanned (image-only) page has no text to read.
// Applied to the returned page only, so the HAWB filter never opens every PDF.
const withDeclarationNumber = async (jobs: JobWithHawb[]): Promise<JobWithHawb[]> => {
  if (!isExportDocument()) return jobs
  const pending = jobs.filter((job) => job.INUSE === 1 && job.DECLARATION_NO_OVERRIDE == null).map((job) => job.JOB_ID)
  const detected = await detectFromEntryPages(pending, sourceDeclarationNumber)
  return jobs.map((job) => {
    if (job.DECLARATION_NO_OVERRIDE != null) return { ...job, DECLARATION_NO: job.DECLARATION_NO_OVERRIDE, DECLARATION_NO_SOURCE: 'MANUAL' }
    const value = detected.get(job.JOB_ID) ?? null
    return { ...job, DECLARATION_NO: value, DECLARATION_NO_SOURCE: value ? 'PDF' : null }
  })
}

const withHawb = async (jobs: JobSummary[]): Promise<JobWithHawb[]> => {
  if (isGeneralDocument()) return jobs.map((job) => ({ ...job, HAWB: null }))
  if (isExportDocument()) return jobs.map((job) => ({ ...job, HAWB: job.EXPORT_HAWB ?? null }))
  const detected = await getDetectedHawb(jobs)
  return jobs.map((job) => ({ ...job, HAWB: job.HAWB_OVERRIDE ?? detected.get(job.JOB_ID) ?? null }))
}

const detail = async (jobId: number): Promise<JobDetail> => {
  const job = await repo.getJob(jobId)
  if (!job) throw new MergePdfError('Job not found', 404)
  const [documents, pages, publications] = await Promise.all([repo.getDocuments(jobId), repo.getPages(jobId), repo.getPublications(jobId)])
  return {
    job: { ...job, ...(isExportDocument() ? { HAWB: job.EXPORT_HAWB ?? null } : {}), ...(!isGeneralDocument() ? summarizeDocumentPages(pages) : {}) },
    ...(isExportDocument() ? { exportRecord: await ExportRecordDataService.byJob(jobId) } : {}),
    documents,
    pages,
    publications: publications.map((publication) => ({ ...publication, SHARE_PATH: publicationSharePath(publication.NETWORK_PATH) })),
  }
}

interface DocumentWrite {
  categoryId: number
  entryStatusCode: string | null
  fileName: string
  bytes: Buffer
  normalized: NormalizedFile
  classifications?: readonly PageClassification[]
  description: string | null
  autoConfirmed: boolean
}

// ตรวจ status 04 นอก transaction เพราะอ่าน PDF ช้า และไม่ควรล็อก job ระหว่างนั้น
const prepareDocumentWrite = async (
  categoryId: number,
  entryStatusCode: string | null,
  fileName: string,
  bytes: Buffer,
  normalized: NormalizedFile,
  classifications?: readonly PageClassification[],
  description: string | null = null
): Promise<DocumentWrite> => {
  if (isGeneralDocument()) {
    categoryId = 10
    entryStatusCode = null
    classifications = undefined
  }
  const entryPages = Array.from({ length: normalized.pageCount }, (_, index) => index + 1).filter((number) => (classifications?.[number - 1].categoryId ?? categoryId) === 1)
  const autoConfirmed = !isGeneralDocument() && !entryStatusCode && normalized.sourceType === 'PDF' && (await detectEntryStatus04(normalized.pdfBytes, entryPages))
  return { categoryId, entryStatusCode, fileName, bytes, normalized, classifications, description, autoConfirmed }
}

const persistDocument = async (
  jobId: number,
  expectedVersion: number,
  categoryId: number,
  entryStatusCode: string | null,
  fileName: string,
  bytes: Buffer,
  normalized: NormalizedFile,
  classifications?: readonly PageClassification[],
  description: string | null = null
): Promise<JobDetail> => {
  const write = await prepareDocumentWrite(categoryId, entryStatusCode, fileName, bytes, normalized, classifications, description)
  await MySQLExecute.withTransaction(async (conn) => {
    assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
    await writeDocument(conn, jobId, write)
  })
  return detail(jobId)
}

const writeDocument = async (conn: PoolConnection, jobId: number, write: DocumentWrite): Promise<void> => {
  const { categoryId, entryStatusCode, fileName, bytes, normalized, classifications, description, autoConfirmed } = write
  const hasOther = classifications ? classifications.some((page) => page.categoryId === 10) : categoryId === 10
  const enabled = isGeneralDocument() ? new Set([10]) : await repo.getEnabledCategoryIds(conn)
  if (!enabled.has(categoryId) || classifications?.some((page) => !enabled.has(page.categoryId))) throw new MergePdfError('A selected document type is no longer enabled', 400)
  const uploadOrder = await repo.nextUploadOrder(conn, jobId)
  const firstOrder = await repo.nextPageOrder(conn, jobId)
  const documentId = await repo.insertDocument(conn, {
    jobId,
    categoryId,
    uploadOrder,
    fileName,
    sourceType: normalized.sourceType,
    sourceMime: normalized.sourceMime,
    original: bytes,
    normalized: normalized.pdfBytes,
    originalHash: sha256(bytes),
    normalizedHash: sha256(normalized.pdfBytes),
    pageCount: normalized.pageCount,
    entryStatusCode: entryStatusCode ?? (autoConfirmed ? '04' : null),
    entryStatusSource: autoConfirmed ? 'DOCUMENT' : 'USER',
    description: categoryId === 10 && hasOther ? description : null,
  })
  await repo.insertPages(conn, jobId, documentId, normalized.pageCount, firstOrder, classifications, description, categoryId)
  const pages = await repo.getPages(jobId, conn)
  const added = pages.filter((page) => page.DOCUMENT_ID === documentId)
  const ordered = pages.filter((page) => page.DOCUMENT_ID !== documentId)
  const ranks = new Map([...enabled].map((id, index) => [id, index]))
  for (const page of isGeneralDocument() ? [] : added) {
    const insertAfter = ordered.findLastIndex((existing) => (ranks.get(existing.CATEGORY_ID) ?? Infinity) <= (ranks.get(page.CATEGORY_ID) ?? Infinity))
    ordered.splice(insertAfter + 1, 0, page)
  }
  await repo.reorderPages(
    conn,
    jobId,
    (isGeneralDocument() ? pages : ordered).map((page) => page.PAGE_ID)
  )
  await repo.bumpJob(conn, jobId)
}

const completeGeneralDocument = async (
  jobId: number,
  expectedVersion: number,
  changes?: PreparedEditorChanges,
  fields?: { title: string; reference: string | null }
): Promise<JobDetail> => {
  await MySQLExecute.withTransaction(async (conn) => {
    const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
    if (job.WORKFLOW !== 'GENERAL') throw new MergePdfError('Job not found', 404)
    if (changes) await applyEditorChanges(conn, jobId, changes)
    const title = changes?.title ?? fields?.title ?? job.JOB_TITLE
    if (!title.trim()) throw new MergePdfError('Enter a document name', 400)
    await repo.updateJob(conn, jobId, title.trim(), fields ? fields.reference : job.JOB_REFERENCE)
    const pages = await repo.getPages(jobId, conn)
    if (!pages.length) throw new MergePdfError('Add at least one page', 400)
    const blobs = await repo.getAllPdfBytes(conn, jobId)
    // No documentName argument: general documents never receive a system Index.
    const pdf = await mergePages(
      pages.map((page) => ({
        documentId: page.DOCUMENT_ID,
        sourcePageNumber: page.SOURCE_PAGE_NUMBER,
        rotationDegrees: page.ROTATION_DEGREES,
        deskewDegrees: page.DESKEW_DEGREES,
        layout: pageLayout(page),
        annotations: page.EDITOR_ANNOTATIONS ?? [],
      })),
      new Map(blobs.map((blob) => [blob.DOCUMENT_ID, blob.NORMALIZED_PDF_BYTES]))
    )
    const fileName =
      title
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .replace(/[. ]+$/g, '')
        .slice(0, 180) || 'document'
    const version = await repo.allocateNextPublicationVersion(conn, jobId)
    const publicationId = await repo.insertPublication(conn, jobId, version, fileName.replace(/\.pdf$/i, '') + '.pdf', pdf, sha256(pdf), pages.length)
    await repo.finishPublication(conn, jobId, publicationId, null)
  })
  return detail(jobId)
}

export const MergePdfService = {
  saveEditor: async (dataItem: MergePdfSaveEditorInput) => {
    const { mode, jobId, rowVersion: expectedVersion, changes, files } = dataItem
    const prepared = { ...changes, uploads: await prepareEditorUploads(files) }
    return mode === 'draft'
      ? MergePdfService.saveEditorDraft({ jobId, rowVersion: expectedVersion, changes: prepared })
      : MergePdfService.completeEditor({ jobId, rowVersion: expectedVersion, changes: prepared })
  },
  completeEditor: async (dataItem: MergePdfCompleteEditorInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion } = dataItem
    let { changes } = dataItem
    if (isGeneralDocument()) return completeGeneralDocument(jobId, expectedVersion, changes)
    let written: { directory: string; fileName: string; original: Buffer | null } | undefined
    try {
      await MySQLExecute.withTransaction(async (conn) => {
        const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
        const previous = await repo.getLatestPublished(jobId, conn)
        if (changes.stampCoordinates)
          changes = {
            ...changes,
            stampCoordinates: { ...jobStampCoordinates(job), ...changes.stampCoordinates },
          }
        await applyEditorChanges(conn, jobId, changes)
        const pages = await repo.getPages(jobId, conn)
        const documents = await repo.getDocuments(jobId, conn)
        const required = await repo.getRequiredCategoryIds(conn)
        if (!pages.length || required.some((id) => !pages.some((page) => page.CATEGORY_ID === id)))
          throw new MergePdfError('Add pages for all required document types before completing', 400)
        const entryIds = new Set(pages.filter((page) => page.CATEGORY_ID === 1).map((page) => page.DOCUMENT_ID))
        if (requiresEntryStatus04() && documents.some((doc) => entryIds.has(doc.DOCUMENT_ID) && doc.ENTRY_STATUS_CODE !== '04'))
          throw new MergePdfError(isExportDocument() ? 'Every export entry must have status 04' : 'Every import entry must have status 04', 400)
        if (!isExportDocument() && previous && !isImportCode(job.JOB_CODE)) throw new MergePdfError('This document uses a legacy filename. Contact your administrator.', 409)
        const code = isExportDocument() ? exportIndex(job) : isImportCode(job.JOB_CODE) ? job.JOB_CODE : await repo.assignImportCode(conn, jobId, getImportPrefix())
        const fileName = isExportDocument() ? exportPdfFileName(job) : `${code}.pdf`
        const directory = await publicationDirectory(previous?.NETWORK_PATH, fileName)
        await checkOutputDirectory(directory)
        // Rebuild from source PDFs so moving the stamp replaces its old position.
        const blobs = await repo.getAllPdfBytes(conn, jobId)
        const pdf = await mergePages(
          pages.map((page) => ({
            documentId: page.DOCUMENT_ID,
            sourcePageNumber: page.SOURCE_PAGE_NUMBER,
            rotationDegrees: page.ROTATION_DEGREES,
            deskewDegrees: page.DESKEW_DEGREES,
            layout: pageLayout(page),
            annotations: page.EDITOR_ANNOTATIONS ?? [],
          })),
          new Map(blobs.map((blob) => [blob.DOCUMENT_ID, blob.NORMALIZED_PDF_BYTES])),
          code,
          changes.stampCoordinates ?? jobStampCoordinates(job)
        )
        const original = await readFile(path.join(directory, fileName)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null
          throw error
        })
        const publicationVersion = await repo.allocateNextPublicationVersion(conn, jobId)
        const publicationId = await repo.insertPublication(conn, jobId, publicationVersion, fileName, pdf, sha256(pdf), pages.length, path.join(directory, fileName))
        const savedPath = await publishPdf(directory, fileName, pdf, isSavedAt(previous?.NETWORK_PATH, directory, fileName))
        written = { directory, fileName, original }
        await repo.finishPublication(conn, jobId, publicationId, savedPath)
        if (sendsEmailDigest()) await EmailDigestService.enqueuePublishedPublication(conn, jobId, publicationId)
      })
    } catch (error) {
      if (written) {
        if (written.original) await publishPdf(written.directory, written.fileName, written.original)
        else await unlink(path.join(written.directory, written.fileName))
      }
      if (error instanceof MergePdfError) throw error
      throw new MergePdfError(error instanceof Error ? error.message : 'Could not save changes', 503)
    }
    return detail(jobId)
  },
  saveEditorDraft: async (dataItem: MergePdfSaveEditorDraftInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, changes } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      const isDraft = job.STATUS === 'DRAFT' && !job.LAST_COMPLETED_AT
      // UAT: เฉพาะ Export ที่ให้ถอยเอกสาร Completed กลับเป็น Draft ได้ ฝั่ง Import คงกฎเดิม
      const reopening = !isDraft && isExportFamily() && job.STATUS === 'COMPLETED'
      if (!isDraft && !reopening) throw new MergePdfError('Use Save Changes for completed documents', 409)
      await applyEditorChanges(conn, jobId, changes)
      if (isGeneralDocument() && changes.title) await repo.updateJob(conn, jobId, changes.title, job.JOB_REFERENCE)
      if (reopening) await repo.reopenAsDraft(conn, jobId)
      else await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },
  nextCode: async (dataItem: MergePdfNextCodeInput): Promise<string> => {
    const { year } = dataItem
    if (isExportDocument()) throw new MergePdfError('Export indexes must be reserved from Export Record', 400)
    if (isGeneralDocument()) throw new MergePdfError('General documents do not use annual numbering', 400)
    const prefix = prefixForYear(year)
    const next = await repo.getNextImportNumber(prefix)
    if (!next.active) throw new MergePdfError('Annual file numbering is inactive. Contact your administrator.', 409)
    return formatImportCode(prefix, next.value)
  },
  batchPages: async (dataItem: MergePdfBatchPagesInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, pageIds, action } = dataItem
    if (!pageIds.length || pageIds.length > 500 || new Set(pageIds).size !== pageIds.length) throw new MergePdfError('Select distinct pages', 400)
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (action.kind === 'category' && !(await repo.getEnabledCategoryIds(conn)).has(action.categoryId))
        throw new MergePdfError('The selected document type is no longer enabled', 400)
      const pages = await repo.getPages(jobId, conn)
      const pagesById = new Map(pages.map((page) => [page.PAGE_ID, page]))
      if (pageIds.some((id) => !pagesById.has(id))) throw new MergePdfError('Selected page not found. Reload and try again', 404)
      const documents = new Set<number>()
      for (const pageId of pageIds) {
        if (action.kind === 'category') await repo.updatePageCategory(conn, jobId, pageId, action.categoryId)
        else if (action.kind === 'rotate') await repo.rotatePage(conn, jobId, pageId, action.delta, pagesById.get(pageId)?.EDITOR_ANNOTATIONS)
        else {
          const documentId = await repo.softDeletePage(conn, jobId, pageId)
          if (documentId !== undefined) documents.add(documentId)
        }
      }
      if (action.kind === 'remove') {
        for (const documentId of documents) if ((await repo.countActiveDocumentPages(conn, documentId)) === 0) await repo.softDeleteDocument(conn, jobId, documentId)
        await repo.reorderPages(
          conn,
          jobId,
          pages.filter((page) => !pageIds.includes(page.PAGE_ID)).map((page) => page.PAGE_ID)
        )
      }
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },
  // decorate: false skips document statuses and เลขที่ใบขน detection (Export Data needs only the jobs).
  list: async (dataItem: MergePdfListInput, { decorate = true }: { decorate?: boolean } = {}) => {
    const {
      search,
      status,
      page,
      pageSize,
      titleFilter,
      updateByFilter,
      sortBy,
      sortDesc,
      includingCancelled = false,
      createdBy = '',
      createDateFrom = null,
      createDateTo = null,
      updatedBy = '',
      updateDateFrom = null,
      updateDateTo = null,
      hawb = '',
      invoiceDateFrom = null,
      invoiceDateTo = null,
      merNo = '',
      declarationNo = '',
      declarationStatus = 'ALL',
    } = dataItem
    const exportFilters = isExportDocument() ? { invoiceDateFrom, invoiceDateTo, merNo } : {}
    const fetchJobs = (currentPage: number, limit: number, countTotal: boolean) =>
      repo.listJobs(
        search,
        status,
        currentPage,
        limit,
        titleFilter,
        updateByFilter,
        sortBy,
        sortDesc,
        includingCancelled,
        createdBy,
        createDateFrom,
        createDateTo,
        updatedBy,
        updateDateFrom,
        updateDateTo,
        countTotal,
        exportFilters
      )
    const addDocumentStatuses = async ({ rows, total }: { rows: JobWithHawb[]; total: number }) => {
      if (isGeneralDocument()) return { rows, total }
      const [summaries, withDeclaration] = await Promise.all([repo.getDocumentStatuses(rows.map((job) => job.JOB_ID)), withDeclarationNumber(rows)])
      return {
        total,
        rows: withDeclaration.map((job) => ({
          ...job,
          ...(summaries.get(job.JOB_ID) ?? { DOCUMENT_PAGE_COUNTS: {}, UNCLASSIFIED_PAGE_COUNT: 0 }),
        })),
      }
    }
    // Export only: เลขที่ใบขน. Compare letters and digits only, so A022-1-6909 finds A0221690907831.
    const declarationNeedle = isExportDocument() ? declarationKey(declarationNo) : ''
    // Export only: HAS / MISSING follow the เลขที่ใบขน column, so Not found counts as MISSING.
    const declarationPresence = isExportDocument() && declarationStatus !== 'ALL' ? declarationStatus : null
    const matchesDeclaration = (value: string | null | undefined) => {
      const key = declarationKey(value)
      if (declarationNeedle && !key.includes(declarationNeedle)) return false
      if (declarationPresence === 'HAS') return key !== ''
      if (declarationPresence === 'MISSING') return key === ''
      return true
    }
    if ((hawb && !isGeneralDocument()) || declarationNeedle || declarationPresence) {
      const needle = hawb.toLowerCase()
      const offset = (page - 1) * pageSize
      const batchSize = 100
      const matches: JobWithHawb[] = []
      let total = 0
      // HAWB and เลขที่ใบขน are read from PDFs, so filter across the ordered candidates
      // before returning the requested page. PDF reads are cached per document page.
      for (let batch = 1; ; batch++) {
        const { rows } = await fetchJobs(batch, batchSize, false)
        let candidates = (await withHawb(rows)).filter((row) => !needle || row.HAWB?.toLowerCase().includes(needle))
        if (declarationNeedle || declarationPresence) candidates = (await withDeclarationNumber(candidates)).filter((row) => matchesDeclaration(row.DECLARATION_NO))
        for (const row of candidates) {
          if (total >= offset && matches.length < pageSize) matches.push(row)
          total++
        }
        if (rows.length < batchSize) break
      }
      return decorate ? addDocumentStatuses({ rows: matches, total }) : { rows: matches, total }
    }
    const result = await fetchJobs(page, pageSize, true)
    const listed = { rows: await withHawb(result.rows), total: result.total }
    return decorate ? addDocumentStatuses(listed) : listed
  },
  // Oversea > Export Data: Export Record items of the listed page, or of every job matching the search.
  exportData: async (dataItem: MergePdfExportDataInput): Promise<Buffer> => {
    if (!isExportDocument()) throw new MergePdfError('Export Data is available only in Oversea', 404)
    const { type, jobIds, ...filters } = dataItem
    let ids = jobIds
    if (type === 'AllPage') {
      const { rows, total } = await MergePdfService.list({ ...filters, page: 1, pageSize: EXPORT_DATA_LIMIT }, { decorate: false })
      if (total > EXPORT_DATA_LIMIT) {
        throw new MergePdfError(`Export All is limited to ${EXPORT_DATA_LIMIT.toLocaleString('en-US')} documents. Narrow the search and try again.`, 400)
      }
      ids = rows.map((row) => row.JOB_ID)
    }
    if (!ids.length) throw new MergePdfError('No documents to export', 400)
    const records = await ExportRecordDataService.byJobs(ids)
    return exportDataWorkbook(
      sortExportDataSets(
        ids.flatMap((id) => {
          const record = records.get(id)
          return record ? [{ index: record.INDEX_CODE, record }] : []
        })
      )
    )
  },
  dashboard: (dataItem: MergePdfDashboardInput) => {
    const { from, to, createdBy, updatedFrom, updatedTo, updatedBy } = dataItem
    return repo.getDashboardSummary(from, to, createdBy, updatedFrom, updatedTo, updatedBy)
  },
  dashboardStatusJobs: (dataItem: MergePdfDashboardStatusJobsInput) => {
    const { from, to, createdBy, updatedFrom, updatedTo, updatedBy, status } = dataItem
    return repo.getDashboardStatusJobs(from, to, createdBy, updatedFrom, updatedTo, updatedBy, status)
  },
  detail: async (dataItem: MergePdfDetailInput) => detail(dataItem.jobId),

  updateHawb: async (dataItem: MergePdfUpdateHawbInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, hawb } = dataItem
    if (isExportDocument()) throw new MergePdfError('Export HAWB belongs to the imported Export Record identity', 400)
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (job.HAWB_OVERRIDE !== hawb) await repo.updateHawb(conn, jobId, hawb)
    })
    return detail(jobId)
  },

  // Free text chosen by the user; it is shown in the search result only and never changes the PDF,
  // so Completed documents can be corrected too. null (or blank) returns to the number read from the PDF.
  updateDeclarationNo: async (dataItem: MergePdfUpdateDeclarationNoInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion } = dataItem
    const declarationNo = dataItem.declarationNo?.trim() || null
    if (!isExportDocument()) throw new MergePdfError('Declaration No. is available only in Export Control', 404)
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      const record = await ExportRecordDataService.byJob(jobId, conn)
      if (!record) throw new MergePdfError('Export Record not found', 404)
      if ((record.DECLARATION_NO_OVERRIDE ?? null) === declarationNo) return
      await ExportRecordDataService.revise(conn, jobId, { DECLARATION_NO_OVERRIDE: declarationNo }, getAuditEmployeeCode())
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  updateExportRecord: async (dataItem: MergePdfUpdateExportRecordInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, fields } = dataItem
    if (!isExportDocument()) throw new MergePdfError('Export Record editing is available only in Export Control', 404)
    try {
      await MySQLExecute.withTransaction(async (conn) => {
        const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
        if (job.STATUS !== 'DRAFT') throw new MergePdfError('Only Draft Export documents can be edited', 409)
        const record = await ExportRecordDataService.byJob(jobId, conn)
        if (!record) throw new MergePdfError('Export Record not found', 404)
        const previousHawb = record.HAWB_OVERRIDE ?? null
        const hawb = fields.hawb === undefined ? previousHawb : fields.hawb === null || fields.hawb === record.SOURCE_HAWB ? null : fields.hawb
        const previousAdditions = record.INVOICE_ADDITIONS ?? []
        const previousRemovals = record.INVOICE_REMOVALS ?? []
        let additions = previousAdditions
        let removals = previousRemovals
        if (fields.invoices === null) {
          additions = []
          removals = []
        } else if (fields.invoices !== undefined) {
          try {
            const changes = exportInvoiceChanges(
              record.SOURCE_INVOICES,
              fields.invoices,
              fields.resetInvoices ? [] : previousAdditions,
              fields.resetInvoices ? [] : previousRemovals
            )
            additions = changes.additions
            removals = changes.removals
          } catch (error) {
            throw new MergePdfError(error instanceof Error ? error.message : 'Invalid invoice list', 400)
          }
        }
        const invoices = effectiveExportInvoices(record.SOURCE_INVOICES, additions, removals)
        if (!invoices.length) throw new MergePdfError('At least one invoice is required', 400)
        const summary = invoices.map((invoice) => invoice.number).join(', ')
        if (Buffer.byteLength(summary, 'utf8') > 65535) throw new MergePdfError('Invoice list is too long', 400)
        if (hawb === previousHawb && isDeepStrictEqual(additions, previousAdditions) && isDeepStrictEqual(removals, previousRemovals)) return
        await ExportRecordDataService.revise(
          conn,
          jobId,
          {
            HAWB_OVERRIDE: hawb,
            INVOICE_NO: summary,
            INVOICE_ADDITIONS: additions.length ? JSON.stringify(additions) : null,
            INVOICE_REMOVALS: removals.length ? JSON.stringify(removals) : null,
            IDENTITY_SHA256: sha256(Buffer.from(exportRecordKey({ index: record.INDEX_CODE }))),
          },
          getAuditEmployeeCode()
        )
        await repo.bumpJob(conn, jobId)
      })
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      if (code === 'ER_DUP_ENTRY') throw new MergePdfError('Another Export document already uses this index', 409)
      if (code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT') throw new MergePdfError('Export Record changed during another update. Reload and try again', 409)
      throw error
    }
    return detail(jobId)
  },

  create: async (dataItem: MergePdfCreateInput): Promise<JobDetail> => {
    const { title: _title, reference, year, jobCode } = dataItem
    if (isExportDocument()) throw new MergePdfError('Import Export Record to reserve a draft', 400)
    // Temporary manual numbering: Import only; Document, Domestics and General keep their own numbering.
    const manualInput = getDocumentWorkflow() === 'COMBINATION' ? jobCode?.trim() : undefined
    const manual = manualInput ? parseManualImportCode(manualInput, prefixForYear(year)) : undefined
    if (manual === null) throw new MergePdfError('Enter a valid document number in IYY-NNNN format.', 400)
    const jobId = await MySQLExecute.withTransaction(async (conn) => {
      const id = await repo.insertJob(conn, randomUUID(), isGeneralDocument() ? _title.trim() || 'New document' : 'New document', reference)
      if (isGeneralDocument()) return id
      try {
        await repo.assignImportCode(conn, id, manual?.prefix ?? prefixForYear(year), manual?.number)
      } catch (error) {
        if (error instanceof FileSequenceInactiveError || error instanceof ImportCodeExistsError) throw new MergePdfError(error.message, 409)
        throw error
      }
      return id
    })
    return detail(jobId)
  },

  saveDraft: async (dataItem: MergePdfSaveDraftInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, title: _title, reference } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (job.STATUS !== 'DRAFT' || job.LAST_COMPLETED_AT) throw new MergePdfError('Completed documents must be edited with Save Changes', 409)
      if (isExportDocument()) {
        exportIndex(job)
        await repo.bumpJob(conn, jobId)
        return
      }
      if (isGeneralDocument()) {
        if (!_title.trim()) throw new MergePdfError('Enter a document name', 400)
        await repo.updateJob(conn, jobId, _title.trim(), reference)
        return
      }
      const code = isImportCode(job.JOB_CODE) ? job.JOB_CODE : await repo.assignImportCode(conn, jobId, getImportPrefix())
      await repo.updateJob(conn, jobId, code, reference)
    })
    return detail(jobId)
  },

  deleteDraft: async (dataItem: MergePdfDeleteDraftInput): Promise<{ JOB_ID: number }> => {
    const { jobId, rowVersion: expectedVersion } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (job.STATUS !== 'DRAFT' || job.LAST_COMPLETED_AT) throw new MergePdfError('Only Draft documents can be deleted', 409)
      // Draft ที่เคย Complete แล้วยังมีไฟล์บน server: ลบแบบ Draft จะทิ้งไฟล์ค้างไว้โดยไม่มีใครรู้ จึงกันไว้ก่อน
      if (await repo.getLatestPublished(jobId, conn))
        throw new MergePdfError('This draft still has a published PDF on the server. Complete it again instead of deleting the draft.', 409)
      await repo.softDeleteDraft(conn, jobId)
    })
    return { JOB_ID: jobId }
  },

  deleteJob: async (dataItem: MergePdfDeleteJobInput): Promise<{ JOB_ID: number }> => {
    const { jobId, rowVersion: expectedVersion } = dataItem
    let restore: (() => Promise<void>) | undefined
    try {
      await MySQLExecute.withTransaction(async (conn) => {
        assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
        if (!isGeneralDocument()) restore = await removePublishedPdfs(await repo.getDeletionPublications(conn, jobId))
        await repo.softDeleteJob(conn, jobId)
        if (sendsEmailDigest()) await EmailDigestService.cancelJobQueue(conn, jobId)
      })
    } catch (error) {
      if (restore) await restore()
      if (error instanceof MergePdfError) throw error
      throw new MergePdfError(error instanceof Error ? error.message : 'Could not delete the document and its shared PDF', 503)
    }
    return { JOB_ID: jobId }
  },

  restoreJob: async (dataItem: MergePdfRestoreJobInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion } = dataItem
    let createdPath: string | undefined
    try {
      await MySQLExecute.withTransaction(async (conn) => {
        await repo.restoreJob(conn, jobId, expectedVersion)
        const publication = await repo.getLatestPublished(jobId, conn)
        if (publication && !isGeneralDocument()) {
          const directory = await publicationDirectory(publication.NETWORK_PATH, publication.OUTPUT_FILE_NAME, 'restore')
          await checkOutputDirectory(directory)
          const target = path.join(directory, publication.OUTPUT_FILE_NAME)
          const exists = await readFile(target)
            .then(() => true)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return false
              throw error
            })
          await publishPdf(directory, publication.OUTPUT_FILE_NAME, publication.OUTPUT_PDF_BYTES, false)
          if (!exists) createdPath = target
        }
      })
    } catch (error) {
      if (createdPath) await unlink(createdPath)
      throw new MergePdfError(error instanceof Error ? error.message : 'Could not restore document', 409)
    }
    return detail(jobId)
  },

  categoryPdf: async (dataItem: MergePdfCategoryPdfInput): Promise<Buffer> => {
    const { jobId, categoryId } = dataItem
    const current = await detail(jobId)
    const pages = current.pages.filter((page) => page.CATEGORY_ID === categoryId && page.CLASSIFICATION_SOURCE !== 'UNKNOWN')
    if (!pages.length) throw new MergePdfError('No pages for this document type', 404)
    const blobs = await MySQLExecute.withTransaction((conn) => repo.getAllPdfBytes(conn, jobId))
    return mergePages(
      pages.map((page) => ({
        documentId: page.DOCUMENT_ID,
        sourcePageNumber: page.SOURCE_PAGE_NUMBER,
        rotationDegrees: page.ROTATION_DEGREES,
        deskewDegrees: page.DESKEW_DEGREES,
        layout: pageLayout(page),
        annotations: page.EDITOR_ANNOTATIONS ?? [],
      })),
      new Map(blobs.map((blob) => [blob.DOCUMENT_ID, blob.NORMALIZED_PDF_BYTES]))
    )
  },

  addDocument: async (dataItem: MergePdfAddDocumentInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, categoryId, entryStatusCode, fileName, bytes, description = null } = dataItem
    if (!isGeneralDocument() && categoryId !== 1 && entryStatusCode) throw new MergePdfError('Status applies only to import entry', 400)
    if (fileName.length < 1 || fileName.length > 255) throw new MergePdfError('File name is too long', 400)
    let normalized: Awaited<ReturnType<typeof normalizeFile>>
    try {
      normalized = await normalizeFile(fileName, bytes)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Invalid document'
      throw new MergePdfError(message, message.startsWith('Excel conversion is unavailable') ? 503 : 400)
    }
    return persistDocument(jobId, expectedVersion, categoryId, entryStatusCode, fileName, bytes, normalized, undefined, description)
  },

  addCombinedDocument: async (dataItem: MergePdfAddCombinedDocumentInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, fileName, bytes, description = null } = dataItem
    if (fileName.length < 1 || fileName.length > 255) throw new MergePdfError('File name is too long', 400)
    if (path.extname(fileName).toLowerCase() !== '.pdf') throw new MergePdfError('Combined file must be a PDF', 400)
    assertEditable(await repo.getJob(jobId), expectedVersion)
    let normalized: NormalizedFile
    try {
      normalized = await normalizeFile(fileName, bytes)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Invalid document'
      throw new MergePdfError(message, message.startsWith('Excel conversion is unavailable') ? 503 : 400)
    }
    const classifications = isGeneralDocument() ? undefined : await classifyCombinedPdf(normalized.pdfBytes, normalized.pageCount, await repo.getEnabledCategoryIds(), fileName)
    return persistDocument(jobId, expectedVersion, 10, null, fileName, bytes, normalized, classifications, description)
  },

  // UAT ข้อ 3 (Oversea): ชื่อไฟล์คือ Index ต้องผ่านทุกไฟล์ก่อนจึงบันทึกพร้อมกันใน transaction เดียว
  bulkUploadExportDocuments: async (dataItem: MergePdfBulkExportUploadInput): Promise<MergePdfBulkExportUploadResult[]> => {
    if (!isExportDocument()) throw new MergePdfError('Not found', 404)
    const { files } = dataItem
    if (files.length < 1) throw new MergePdfError('Select at least one PDF', 400)
    if (files.length > BULK_EXPORT_UPLOAD_LIMIT) throw new MergePdfError(`Upload at most ${BULK_EXPORT_UPLOAD_LIMIT} PDFs at a time`, 400)
    const issues: string[] = []
    // ไฟล์ที่ชื่อหรือชนิดผิดแจ้งครั้งเดียว ไม่ต้องไปค้น Index ต่อ
    const named = files.map((file) => {
      const problem =
        file.fileName.length < 1 || file.fileName.length > 255
          ? 'file name is too long'
          : path.extname(file.fileName).toLowerCase() !== '.pdf'
            ? 'only PDF files can be uploaded'
            : !bulkUploadIndex(file.fileName)
              ? 'file name must be the index, for example E26-0001.pdf'
              : undefined
      if (problem) issues.push(`${file.fileName.slice(0, 255)}: ${problem}`)
      return { ...file, index: problem ? undefined : bulkUploadIndex(file.fileName) }
    })
    const counts = new Map<string, number>()
    for (const { index } of named) if (index) counts.set(index, (counts.get(index) ?? 0) + 1)
    for (const [index, count] of counts) if (count > 1) issues.push(`${index}: ${count} files use this index. Upload one file per index`)
    const records = counts.size ? await ExportRecordDataService.byIndexes([...counts.keys()]) : []
    const targets = new Map<string, { jobId: number; rowVersion: number }>()
    for (const file of named) {
      if (!file.index || targets.has(file.index) || (counts.get(file.index) ?? 0) > 1) continue
      // งานที่ถูกยกเลิกยังมี record ค้างอยู่ จึงนับเฉพาะงานที่ยังใช้งาน
      const jobIds = [...new Set(records.filter((record) => record.INDEX_CODE === file.index && record.INUSE === 1).map((record) => record.MERGE_PDF_JOB_ID))]
      if (jobIds.length === 0) {
        issues.push(`${file.fileName}: index ${file.index} was not found`)
        continue
      }
      if (jobIds.length > 1) {
        issues.push(`${file.fileName}: index ${file.index} has more than one document. Cancel the duplicate first`)
        continue
      }
      const job = await repo.getJob(jobIds[0])
      if (!job) issues.push(`${file.fileName}: index ${file.index} was not found`)
      else if (job.STATUS === 'COMPLETED') issues.push(`${file.fileName}: index ${file.index} is already completed`)
      else if (job.STATUS !== 'DRAFT') issues.push(`${file.fileName}: index ${file.index} is being completed`)
      else targets.set(file.index, { jobId: job.JOB_ID, rowVersion: job.ROW_VERSION })
    }
    if (issues.length) throw bulkUploadError(issues)

    const enabled = await repo.getEnabledCategoryIds()
    const writes: { index: string; jobId: number; rowVersion: number; write: DocumentWrite }[] = []
    // ทีละไฟล์เพื่อไม่ให้ใช้หน่วยความจำพร้อมกันหลายไฟล์ตอนแปลงและอ่านหน้า
    for (const file of named) {
      try {
        const normalized = await normalizeFile(file.fileName, file.bytes)
        const classifications = await classifyCombinedPdf(normalized.pdfBytes, normalized.pageCount, enabled, file.fileName)
        writes.push({ index: file.index!, ...targets.get(file.index!)!, write: await prepareDocumentWrite(10, null, file.fileName, file.bytes, normalized, classifications) })
      } catch (error: unknown) {
        issues.push(`${file.fileName}: ${error instanceof Error ? error.message : 'invalid PDF'}`)
      }
    }
    if (issues.length) throw bulkUploadError(issues)

    writes.sort((left, right) => left.jobId - right.jobId)
    await MySQLExecute.withTransaction(async (conn) => {
      for (const { index, jobId, rowVersion, write } of writes) {
        const job = await repo.lockJob(conn, jobId)
        if (job?.STATUS === 'COMPLETED') throw new MergePdfError(`Index ${index} was completed while uploading. Nothing was saved`, 409)
        if (job && job.ROW_VERSION !== rowVersion) throw new MergePdfError(`Index ${index} changed while uploading. Nothing was saved. Try again`, 409)
        assertEditable(job, rowVersion)
        await writeDocument(conn, jobId, write)
      }
    })
    return writes.map(({ index, jobId, write }) => ({ index, jobId, fileName: write.fileName, pageCount: write.normalized.pageCount }))
  },

  updatePageCategory: async (dataItem: MergePdfUpdatePageCategoryInput): Promise<JobDetail> => {
    const { jobId, pageId, rowVersion: expectedVersion, categoryId } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (!(await repo.getEnabledCategoryIds(conn)).has(categoryId)) throw new MergePdfError('The selected document type is no longer enabled', 400)
      if ((await repo.updatePageCategory(conn, jobId, pageId, categoryId)) !== 1) {
        throw new MergePdfError('Page not found', 404)
      }
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  rotatePage: async (dataItem: MergePdfRotatePageInput): Promise<JobDetail> => {
    const { jobId, pageId, rowVersion: expectedVersion, delta } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      const page = (await repo.getPages(jobId, conn)).find((current) => current.PAGE_ID === pageId)
      if (!page || (await repo.rotatePage(conn, jobId, pageId, delta, page.EDITOR_ANNOTATIONS)) !== 1) throw new MergePdfError('Page not found', 404)
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  removePage: async (dataItem: MergePdfRemovePageInput): Promise<JobDetail> => {
    const { jobId, pageId, rowVersion: expectedVersion } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      const documentId = await repo.softDeletePage(conn, jobId, pageId)
      if (documentId === undefined) throw new MergePdfError('Page not found', 404)
      if ((await repo.countActiveDocumentPages(conn, documentId)) === 0) {
        await repo.softDeleteDocument(conn, jobId, documentId)
      }
      const remaining = await repo.getPages(jobId, conn)
      await repo.reorderPages(
        conn,
        jobId,
        remaining.map((page) => page.PAGE_ID)
      )
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  removeDocument: async (dataItem: MergePdfRemoveDocumentInput): Promise<JobDetail> => {
    const { jobId, documentId, rowVersion: expectedVersion } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if ((await repo.softDeleteDocument(conn, jobId, documentId)) !== 1) {
        throw new MergePdfError('Document not found', 404)
      }
      const pages = await repo.getPages(jobId, conn)
      await repo.reorderPages(
        conn,
        jobId,
        pages.map((page) => page.PAGE_ID)
      )
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  updateEntryStatus: async (dataItem: MergePdfUpdateEntryStatusInput): Promise<JobDetail> => {
    const { jobId, documentId, rowVersion: expectedVersion, statusCode } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if ((await repo.updateEntryStatus(conn, jobId, documentId, statusCode)) !== 1) {
        throw new MergePdfError('Import entry not found', 404)
      }
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  reorder: async (dataItem: MergePdfReorderInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, pageIds } = dataItem
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      const pages = await repo.getPages(jobId, conn)
      const existing = new Set(pages.map((page) => page.PAGE_ID))
      if (pageIds.length !== pages.length || new Set(pageIds).size !== pages.length || pageIds.some((id) => !existing.has(id))) {
        throw new MergePdfError('Page order must include every page exactly once', 400)
      }
      await repo.reorderPages(conn, jobId, pageIds)
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  complete: async (dataItem: MergePdfCompleteInput): Promise<JobDetail> => {
    const { jobId, rowVersion: expectedVersion, fields } = dataItem
    if (isGeneralDocument()) return completeGeneralDocument(jobId, expectedVersion, undefined, fields)
    const current = await repo.getJob(jobId)
    if (!current) throw new MergePdfError('Job not found', 404)
    if (current.ROW_VERSION !== expectedVersion) throw new MergePdfError('Job changed. Reload and try again', 409)
    const pending = current.STATUS === 'COMPLETING' ? await repo.getPendingPublication(jobId) : undefined
    if (current.STATUS === 'COMPLETING' && !pending) {
      throw new MergePdfError('Completion is being reconciled. Reload and try again', 409)
    }
    const publication = pending
      ? {
          publicationId: pending.PUBLICATION_ID,
          pdf: pending.OUTPUT_PDF_BYTES,
          fileName: pending.OUTPUT_FILE_NAME,
          directory: await publicationDirectory(pending.NETWORK_PATH, pending.OUTPUT_FILE_NAME),
          // เขียนทับได้เฉพาะเมื่อไฟล์ที่ publish ล่าสุดอยู่ที่เดียวกัน (Draft ที่ถอยจาก Completed ไม่มี LAST_COMPLETED_AT แล้ว)
          overwrite: isSavedAt((await repo.getLatestPublished(jobId))?.NETWORK_PATH, path.dirname(pending.NETWORK_PATH ?? ''), pending.OUTPUT_FILE_NAME),
        }
      : await MySQLExecute.withTransaction(async (conn) => {
          const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
          const documents = await repo.getDocuments(jobId, conn)
          const pages = await repo.getPages(jobId, conn)
          const requiredCategoryIds = await repo.getRequiredCategoryIds(conn)
          const blobs = await repo.getAllPdfBytes(conn, jobId)
          const version = await repo.allocateNextPublicationVersion(conn, jobId)
          const previous = await repo.getLatestPublished(jobId, conn)
          if (requiredCategoryIds.some((categoryId) => !pages.some((page) => page.CATEGORY_ID === categoryId))) {
            throw new MergePdfError('Add pages for all required document types before completing', 400)
          }
          const importEntryDocumentIds = new Set(pages.filter((page) => page.CATEGORY_ID === 1).map((page) => page.DOCUMENT_ID))
          const entries = documents.filter((document) => importEntryDocumentIds.has(document.DOCUMENT_ID))
          if (requiresEntryStatus04() && entries.some((entry) => entry.ENTRY_STATUS_CODE !== '04')) {
            throw new MergePdfError(isExportDocument() ? 'Every export entry must have status 04' : 'Every import entry must have status 04', 400)
          }
          if (pages.length === 0) throw new MergePdfError('Add at least one page', 400)
          const pdf = await mergePages(
            pages.map((page) => ({
              documentId: page.DOCUMENT_ID,
              sourcePageNumber: page.SOURCE_PAGE_NUMBER,
              rotationDegrees: page.ROTATION_DEGREES,
              deskewDegrees: page.DESKEW_DEGREES,
              layout: pageLayout(page),
              annotations: page.EDITOR_ANNOTATIONS ?? [],
            })),
            new Map(blobs.map((blob) => [blob.DOCUMENT_ID, blob.NORMALIZED_PDF_BYTES]))
          )
          if (!isExportDocument() && previous && !isImportCode(job.JOB_CODE)) {
            throw new MergePdfError('This document uses a legacy filename. Contact your administrator before saving changes.', 409)
          }
          let code = isExportDocument() ? exportIndex(job) : job.JOB_CODE
          if (!isExportDocument() && !isImportCode(code)) {
            try {
              code = await repo.assignImportCode(conn, jobId, getImportPrefix())
            } catch (error) {
              if (error instanceof FileSequenceInactiveError) throw new MergePdfError(error.message, 409)
              throw error
            }
          }
          const stampedPdf = await stampDocumentName(pdf, code, jobStampCoordinates(job))
          const fileName = isExportDocument() ? exportPdfFileName(job) : `${code}.pdf`
          let outputDirectory: string
          try {
            outputDirectory = await publicationDirectory(previous?.NETWORK_PATH, fileName)
            await checkOutputDirectory(outputDirectory)
          } catch (error) {
            throw new MergePdfError(error instanceof Error ? error.message : 'PDF output folder is unavailable', 503)
          }
          if (fields && !isExportDocument()) await repo.updateJob(conn, jobId, code, fields.reference)
          const publicationId = await repo.insertPublication(conn, jobId, version, fileName, stampedPdf, sha256(stampedPdf), pages.length, path.join(outputDirectory, fileName))
          return { publicationId, pdf: stampedPdf, fileName, directory: outputDirectory, overwrite: isSavedAt(previous?.NETWORK_PATH, outputDirectory, fileName) }
        })

    let publishedPath: string | null = null
    let failureMessage = 'Could not save merged PDF to the output folder'
    try {
      publishedPath = await publishPdf(publication.directory, publication.fileName, publication.pdf, publication.overwrite)
    } catch (error) {
      console.error('Merge PDF publication failed:', error)
      if (error instanceof Error) failureMessage = error.message
    }
    await MySQLExecute.withTransaction(async (conn) => {
      await repo.finishPublication(conn, jobId, publication.publicationId, publishedPath)
      if (publishedPath && sendsEmailDigest()) await EmailDigestService.enqueuePublishedPublication(conn, jobId, publication.publicationId)
    })
    if (!publishedPath) throw new MergePdfError(failureMessage, 503)
    return detail(jobId)
  },

  documentPdf: (dataItem: MergePdfDocumentPdfInput): Promise<Buffer | undefined> => {
    const { documentId } = dataItem
    return repo.getDocumentPdf(documentId)
  },
  originalDocument: (dataItem: MergePdfOriginalDocumentInput) => {
    const { jobId, documentId } = dataItem
    return repo.getOriginalDocument(jobId, documentId)
  },
  pagePdf: async (dataItem: MergePdfPagePdfInput): Promise<Buffer | undefined> => {
    const { jobId, pageId, rotation, deskew, layout } = dataItem
    const source = await repo.getPagePdfSource(jobId, pageId)
    // ค่าที่ยังไม่บันทึกจาก editor ใช้แทนค่าใน DB เพื่อให้ preview ตรงกับที่ผู้ใช้กำลังปรับ
    return source
      ? extractPage(source.NORMALIZED_PDF_BYTES, source.SOURCE_PAGE_NUMBER, rotation ?? source.ROTATION_DEGREES, deskew ?? source.DESKEW_DEGREES, layout ?? pageLayout(source))
      : undefined
  },
  publicationPdf: (dataItem: MergePdfPublicationPdfInput): Promise<{ bytes: Buffer; fileName: string } | undefined> => {
    const { jobId, publicationId } = dataItem
    return repo.getPublicationPdf(jobId, publicationId).then((row) =>
      row
        ? {
            bytes: row.OUTPUT_PDF_BYTES,
            fileName: row.OUTPUT_FILE_NAME,
          }
        : undefined
    )
  },
}

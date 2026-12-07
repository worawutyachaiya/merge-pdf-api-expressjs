import { isExportDocument, isGeneralDocument } from './DocumentWorkflow'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { readFile, unlink } from 'node:fs/promises'

import { MySQLExecute } from '@src/businessData/dbExecute'
import { MergePdfDataService as repo } from '@src/_workspace/services/merge-pdf/MergePdfDataService'
import type { BatchPageAction, JobDetail, JobSummary, PageClassification } from '@src/_workspace/types/merge-pdf/MergePdf'

import { extractPage, mergePages, normalizeFile, stampDocumentName, type NormalizedFile } from './PdfEngine'
import { checkOutputDirectory, publicationDirectory, publicationSharePath, publishPdf } from './PublicationStorage'
import {
  FileSequenceExhaustedError,
  FileSequenceInactiveError,
  ImportCodeExistsError,
  MAX_IMPORT_NUMBER,
  formatImportCode,
  getImportPrefix,
  prefixForMonth,
  isImportCode,
  parseManualImportCode,
} from './ImportFileName'
import { summarizeDocumentPages } from './DocumentStatus'
import { removePublishedPdfs } from './PublicationDeletion'
import { classifyCombinedPdf } from './CombinedPdfClassification'
import { detectEntryStatus04 } from './EntryStatusDetection'
import { detectHawb } from './HawbDetection'
import { applyEditorChanges, type PreparedEditorChanges } from './EditorChanges'
import { jobStampCoordinates } from './StampCoordinates'
import { EmailDigestService } from '@src/_workspace/services/email-settings/EmailDigestService'
import { ExportRecordDataService } from './ExportRecordDataService'
import { exportIndex, exportPdfFileName } from './ExportPublication'

export class MergePdfError extends Error {
  constructor(
    message: string,
    readonly statusCode: number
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

const sha256 = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest()

// Source PDFs are immutable. Cache only the extracted value, never the PDF bytes.
const hawbBySourcePage = new Map<string, Promise<string | null>>()
const sourceHawb = (documentId: number, page: number) => {
  const key = `${documentId}:${page}`
  const cached = hawbBySourcePage.get(key)
  if (cached) return cached
  const detection = repo
    .getDocumentPdf(documentId)
    .then((bytes) => {
      if (bytes) return detectHawb(bytes, page)
      hawbBySourcePage.delete(key)
      return null
    })
    .catch(() => {
      hawbBySourcePage.delete(key)
      return null
    })
  hawbBySourcePage.set(key, detection)
  if (hawbBySourcePage.size > 512) hawbBySourcePage.delete(hawbBySourcePage.keys().next().value!)
  return detection
}

const getDetectedHawb = async (jobs: readonly JobSummary[]) => {
  const sources = await repo.getImportEntrySources(jobs.filter((job) => job.INUSE === 1 && job.HAWB_OVERRIDE === null).map((job) => job.JOB_ID))
  const values = new Map<number, string | null>()
  for (let i = 0; i < sources.length; i += 4) {
    await Promise.all(
      sources.slice(i, i + 4).map(async (source) => {
        values.set(source.JOB_ID, await sourceHawb(source.DOCUMENT_ID, source.SOURCE_PAGE_NUMBER))
      })
    )
  }
  return values
}

type JobWithHawb = JobSummary & { HAWB: string | null }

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
  if (isGeneralDocument()) {
    categoryId = 10
    entryStatusCode = null
    classifications = undefined
  }
  const hasOther = classifications ? classifications.some((page) => page.categoryId === 10) : categoryId === 10
  const entryPages = Array.from({ length: normalized.pageCount }, (_, index) => index + 1).filter((number) => (classifications?.[number - 1].categoryId ?? categoryId) === 1)
  const autoConfirmed = !isGeneralDocument() && !entryStatusCode && normalized.sourceType === 'PDF' && (await detectEntryStatus04(normalized.pdfBytes, entryPages))
  await MySQLExecute.withTransaction(async (conn) => {
    assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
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
  })
  return detail(jobId)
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
  completeEditor: async (jobId: number, expectedVersion: number, changes: PreparedEditorChanges): Promise<JobDetail> => {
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
        if (documents.some((doc) => entryIds.has(doc.DOCUMENT_ID) && doc.ENTRY_STATUS_CODE !== '04'))
          throw new MergePdfError(isExportDocument() ? 'Every export entry must have status 04' : 'Every import entry must have status 04', 400)
        if (!isExportDocument() && previous && !isImportCode(job.JOB_CODE)) throw new MergePdfError('This document uses a legacy filename. Contact your administrator.', 409)
        const code = isExportDocument() ? exportIndex(job) : isImportCode(job.JOB_CODE) ? job.JOB_CODE : await repo.assignImportCode(conn, jobId, getImportPrefix())
        const fileName = isExportDocument() ? exportPdfFileName(job) : `${code}.pdf`
        const directory = publicationDirectory(previous?.NETWORK_PATH)
        await checkOutputDirectory(directory)
        // Rebuild from source PDFs so moving the stamp replaces its old position.
        const blobs = await repo.getAllPdfBytes(conn, jobId)
        const pdf = await mergePages(
          pages.map((page) => ({
            documentId: page.DOCUMENT_ID,
            sourcePageNumber: page.SOURCE_PAGE_NUMBER,
            rotationDegrees: page.ROTATION_DEGREES,
            deskewDegrees: page.DESKEW_DEGREES,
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
        const savedPath = await publishPdf(directory, fileName, pdf, !!previous)
        written = { directory, fileName, original }
        await repo.finishPublication(conn, jobId, publicationId, savedPath)
        if (!isExportDocument()) await EmailDigestService.enqueuePublishedPublication(conn, jobId, publicationId)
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
  saveEditorDraft: async (jobId: number, expectedVersion: number, changes: PreparedEditorChanges): Promise<JobDetail> => {
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (job.STATUS !== 'DRAFT' || job.LAST_COMPLETED_AT) throw new MergePdfError('Use Save Changes for completed documents', 409)
      await applyEditorChanges(conn, jobId, changes)
      if (isGeneralDocument() && changes.title) await repo.updateJob(conn, jobId, changes.title, job.JOB_REFERENCE)
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },
  nextCode: async (month?: string, preferLatest = false): Promise<string> => {
    if (isExportDocument()) throw new MergePdfError('Export indexes must be reserved from Export Record', 400)
    if (isGeneralDocument()) throw new MergePdfError('General documents do not use monthly numbering', 400)
    const latestPrefix = preferLatest && !month ? await repo.getLatestImportPrefix() : undefined
    const prefix = latestPrefix ?? prefixForMonth(month)
    const [row, latest] = await Promise.all([repo.getNextImportNumber(prefix), repo.getLastImportNumber(prefix)])
    if (row && row.INUSE !== 1) throw new MergePdfError('Monthly file numbering is inactive. Contact your administrator.', 409)
    const next = Math.max(row?.NEXT_VALUE ?? 1, latest + 1)
    if (next > MAX_IMPORT_NUMBER) throw new MergePdfError(`Monthly file sequence ${prefix} is full.`, 409)
    return formatImportCode(prefix, next)
  },
  batchPages: async (jobId: number, expectedVersion: number, pageIds: number[], action: BatchPageAction): Promise<JobDetail> => {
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
  list: async (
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
    hawb = ''
  ) => {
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
        countTotal
      )
    const addDocumentStatuses = async ({ rows, total }: { rows: JobWithHawb[]; total: number }) => {
      if (isGeneralDocument()) return { rows, total }
      const summaries = await repo.getDocumentStatuses(rows.map((job) => job.JOB_ID))
      return {
        total,
        rows: rows.map((job) => ({
          ...job,
          ...(summaries.get(job.JOB_ID) ?? { DOCUMENT_PAGE_COUNTS: {}, UNCLASSIFIED_PAGE_COUNT: 0 }),
        })),
      }
    }
    if (hawb && !isGeneralDocument()) {
      const needle = hawb.toLowerCase()
      const offset = (page - 1) * pageSize
      const batchSize = 100
      const matches: JobWithHawb[] = []
      let total = 0
      // Apply the filter across the ordered candidates before returning the requested page.
      for (let batch = 1; ; batch++) {
        const { rows } = await fetchJobs(batch, batchSize, false)
        for (const row of await withHawb(rows)) {
          if (!row.HAWB?.toLowerCase().includes(needle)) continue
          if (total >= offset && matches.length < pageSize) matches.push(row)
          total++
        }
        if (rows.length < batchSize) break
      }
      return addDocumentStatuses({ rows: matches, total })
    }
    const result = await fetchJobs(page, pageSize, true)
    return addDocumentStatuses({ rows: await withHawb(result.rows), total: result.total })
  },
  dashboard: (from: string | null, to: string | null, createdBy: string, updatedFrom: string | null, updatedTo: string | null, updatedBy: string) =>
    repo.getDashboardSummary(from, to, createdBy, updatedFrom, updatedTo, updatedBy),
  dashboardStatusJobs: (
    from: string | null,
    to: string | null,
    createdBy: string,
    updatedFrom: string | null,
    updatedTo: string | null,
    updatedBy: string,
    status: 'DRAFT' | 'COMPLETED'
  ) => repo.getDashboardStatusJobs(from, to, createdBy, updatedFrom, updatedTo, updatedBy, status),
  detail,

  updateHawb: async (jobId: number, expectedVersion: number, hawb: string | null): Promise<JobDetail> => {
    if (isExportDocument()) throw new MergePdfError('Export HAWB belongs to the imported Export Record identity', 400)
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (job.HAWB_OVERRIDE !== hawb) await repo.updateHawb(conn, jobId, hawb)
    })
    return detail(jobId)
  },

  create: async (_title: string, reference: string | null, month?: string, jobCode?: string): Promise<JobDetail> => {
    if (isExportDocument()) throw new MergePdfError('Import Export Record to reserve a draft', 400)
    const requested = isGeneralDocument() || jobCode === undefined ? null : parseManualImportCode(jobCode)
    if (!isGeneralDocument() && jobCode !== undefined && !requested) throw new MergePdfError('Enter a valid document number in IYY-NNNN format.', 400)
    const jobId = await MySQLExecute.withTransaction(async (conn) => {
      const id = await repo.insertJob(conn, randomUUID(), isGeneralDocument() ? _title.trim() || 'New document' : 'New document', reference)
      if (isGeneralDocument()) return id
      try {
        await repo.assignImportCode(conn, id, requested?.prefix ?? prefixForMonth(month), requested?.number)
      } catch (error) {
        if (error instanceof FileSequenceInactiveError || error instanceof ImportCodeExistsError || error instanceof FileSequenceExhaustedError)
          throw new MergePdfError(error.message, 409)
        throw error
      }
      return id
    })
    return detail(jobId)
  },

  saveDraft: async (jobId: number, expectedVersion: number, _title: string, reference: string | null): Promise<JobDetail> => {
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

  deleteDraft: async (jobId: number, expectedVersion: number): Promise<{ JOB_ID: number }> => {
    await MySQLExecute.withTransaction(async (conn) => {
      const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if (job.STATUS !== 'DRAFT' || job.LAST_COMPLETED_AT) throw new MergePdfError('Only Draft documents can be deleted', 409)
      await repo.softDeleteDraft(conn, jobId)
    })
    return { JOB_ID: jobId }
  },

  deleteJob: async (jobId: number, expectedVersion: number): Promise<{ JOB_ID: number }> => {
    let restore: (() => Promise<void>) | undefined
    try {
      await MySQLExecute.withTransaction(async (conn) => {
        assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
        if (!isGeneralDocument()) restore = await removePublishedPdfs(await repo.getDeletionPublications(conn, jobId))
        await repo.softDeleteJob(conn, jobId)
        if (!isGeneralDocument() && !isExportDocument()) await EmailDigestService.cancelJobQueue(conn, jobId)
      })
    } catch (error) {
      if (restore) await restore()
      if (error instanceof MergePdfError) throw error
      throw new MergePdfError(error instanceof Error ? error.message : 'Could not delete the document and its shared PDF', 503)
    }
    return { JOB_ID: jobId }
  },

  restoreJob: async (jobId: number, expectedVersion: number): Promise<JobDetail> => {
    let createdPath: string | undefined
    try {
      await MySQLExecute.withTransaction(async (conn) => {
        await repo.restoreJob(conn, jobId, expectedVersion)
        const publication = await repo.getLatestPublished(jobId, conn)
        if (publication && !isGeneralDocument()) {
          const directory = publicationDirectory(publication.NETWORK_PATH)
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

  categoryPdf: async (jobId: number, categoryId: number): Promise<Buffer> => {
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
        annotations: page.EDITOR_ANNOTATIONS ?? [],
      })),
      new Map(blobs.map((blob) => [blob.DOCUMENT_ID, blob.NORMALIZED_PDF_BYTES]))
    )
  },

  addDocument: async (
    jobId: number,
    expectedVersion: number,
    categoryId: number,
    entryStatusCode: string | null,
    fileName: string,
    bytes: Buffer,
    description: string | null = null
  ): Promise<JobDetail> => {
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

  addCombinedDocument: async (jobId: number, expectedVersion: number, fileName: string, bytes: Buffer, description: string | null = null): Promise<JobDetail> => {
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

  updatePageCategory: async (jobId: number, pageId: number, expectedVersion: number, categoryId: number): Promise<JobDetail> => {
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

  rotatePage: async (jobId: number, pageId: number, expectedVersion: number, delta: 90 | 270): Promise<JobDetail> => {
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      const page = (await repo.getPages(jobId, conn)).find((current) => current.PAGE_ID === pageId)
      if (!page || (await repo.rotatePage(conn, jobId, pageId, delta, page.EDITOR_ANNOTATIONS)) !== 1) throw new MergePdfError('Page not found', 404)
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  removePage: async (jobId: number, pageId: number, expectedVersion: number): Promise<JobDetail> => {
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

  removeDocument: async (jobId: number, documentId: number, expectedVersion: number): Promise<JobDetail> => {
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

  updateEntryStatus: async (jobId: number, documentId: number, expectedVersion: number, statusCode: string | null): Promise<JobDetail> => {
    await MySQLExecute.withTransaction(async (conn) => {
      assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
      if ((await repo.updateEntryStatus(conn, jobId, documentId, statusCode)) !== 1) {
        throw new MergePdfError('Import entry not found', 404)
      }
      await repo.bumpJob(conn, jobId)
    })
    return detail(jobId)
  },

  reorder: async (jobId: number, expectedVersion: number, pageIds: readonly number[]): Promise<JobDetail> => {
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

  complete: async (jobId: number, expectedVersion: number, fields?: { title: string; reference: string | null }): Promise<JobDetail> => {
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
          directory: publicationDirectory(pending.NETWORK_PATH),
          overwrite: !!current.LAST_COMPLETED_AT,
        }
      : await MySQLExecute.withTransaction(async (conn) => {
          const job = assertEditable(await repo.lockJob(conn, jobId), expectedVersion)
          const documents = await repo.getDocuments(jobId, conn)
          const pages = await repo.getPages(jobId, conn)
          const requiredCategoryIds = await repo.getRequiredCategoryIds(conn)
          const blobs = await repo.getAllPdfBytes(conn, jobId)
          const version = await repo.allocateNextPublicationVersion(conn, jobId)
          const previous = await repo.getLatestPublished(jobId, conn)
          const outputDirectory = publicationDirectory(previous?.NETWORK_PATH)
          if (requiredCategoryIds.some((categoryId) => !pages.some((page) => page.CATEGORY_ID === categoryId))) {
            throw new MergePdfError('Add pages for all required document types before completing', 400)
          }
          const importEntryDocumentIds = new Set(pages.filter((page) => page.CATEGORY_ID === 1).map((page) => page.DOCUMENT_ID))
          const entries = documents.filter((document) => importEntryDocumentIds.has(document.DOCUMENT_ID))
          if (entries.some((entry) => entry.ENTRY_STATUS_CODE !== '04')) {
            throw new MergePdfError(isExportDocument() ? 'Every export entry must have status 04' : 'Every import entry must have status 04', 400)
          }
          if (pages.length === 0) throw new MergePdfError('Add at least one page', 400)
          try {
            await checkOutputDirectory(outputDirectory)
          } catch (error) {
            throw new MergePdfError(error instanceof Error ? error.message : 'PDF output folder is unavailable', 503)
          }
          const pdf = await mergePages(
            pages.map((page) => ({
              documentId: page.DOCUMENT_ID,
              sourcePageNumber: page.SOURCE_PAGE_NUMBER,
              rotationDegrees: page.ROTATION_DEGREES,
              deskewDegrees: page.DESKEW_DEGREES,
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
          if (fields && !isExportDocument()) await repo.updateJob(conn, jobId, code, fields.reference)
          const publicationId = await repo.insertPublication(conn, jobId, version, fileName, stampedPdf, sha256(stampedPdf), pages.length, path.join(outputDirectory, fileName))
          return { publicationId, pdf: stampedPdf, fileName, directory: outputDirectory, overwrite: !!previous }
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
      if (publishedPath && !isExportDocument()) await EmailDigestService.enqueuePublishedPublication(conn, jobId, publication.publicationId)
    })
    if (!publishedPath) throw new MergePdfError(failureMessage, 503)
    return detail(jobId)
  },

  documentPdf: (documentId: number): Promise<Buffer | undefined> => repo.getDocumentPdf(documentId),
  originalDocument: (jobId: number, documentId: number) => repo.getOriginalDocument(jobId, documentId),
  pagePdf: async (jobId: number, pageId: number, rotation?: number, deskew?: number): Promise<Buffer | undefined> => {
    const source = await repo.getPagePdfSource(jobId, pageId)
    return source ? extractPage(source.NORMALIZED_PDF_BYTES, source.SOURCE_PAGE_NUMBER, rotation ?? source.ROTATION_DEGREES, deskew ?? source.DESKEW_DEGREES) : undefined
  },
  publicationPdf: (jobId: number, publicationId: number): Promise<{ bytes: Buffer; fileName: string } | undefined> =>
    repo.getPublicationPdf(jobId, publicationId).then((row) =>
      row
        ? {
            bytes: row.OUTPUT_PDF_BYTES,
            fileName: row.OUTPUT_FILE_NAME,
          }
        : undefined
    ),
}

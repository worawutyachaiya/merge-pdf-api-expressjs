import { isGeneralDocument } from '@src/_workspace/services/merge-pdf/DocumentWorkflow'
import type { NextFunction, Request, Response } from 'express'
import { z } from 'zod'
import { MergePdfError, MergePdfService } from '@src/_workspace/services/merge-pdf/MergePdfService'
import { getPageThumbnail, renderPdfThumbnails } from '@src/_workspace/services/merge-pdf/PageThumbnail'
import { normalizeFile, extractPage } from '@src/_workspace/services/merge-pdf/PdfEngine'
import { prepareTiffEStamp } from '@src/_workspace/services/merge-pdf/EStampImage'
import { classifyCombinedPdf } from '@src/_workspace/services/merge-pdf/CombinedPdfClassification'
import { detectDocumentType } from '@src/_workspace/services/merge-pdf/DocumentTypeDetection'
import { detectEntryStatus04 } from '@src/_workspace/services/merge-pdf/EntryStatusDetection'
import { editorChangesSchema, prepareEditorUploads } from '@src/_workspace/services/merge-pdf/EditorChanges'
import { AuditActorError, withAuditActor } from '@src/_workspace/services/merge-pdf/AuditActor'
import { MergePdfDataService } from '@src/_workspace/services/merge-pdf/MergePdfDataService'
import { availableSystemIndexFonts } from '@src/_workspace/services/merge-pdf/SystemIndexFonts'
import { ExportRecordImportError, ExportRecordImportService } from '@src/_workspace/services/merge-pdf/ExportRecordImportService'
import { mapDetectedCategory } from '@src/_workspace/services/merge-pdf/ExportDocumentTypes'
import {
  id,
  version,
  previewRotation,
  createFields,
  editFields,
  versionFields,
  completeFields,
  reorderFields,
  batchFields,
  uploadFields,
  combinedUploadFields,
  pageCategoryFields,
  pageRotationFields,
  entryStatusFields,
  categoryIdField,
  hawbFields,
} from '@src/_workspace/routes/merge-pdf/MergePdfValidation'

const respond = (res: Response, result: unknown, method: string, status = 200, total?: number): void => {
  res.status(status).json({
    Status: true,
    Message: 'Success',
    ResultOnDb: Array.isArray(result) ? result : [result],
    MethodOnDb: method,
    TotalCountOnDb: total ?? (Array.isArray(result) ? result.length : 1),
  })
}

type Handler = (req: Request, res: Response) => Promise<void>

const readOnlyMethods = new Set([
  'Preview next document code',
  'List Merge PDF jobs',
  'Load Combination dashboard',
  'Load Combination status documents',
  'View Merge PDF job',
  'Preview Merge PDF document',
  'Preview Merge PDF page',
  'Thumbnail Merge PDF page',
  'Download merged PDF',
  'Download source document',
  'Preview document category',
  'List system index fonts',
  'Preview Export Record',
])

const dateTimeFilter = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value.replace(' ', 'T')}Z`)
    return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 19).replace('T', ' ') === value
  }, 'Invalid date')
  .nullable()
  .default(null)

const dateRangeFilters = z.object({
  from: dateTimeFilter,
  to: dateTimeFilter,
  createdBy: z.string().max(100).default(''),
  updatedFrom: dateTimeFilter,
  updatedTo: dateTimeFilter,
  updatedBy: z.string().max(100).default(''),
})

const safe =
  (method: string, handler: Handler) =>
  async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      if (readOnlyMethods.has(method)) await handler(req, res)
      else await withAuditActor(req.body?.UPDATE_BY, () => handler(req, res))
    } catch (error: unknown) {
      const status =
        error instanceof MergePdfError || error instanceof AuditActorError || error instanceof ExportRecordImportError ? error.statusCode : error instanceof z.ZodError ? 400 : 500
      if (status >= 500) {
        console.error(`Merge PDF ${method} failed`, {
          message: error instanceof Error ? error.message : 'Unknown error',
          code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
        })
      }
      res.status(status).json({
        Status: false,
        Message:
          error instanceof MergePdfError || error instanceof AuditActorError || error instanceof ExportRecordImportError || error instanceof z.ZodError
            ? error.message
            : 'Merge PDF operation failed',
        ResultOnDb: [],
        MethodOnDb: method,
        TotalCountOnDb: 0,
      })
    }
  }

export const MergePdfController = {
  previewExportRecord: safe('Preview Export Record', async (req, res) => {
    if (!req.file) throw new ExportRecordImportError('Select an Export Record workbook')
    respond(res, ExportRecordImportService.preview(req.file.originalname, req.file.buffer), 'Preview Export Record')
  }),
  importExportRecord: safe('Import Export Record', async (req, res) => {
    if (!req.file) throw new ExportRecordImportError('Select an Export Record workbook')
    const updateExistingDrafts = z.enum(['true', 'false']).default('false').parse(req.body.updateExistingDrafts) === 'true'
    respond(res, await ExportRecordImportService.import(req.file.originalname, req.file.buffer, updateExistingDrafts), 'Import Export Record')
  }),
  systemIndexFonts: safe('List system index fonts', async (_req, res) => {
    respond(res, await availableSystemIndexFonts(), 'List system index fonts')
  }),
  prepareEStampImage: safe('Prepare E-stamp image', async (req, res) => {
    if (!req.file) throw new Error('Select a TIFF image')
    respond(res, await prepareTiffEStamp(req.file.originalname, req.file.buffer), 'Prepare E-stamp image')
  }),
  detectDocumentType: async (req: Request, res: Response) => {
    if (!req.file) {
      res.status(400).json({ Status: false, Message: 'Select a file', ResultOnDb: [] })
      return
    }
    if (isGeneralDocument()) {
      respond(res, { categoryId: 10, source: 'UNKNOWN', confidence: null }, 'Detect document type')
      return
    }
    const name = typeof req.body.fileName === 'string' ? req.body.fileName : req.file.originalname
    respond(res, await detectDocumentType(name, req.file.buffer), 'Detect document type')
  },
  prepareFile: async (req: Request, res: Response) => {
    try {
      if (!req.file) throw new Error('Select a file')
      const general = isGeneralDocument()
      const combined = !general && req.body.combined === 'true'
      if (combined && !req.file.originalname.toLowerCase().endsWith('.pdf')) throw new Error('Combined file must be a PDF')
      const normalized = await normalizeFile(req.file.originalname, req.file.buffer)
      const enabled = general ? new Set([10]) : await MergePdfDataService.getEnabledCategoryIds()
      const categoryId = general || combined ? 10 : categoryIdField.default(10).parse(req.body.categoryId)
      if (!enabled.has(categoryId)) throw new Error('The selected document type is no longer enabled')
      let classifications = combined ? await classifyCombinedPdf(normalized.pdfBytes, normalized.pageCount, enabled, req.file.originalname) : null
      const ids = !general && req.body.detectExcelPages === 'true' ? await MergePdfDataService.getDetectionCategoryMap() : undefined
      const excelPages = normalized.pageClassifications?.map((page) => mapDetectedCategory(page, ids))
      if (!general && req.body.detectExcelPages === 'true' && excelPages?.some((page) => page.source === 'AUTO_TEXT' && enabled.has(page.categoryId))) {
        classifications = excelPages.map((page) => (enabled.has(page.categoryId) ? page : { categoryId: 10, source: 'UNKNOWN', confidence: null }))
      }
      const entryPages = Array.from({ length: normalized.pageCount }, (_, index) => index + 1).filter((number) => (classifications?.[number - 1].categoryId ?? categoryId) === 1)
      const confirmed = !general && normalized.sourceType === 'PDF' && (await detectEntryStatus04(normalized.pdfBytes, entryPages))
      const images = await renderPdfThumbnails(normalized.pdfBytes, normalized.pageCount)
      res.json({
        Status: true,
        Message: 'Prepared',
        ResultOnDb: [
          {
            sourceType: normalized.sourceType,
            pageCount: normalized.pageCount,
            pdf: normalized.pdfBytes.toString('base64'),
            thumbnails: images.map((image) => image.toString('base64')),
            classifications,
            entryStatusCode: confirmed ? '04' : null,
            entryStatusSource: confirmed ? 'DOCUMENT' : null,
          },
        ],
      })
    } catch (error) {
      res.status(400).json({ Status: false, Message: error instanceof Error ? error.message : 'Invalid file' })
    }
  },
  preparedPagePreview: async (req: Request, res: Response) => {
    try {
      if (!req.file) throw new Error('Select a PDF')
      const bytes = await extractPage(
        req.file.buffer,
        z.coerce.number().int().positive().parse(req.body.page),
        z.coerce
          .number()
          .pipe(z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]))
          .parse(req.body.rotation),
        z.coerce.number().min(-15).max(15).default(0).parse(req.body.deskew)
      )
      res.type('pdf').send(bytes)
    } catch {
      res.status(400).json({ Status: false, Message: 'Invalid page preview' })
    }
  },
  saveEditor: safe('Save editor changes', async (req, res) => {
    const mode = z.enum(['draft', 'complete']).parse(req.params.mode)
    const payload = z.object({ rowVersion: version, changes: editorChangesSchema }).parse(JSON.parse(req.body.payload))
    const changes = { ...payload.changes, uploads: await prepareEditorUploads((req.files ?? []) as Express.Multer.File[]) }
    const jobId = id.parse(req.params.jobId)
    const result =
      mode === 'draft' ? await MergePdfService.saveEditorDraft(jobId, payload.rowVersion, changes) : await MergePdfService.completeEditor(jobId, payload.rowVersion, changes)
    respond(res, result, 'Save editor changes')
  }),
  search: safe('List Merge PDF jobs', async (req, res) => {
    const filters = z
      .object({
        search: z.string().max(100).default(''),
        hawb: z.string().trim().max(1000).default(''),
        status: z.enum(['ALL', 'DRAFT', 'COMPLETED']).default('ALL'),
        page: z.coerce.number().int().min(1).max(100000).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(10),
        titleFilter: z.string().max(255).default(''),
        updateByFilter: z.string().max(100).default(''),
        createdBy: z.string().max(100).default(''),
        createDateFrom: dateTimeFilter,
        createDateTo: dateTimeFilter,
        updatedBy: z.string().max(100).default(''),
        updateDateFrom: dateTimeFilter,
        updateDateTo: dateTimeFilter,
        sortBy: z.enum(['JOB_TITLE', 'STATUS', 'DOCUMENT_COUNT', 'PAGE_COUNT', 'UPDATE_DATE', 'UPDATE_BY']).default('UPDATE_DATE'),
        sortDesc: z.boolean().default(true),
        includingCancelled: z.boolean().default(false),
      })
      .refine((filters) => !filters.createDateFrom || !filters.createDateTo || filters.createDateFrom <= filters.createDateTo, {
        message: 'Start date must be on or before end date',
        path: ['createDateTo'],
      })
      .refine((filters) => !filters.updateDateFrom || !filters.updateDateTo || filters.updateDateFrom <= filters.updateDateTo, {
        message: 'Start date must be on or before end date',
        path: ['updateDateTo'],
      })
      .parse(req.body)
    const result = await MergePdfService.list(
      filters.search.trim(),
      filters.status,
      filters.page,
      filters.pageSize,
      filters.titleFilter.trim(),
      filters.updateByFilter.trim(),
      filters.sortBy,
      filters.sortDesc,
      filters.includingCancelled,
      filters.createdBy.trim(),
      filters.createDateFrom,
      filters.createDateTo,
      filters.updatedBy.trim(),
      filters.updateDateFrom,
      filters.updateDateTo,
      filters.hawb
    )
    respond(res, result.rows, 'List Merge PDF jobs', 200, result.total)
  }),
  dashboard: safe('Load Combination dashboard', async (req, res) => {
    const { from, to, createdBy, updatedFrom, updatedTo, updatedBy } = dateRangeFilters
      .superRefine((range, context) => {
        if (range.from && range.to && range.from > range.to) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Start date must be on or before end date',
            path: ['to'],
          })
        }
        if (range.updatedFrom && range.updatedTo && range.updatedFrom > range.updatedTo) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Start date must be on or before end date',
            path: ['updatedTo'],
          })
        }
      })
      .parse(req.body)
    respond(res, await MergePdfService.dashboard(from, to, createdBy.trim(), updatedFrom, updatedTo, updatedBy.trim()), 'Load Combination dashboard')
  }),
  dashboardStatusJobs: safe('Load Combination status documents', async (req, res) => {
    const { from, to, createdBy, updatedFrom, updatedTo, updatedBy, status } = dateRangeFilters
      .extend({ status: z.enum(['DRAFT', 'COMPLETED']) })
      .superRefine((range, context) => {
        if (range.from && range.to && range.from > range.to) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Start date must be on or before end date',
            path: ['to'],
          })
        }
        if (range.updatedFrom && range.updatedTo && range.updatedFrom > range.updatedTo) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Start date must be on or before end date',
            path: ['updatedTo'],
          })
        }
      })
      .parse(req.body)
    respond(res, await MergePdfService.dashboardStatusJobs(from, to, createdBy.trim(), updatedFrom, updatedTo, updatedBy.trim(), status), 'Load Combination status documents')
  }),
  create: safe('Create Merge PDF job', async (req, res) => {
    const fields = createFields.parse(req.body)
    respond(res, await MergePdfService.create(fields.title, fields.reference, fields.month, fields.jobCode), 'Create Merge PDF job', 201)
  }),
  nextCode: safe('Preview next document code', async (req, res) => {
    const { month, preferLatest } = z.object({
      month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
      preferLatest: z.boolean().optional(),
    }).parse(req.body ?? {})
    respond(res, { code: await MergePdfService.nextCode(month, preferLatest) }, 'Preview next document code')
  }),
  batchPages: safe('Update selected pages', async (req, res) => {
    const fields = batchFields.parse(req.body)
    respond(res, await MergePdfService.batchPages(id.parse(req.params.jobId), fields.rowVersion, fields.pageIds, fields.action), 'Update selected pages')
  }),
  detail: safe('View Merge PDF job', async (req, res) => {
    respond(res, await MergePdfService.detail(id.parse(req.params.jobId)), 'View Merge PDF job')
  }),
  updateHawb: safe('Update HAWB', async (req, res) => {
    const fields = hawbFields.parse(req.body)
    respond(res, await MergePdfService.updateHawb(id.parse(req.params.jobId), fields.rowVersion, fields.hawb), 'Update HAWB')
  }),
  saveDraft: safe('Save Merge PDF draft', async (req, res) => {
    const fields = editFields.parse(req.body)
    respond(res, await MergePdfService.saveDraft(id.parse(req.params.jobId), fields.rowVersion, fields.title, fields.reference), 'Save Merge PDF draft')
  }),
  deleteDraft: safe('Delete Merge PDF draft', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfService.deleteDraft(id.parse(req.params.jobId), fields.rowVersion), 'Delete Merge PDF draft')
  }),
  deleteJob: safe('Delete Merge PDF job', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfService.deleteJob(id.parse(req.params.jobId), fields.rowVersion), 'Delete Merge PDF job')
  }),
  restoreJob: safe('Restore Merge PDF job', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfService.restoreJob(id.parse(req.params.jobId), fields.rowVersion), 'Restore Merge PDF job')
  }),
  previewCategory: safe('Preview document category', async (req, res) => {
    const categoryId = categoryIdField.parse(req.params.categoryId)
    const bytes = await MergePdfService.categoryPdf(id.parse(req.params.jobId), categoryId)
    res.type('pdf').setHeader('Content-Disposition', 'inline; filename="document.pdf"')
    res.send(bytes)
  }),
  downloadSource: safe('Download source document', async (req, res) => {
    const file = await MergePdfService.originalDocument(id.parse(req.params.jobId), id.parse(req.params.documentId))
    if (!file) throw new MergePdfError('Source document not found', 404)
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.ORIGINAL_FILE_NAME)}`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.send(file.ORIGINAL_BYTES)
  }),
  uploadDocument: safe('Upload Merge PDF document', async (req, res) => {
    if (!req.file || req.file.buffer.length === 0) throw new MergePdfError('Select a file', 400)
    const fields = uploadFields.parse(isGeneralDocument() ? { ...req.body, categoryId: 10, entryStatusCode: undefined } : req.body)
    respond(
      res,
      await MergePdfService.addDocument(
        id.parse(req.params.jobId),
        fields.rowVersion,
        fields.categoryId,
        fields.entryStatusCode ?? null,
        req.file.originalname,
        req.file.buffer,
        fields.description ?? null
      ),
      'Upload Merge PDF document',
      201
    )
  }),
  uploadCombinedDocument: safe('Upload combined Merge PDF document', async (req, res) => {
    if (!req.file || req.file.buffer.length === 0) throw new MergePdfError('Select a file', 400)
    const fields = combinedUploadFields.parse(req.body)
    respond(
      res,
      await MergePdfService.addCombinedDocument(id.parse(req.params.jobId), fields.rowVersion, req.file.originalname, req.file.buffer, fields.description ?? null),
      'Upload combined Merge PDF document',
      201
    )
  }),
  updatePageCategory: safe('Classify Merge PDF page', async (req, res) => {
    const fields = pageCategoryFields.parse(req.body)
    respond(res, await MergePdfService.updatePageCategory(id.parse(req.params.jobId), id.parse(req.params.pageId), fields.rowVersion, fields.categoryId), 'Classify Merge PDF page')
  }),
  rotatePage: safe('Rotate Merge PDF page', async (req, res) => {
    const fields = pageRotationFields.parse(req.body)
    respond(res, await MergePdfService.rotatePage(id.parse(req.params.jobId), id.parse(req.params.pageId), fields.rowVersion, fields.delta), 'Rotate Merge PDF page')
  }),
  removePage: safe('Remove Merge PDF page', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfService.removePage(id.parse(req.params.jobId), id.parse(req.params.pageId), fields.rowVersion), 'Remove Merge PDF page')
  }),
  removeDocument: safe('Remove Merge PDF document', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfService.removeDocument(id.parse(req.params.jobId), id.parse(req.params.documentId), fields.rowVersion), 'Remove Merge PDF document')
  }),
  updateEntryStatus: safe('Update import entry status', async (req, res) => {
    const fields = entryStatusFields.parse(req.body)
    respond(
      res,
      await MergePdfService.updateEntryStatus(id.parse(req.params.jobId), id.parse(req.params.documentId), fields.rowVersion, fields.statusCode),
      'Update import entry status'
    )
  }),
  reorderPages: safe('Reorder Merge PDF pages', async (req, res) => {
    const fields = reorderFields.parse(req.body)
    respond(res, await MergePdfService.reorder(id.parse(req.params.jobId), fields.rowVersion, fields.pageIds), 'Reorder Merge PDF pages')
  }),
  complete: safe('Complete Merge PDF job', async (req, res) => {
    const fields = completeFields.parse(req.body)
    respond(res, await MergePdfService.complete(id.parse(req.params.jobId), fields.rowVersion, fields.fields), 'Complete Merge PDF job')
  }),
  previewDocument: safe('Preview Merge PDF document', async (req, res) => {
    const bytes = await MergePdfService.documentPdf(id.parse(req.params.documentId))
    if (!bytes) throw new MergePdfError('Document not found', 404)
    res.type('pdf').setHeader('Content-Disposition', 'inline; filename="preview.pdf"')
    res.send(bytes)
  }),
  previewPage: safe('Preview Merge PDF page', async (req, res) => {
    const bytes = await MergePdfService.pagePdf(
      id.parse(req.params.jobId),
      id.parse(req.params.pageId),
      previewRotation.parse(req.body?.rotation),
      z.number().min(-15).max(15).optional().parse(req.body?.deskew)
    )
    if (!bytes) throw new MergePdfError('Page not found', 404)
    res.type('pdf').setHeader('Content-Disposition', 'inline; filename="page.pdf"')
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.send(bytes)
  }),
  thumbnail: safe('Thumbnail Merge PDF page', async (req, res) => {
    const bytes = await getPageThumbnail(id.parse(req.params.jobId), id.parse(req.params.pageId), previewRotation.parse(req.body?.rotation))
    if (!bytes) throw new MergePdfError('Page not found', 404)
    res.type('png').setHeader('Cache-Control', 'private, max-age=300')
    res.send(bytes)
  }),
  downloadPublication: safe('Download merged PDF', async (req, res) => {
    const result = await MergePdfService.publicationPdf(id.parse(req.params.jobId), id.parse(req.params.publicationId))
    if (!result) throw new MergePdfError('Merged PDF not found', 404)
    res.type('pdf').setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.fileName)}`)
    res.send(result.bytes)
  }),
}

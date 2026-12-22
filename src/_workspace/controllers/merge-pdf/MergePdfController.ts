import { MergePdfModel } from '@src/_workspace/models/merge-pdf/MergePdfModel'
import { ExportRecordModel } from '@src/_workspace/models/merge-pdf/ExportRecordModel'
import { isGeneralDocument } from '@src/_workspace/services/merge-pdf/DocumentWorkflow'
import type { NextFunction, Request, Response } from 'express'
import type { ResponseI } from '@src/types/ResponseI'
import { z } from 'zod'
import type { MergePdfListInput } from '@src/_workspace/types/merge-pdf/MergePdfInput'
import { MergePdfError } from '@src/_workspace/services/merge-pdf/MergePdfService'
import { editorChangesSchema } from '@src/_workspace/services/merge-pdf/EditorChanges'
import { pageLayoutSchema } from '@src/_workspace/services/merge-pdf/PageLayout'
import { AuditActorError, withAuditActor } from '@src/_workspace/services/merge-pdf/AuditActor'
import { ExportRecordImportError } from '@src/_workspace/services/merge-pdf/ExportRecordImportService'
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
  declarationNoFields,
  exportRecordEditFields,
  documentYearFields,
  documentYearOf,
} from '@src/_workspace/routes/merge-pdf/MergePdfValidation'

const respond = (res: Response, result: unknown, method: string, status = 200, total?: number): void => {
  res.status(status).json({
    Status: true,
    Message: 'Success',
    ResultOnDb: Array.isArray(result) ? result : [result],
    MethodOnDb: method,
    TotalCountOnDb: total ?? (Array.isArray(result) ? result.length : 1),
  } satisfies ResponseI)
}

type Handler = (req: Request, res: Response) => Promise<void>

const readOnlyMethods = new Set([
  'Preview next document code',
  'List Merge PDF jobs',
  'Export Data',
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
  // ไฟล์ template เปล่า ไม่เขียนข้อมูล จึงไม่ต้องมีรหัสพนักงาน
  'Download Export Record template',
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
// Calendar day without time, compared against a DATE column.
const calendarDateFilter = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`)
    return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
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
        ResultOnDb: error instanceof MergePdfError ? error.issues : [],
        MethodOnDb: method,
        TotalCountOnDb: 0,
      })
    }
  }

// Search filters, shared by search and Oversea Export Data.
const listFiltersSchema = z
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
    invoiceDateFrom: calendarDateFilter,
    invoiceDateTo: calendarDateFilter,
    merNo: z.string().trim().max(255).default(''),
    declarationNo: z.string().trim().max(255).default(''),
    declarationStatus: z.enum(['ALL', 'HAS', 'MISSING']).default('ALL'),
  })
  .refine((filters) => !filters.invoiceDateFrom || !filters.invoiceDateTo || filters.invoiceDateFrom <= filters.invoiceDateTo, {
    message: 'Start date must be on or before end date',
    path: ['invoiceDateTo'],
  })
  .refine((filters) => !filters.createDateFrom || !filters.createDateTo || filters.createDateFrom <= filters.createDateTo, {
    message: 'Start date must be on or before end date',
    path: ['createDateTo'],
  })
  .refine((filters) => !filters.updateDateFrom || !filters.updateDateTo || filters.updateDateFrom <= filters.updateDateTo, {
    message: 'Start date must be on or before end date',
    path: ['updateDateTo'],
  })
const listInput = (filters: z.infer<typeof listFiltersSchema>): MergePdfListInput => ({
  search: filters.search.trim(),
  status: filters.status,
  page: filters.page,
  pageSize: filters.pageSize,
  titleFilter: filters.titleFilter.trim(),
  updateByFilter: filters.updateByFilter.trim(),
  sortBy: filters.sortBy,
  sortDesc: filters.sortDesc,
  includingCancelled: filters.includingCancelled,
  createdBy: filters.createdBy.trim(),
  createDateFrom: filters.createDateFrom,
  createDateTo: filters.createDateTo,
  updatedBy: filters.updatedBy.trim(),
  updateDateFrom: filters.updateDateFrom,
  updateDateTo: filters.updateDateTo,
  hawb: filters.hawb,
  invoiceDateFrom: filters.invoiceDateFrom,
  invoiceDateTo: filters.invoiceDateTo,
  merNo: filters.merNo,
  declarationNo: filters.declarationNo,
  declarationStatus: filters.declarationStatus,
})

export const MergePdfController = {
  previewExportRecord: safe('Preview Export Record', async (req, res) => {
    if (!req.file) throw new ExportRecordImportError('Select an Export Record workbook')
    respond(res, await ExportRecordModel.preview({ fileName: req.file.originalname, bytes: req.file.buffer }), 'Preview Export Record')
  }),
  importExportRecord: safe('Import Export Record', async (req, res) => {
    if (!req.file) throw new ExportRecordImportError('Select an Export Record workbook')
    const updateExistingDrafts = z.enum(['true', 'false']).default('false').parse(req.body.updateExistingDrafts) === 'true'
    respond(res, await ExportRecordModel.import({ fileName: req.file.originalname, bytes: req.file.buffer, updateExistingDrafts }), 'Import Export Record')
  }),
  exportRecordTemplate: safe('Download Export Record template', async (_req, res) => {
    const file = await ExportRecordModel.template()
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').setHeader('Content-Disposition', 'attachment; filename="Export_Record_Template.xlsx"')
    res.send(file)
  }),
  systemIndexFonts: safe('List system index fonts', async (_req, res) => {
    respond(res, await MergePdfModel.systemIndexFonts(), 'List system index fonts')
  }),
  prepareEStampImage: safe('Prepare E-stamp image', async (req, res) => {
    if (!req.file) throw new Error('Select a TIFF image')
    respond(res, await MergePdfModel.prepareEStampImage({ fileName: req.file.originalname, bytes: req.file.buffer }), 'Prepare E-stamp image')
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
    respond(res, await MergePdfModel.detectDocumentType({ fileName: name, bytes: req.file.buffer }), 'Detect document type')
  },
  prepareFile: async (req: Request, res: Response) => {
    try {
      if (!req.file) throw new Error('Select a file')
      const result = await MergePdfModel.prepareFile({
        fileName: req.file.originalname,
        bytes: req.file.buffer,
        combined: req.body.combined === 'true',
        categoryId: isGeneralDocument() || req.body.combined === 'true' ? 10 : categoryIdField.default(10).parse(req.body.categoryId),
        detectExcelPages: req.body.detectExcelPages === 'true',
      })
      res.json({ Status: true, Message: 'Prepared', ResultOnDb: [result] })
    } catch (error) {
      res.status(400).json({ Status: false, Message: error instanceof Error ? error.message : 'Invalid file' })
    }
  },
  preparedPagePreview: async (req: Request, res: Response) => {
    try {
      if (!req.file) throw new Error('Select a PDF')
      const bytes = await MergePdfModel.preparedPagePreview({
        bytes: req.file.buffer,
        page: z.coerce.number().int().positive().parse(req.body.page),
        rotation: z.coerce
          .number()
          .pipe(z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]))
          .parse(req.body.rotation),
        deskew: z.coerce.number().min(-15).max(15).default(0).parse(req.body.deskew),
        layout: req.body.layout === undefined ? undefined : pageLayoutSchema.parse(JSON.parse(String(req.body.layout))),
      })
      res.type('pdf').send(bytes)
    } catch {
      res.status(400).json({ Status: false, Message: 'Invalid page preview' })
    }
  },
  saveEditor: safe('Save editor changes', async (req, res) => {
    const mode = z.enum(['draft', 'complete']).parse(req.params.mode)
    const payload = z.object({ rowVersion: version, changes: editorChangesSchema }).parse(JSON.parse(req.body.payload))
    const result = await MergePdfModel.saveEditor({
      mode,
      jobId: id.parse(req.params.jobId),
      rowVersion: payload.rowVersion,
      changes: payload.changes,
      files: (req.files ?? []) as Express.Multer.File[],
    })
    respond(res, result, 'Save editor changes')
  }),
  search: safe('List Merge PDF jobs', async (req, res) => {
    const result = await MergePdfModel.list(listInput(listFiltersSchema.parse(req.body)))
    respond(res, result.rows, 'List Merge PDF jobs', 200, result.total)
  }),
  // Oversea: Export Record items as an Excel file, for the listed page or every matching job.
  exportData: safe('Export Data', async (req, res) => {
    const { TYPE, jobIds, ...filters } = z
      .object({ TYPE: z.enum(['currentPage', 'AllPage']), jobIds: z.array(id).max(100).default([]) })
      .and(listFiltersSchema)
      .parse(req.body)
    const file = await MergePdfModel.exportData({ ...listInput(filters), type: TYPE, jobIds })
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').setHeader('Content-Disposition', 'attachment; filename="ExportData.xlsx"')
    res.send(file)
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
    respond(res, await MergePdfModel.dashboard({ from, to, createdBy: createdBy.trim(), updatedFrom, updatedTo, updatedBy: updatedBy.trim() }), 'Load Combination dashboard')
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
    respond(
      res,
      await MergePdfModel.dashboardStatusJobs({ from, to, createdBy: createdBy.trim(), updatedFrom, updatedTo, updatedBy: updatedBy.trim(), status }),
      'Load Combination status documents'
    )
  }),
  create: safe('Create Merge PDF job', async (req, res) => {
    const fields = createFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.create({ title: fields.title, reference: fields.reference, year: documentYearOf(fields), jobCode: fields.jobCode }),
      'Create Merge PDF job',
      201
    )
  }),
  nextCode: safe('Preview next document code', async (req, res) => {
    const year = documentYearOf(documentYearFields.parse(req.body ?? {}))
    respond(res, { code: await MergePdfModel.nextCode({ year }) }, 'Preview next document code')
  }),
  batchPages: safe('Update selected pages', async (req, res) => {
    const fields = batchFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.batchPages({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, pageIds: fields.pageIds, action: fields.action }),
      'Update selected pages'
    )
  }),
  detail: safe('View Merge PDF job', async (req, res) => {
    respond(res, await MergePdfModel.detail({ jobId: id.parse(req.params.jobId) }), 'View Merge PDF job')
  }),
  updateHawb: safe('Update HAWB', async (req, res) => {
    const fields = hawbFields.parse(req.body)
    respond(res, await MergePdfModel.updateHawb({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, hawb: fields.hawb }), 'Update HAWB')
  }),
  updateDeclarationNo: safe('Update Declaration No.', async (req, res) => {
    const fields = declarationNoFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.updateDeclarationNo({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, declarationNo: fields.declarationNo }),
      'Update Declaration No.'
    )
  }),
  updateExportRecord: safe('Update Export Record', async (req, res) => {
    const fields = exportRecordEditFields.parse(req.body)
    respond(res, await MergePdfModel.updateExportRecord({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, fields }), 'Update Export Record')
  }),
  saveDraft: safe('Save Merge PDF draft', async (req, res) => {
    const fields = editFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.saveDraft({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, title: fields.title, reference: fields.reference }),
      'Save Merge PDF draft'
    )
  }),
  deleteDraft: safe('Delete Merge PDF draft', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfModel.deleteDraft({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion }), 'Delete Merge PDF draft')
  }),
  deleteJob: safe('Delete Merge PDF job', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfModel.deleteJob({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion }), 'Delete Merge PDF job')
  }),
  restoreJob: safe('Restore Merge PDF job', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfModel.restoreJob({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion }), 'Restore Merge PDF job')
  }),
  previewCategory: safe('Preview document category', async (req, res) => {
    const categoryId = categoryIdField.parse(req.params.categoryId)
    const bytes = await MergePdfModel.categoryPdf({ jobId: id.parse(req.params.jobId), categoryId })
    res.type('pdf').setHeader('Content-Disposition', 'inline; filename="document.pdf"')
    res.send(bytes)
  }),
  downloadSource: safe('Download source document', async (req, res) => {
    const file = await MergePdfModel.originalDocument({ jobId: id.parse(req.params.jobId), documentId: id.parse(req.params.documentId) })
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
      await MergePdfModel.addDocument({
        jobId: id.parse(req.params.jobId),
        rowVersion: fields.rowVersion,
        categoryId: fields.categoryId,
        entryStatusCode: fields.entryStatusCode ?? null,
        fileName: req.file.originalname,
        bytes: req.file.buffer,
        description: fields.description ?? null,
      }),
      'Upload Merge PDF document',
      201
    )
  }),
  bulkUploadExportDocuments: safe('Upload Export PDFs by index', async (req, res) => {
    const files = ((req.files ?? []) as Express.Multer.File[]).map((file) => {
      const repaired = Buffer.from(file.originalname, 'latin1').toString('utf8')
      return { fileName: repaired.includes('\uFFFD') ? file.originalname : repaired, bytes: file.buffer }
    })
    respond(res, await MergePdfModel.bulkUploadExportDocuments({ files }), 'Upload Export PDFs by index', 201)
  }),
  uploadCombinedDocument: safe('Upload combined Merge PDF document', async (req, res) => {
    if (!req.file || req.file.buffer.length === 0) throw new MergePdfError('Select a file', 400)
    const fields = combinedUploadFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.addCombinedDocument({
        jobId: id.parse(req.params.jobId),
        rowVersion: fields.rowVersion,
        fileName: req.file.originalname,
        bytes: req.file.buffer,
        description: fields.description ?? null,
      }),
      'Upload combined Merge PDF document',
      201
    )
  }),
  updatePageCategory: safe('Classify Merge PDF page', async (req, res) => {
    const fields = pageCategoryFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.updatePageCategory({
        jobId: id.parse(req.params.jobId),
        pageId: id.parse(req.params.pageId),
        rowVersion: fields.rowVersion,
        categoryId: fields.categoryId,
      }),
      'Classify Merge PDF page'
    )
  }),
  rotatePage: safe('Rotate Merge PDF page', async (req, res) => {
    const fields = pageRotationFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.rotatePage({ jobId: id.parse(req.params.jobId), pageId: id.parse(req.params.pageId), rowVersion: fields.rowVersion, delta: fields.delta }),
      'Rotate Merge PDF page'
    )
  }),
  removePage: safe('Remove Merge PDF page', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(res, await MergePdfModel.removePage({ jobId: id.parse(req.params.jobId), pageId: id.parse(req.params.pageId), rowVersion: fields.rowVersion }), 'Remove Merge PDF page')
  }),
  removeDocument: safe('Remove Merge PDF document', async (req, res) => {
    const fields = versionFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.removeDocument({ jobId: id.parse(req.params.jobId), documentId: id.parse(req.params.documentId), rowVersion: fields.rowVersion }),
      'Remove Merge PDF document'
    )
  }),
  updateEntryStatus: safe('Update import entry status', async (req, res) => {
    const fields = entryStatusFields.parse(req.body)
    respond(
      res,
      await MergePdfModel.updateEntryStatus({
        jobId: id.parse(req.params.jobId),
        documentId: id.parse(req.params.documentId),
        rowVersion: fields.rowVersion,
        statusCode: fields.statusCode,
      }),
      'Update import entry status'
    )
  }),
  reorderPages: safe('Reorder Merge PDF pages', async (req, res) => {
    const fields = reorderFields.parse(req.body)
    respond(res, await MergePdfModel.reorder({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, pageIds: fields.pageIds }), 'Reorder Merge PDF pages')
  }),
  complete: safe('Complete Merge PDF job', async (req, res) => {
    const fields = completeFields.parse(req.body)
    respond(res, await MergePdfModel.complete({ jobId: id.parse(req.params.jobId), rowVersion: fields.rowVersion, fields: fields.fields }), 'Complete Merge PDF job')
  }),
  previewDocument: safe('Preview Merge PDF document', async (req, res) => {
    const bytes = await MergePdfModel.documentPdf({ documentId: id.parse(req.params.documentId) })
    if (!bytes) throw new MergePdfError('Document not found', 404)
    res.type('pdf').setHeader('Content-Disposition', 'inline; filename="preview.pdf"')
    res.send(bytes)
  }),
  previewPage: safe('Preview Merge PDF page', async (req, res) => {
    const bytes = await MergePdfModel.pagePdf({
      jobId: id.parse(req.params.jobId),
      pageId: id.parse(req.params.pageId),
      rotation: previewRotation.parse(req.body?.rotation),
      deskew: z.number().min(-15).max(15).optional().parse(req.body?.deskew),
      layout: pageLayoutSchema.optional().parse(req.body?.layout),
    })
    if (!bytes) throw new MergePdfError('Page not found', 404)
    res.type('pdf').setHeader('Content-Disposition', 'inline; filename="page.pdf"')
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.send(bytes)
  }),
  thumbnail: safe('Thumbnail Merge PDF page', async (req, res) => {
    const bytes = await MergePdfModel.thumbnail({ jobId: id.parse(req.params.jobId), pageId: id.parse(req.params.pageId), rotation: previewRotation.parse(req.body?.rotation) })
    if (!bytes) throw new MergePdfError('Page not found', 404)
    res.type('png').setHeader('Cache-Control', 'private, max-age=300')
    res.send(bytes)
  }),
  downloadPublication: safe('Download merged PDF', async (req, res) => {
    const result = await MergePdfModel.publicationPdf({ jobId: id.parse(req.params.jobId), publicationId: id.parse(req.params.publicationId) })
    if (!result) throw new MergePdfError('Merged PDF not found', 404)
    res.type('pdf').setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.fileName)}`)
    res.send(result.bytes)
  }),
}

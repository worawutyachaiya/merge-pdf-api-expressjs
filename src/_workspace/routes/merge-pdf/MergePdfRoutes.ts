import { Router, type NextFunction, type Request, type Response } from 'express'
import multer from 'multer'
import { MergePdfController } from '@src/_workspace/controllers/merge-pdf/MergePdfController'

import { withDocumentWorkflow, type DocumentWorkflow } from '@src/_workspace/services/merge-pdf/DocumentWorkflow'

export const createMergePdfRouter = (workflow: DocumentWorkflow = 'COMBINATION') => {
  const router = Router()
  router.use((_req, _res, next) => withDocumentWorkflow(workflow, next))

  const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: 20 * 1024 * 1024 } })

  const editorUpload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 20, fileSize: 20 * 1024 * 1024, fieldSize: 20 * 1024 * 1024, fields: 3 },
  })

  const receiveFile = (req: Request, res: Response, next: NextFunction): void => {
    upload.single('file')(req, res, (error) => {
      if (error) {
        res.status(400).json({
          Status: false,
          Message: 'File exceeds 20 MiB or upload is invalid',
          ResultOnDb: [],
          MethodOnDb: 'Upload Merge PDF document',
          TotalCountOnDb: 0,
        })
        return
      }
      if (req.file) {
        const repaired = Buffer.from(req.file.originalname, 'latin1').toString('utf8')
        if (!repaired.includes('\uFFFD')) req.file.originalname = repaired
      }
      next()
    })
  }

  // อัปโหลดหลาย Index พร้อมกัน: จำกัดจำนวนไฟล์ให้เท่ากับหน้า editor เพื่อคุมหน่วยความจำ
  const bulkUpload = multer({ storage: multer.memoryStorage(), limits: { files: 20, fileSize: 20 * 1024 * 1024, fields: 2 } })
  const receiveBulkFiles = (req: Request, res: Response, next: NextFunction): void => {
    bulkUpload.array('files', 20)(req, res, (error) => {
      if (error) {
        res.status(400).json({
          Status: false,
          Message: 'Upload at most 20 PDFs of up to 20 MiB each',
          ResultOnDb: [],
          MethodOnDb: 'Upload Export PDFs by index',
          TotalCountOnDb: 0,
        })
        return
      }
      next()
    })
  }

  if (workflow === 'EXPORT') {
    router.post('/export-record/preview', receiveFile, MergePdfController.previewExportRecord)
    router.post('/export-record/import', receiveFile, MergePdfController.importExportRecord)
    router.post('/export-record/template', MergePdfController.exportRecordTemplate)
    router.post('/jobs/bulk-documents', receiveBulkFiles, MergePdfController.bulkUploadExportDocuments)
    router.post('/jobs/:jobId/export-record', MergePdfController.updateExportRecord)
    router.post('/jobs/export-data', MergePdfController.exportData)
  }

  router.post('/editor/prepare', receiveFile, MergePdfController.prepareFile)
  router.get('/editor/system-fonts', MergePdfController.systemIndexFonts)
  router.post(
    '/editor/estamp-image',
    multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: 2 * 1024 * 1024 } }).single('file'),
    MergePdfController.prepareEStampImage
  )
  router.post('/editor/detect-document-type', receiveFile, MergePdfController.detectDocumentType)

  router.post(
    '/editor/page-preview',
    multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: 40 * 1024 * 1024 } }).single('file'),
    MergePdfController.preparedPagePreview
  )

  router.post('/jobs/:jobId/editor/:mode', editorUpload.array('files', 20), MergePdfController.saveEditor)

  router.post('/jobs/search', MergePdfController.search)
  router.post('/jobs/dashboard', MergePdfController.dashboard)
  router.post('/jobs/dashboard/status', MergePdfController.dashboardStatusJobs)

  router.post('/jobs/create', MergePdfController.create)

  router.post('/jobs/next-code', MergePdfController.nextCode)

  router.post('/jobs/:jobId/pages/batch', MergePdfController.batchPages)

  router.post('/jobs/:jobId/detail', MergePdfController.detail)
  router.post('/jobs/:jobId/hawb', MergePdfController.updateHawb)
  router.post('/jobs/:jobId/declaration-no', MergePdfController.updateDeclarationNo)

  router.post('/jobs/:jobId/save-draft', MergePdfController.saveDraft)

  router.post('/jobs/:jobId/delete-draft', MergePdfController.deleteDraft)

  router.post('/jobs/:jobId/delete', MergePdfController.deleteJob)
  router.post('/jobs/:jobId/restore', MergePdfController.restoreJob)
  router.post('/jobs/:jobId/categories/:categoryId/pdf', MergePdfController.previewCategory)

  router.post('/jobs/:jobId/documents/:documentId/source', MergePdfController.downloadSource)

  router.post('/jobs/:jobId/documents', receiveFile, MergePdfController.uploadDocument)

  router.post('/jobs/:jobId/combined-documents', receiveFile, MergePdfController.uploadCombinedDocument)

  router.post('/jobs/:jobId/pages/:pageId/category', MergePdfController.updatePageCategory)

  router.post('/jobs/:jobId/pages/:pageId/rotation', MergePdfController.rotatePage)

  router.post('/jobs/:jobId/pages/:pageId/remove', MergePdfController.removePage)

  router.post('/jobs/:jobId/documents/:documentId/remove', MergePdfController.removeDocument)

  router.post('/jobs/:jobId/documents/:documentId/status', MergePdfController.updateEntryStatus)

  router.post('/jobs/:jobId/pages/reorder', MergePdfController.reorderPages)

  router.post('/jobs/:jobId/complete', MergePdfController.complete)

  router.post('/documents/:documentId/preview', MergePdfController.previewDocument)

  router.post('/jobs/:jobId/pages/:pageId/preview', MergePdfController.previewPage)

  router.post('/jobs/:jobId/pages/:pageId/thumbnail', MergePdfController.thumbnail)

  router.post('/jobs/:jobId/publications/:publicationId/pdf', MergePdfController.downloadPublication)

  return router
}

export default createMergePdfRouter()

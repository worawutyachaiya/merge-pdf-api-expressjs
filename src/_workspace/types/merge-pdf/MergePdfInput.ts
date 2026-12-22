import type { PageLayout } from '@src/_workspace/services/merge-pdf/PageLayout'
import type { BatchPageAction } from './MergePdf'
import type { EditorChanges, PreparedEditorChanges } from '@src/_workspace/services/merge-pdf/EditorChanges'

export interface MergePdfSaveEditorInput {
  mode: 'draft' | 'complete'
  jobId: number
  rowVersion: number
  changes: EditorChanges
  files: Express.Multer.File[]
}

export interface MergePdfCompleteEditorInput {
  jobId: number
  rowVersion: number
  changes: PreparedEditorChanges
}

export interface MergePdfSaveEditorDraftInput {
  jobId: number
  rowVersion: number
  changes: PreparedEditorChanges
}

export interface MergePdfNextCodeInput {
  year?: string
}

export interface MergePdfBatchPagesInput {
  jobId: number
  rowVersion: number
  pageIds: number[]
  action: BatchPageAction
}

export interface MergePdfListInput {
  search: string
  status: 'ALL' | 'DRAFT' | 'COMPLETED'
  page: number
  pageSize: number
  titleFilter: string
  updateByFilter: string
  sortBy: 'JOB_TITLE' | 'STATUS' | 'DOCUMENT_COUNT' | 'PAGE_COUNT' | 'UPDATE_DATE' | 'UPDATE_BY'
  sortDesc: boolean
  includingCancelled?: boolean
  createdBy?: string
  createDateFrom?: string | null
  createDateTo?: string | null
  updatedBy?: string
  updateDateFrom?: string | null
  updateDateTo?: string | null
  hawb?: string
  /** Export only: Export Record Inv Date range, YYYY-MM-DD inclusive. */
  invoiceDateFrom?: string | null
  invoiceDateTo?: string | null
  /** Export only: text contained in the Export Record Remark column. */
  merNo?: string
  /** Export only: เลขที่ใบขน (typed or read from the ใบขน PDF); dashes and spaces are ignored. */
  declarationNo?: string
  /** Export only: whether a เลขที่ใบขน is known (typed or read from the ใบขน PDF). Default ALL. */
  declarationStatus?: 'ALL' | 'HAS' | 'MISSING'
}

/** Oversea Export Data: the listed page (its job IDs) or every job matching the search. */
export interface MergePdfExportDataInput extends MergePdfListInput {
  type: 'currentPage' | 'AllPage'
  jobIds: number[]
}

export interface MergePdfDashboardInput {
  from: string | null
  to: string | null
  createdBy: string
  updatedFrom: string | null
  updatedTo: string | null
  updatedBy: string
}

export interface MergePdfDashboardStatusJobsInput {
  from: string | null
  to: string | null
  createdBy: string
  updatedFrom: string | null
  updatedTo: string | null
  updatedBy: string
  status: 'DRAFT' | 'COMPLETED'
}

export interface MergePdfDetailInput {
  jobId: number
}

export interface MergePdfUpdateHawbInput {
  jobId: number
  rowVersion: number
  hawb: string | null
}

export interface MergePdfUpdateDeclarationNoInput {
  jobId: number
  rowVersion: number
  /** null returns to the number read from the PDF. */
  declarationNo: string | null
}

export interface MergePdfUpdateExportRecordInput {
  jobId: number
  rowVersion: number
  fields: {
    hawb?: string | null
    invoices?: string[] | null
    resetInvoices?: boolean
  }
}

export interface MergePdfCreateInput {
  title: string
  reference: string | null
  year?: string
  /** Temporary manual Import numbering: IYY-NNNN or only the number. */
  jobCode?: string
}

export interface MergePdfSaveDraftInput {
  jobId: number
  rowVersion: number
  title: string
  reference: string | null
}

export interface MergePdfDeleteDraftInput {
  jobId: number
  rowVersion: number
}

export interface MergePdfDeleteJobInput {
  jobId: number
  rowVersion: number
}

export interface MergePdfRestoreJobInput {
  jobId: number
  rowVersion: number
}

export interface MergePdfCategoryPdfInput {
  jobId: number
  categoryId: number
}

export interface MergePdfAddDocumentInput {
  jobId: number
  rowVersion: number
  categoryId: number
  entryStatusCode: string | null
  fileName: string
  bytes: Buffer
  description?: string | null
}

export interface MergePdfAddCombinedDocumentInput {
  jobId: number
  rowVersion: number
  fileName: string
  bytes: Buffer
  description?: string | null
}

export interface MergePdfBulkExportUploadInput {
  files: { fileName: string; bytes: Buffer }[]
}

export interface MergePdfBulkExportUploadResult {
  index: string
  jobId: number
  fileName: string
  pageCount: number
}

export interface MergePdfUpdatePageCategoryInput {
  jobId: number
  pageId: number
  rowVersion: number
  categoryId: number
}

export interface MergePdfRotatePageInput {
  jobId: number
  pageId: number
  rowVersion: number
  delta: 90 | 270
}

export interface MergePdfRemovePageInput {
  jobId: number
  pageId: number
  rowVersion: number
}

export interface MergePdfRemoveDocumentInput {
  jobId: number
  documentId: number
  rowVersion: number
}

export interface MergePdfUpdateEntryStatusInput {
  jobId: number
  documentId: number
  rowVersion: number
  statusCode: string | null
}

export interface MergePdfReorderInput {
  jobId: number
  rowVersion: number
  pageIds: readonly number[]
}

export interface MergePdfCompleteInput {
  jobId: number
  rowVersion: number
  fields?: { title: string; reference: string | null }
}

export interface MergePdfDocumentPdfInput {
  documentId: number
}

export interface MergePdfOriginalDocumentInput {
  jobId: number
  documentId: number
}

export interface MergePdfPagePdfInput {
  jobId: number
  pageId: number
  rotation?: number
  deskew?: number
  layout?: PageLayout
}

export interface MergePdfPublicationPdfInput {
  jobId: number
  publicationId: number
}

export interface MergePdfPrepareEStampImageInput {
  fileName: string
  bytes: Buffer
}

export interface MergePdfDetectDocumentTypeInput {
  fileName: string
  bytes: Buffer
}

export interface MergePdfPrepareFileInput {
  fileName: string
  bytes: Buffer
  combined: boolean
  categoryId: number
  detectExcelPages: boolean
}

export interface MergePdfPreparedPagePreviewInput {
  bytes: Buffer
  page: number
  rotation: 0 | 90 | 180 | 270
  deskew: number
  layout?: PageLayout
}

export interface MergePdfThumbnailInput {
  jobId: number
  pageId: number
  rotation?: 0 | 90 | 180 | 270
}

import type { PageAnnotation } from '@src/_workspace/services/merge-pdf/PageAnnotations'
import type { TextStyle } from '@src/_workspace/services/merge-pdf/TextFormatting'

export type SourceType = 'PDF' | 'IMAGE' | 'EXCEL'
export type BatchPageAction = { kind: 'category'; categoryId: number } | { kind: 'rotate'; delta: 90 | 270 } | { kind: 'remove' }
export type ClassificationSource = 'AUTO_TEXT' | 'AUTO_OCR' | 'FILENAME' | 'UNKNOWN' | 'USER'

export interface PageClassification {
  categoryId: number
  source: ClassificationSource
  confidence: number | null
}

export interface JobSummary {
  WORKFLOW: 'COMBINATION' | 'GENERAL' | 'EXPORT' | 'EXPORT_DOCUMENT' | 'EXPORT_DOMESTIC'
  JOB_ID: number
  INUSE: number
  JOB_CODE: string
  JOB_TITLE: string
  STAMP_X?: number | null
  STAMP_Y?: number | null
  STAMP_FONT_SIZE?: number | null
  STAMP_STYLE?: TextStyle | null
  JOB_REFERENCE: string | null
  HAWB_OVERRIDE: string | null
  HAWB?: string | null
  EXPORT_INDEX?: string | null
  EXPORT_HAWB?: string | null
  EXPORT_INVOICE?: string | null
  /** Export: เลขที่ใบขนสินค้า typed by a user. NULL uses the number read from the ใบขน Status04 PDF. */
  DECLARATION_NO_OVERRIDE?: string | null
  STATUS: 'DRAFT' | 'COMPLETING' | 'COMPLETED'
  ROW_VERSION: number
  REVISION_NO: number
  UPDATE_DATE: string
  UPDATE_BY: string
  CREATE_BY?: string
  CREATE_DATE?: string
  DOCUMENT_COUNT: number
  PAGE_COUNT: number
  LAST_COMPLETED_AT?: string | null
  OUTPUT_FILE_NAME?: string | null
  NETWORK_PATH?: string | null
  DOCUMENT_PAGE_COUNTS?: Record<string, number>
  UNCLASSIFIED_PAGE_COUNT?: number
}

export interface MergePdfDashboardSummary {
  draftCount: number
  completedCount: number
}

export interface MergePdfDashboardJob {
  EXPORT_HAWB?: string | null
  EXPORT_INVOICE?: string | null
  JOB_ID: number
  JOB_CODE: string
  JOB_TITLE: string
  STATUS: 'DRAFT' | 'COMPLETED'
  CREATE_DATE: string
  DOCUMENT_COUNT: number
}

export interface DocumentStatusSummary {
  DOCUMENT_PAGE_COUNTS: Record<string, number>
  UNCLASSIFIED_PAGE_COUNT: number
}

export interface DocumentSummary {
  DOCUMENT_ID: number
  JOB_ID: number
  CATEGORY_ID: number
  CATEGORY_NAME: string
  ORIGINAL_FILE_NAME: string
  SOURCE_TYPE: SourceType
  PDF_PAGE_COUNT: number
  ENTRY_STATUS_CODE: string | null
  ENTRY_STATUS_SOURCE: string | null
  DESCRIPTION: string | null
  UPLOAD_ORDER: number
}

export interface PageSummary {
  EDITOR_ANNOTATIONS?: PageAnnotation[] | null
  PAGE_ID: number
  DOCUMENT_ID: number
  SOURCE_PAGE_NUMBER: number
  ROTATION_DEGREES: number
  DESKEW_DEGREES: number
  CONTENT_SCALE_PERCENT: number
  CONTENT_OFFSET_X: number
  CONTENT_OFFSET_Y: number
  SORT_ORDER: number
  CATEGORY_ID: number
  CLASSIFICATION_SOURCE: ClassificationSource | null
  CLASSIFICATION_CONFIDENCE: number | null
  DESCRIPTION: string | null
}

export interface PublicationSummary {
  PUBLICATION_ID: number
  PUBLICATION_VERSION: number
  STATUS: 'PENDING' | 'PUBLISHED' | 'FAILED'
  SHARE_PATH?: string | null
  OUTPUT_FILE_NAME: string
  NETWORK_PATH: string | null
  PUBLISHED_AT: string | null
}

export interface JobDetail {
  exportRecord?: import('./ExportRecord').ExportRecordSnapshot
  job: JobSummary
  documents: DocumentSummary[]
  pages: PageSummary[]
  publications: PublicationSummary[]
}

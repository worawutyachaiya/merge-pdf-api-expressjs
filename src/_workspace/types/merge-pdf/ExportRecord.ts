export interface ExportRecordCell {
  value: string | number | boolean | null
  text: string
  type: string
  formula?: string
}

export interface ExportRecordWorkbook {
  sheetName: string
  date1904?: boolean
  shipmentRow?: { rowNumber: number; cells: (ExportRecordCell | null)[] }
  columns: { key: string; headers: string[] }[]
  rows: { rowNumber: number; cells: (ExportRecordCell | null)[] }[]
  identityColumns: { index: number; hawb: number; invoice: number }
}

export interface ExportRecordSnapshot {
  INDEX_CODE: string
  HAWB: string
  SOURCE_HAWB: string
  HAWB_OVERRIDE?: string | null
  DECLARATION_NO_OVERRIDE?: string | null
  INVOICE_ADDITIONS?: string[] | null
  INVOICE_REMOVALS?: string[] | null
  SOURCE_INVOICES: ExportRecordInvoice[]
  INVOICE_NO: string
  INVOICES: ExportRecordInvoice[]
  SOURCE_FILE_NAME: string
  SOURCE_SHEET_NAME: string
  SOURCE_DATA: ExportRecordWorkbook
  REVISION_NO: number
  CREATE_BY: string
  CREATE_DATE: string
  UPDATE_BY: string
  UPDATE_DATE: string
}

export interface ExportRecordInvoice {
  number: string
  date: string | null
  firstRow: number
  rowCount: number
}

export interface ExportRecordGroup {
  number: string
  hawb: string
  shipmentRow: ExportRecordWorkbook['rows'][number]
  rows: ExportRecordWorkbook['rows']
}

export interface ExportRecordIssue {
  rowNumber: number
  message: string
  number?: string
  hawb?: string
  summary?: string
  details?: { label: string; rows: number[] }[]
}

export interface ExportRecordReservation {
  index: string
  number: string
  invoiceDate: string
  hawb: string
  invoice: string
  invoices: ExportRecordInvoice[]
  remark: string | null
  data: ExportRecordWorkbook
}

export interface ExistingExportRecord {
  MERGE_PDF_EXPORT_RECORD_ID: number
  MERGE_PDF_JOB_ID: number
  INDEX_CODE: string
  HAWB: string
  HAWB_OVERRIDE?: string | null
  INVOICE_ADDITIONS?: string[] | string | null
  INVOICE_REMOVALS?: string[] | string | null
  INVOICE_NO: string
  SOURCE_DATA: ExportRecordWorkbook | string
  STATUS: string
  INUSE: number
}

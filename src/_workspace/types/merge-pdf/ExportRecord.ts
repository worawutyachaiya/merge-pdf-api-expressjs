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
  INVOICE_NO: string
  SOURCE_FILE_NAME: string
  SOURCE_SHEET_NAME: string
  SOURCE_DATA: ExportRecordWorkbook
  REVISION_NO: number
  CREATE_BY: string
  CREATE_DATE: string
  UPDATE_BY: string
  UPDATE_DATE: string
}

export interface ExportRecordGroup {
  number: string
  hawb: string
  invoice: string
  shipmentRow: ExportRecordWorkbook['rows'][number]
  rows: ExportRecordWorkbook['rows']
}

export interface ExportRecordIssue {
  rowNumber: number
  message: string
}

export interface ExportRecordReservation {
  index: string
  number: string
  shipDate: string
  hawb: string
  invoice: string
  data: ExportRecordWorkbook
}

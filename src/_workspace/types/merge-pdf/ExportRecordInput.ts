export interface ExportRecordPreviewInput {
  fileName: string
  bytes: Buffer
}

export interface ExportRecordImportInput {
  fileName: string
  bytes: Buffer
  updateExistingDrafts?: boolean
}

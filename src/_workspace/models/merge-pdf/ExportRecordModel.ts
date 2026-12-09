import type { ExportRecordPreviewInput, ExportRecordImportInput } from '@src/_workspace/types/merge-pdf/ExportRecordInput'
import { ExportRecordImportService } from '@src/_workspace/services/merge-pdf/ExportRecordImportService'

export const ExportRecordModel = {
  preview: async (dataItem: ExportRecordPreviewInput) => ExportRecordImportService.preview(dataItem),
  import: async (dataItem: ExportRecordImportInput) => ExportRecordImportService.import(dataItem),
}

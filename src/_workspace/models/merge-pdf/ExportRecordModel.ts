import type { ExportRecordPreviewInput, ExportRecordImportInput } from '@src/_workspace/types/merge-pdf/ExportRecordInput'
import { ExportRecordImportService } from '@src/_workspace/services/merge-pdf/ExportRecordImportService'
import { exportRecordTemplateWorkbook } from '@src/_workspace/services/merge-pdf/ExportRecordTemplate'

export const ExportRecordModel = {
  preview: async (dataItem: ExportRecordPreviewInput) => ExportRecordImportService.preview(dataItem),
  import: async (dataItem: ExportRecordImportInput) => ExportRecordImportService.import(dataItem),
  template: async () => exportRecordTemplateWorkbook(),
}

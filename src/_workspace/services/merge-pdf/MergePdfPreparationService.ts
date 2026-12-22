import type {
  MergePdfPrepareEStampImageInput,
  MergePdfDetectDocumentTypeInput,
  MergePdfPrepareFileInput,
  MergePdfPreparedPagePreviewInput,
  MergePdfThumbnailInput,
} from '@src/_workspace/types/merge-pdf/MergePdfInput'
import { isGeneralDocument } from './DocumentWorkflow'
import { MergePdfDataService } from './MergePdfDataService'
import { normalizeFile, extractPage } from './PdfEngine'
import { classifyCombinedPdf } from './CombinedPdfClassification'
import { detectDocumentType } from './DocumentTypeDetection'
import { detectEntryStatus04 } from './EntryStatusDetection'
import { mapDetectedCategory } from './ExportDocumentTypes'
import { prepareTiffEStamp } from './EStampImage'
import { availableSystemIndexFonts } from './SystemIndexFonts'
import { getPageThumbnail, renderPdfThumbnails } from './PageThumbnail'
import type { PageClassification } from '@src/_workspace/types/merge-pdf/MergePdf'

export const MergePdfPreparationService = {
  systemIndexFonts: async () => availableSystemIndexFonts(),

  prepareEStampImage: async (dataItem: MergePdfPrepareEStampImageInput) => {
    const { fileName, bytes } = dataItem
    return prepareTiffEStamp(fileName, bytes)
  },

  detectDocumentType: async (dataItem: MergePdfDetectDocumentTypeInput): Promise<PageClassification> => {
    const { fileName, bytes } = dataItem
    if (isGeneralDocument()) return { categoryId: 10, source: 'UNKNOWN', confidence: null }
    return detectDocumentType(fileName, bytes)
  },

  prepareFile: async (dataItem: MergePdfPrepareFileInput) => {
    const general = isGeneralDocument()
    const combined = !general && dataItem.combined
    if (combined && !dataItem.fileName.toLowerCase().endsWith('.pdf')) throw new Error('Combined file must be a PDF')

    const normalized = await normalizeFile(dataItem.fileName, dataItem.bytes)
    const enabled = general ? new Set([10]) : await MergePdfDataService.getEnabledCategoryIds()
    const categoryId = general || combined ? 10 : dataItem.categoryId
    if (!enabled.has(categoryId)) throw new Error('The selected document type is no longer enabled')

    let classifications = combined ? await classifyCombinedPdf(normalized.pdfBytes, normalized.pageCount, enabled, dataItem.fileName) : null
    const ids = !general && dataItem.detectExcelPages ? await MergePdfDataService.getDetectionCategoryMap() : undefined
    const excelPages = normalized.pageClassifications?.map((page) => mapDetectedCategory(page, ids))
    if (!general && dataItem.detectExcelPages && excelPages?.some((page) => page.source === 'AUTO_TEXT' && enabled.has(page.categoryId))) {
      classifications = excelPages.map((page) => (enabled.has(page.categoryId) ? page : { categoryId: 10, source: 'UNKNOWN', confidence: null }))
    }

    const entryPages = Array.from({ length: normalized.pageCount }, (_, index) => index + 1).filter((number) => (classifications?.[number - 1].categoryId ?? categoryId) === 1)
    const confirmed = !general && normalized.sourceType === 'PDF' && (await detectEntryStatus04(normalized.pdfBytes, entryPages))
    const images = await renderPdfThumbnails(normalized.pdfBytes, normalized.pageCount)
    return {
      sourceType: normalized.sourceType,
      pageCount: normalized.pageCount,
      pdf: normalized.pdfBytes.toString('base64'),
      thumbnails: images.map((image) => image.toString('base64')),
      classifications,
      entryStatusCode: confirmed ? '04' : null,
      entryStatusSource: confirmed ? 'DOCUMENT' : null,
    }
  },

  preparedPagePreview: async (dataItem: MergePdfPreparedPagePreviewInput) => {
    const { bytes, page, rotation, deskew, layout } = dataItem
    return extractPage(bytes, page, rotation, deskew, layout)
  },

  thumbnail: async (dataItem: MergePdfThumbnailInput) => {
    const { jobId, pageId, rotation } = dataItem
    return getPageThumbnail(jobId, pageId, rotation)
  },
}

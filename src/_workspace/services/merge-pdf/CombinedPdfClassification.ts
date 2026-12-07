import type { PageClassification } from '@src/_workspace/types/merge-pdf/MergePdf'

import { loadPdfJs } from './PdfJs'
import { isExportDocument } from './DocumentWorkflow'
import { detectExportFileName, mapDetectedCategory } from './ExportDocumentTypes'
import { MergePdfDataService } from './MergePdfDataService'

const unknown = (): PageClassification => ({ categoryId: 10, source: 'UNKNOWN', confidence: null })

// Match document headings, not references such as "Invoice No." in another form.
const headings: { categoryId: number; pattern: RegExp }[] = [
  { categoryId: 1, pattern: /^(?:(?:IMPORT|EXPORT) (?:ENTRY|DECLARATION)|CUSTOMS (?:IMPORT|EXPORT) DECLARATION|ใบขนสินค้าขา(?:เข้า|ออก)(?:$|พร้อม|และ|\s))/ },
  { categoryId: 2, pattern: /^(?:(?:(?:COMMERCIAL|TAX|PROFORMA|PRO FORMA|CUSTOMS) )?INVOICE|.*\bINVOICE\s*#)$/ },
  { categoryId: 3, pattern: /^(?:PACKING LIST|PACKING SLIP)$/ },
  { categoryId: 4, pattern: /^(?:(?:HOUSE )?AIR WAYBILL|(?:HOUSE )?AIR WAY BILL|HAWB|AWB)$/ },
  { categoryId: 5, pattern: /^(?:MASTER AIR WAY ?BILL|MAWB)$/ },
  { categoryId: 6, pattern: /^(?:TISI (?:IMPORT )?(?:PERMIT|LICENSE)|(?:IMPORT )?(?:PERMIT|LICENSE) TISI|ใบอนุญาตนำเข้าผลิตภัณฑ์อุตสาหกรรม)$/ },
  { categoryId: 6, pattern: /^หลกฐานการรบ.{0,30}ผลตภณฑอตสาหกรรม/ },
  { categoryId: 7, pattern: /^(?:CUSTOMS (?:RECEIPT|PAYMENT RECEIPT)|ใบเสร็จรับเงินกรมศุลกากร|ใบเสร็จศุลกากร)$/ },
  { categoryId: 8, pattern: /^DELIVERY ORDER$/ },
  { categoryId: 9, pattern: /^DELIVERY NOTE$/ },
]

const exportHeadings: typeof headings = [
  { categoryId: 1, pattern: /^(?:EXPORT (?:ENTRY|DECLARATION)|CUSTOMS EXPORT DECLARATION|ใบขนสินค้าขาออก(?:$|พร้อม|และ|\s))/ },
  { categoryId: 1, pattern: /^(?:สำหรับผู้ส่งของออก\s+)?บันทึกการตรวจสอบพิธีการ(?:$|\s)/ },
  { categoryId: 2, pattern: /^(?:(?:(?:COMMERCIAL|TAX|PROFORMA|PRO FORMA|CUSTOMS) )?INVOICE|.*\bINVOICE\s*#|PACKING (?:LIST|SLIP)|INVOICE\s*(?:&|AND)\s*PACKING(?: LIST)?)$/ },
  { categoryId: 4, pattern: /^(?:(?:HOUSE )?AIR WAYBILL|(?:HOUSE )?AIR WAY BILL|HAWB|AWB)$/ },
  { categoryId: 12, pattern: /^(?:PURCHASE ORDER|PURCHASEORDER|P\.?\s*O\.?)$/ },
  { categoryId: 13, pattern: /^(?:MACHINE EXPORT REQUEST(?: SHEET| FORM)?(?:\s*\(MER\))?|MER)$/ },
  {
    categoryId: 10,
    pattern: /^(?:OTHER(?:\s*\(.*\))?|MSDS|MATERIAL SAFETY DATA SHEET|SAFETY DATA SHEET|NON DGR|(?:DECLARATION (?:FOR|OF) )?NON DANGEROUS(?: GOODS)?(?: DECLARATION)?)$/,
  },
].map((heading) => ({ ...heading, pattern: new RegExp(heading.pattern.source.normalize('NFKC'), heading.pattern.flags) }))

export const classifyDocumentHeadings = (lines: readonly string[], continuation?: PageClassification): PageClassification => {
  const matches = new Set<number>()
  for (const line of lines) {
    const text = line
      .normalize('NFKC')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/[-\u2013\u2014_]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase()
    const thaiBaseText = text.replace(/[\uE000-\uF8FF]/g, '').replace(/[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/g, '')
    for (const heading of isExportDocument() ? exportHeadings : headings) {
      if (heading.pattern.test(text) || heading.pattern.test(thaiBaseText)) matches.add(heading.categoryId)
    }
  }
  if (matches.size === 0 && continuation) return continuation
  return matches.size === 1 ? { categoryId: [...matches][0], source: 'AUTO_TEXT', confidence: 0.95 } : unknown()
}

export const classifyCombinedPdfWithText = async (
  bytes: Buffer,
  pageCount?: number,
  categoryIds?: ReadonlyMap<number, number>
): Promise<{ pages: PageClassification[]; hasExtractableText: boolean }> => {
  const results = Array.from({ length: pageCount ?? 0 }, unknown)
  let hasExtractableText = false
  let task: Awaited<ReturnType<typeof loadPdfJs>> | undefined
  try {
    task = await loadPdfJs(bytes)
    const pdf = await task.promise
    if (pageCount !== undefined && pdf.numPages !== pageCount) return { pages: results, hasExtractableText }
    const count = pageCount ?? Math.min(pdf.numPages, 500)
    if (pageCount === undefined) results.push(...Array.from({ length: count }, unknown))
    for (let index = 0; index < count; index++) {
      const page = await pdf.getPage(index + 1)
      try {
        const viewport = page.getViewport({ scale: 1 })
        const content = await page.getTextContent()
        hasExtractableText ||= content.items.some((item) => 'str' in item && item.str.trim().length > 0)
        const lines: { y: number; items: { x: number; text: string }[] }[] = []
        for (const item of content.items) {
          if (!('str' in item) || !item.str.trim()) continue
          const [a, b, c, d, e, f] = viewport.transform
          const x = a * item.transform[4] + c * item.transform[5] + e
          const y = b * item.transform[4] + d * item.transform[5] + f
          if (y < 0 || y > viewport.height * 0.35) continue
          let line = lines.find((candidate) => Math.abs(candidate.y - y) < 3)
          if (!line) {
            line = { y, items: [] }
            lines.push(line)
          }
          line.items.push({ x, text: item.str })
        }
        results[index] = mapDetectedCategory(
          classifyDocumentHeadings(
            lines.map((line) =>
              line.items
                .sort((left, right) => left.x - right.x)
                .map((item) => item.text)
                .join(' ')
            )
          ),
          categoryIds
        )
      } catch {
        // Text extraction failure leaves this page available for manual classification.
        results[index] = unknown()
      } finally {
        page.cleanup()
      }
    }
  } catch {
    return { pages: results, hasExtractableText }
  } finally {
    await task?.destroy()
  }
  return { pages: results, hasExtractableText }
}

export const classifyCombinedPdf = async (bytes: Buffer, pageCount: number, enabled: ReadonlySet<number>, fileName?: string): Promise<PageClassification[]> => {
  const ids = await MergePdfDataService.getDetectionCategoryMap()
  const classified = await classifyCombinedPdfWithText(bytes, pageCount, ids)
  const named = isExportDocument() && !classified.hasExtractableText && fileName ? mapDetectedCategory(detectExportFileName(fileName), ids) : undefined
  return classified.pages.map((page) => {
    const selected = named?.source === 'FILENAME' ? named : page
    return enabled.has(selected.categoryId) ? selected : unknown()
  })
}

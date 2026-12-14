import { loadPdfJs } from './PdfJs'

// Thai customs declaration number (เลขที่ใบขนสินค้า), 14 characters:
//   declarant code (4) + type (1: 0 import, 1 export) + Buddhist year/month YYMM (4) + running (5).
// Forms print it as A007-0-6909-10159 or A0210690921452, and the footer barcode as *A0070690910159*.
// Label text is unreliable (some customs fonts drop Thai characters), so match the number itself.
const declarationNumber = /(?<![A-Z0-9])([A-Z][A-Z0-9]{3})-?(\d)-?(\d{2}(?:0[1-9]|1[0-2]))-?(\d{5})(?![A-Z0-9])/

export const findDeclarationNumber = (lines: readonly string[]): string | null => {
  for (const line of lines) {
    const match = declarationNumber.exec(line.normalize('NFKC').toUpperCase())
    if (match) return match.slice(1, 5).join('')
  }
  return null
}

// Reads the declaration number from one page of the ใบขน Status 04 document.
// Lines are returned top to bottom so the header box wins over later references.
export const detectDeclarationNumber = async (bytes: Buffer, pageNumber: number): Promise<string | null> => {
  let task: Awaited<ReturnType<typeof loadPdfJs>> | undefined
  try {
    task = await loadPdfJs(bytes)
    const pdf = await task.promise
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) return null
    const page = await pdf.getPage(pageNumber)
    try {
      const content = await page.getTextContent()
      const items: { y: number; x: number; text: string }[] = []
      for (const item of content.items) {
        if ('str' in item && item.str.trim()) items.push({ x: item.transform[4], y: item.transform[5], text: item.str.trim() })
      }
      // Each text item on its own first: joining neighbours could fuse unrelated digits.
      items.sort((a, b) => b.y - a.y || a.x - b.x)
      return findDeclarationNumber(items.map((item) => item.text))
    } finally {
      page.cleanup()
    }
  } catch {
    return null
  } finally {
    await task?.destroy().catch(() => undefined)
  }
}

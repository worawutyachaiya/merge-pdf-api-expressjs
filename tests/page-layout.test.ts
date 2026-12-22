import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PDFDocument, StandardFonts } from 'pdf-lib'

import { extractPage, mergePages } from '../src/_workspace/services/merge-pdf/PdfEngine'
import { loadPdfJs } from '../src/_workspace/services/merge-pdf/PdfJs'
import { editorChangesSchema } from '../src/_workspace/services/merge-pdf/EditorChanges'
import { pageLayout, pageLayoutMatrix, samePageLayout } from '../src/_workspace/services/merge-pdf/PageLayout'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'

// หน้า 200x400 มีข้อความที่ (20, 40) ขนาด 12 เพื่อวัดตำแหน่งหลังย่อขยาย
const samplePdf = async () => {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([200, 400]).drawText('MARK', { x: 20, y: 40, size: 12, font })
  return Buffer.from(await pdf.save())
}

const markPosition = async (bytes: Buffer) => {
  const loading = await loadPdfJs(bytes)
  try {
    const page = await (await loading.promise).getPage(1)
    const item = (await page.getTextContent()).items.find((entry) => 'str' in entry && entry.str === 'MARK')
    assert.ok(item && 'transform' in item)
    const [scaleX, , , , x, y] = item.transform as number[]
    return { scale: scaleX / 12, x, y, view: page.view, rotate: page.rotate }
  } finally {
    await loading.destroy()
  }
}

const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} should be ${expected}`)

test('UAT: page layout scales around the page centre and offsets by a fraction of the page', () => {
  assert.deepEqual(pageLayoutMatrix({ scalePercent: 50, offsetX: 0, offsetY: 0 }, { x: 0, y: 0, width: 200, height: 400 }), [0.5, 0, 0, 0.5, 50, 100])
  assert.deepEqual(pageLayoutMatrix({ scalePercent: 50, offsetX: 0.1, offsetY: -0.25 }, { x: 0, y: 0, width: 200, height: 400 }), [0.5, 0, 0, 0.5, 70, 0])
  // crop box ที่ไม่เริ่มที่ 0 ต้องใช้จุดกลางของ crop box
  assert.deepEqual(pageLayoutMatrix({ scalePercent: 200, offsetX: 0, offsetY: 0 }, { x: 10, y: 20, width: 100, height: 100 }), [2, 0, 0, 2, -60, -70])
})

test('UAT: page layout rejects out-of-range scale and offset values', () => {
  const box = { x: 0, y: 0, width: 100, height: 100 }
  for (const layout of [
    { scalePercent: 24, offsetX: 0, offsetY: 0 },
    { scalePercent: 201, offsetX: 0, offsetY: 0 },
    { scalePercent: 0, offsetX: 0, offsetY: 0 },
    { scalePercent: -50, offsetX: 0, offsetY: 0 },
    { scalePercent: Number.NaN, offsetX: 0, offsetY: 0 },
    { scalePercent: 100, offsetX: 0.51, offsetY: 0 },
    { scalePercent: 100, offsetX: 0, offsetY: -0.51 },
  ])
    assert.throws(() => pageLayoutMatrix(layout, box), /Invalid page layout/)
  assert.doesNotThrow(() => pageLayoutMatrix({ scalePercent: 25, offsetX: -0.5, offsetY: 0.5 }, box))
  assert.doesNotThrow(() => pageLayoutMatrix({ scalePercent: 200, offsetX: 0.5, offsetY: -0.5 }, box))
})

test('UAT: rows saved before the layout columns behave as the original page', () => {
  assert.deepEqual(pageLayout({}), { scalePercent: 100, offsetX: 0, offsetY: 0 })
  assert.deepEqual(pageLayout({ CONTENT_SCALE_PERCENT: null, CONTENT_OFFSET_X: null, CONTENT_OFFSET_Y: null }), { scalePercent: 100, offsetX: 0, offsetY: 0 })
  assert.ok(samePageLayout({}, { CONTENT_SCALE_PERCENT: 100, CONTENT_OFFSET_X: 0, CONTENT_OFFSET_Y: 0 }))
  assert.ok(!samePageLayout({}, { CONTENT_SCALE_PERCENT: 90 }))
})

test('UAT: extracted and merged pages keep the paper size while the content is scaled and moved', async () => {
  const bytes = await samplePdf()
  const original = await markPosition(await extractPage(bytes, 1, 0))
  near(original.x, 20)
  near(original.y, 40)
  near(original.scale, 1)

  const scaled = await markPosition(await extractPage(bytes, 1, 0, 0, { scalePercent: 50, offsetX: 0.1, offsetY: 0.05 }))
  assert.deepEqual(scaled.view, [0, 0, 200, 400])
  near(scaled.scale, 0.5)
  near(scaled.x, 20 * 0.5 + 50 + 20)
  near(scaled.y, 40 * 0.5 + 100 + 20)

  // การหมุนหน้ายังเป็น /Rotate เดิม และ layout อยู่ในพิกัดก่อนหมุน
  const rotated = await markPosition(await extractPage(bytes, 1, 90, 0, { scalePercent: 120, offsetX: 0, offsetY: 0 }))
  assert.equal(rotated.rotate, 90)
  near(rotated.scale, 1.2)
  near(rotated.x, 20 * 1.2 - 20)
  near(rotated.y, 40 * 1.2 - 40)

  const merged = await markPosition(
    await mergePages([{ documentId: 1, sourcePageNumber: 1, rotationDegrees: 0, layout: { scalePercent: 80, offsetX: 0, offsetY: 0 } }], new Map([[1, bytes]]))
  )
  near(merged.scale, 0.8)
  near(merged.x, 20 * 0.8 + 20)
})

test('UAT: layout is applied after deskew so the centre stays fixed', async () => {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  // ข้อความที่จุดกลางหน้า: deskew และ scale รอบจุดกลางต้องไม่ย้ายจุดเริ่มข้อความ
  pdf.addPage([200, 400]).drawText('MARK', { x: 100, y: 200, size: 12, font })
  const result = await markPosition(await extractPage(Buffer.from(await pdf.save()), 1, 0, 5, { scalePercent: 60, offsetX: 0, offsetY: 0 }))
  near(result.x, 100)
  near(result.y, 200)
})

test('UAT: editor pages default to the original layout and reject invalid values', () => {
  const page = {
    PAGE_ID: 1,
    DOCUMENT_ID: 1,
    SOURCE_PAGE_NUMBER: 1,
    CATEGORY_ID: 10,
    ROTATION_DEGREES: 0,
    CLASSIFICATION_SOURCE: 'USER',
    CLASSIFICATION_CONFIDENCE: null,
    DESCRIPTION: null,
  }
  const parse = (extra: object) => withDocumentWorkflow('EXPORT', () => editorChangesSchema.parse({ pages: [{ ...page, ...extra }], documents: [] }))
  const parsed = parse({})
  assert.equal(parsed.pages[0].CONTENT_SCALE_PERCENT, 100)
  assert.equal(parsed.pages[0].CONTENT_OFFSET_X, 0)
  assert.equal(parsed.pages[0].CONTENT_OFFSET_Y, 0)
  assert.equal(parse({ CONTENT_SCALE_PERCENT: 75, CONTENT_OFFSET_X: -0.2, CONTENT_OFFSET_Y: 0.3 }).pages[0].CONTENT_SCALE_PERCENT, 75)
  assert.throws(() => parse({ CONTENT_SCALE_PERCENT: 300 }))
  assert.throws(() => parse({ CONTENT_OFFSET_X: 1 }))
  assert.throws(() => parse({ CONTENT_OFFSET_Y: '0.1' }))
})

test('UAT: page preview uses the saved layout unless the editor sends an unsaved one', async (t) => {
  const bytes = await samplePdf()
  t.mock.method(repo, 'getPagePdfSource', async () => ({
    SOURCE_PAGE_NUMBER: 1,
    ROTATION_DEGREES: 0,
    DESKEW_DEGREES: 0,
    NORMALIZED_PDF_BYTES: bytes,
    CONTENT_SCALE_PERCENT: 50,
    CONTENT_OFFSET_X: 0,
    CONTENT_OFFSET_Y: 0,
  }))
  const saved = await markPosition((await MergePdfService.pagePdf({ jobId: 1, pageId: 1 }))!)
  near(saved.scale, 0.5)
  const draft = await markPosition((await MergePdfService.pagePdf({ jobId: 1, pageId: 1, layout: { scalePercent: 100, offsetX: 0.1, offsetY: 0 } }))!)
  near(draft.scale, 1)
  near(draft.x, 40)
})

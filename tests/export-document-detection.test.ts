import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { PoolConnection } from 'mysql2/promise'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { withAuditActor } from '../src/_workspace/services/merge-pdf/AuditActor'
import { detectDocumentFileName, detectDocumentType } from '../src/_workspace/services/merge-pdf/DocumentTypeDetection'
import { classifyCombinedPdf, classifyDocumentHeadings } from '../src/_workspace/services/merge-pdf/CombinedPdfClassification'
import { detectEntryStatus04, hasConfirmedStatus04 } from '../src/_workspace/services/merge-pdf/EntryStatusDetection'
import { EXPORT_DOCUMENT_TYPES } from '../src/_workspace/services/merge-pdf/ExportDocumentTypes'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { SettingsService } from '../src/_workspace/services/settings/SettingsService'
import type { DocumentOrderItem, DocumentOrderRow } from '../src/_workspace/types/settings/Settings'
import express from 'express'
import { once } from 'node:events'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'
import { SettingsSQL } from '../src/_workspace/sql/settings/SettingsSQL'
import { MergePdfSQL } from '../src/_workspace/sql/merge-pdf/MergePdfSQL'

const exporting = <T>(work: () => T) => withDocumentWorkflow('EXPORT', work)
const ids = new Map([
  [1, 1],
  [2, 2],
  [4, 4],
  [12, 42],
  [13, 57],
  [10, 10],
])
const enabled = new Set(ids.values())
const categories = EXPORT_DOCUMENT_TYPES.map((type, index) => ({
  CATEGORY_ID: ids.get(type.id)!,
  CATEGORY_CODE: type.code,
  CATEGORY_NAME: type.name,
  SORT_ORDER: index + 1,
  REVISION_NO: 1,
  IS_ENABLED: 1,
  REQUIRED_FOR_COMPLETE: Number(type.required),
})) as DocumentOrderRow[]
const pdfWith = async (...headings: string[]) => {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const heading of headings) {
    const page = pdf.addPage([600, 800])
    if (heading) page.drawText(heading, { x: 40, y: 740, size: 16, font })
  }
  return Buffer.from(await pdf.save())
}

// SQL layout may vary; these repository mocks inspect statement structure.
const compactSql = (sql: string) => sql.replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim()

test('the six Export types map filenames without treating numeric file prefixes as IDs', () => {
  const files: [string, number][] = [
    ['1. ใบขน Status04.pdf', 1],
    ['3. Invoice & Packing.pdf', 2],
    ['packing list.pdf', 2],
    ['4. HAWB.pdf', 4],
    ['5.PO.pdf', 12],
    ['7. Machine export request sheet (MER).pdf', 13],
    ['9. Other (non-DGR, MSDS).pdf', 10],
    ['MSDS.pdf', 10],
    ['non-DGR.pdf', 10],
  ]
  exporting(() => {
    for (const [file, id] of files) assert.deepEqual(detectDocumentFileName(file), { categoryId: id, source: 'FILENAME', confidence: 0.95 }, file)
    assert.equal(detectDocumentFileName('Invoice_PO.pdf').source, 'UNKNOWN')
    assert.equal(detectDocumentFileName('MAWB.pdf').source, 'UNKNOWN')
    assert.equal(detectDocumentFileName('unknown.pdf').source, 'UNKNOWN')
  })
  withDocumentWorkflow('COMBINATION', () => {
    assert.equal(detectDocumentFileName('packing list.pdf').categoryId, 3)
    assert.equal(detectDocumentFileName('Invoice & Packing List.pdf').source, 'UNKNOWN')
    assert.equal(detectDocumentFileName('PO.pdf').source, 'UNKNOWN')
  })
})

test('Export heading rules combine invoice/packing and distinguish real titles from document references', () =>
  exporting(() => {
    assert.equal(classifyDocumentHeadings(['COMMERCIAL INVOICE', 'PACKING LIST']).categoryId, 2)
    assert.equal(classifyDocumentHeadings(['INVOICE & PACKING']).categoryId, 2)
    assert.equal(classifyDocumentHeadings(['PURCHASE ORDER']).categoryId, 12)
    assert.equal(classifyDocumentHeadings(['MACHINE EXPORT REQUEST SHEET (MER)']).categoryId, 13)
    assert.equal(classifyDocumentHeadings(['MATERIAL SAFETY DATA SHEET']).categoryId, 10)
    assert.equal(classifyDocumentHeadings(['NON-DANGEROUS GOODS DECLARATION']).source, 'AUTO_TEXT')
    assert.equal(classifyDocumentHeadings(['สำหรับผู้ส่งของออก บันทึกการตรวจสอบพิธีการ']).categoryId, 1)
    assert.equal(classifyDocumentHeadings(['INVOICE NO. 123', 'PURCHASE ORDER NO. ABC']).source, 'UNKNOWN')
    assert.equal(classifyDocumentHeadings(['INVOICE', 'PURCHASE ORDER']).source, 'UNKNOWN')
  }))

test('Export detection resolves stable category codes instead of assuming the PO/MER database IDs', async (t) => {
  t.mock.method(MySQLExecute, 'queryParams', async () => categories)
  assert.deepEqual(await exporting(() => repo.getDetectionCategoryMap()), ids)
  assert.equal(await withDocumentWorkflow('COMBINATION', () => repo.getDetectionCategoryMap()), undefined)
  t.mock.method(MySQLExecute, 'queryParams', async () => categories.filter((row) => row.CATEGORY_CODE !== 'EXPORT_MER'))
  await assert.rejects(
    exporting(() => repo.getDetectionCategoryMap()),
    /migration first/
  )
})

test('PDF text takes precedence; filename fallback is limited to scans and disabled types remain unknown', async (t) => {
  t.mock.method(repo, 'getDetectionCategoryMap', async () => ids)
  await exporting(async () => {
    const detected = await detectDocumentType('Invoice.pdf', await pdfWith('PURCHASE ORDER'))
    assert.deepEqual(detected, { categoryId: 42, source: 'AUTO_TEXT', confidence: 0.95 })
    assert.equal((await detectDocumentType('Invoice.pdf', await pdfWith('Unrelated document'))).source, 'UNKNOWN')
    const scan = await pdfWith('', '')
    assert.deepEqual(await detectDocumentType('3. Invoice & Packing.pdf', scan), { categoryId: 2, source: 'FILENAME', confidence: 0.95 })
    assert.ok((await classifyCombinedPdf(scan, 2, enabled, '5.PO.pdf')).every((page) => page.categoryId === 42 && page.source === 'FILENAME'))
    assert.ok((await classifyCombinedPdf(scan, 2, enabled, 'mixed-scans.pdf')).every((page) => page.source === 'UNKNOWN'))
    assert.ok((await classifyCombinedPdf(scan, 2, new Set([1, 2, 4, 10]), '5.PO.pdf')).every((page) => page.source === 'UNKNOWN'))
    const combined = await pdfWith('COMMERCIAL INVOICE', 'PACKING LIST', 'HAWB', 'PURCHASE ORDER', 'MACHINE EXPORT REQUEST SHEET (MER)', 'MSDS')
    assert.deepEqual(
      (await classifyCombinedPdf(combined, 6, enabled, 'combined.pdf')).map((page) => page.categoryId),
      [2, 2, 4, 42, 57, 10]
    )
  })
  t.mock.method(repo, 'getDetectionCategoryMap', async () => undefined)
  withDocumentWorkflow('COMBINATION', () => assert.equal(classifyDocumentHeadings(['PACKING LIST']).categoryId, 3))
  assert.ok((await withDocumentWorkflow('COMBINATION', async () => classifyCombinedPdf(await pdfWith(''), 1, enabled, 'Invoice.pdf'))).every((page) => page.source === 'UNKNOWN'))
})

test('Export Status 04 tolerates the sample totals caption without trusting arbitrary trailing text or event history', () =>
  exporting(() => {
    assert.equal(hasConfirmedStatus04(['STATUS = 0409 รวม/ยกไป']), true)
    assert.equal(hasConfirmedStatus04(['STATUS = 0209 รวม/ยกไป']), false)
    assert.equal(hasConfirmedStatus04(['04:2026-08-28T07:45:00 GOODS LOADED']), false)
    assert.equal(hasConfirmedStatus04(['STATUS = 0409 something unverified']), false)
    assert.equal(hasConfirmedStatus04(['STATUS = 0409', 'STATUS = 0209']), false)
  }))

test('multipart scan preparation preserves Thai filenames and does not infer Status 04 from a filename', async (t) => {
  t.mock.method(repo, 'getDetectionCategoryMap', async () => ids)
  t.mock.method(repo, 'getEnabledCategoryIds', async () => enabled)
  const app = express()
  app.use('/export', createMergePdfRouter('EXPORT'))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const body = new FormData()
  body.set('file', new Blob([new Uint8Array(await pdfWith(''))]), '1. ใบขน Status04.pdf')
  body.set('combined', 'true')
  const response = await fetch(`http://127.0.0.1:${address.port}/export/editor/prepare`, { method: 'POST', body })
  const result = await response.json()
  assert.equal(response.status, 200, JSON.stringify(result))
  assert.equal(result.ResultOnDb[0].classifications[0].categoryId, 1)
  assert.equal(result.ResultOnDb[0].classifications[0].source, 'FILENAME')
  assert.equal(result.ResultOnDb[0].entryStatusCode, null)
})

test('Export document settings support custom types, renaming, reordering, disabling and restoration with scoped audit revisions', async (t) => {
  const current = categories.map((row) => ({ ...row }))
  const writes: { sql: string; params: unknown[] }[] = []
  const conn = {
    query: async (sql: string, params: unknown[] = []) => {
    sql = compactSql(sql)

      if (sql.includes('AS CATEGORY_ID')) {
        assert.match(sql, /WORKFLOW = 'EXPORT'/)
        return [current]
      }
      if (sql.startsWith('SELECT')) return [current.map((row) => ({ MERGE_PDF_CATEGORY_ID: row.CATEGORY_ID, WORKFLOW: 'EXPORT', REVISION_NO: row.REVISION_NO }))]
      writes.push({ sql, params })
      return [{ affectedRows: current.length }]
    },
  } as unknown as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work(conn))
  const order = (): DocumentOrderItem[] =>
    current.map((row) => ({
      categoryId: row.CATEGORY_ID,
      revisionNo: row.REVISION_NO,
      name: row.CATEGORY_NAME,
      enabled: row.IS_ENABLED === 1,
    }))
  const save = (value: DocumentOrderItem[]) => exporting(() => withAuditActor('TEST', () => SettingsService.saveDocumentOrder({ order: value })))
  await save([...order(), { categoryId: null, name: 'Extra export document', enabled: true }])
  assert.equal(writes.length, 1)
  assert.match(compactSql(writes[0].sql), /'EXPORT'/)
  assert.deepEqual(writes[0].params, [58, 'CUSTOM_58', 'Extra export document', 7, 'TEST', 'TEST'])

  writes.length = 0
  const changed = order().map((item) => (item.categoryId === 42 ? { ...item, name: 'Customer purchase order' } : item.categoryId === 2 ? { ...item, enabled: false } : item))
  ;[changed[0], changed[2]] = [changed[2], changed[0]]
  await save(changed)
  assert.ok(writes.some((write) => write.sql.startsWith('UPDATE') && write.params[0] === 'TEST' && write.params.includes('EXPORT')))
  const replacement = writes.find((write) => write.sql.includes('REVISION_NO + 1'))!
  assert.ok(replacement.params.includes('Customer purchase order'))
  assert.ok(replacement.params.includes(0))
  assert.ok(replacement.params.includes('TEST'))
  assert.match(compactSql(replacement.sql), /WORKFLOW, REVISION_NO/)

  writes.length = 0
  current.find((row) => row.CATEGORY_ID === 2)!.IS_ENABLED = 0
  await save(order().map((item) => (item.categoryId === 2 ? { ...item, enabled: true } : item)))
  assert.ok(writes.some((write) => write.sql.includes('REVISION_NO + 1') && write.params.includes('TEST')))
  await assert.rejects(save(order().map((item) => (item.categoryId === 10 ? { ...item, enabled: false } : item))), /fallback document type must stay enabled/)
  await assert.rejects(save(order().map((item) => (item.categoryId === 1 ? { ...item, revisionNo: 0 } : item))), /has changed/)

  exporting(() => {
    assert.doesNotMatch(SettingsSQL.documentOrder(), /CATEGORY_CODE IN/)
    assert.doesNotMatch(MergePdfSQL.getEnabledCategoryIds(), /CATEGORY_CODE IN/)
    assert.match(MergePdfSQL.getEnabledCategoryIds(true), /IS_ENABLED = 1/)
  })
})

const samplesDirectory = process.env.EXPORT_DOCUMENT_SAMPLES_DIR
test('user-provided sample PDFs identify every page of all six types and confirm the customs current status', { skip: !samplesDirectory }, async (t) => {
  t.mock.method(repo, 'getDetectionCategoryMap', async () => ids)
  const samples: [string, number, number][] = [
    ['1. ใบขน Status04.pdf', 1, 5],
    ['3. Invoice & Packing.pdf', 2, 11],
    ['4. HAWB.pdf', 4, 1],
    ['5.PO.pdf', 42, 5],
    ['7. Machine export request sheet (MER).pdf', 57, 2],
    ['9. Other (non-DGR, MSDS).pdf', 10, 3],
  ]
  await exporting(async () => {
    for (const [file, id, count] of samples) {
      const bytes = await readFile(path.join(samplesDirectory!, file))
      assert.equal((await detectDocumentType(file, bytes)).categoryId, id, file)
      const pages = await classifyCombinedPdf(bytes, count, enabled, file)
      assert.equal(pages.length, count)
      assert.ok(
        pages.every((page) => page.categoryId === id && page.source !== 'UNKNOWN'),
        `${file}: ${JSON.stringify(pages)}`
      )
      if (id === 1) assert.equal(await detectEntryStatus04(bytes, [1, 2, 3, 4, 5]), true)
    }
  })
})

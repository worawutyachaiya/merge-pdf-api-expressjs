import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import express from 'express'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { PoolConnection } from 'mysql2/promise'

import { MySQLExecute } from '../src/businessData/dbExecute'
import { MergePdfSQL } from '../src/_workspace/sql/merge-pdf/MergePdfSQL'
import { RecordRevisionSQL } from '../src/_workspace/sql/merge-pdf/RecordRevisionSQL'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { EmailDigestService } from '../src/_workspace/services/email-settings/EmailDigestService'
import { getDocumentWorkflow, withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { withAuditActor } from '../src/_workspace/services/merge-pdf/AuditActor'
import { editorChangesSchema } from '../src/_workspace/services/merge-pdf/EditorChanges'
import { loadPdfJs } from '../src/_workspace/services/merge-pdf/PdfJs'
import type { JobSummary, PageSummary, DocumentSummary } from '../src/_workspace/types/merge-pdf/MergePdf'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'

const general = <T>(work: () => T) => withDocumentWorkflow('GENERAL', () => withAuditActor('TEST', work))

// SQL layout may vary; these repository mocks inspect statement structure.
const compactSql = (sql: string) => sql.replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim()

test('concurrent requests retain their own workflow across asynchronous work', async () => {
  await Promise.all([
    withDocumentWorkflow('GENERAL', async () => {
      await delay(10)
      assert.equal(getDocumentWorkflow(), 'GENERAL')
    }),
    withDocumentWorkflow('COMBINATION', async () => {
      await delay(20)
      assert.equal(getDocumentWorkflow(), 'COMBINATION')
    }),
  ])
  assert.equal(getDocumentWorkflow(), 'COMBINATION')
})

test('searches, dashboards, locks, restoration and binary reads enforce the workflow', () => {
  const reads = [
    () => MergePdfSQL.listJobs('UPDATE_DATE', true), MergePdfSQL.countJobs,
    MergePdfSQL.dashboardStats, MergePdfSQL.dashboardStatusJobs,
    MergePdfSQL.getJob, MergePdfSQL.lockJob, MergePdfSQL.lockLatestJobRevision,
    MergePdfSQL.getDocumentPdf, MergePdfSQL.getOriginalDocument,
    MergePdfSQL.getPagePdfSource, MergePdfSQL.getPageThumbnailSource, MergePdfSQL.getPublicationPdf,
  ]
  for (const workflow of ['GENERAL', 'COMBINATION'] as const) {
    withDocumentWorkflow(workflow, () => {
      for (const read of reads) assert.ok(read().includes(`J.WORKFLOW = '${workflow}'`))
    })
  }
  const revision = RecordRevisionSQL.insertReplacement('MERGE_PDF_JOB', [{ MERGE_PDF_JOB_ID: 1, REVISION_NO: 1 }], {}, 'TEST')
  assert.match(compactSql(revision.sql), /SELECT MERGE_PDF_JOB_ID, WORKFLOW,/)
})

const fixture = async (t: TestContext) => {
  const source = await PDFDocument.create()
  const font = await source.embedFont(StandardFonts.Helvetica)
  source.addPage([300, 400]).drawText('FIRST SOURCE PAGE', { x: 20, y: 200, font })
  source.addPage([300, 400]).drawText('SECOND SOURCE PAGE', { x: 20, y: 200, font })
  const sourceBytes = Buffer.from(await source.save())
  const job: JobSummary = {
    JOB_ID: 1, WORKFLOW: 'GENERAL', INUSE: 1, JOB_CODE: 'I26-1201', JOB_TITLE: 'General file',
    JOB_REFERENCE: null, HAWB_OVERRIDE: null, STATUS: 'DRAFT', ROW_VERSION: 1,
    REVISION_NO: 0, UPDATE_DATE: '', UPDATE_BY: 'TEST', DOCUMENT_COUNT: 1, PAGE_COUNT: 2,
  }
  let pages: PageSummary[] = [2, 1].map((number, index) => ({
    PAGE_ID: number, DOCUMENT_ID: 1, SOURCE_PAGE_NUMBER: number,
    ROTATION_DEGREES: number === 2 ? 90 : 0, DESKEW_DEGREES: 0, SORT_ORDER: index + 1,
    CATEGORY_ID: 10, CLASSIFICATION_SOURCE: 'USER', CLASSIFICATION_CONFIDENCE: null,
    DESCRIPTION: null, EDITOR_ANNOTATIONS: [],
  }))
  const documents: DocumentSummary[] = [{
    DOCUMENT_ID: 1, JOB_ID: 1, CATEGORY_ID: 10, CATEGORY_NAME: 'Other',
    ORIGINAL_FILE_NAME: 'source.pdf', SOURCE_TYPE: 'PDF', PDF_PAGE_COUNT: 2,
    ENTRY_STATUS_CODE: null, ENTRY_STATUS_SOURCE: null, DESCRIPTION: null, UPLOAD_ORDER: 1,
  }]
  let output: { bytes: Buffer; fileName: string } | undefined
  const publications: { PUBLICATION_ID: number; PUBLICATION_VERSION: number; STATUS: 'PUBLISHED';
    OUTPUT_FILE_NAME: string; NETWORK_PATH: null; PUBLISHED_AT: string }[] = []
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work({} as PoolConnection))
  t.mock.method(repo, 'getJob', async () => job.INUSE ? { ...job } : undefined)
  t.mock.method(repo, 'lockJob', async () => job.INUSE ? { ...job } : undefined)
  t.mock.method(repo, 'getPages', async () => pages.map(page => ({ ...page })))
  t.mock.method(repo, 'getDocuments', async () => documents.map(doc => ({ ...doc })))
  t.mock.method(repo, 'getPublications', async () => publications)
  t.mock.method(repo, 'getAllPdfBytes', async () => [{ DOCUMENT_ID: 1, NORMALIZED_PDF_BYTES: sourceBytes }])
  t.mock.method(repo, 'getEnabledCategoryIds', async () => new Set([1, 2, 10]))
  t.mock.method(repo, 'updateJob', async (_conn: unknown, _id: number, title: string) => { job.JOB_TITLE = title })
  t.mock.method(repo, 'updatePageDetails', async (_conn: unknown, _id: number, pageId: number, changes: object) => {
    pages = pages.map(page => page.PAGE_ID === pageId ? { ...page, ...changes } : page)
  })
  t.mock.method(repo, 'countActiveDocumentPages', async () => pages.length)
  t.mock.method(repo, 'reorderPages', async (_conn: unknown, _id: number, ids: number[]) => {
    pages = ids.map(id => pages.find(page => page.PAGE_ID === id)!)
  })
  t.mock.method(repo, 'bumpJob', async () => { job.ROW_VERSION++ })
  t.mock.method(repo, 'allocateNextPublicationVersion', async () => publications.length + 1)
  t.mock.method(repo, 'insertPublication', async (_conn: unknown, _id: number, version: number, fileName: string, bytes: Buffer,
    _hash: Buffer, _count: number, networkPath?: string | null) => {
    assert.ok(networkPath == null)
    output = { bytes, fileName }
    publications.unshift({ PUBLICATION_ID: version, PUBLICATION_VERSION: version, STATUS: 'PUBLISHED',
      OUTPUT_FILE_NAME: fileName, NETWORK_PATH: null, PUBLISHED_AT: new Date().toISOString() })
    return version
  })
  t.mock.method(repo, 'finishPublication', async (_conn: unknown, _id: number, _publicationId: number, networkPath: string | null) => {
    assert.equal(networkPath, null)
    job.STATUS = 'COMPLETED'
    job.ROW_VERSION++
    job.REVISION_NO++
  })
  t.mock.method(repo, 'getPublicationPdf', async () => output && ({ OUTPUT_PDF_BYTES: output.bytes, OUTPUT_FILE_NAME: output.fileName }))
  t.mock.method(repo, 'getLatestPublished', async () => publications[0] && ({ ...publications[0], OUTPUT_PDF_BYTES: output!.bytes }))
  t.mock.method(repo, 'softDeleteJob', async () => { job.INUSE = 0; job.ROW_VERSION++ })
  t.mock.method(repo, 'restoreJob', async () => { job.INUSE = 1; job.ROW_VERSION++ })
  const forbidden = () => { throw new Error('Combination-only side effect was called') }
  t.mock.method(repo, 'assignImportCode', forbidden)
  t.mock.method(repo, 'getRequiredCategoryIds', forbidden)
  t.mock.method(repo, 'getDeletionPublications', forbidden)
  t.mock.method(repo, 'updateStampCoordinates', forbidden)
  t.mock.method(EmailDigestService, 'enqueuePublishedPublication', forbidden)
  t.mock.method(EmailDigestService, 'cancelJobQueue', forbidden)
  // A share access would fail even if the test machine has a configured share.
  const originalOutputDir = process.env.MERGE_PDF_OUTPUT_DIR
  delete process.env.MERGE_PDF_OUTPUT_DIR
  t.after(() => {
    if (originalOutputDir === undefined) delete process.env.MERGE_PDF_OUTPUT_DIR
    else process.env.MERGE_PDF_OUTPUT_DIR = originalOutputDir
  })
  return { job, pages, documents, sourceBytes, output: () => output }
}

test('complete saves a real PDF in page order without Index, numbering, required types, share or email', async t => {
  const f = await fixture(t)
  const detail = await general(() => MergePdfService.complete({ jobId: 1, rowVersion: 1, fields: { title: 'My document', reference: null } }))
  assert.equal(detail.job.STATUS, 'COMPLETED')
  assert.equal(detail.job.JOB_TITLE, 'My document')
  assert.equal(detail.publications[0].NETWORK_PATH, null)
  const downloaded = await general(() => MergePdfService.publicationPdf({ jobId: 1, publicationId: 1 }))
  assert.equal(downloaded?.fileName, 'My document.pdf')
  const pdf = await PDFDocument.load(downloaded!.bytes)
  assert.equal(pdf.getPageCount(), 2)
  assert.equal(pdf.getPage(0).getRotation().angle, 90)
  const loading = await loadPdfJs(downloaded!.bytes)
  try {
    const doc = await loading.promise
    const text = (await (await doc.getPage(1)).getTextContent()).items.map(item => 'str' in item ? item.str : '').join(' ')
    assert.match(text, /SECOND SOURCE PAGE/)
    assert.doesNotMatch(text, /I26-1201/)
  } finally { await loading.destroy() }
  assert.ok(f.output())
})

test('editor save supports draft title, edits, completion and subsequent revision without status 04', async t => {
  const f = await fixture(t)
  f.documents[0].CATEGORY_ID = 1
  f.pages[0].CATEGORY_ID = 1
  const changes = editorChangesSchema.parse({
    title: 'Editor document', stampCoordinates: { x: 0.5, y: 0.5 },
    pages: f.pages, documents: f.documents,
  })
  const draft = await general(() => MergePdfService.saveEditorDraft({ jobId: 1, rowVersion: 1, changes: { ...changes, uploads: [] } }))
  assert.equal(draft.job.JOB_TITLE, 'Editor document')
  assert.equal(draft.job.STATUS, 'DRAFT')
  const saved = await general(() => MergePdfService.completeEditor({ jobId: 1, rowVersion: draft.job.ROW_VERSION, changes: { ...changes, uploads: [] } }))
  assert.equal(saved.job.STATUS, 'COMPLETED')
  const revised = await general(() => MergePdfService.completeEditor({ jobId: 1, rowVersion: saved.job.ROW_VERSION, changes: { ...changes, title: 'Revised document', uploads: [] } }))
  assert.equal(revised.job.REVISION_NO, 2)
  assert.equal(f.output()?.fileName, 'Revised document.pdf')
  await assert.rejects(general(() => MergePdfService.complete({ jobId: 1, rowVersion: 1 })), /Job changed/)
})

test('general creation keeps a custom name and does not reserve a Combination sequence', async t => {
  const f = await fixture(t)
  t.mock.method(repo, 'insertJob', async (_conn: unknown, _code: string, title: string) => {
    assert.equal(getDocumentWorkflow(), 'GENERAL')
    f.job.JOB_TITLE = title
    return 1
  })
  const created = await general(() => MergePdfService.create({ title: 'Custom name', reference: null, year: '2026' }))
  assert.equal(created.job.JOB_TITLE, 'Custom name')
  await assert.rejects(general(() => MergePdfService.nextCode({  })), /do not use annual numbering/)
})

test('Combination still enforces required types and confirmed status 04', async t => {
  const f = await fixture(t)
  f.job.WORKFLOW = 'COMBINATION'
  t.mock.method(repo, 'getLatestPublished', async () => undefined)
  t.mock.method(repo, 'getRequiredCategoryIds', async () => [1, 2])
  const changes = { ...editorChangesSchema.parse({ pages: f.pages, documents: f.documents }), uploads: [] }
  await assert.rejects(withAuditActor('TEST', () => MergePdfService.completeEditor({ jobId: 1, rowVersion: 1, changes })), /required document types/)
  t.mock.method(repo, 'getRequiredCategoryIds', async () => [])
  f.pages[0].CATEGORY_ID = 1
  await assert.rejects(withAuditActor('TEST', () => MergePdfService.completeEditor({ jobId: 1, rowVersion: 1, changes: {
    ...changes, pages: f.pages,
  } })), /Every import entry must have status 04/)
})

test('multipart editor requests retain GENERAL workflow after upload middleware and download a Unicode filename', async t => {
  const f = await fixture(t)
  const app = express()
  app.use(express.json())
  app.use('/general-documents', createMergePdfRouter('GENERAL'))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/general-documents`
  const changes = editorChangesSchema.parse({ title: 'เอกสารทั่วไป', pages: f.pages, documents: f.documents })
  const body = new FormData()
  body.set('payload', JSON.stringify({ rowVersion: 1, changes }))
  body.set('UPDATE_BY', 'TEST')
  const response = await fetch(`${url}/jobs/1/editor/complete`, { method: 'POST', body })
  const result = await response.json()
  assert.equal(response.status, 200, JSON.stringify(result))
  assert.equal(result.ResultOnDb[0].job.STATUS, 'COMPLETED')
  const download = await fetch(`${url}/jobs/1/publications/1/pdf`, { method: 'POST' })
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('Content-Disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('เอกสารทั่วไป.pdf')}`)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), f.output()!.bytes)
})

test('cancellation and restoration keep database PDFs without accessing the share or email queue', async t => {
  const f = await fixture(t)
  await general(() => MergePdfService.complete({ jobId: 1, rowVersion: 1 }))
  const saved = f.output()!.bytes
  await general(() => MergePdfService.deleteJob({ jobId: 1, rowVersion: f.job.ROW_VERSION }))
  assert.equal(f.job.INUSE, 0)
  const restored = await general(() => MergePdfService.restoreJob({ jobId: 1, rowVersion: f.job.ROW_VERSION }))
  assert.equal(restored.job.INUSE, 1)
  assert.deepEqual(f.output()!.bytes, saved)
})

test('general completion rejects an empty document or name', async t => {
  const f = await fixture(t)
  await assert.rejects(general(() => MergePdfService.complete({ jobId: 1, rowVersion: 1, fields: { title: ' ', reference: null } })), /Enter a document name/)
  t.mock.method(repo, 'getPages', async () => [])
  await assert.rejects(general(() => MergePdfService.complete({ jobId: 1, rowVersion: 1 })), /Add at least one page/)
  assert.equal(f.output(), undefined)
})

test('general editor ignores legacy classifications and saves page notes without document-order settings', async t => {
  const f = await fixture(t)
  f.pages[0].CATEGORY_ID = 1
  f.pages[0].DESCRIPTION = 'Keep this page note'
  t.mock.method(repo, 'getEnabledCategoryIds', () => { throw new Error('General editor must not read document-order settings') })
  const changes = general(() => editorChangesSchema.parse({ pages: f.pages, documents: f.documents }))
  const saved = await general(() => MergePdfService.completeEditor({ jobId: 1, rowVersion: 1, changes: { ...changes, uploads: [] } }))
  assert.ok(saved.pages.every(page => page.CATEGORY_ID === 10 && page.CLASSIFICATION_SOURCE === 'USER'))
  assert.equal(saved.pages[0].DESCRIPTION, 'Keep this page note')
})

test('general file preparation never classifies files or depends on enabled accounting types', async t => {
  const f = await fixture(t)
  t.mock.method(repo, 'getEnabledCategoryIds', () => { throw new Error('General preparation must not read accounting types') })
  const app = express()
  app.use('/general-documents', createMergePdfRouter('GENERAL'))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const body = new FormData()
  body.set('file', new Blob([new Uint8Array(f.sourceBytes)], { type: 'application/pdf' }), 'Invoice.pdf')
  body.set('combined', 'true')
  body.set('categoryId', '1')
  body.set('detectExcelPages', 'true')
  const response = await fetch(`http://127.0.0.1:${address.port}/general-documents/editor/prepare`, { method: 'POST', body })
  const result = await response.json()
  assert.equal(response.status, 200, JSON.stringify(result))
  assert.equal(result.ResultOnDb[0].pageCount, 2)
  assert.equal(result.ResultOnDb[0].classifications, null)
  assert.equal(result.ResultOnDb[0].entryStatusCode, null)
  assert.equal(result.ResultOnDb[0].entryStatusSource, null)
})

test('database-only completion succeeds with NULL path; a Combination share failure remains FAILED', async () => {
  for (const workflow of ['GENERAL', 'COMBINATION'] as const) {
    const calls: { sql: string; params: unknown[] }[] = []
    const conn = {
      query: async (sql: string, params: unknown[]) => {
    sql = compactSql(sql)

        calls.push({ sql, params })
        if (sql.startsWith('SELECT MERGE_PDF_PUBLICATION_ID')) return [[{ MERGE_PDF_PUBLICATION_ID: 1, REVISION_NO: 1 }]]
        if (sql.startsWith('SELECT MERGE_PDF_JOB_ID')) return [[{ MERGE_PDF_JOB_ID: 1, REVISION_NO: 1 }]]
        return [{ affectedRows: 1 }]
      },
    } as unknown as PoolConnection
    await withDocumentWorkflow(workflow, () => withAuditActor('TEST', () => repo.finishPublication(conn, 1, 1, null)))
    const publication = calls.find(call => call.sql.startsWith('INSERT INTO MERGE_PDF_PUBLICATION'))!
    assert.equal(publication.params[0], workflow === 'GENERAL' ? 'PUBLISHED' : 'FAILED')
    assert.equal(publication.params[1], null)
    assert.equal(calls.some(call => call.sql.includes('MERGE_PDF_PUBLICATION_ID <> ?')), workflow === 'GENERAL')
  }
})

test('UAT: editor saves page scale and centre offsets and the merged PDF uses them', async (t) => {
  const f = await fixture(t)
  const updates: object[] = []
  const original = repo.updatePageDetails
  t.mock.method(repo, 'updatePageDetails', async (conn: PoolConnection, id: number, pageId: number, changes: Parameters<typeof original>[3]) => {
    updates.push({ pageId, ...changes })
    const index = f.pages.findIndex((page) => page.PAGE_ID === pageId)
    f.pages[index] = { ...f.pages[index], ...changes }
  })
  // หน้าแรกของงานคือ source page 2 (หมุน 90) จึงปรับหน้า source page 1 ที่ไม่หมุนเพื่ออ่านตำแหน่งได้ตรง
  const pages = f.pages.map((page) => (page.PAGE_ID === 1 ? { ...page, CONTENT_SCALE_PERCENT: 50, CONTENT_OFFSET_X: 0.1, CONTENT_OFFSET_Y: 0 } : page))
  const changes = general(() => editorChangesSchema.parse({ pages, documents: f.documents }))
  await general(() => MergePdfService.completeEditor({ jobId: 1, rowVersion: 1, changes: { ...changes, uploads: [] } }))
  assert.equal(updates.length, 1)
  assert.deepEqual(
    (({ CONTENT_SCALE_PERCENT, CONTENT_OFFSET_X, CONTENT_OFFSET_Y }) => ({ CONTENT_SCALE_PERCENT, CONTENT_OFFSET_X, CONTENT_OFFSET_Y }))(updates[0] as PageSummary),
    { CONTENT_SCALE_PERCENT: 50, CONTENT_OFFSET_X: 0.1, CONTENT_OFFSET_Y: 0 }
  )
  const loading = await loadPdfJs(f.output()!.bytes)
  try {
    const page = await (await loading.promise).getPage(2)
    const item = (await page.getTextContent()).items.find((entry) => 'str' in entry && entry.str === 'FIRST SOURCE PAGE')
    assert.ok(item && 'transform' in item)
    const [, , , , x, y] = item.transform as number[]
    // หน้า 300x400: x = 20·0.5 + 75 + 30, y = 200·0.5 + 100
    assert.ok(Math.abs(x - 115) < 0.01, `x=${x}`)
    assert.ok(Math.abs(y - 200) < 0.01, `y=${y}`)
  } finally {
    await loading.destroy()
  }
})

import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { PoolConnection } from 'mysql2/promise'

import { MySQLExecute } from '../src/businessData/dbExecute'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { ExportRecordDataService } from '../src/_workspace/services/merge-pdf/ExportRecordDataService'
import { bulkUploadIndex } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'
import type { DocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import type { JobSummary } from '../src/_workspace/types/merge-pdf/MergePdf'

// ข้อมูลสมมติทั้งหมด
const pdfWith = async (...headings: string[]) => {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const heading of headings) pdf.addPage([600, 800]).drawText(heading, { x: 40, y: 740, size: 16, font })
  return Buffer.from(await pdf.save())
}

const job = (id: number, status: JobSummary['STATUS'] = 'DRAFT'): JobSummary => ({
  JOB_ID: id,
  WORKFLOW: 'EXPORT',
  INUSE: 1,
  JOB_CODE: `E26-${String(id).padStart(4, '0')}`,
  JOB_TITLE: `E26-${String(id).padStart(4, '0')}`,
  JOB_REFERENCE: null,
  HAWB_OVERRIDE: null,
  STATUS: status,
  ROW_VERSION: 3,
  REVISION_NO: 0,
  UPDATE_DATE: '',
  UPDATE_BY: 'TEST',
  DOCUMENT_COUNT: 1,
  PAGE_COUNT: 1,
})

const setup = async (t: TestContext, jobs: JobSummary[], records = jobs.map((item) => ({ INDEX_CODE: item.JOB_TITLE, MERGE_PDF_JOB_ID: item.JOB_ID, INUSE: 1 }))) => {
  const writes: { jobId: number; fileName: string; categories: number[] }[] = []
  let committed = false
  t.mock.method(ExportRecordDataService, 'byIndexes', async (indexes: string[]) => records.filter((record) => indexes.includes(record.INDEX_CODE)))
  t.mock.method(repo, 'getJob', async (id: number) => jobs.find((item) => item.JOB_ID === id))
  t.mock.method(repo, 'lockJob', async (_conn: unknown, id: number) => jobs.find((item) => item.JOB_ID === id))
  t.mock.method(repo, 'getEnabledCategoryIds', async () => new Set([1, 2, 4, 10]))
  t.mock.method(
    repo,
    'getDetectionCategoryMap',
    async () =>
      new Map([
        [1, 1],
        [2, 2],
        [4, 4],
        [10, 10],
      ])
  )
  t.mock.method(repo, 'nextUploadOrder', async () => 2)
  t.mock.method(repo, 'nextPageOrder', async () => 2)
  let documentId = 100
  const pending: typeof writes = []
  t.mock.method(repo, 'insertDocument', async (_conn: unknown, input: { jobId: number; fileName: string }) => {
    pending.push({ jobId: input.jobId, fileName: input.fileName, categories: [] })
    return ++documentId
  })
  t.mock.method(repo, 'insertPages', async (_conn: unknown, _jobId: number, _doc: number, count: number, _first: number, classifications?: { categoryId: number }[]) => {
    pending.at(-1)!.categories = Array.from({ length: count }, (_, index) => classifications?.[index].categoryId ?? 10)
  })
  t.mock.method(repo, 'getPages', async () => [])
  t.mock.method(repo, 'reorderPages', async () => undefined)
  t.mock.method(repo, 'bumpJob', async () => undefined)
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => {
    // จำลอง rollback: ถ้า work ล้มเหลวจะไม่มีอะไรถูกบันทึก
    const result = await work({} as PoolConnection)
    writes.push(...pending)
    committed = true
    return result
  })
  return { writes, committed: () => committed }
}

const upload = async (t: TestContext, files: [string, Buffer][], workflow: DocumentWorkflow = 'EXPORT') => {
  const app = express()
  app.use('/export', createMergePdfRouter(workflow))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const body = new FormData()
  body.set('UPDATE_BY', 'TEST')
  for (const [name, bytes] of files) body.append('files', new Blob([new Uint8Array(bytes)]), name)
  const response = await fetch(`http://127.0.0.1:${address.port}/export/jobs/bulk-documents`, { method: 'POST', body })
  return { status: response.status, body: await response.json().catch(() => null) }
}

test('UAT: bulk upload file names must be an index', () => {
  assert.equal(bulkUploadIndex('E26-0993.pdf'), 'E26-0993')
  assert.equal(bulkUploadIndex(' e26-0993 .PDF'), 'E26-0993')
  assert.equal(bulkUploadIndex('E26-12345.pdf'), 'E26-12345')
  for (const name of ['', '.pdf', 'E26-0993 (1).pdf', 'Invoice.pdf', 'E26_0993.pdf', 'E2-0993.pdf', 'E26-099.pdf']) assert.equal(bulkUploadIndex(name), undefined, name)
})

test('UAT: Oversea bulk upload appends each PDF to the draft with the same index and classifies pages', async (t) => {
  const f = await setup(t, [job(1), job(2)])
  const result = await upload(t, [
    ['E26-0001.pdf', await pdfWith('COMMERCIAL INVOICE', 'HAWB')],
    ['e26-0002.pdf', await pdfWith('Unrelated page')],
  ])
  assert.equal(result.status, 201, JSON.stringify(result.body))
  assert.deepEqual(
    result.body.ResultOnDb.map((item: { index: string; jobId: number; pageCount: number }) => [item.index, item.jobId, item.pageCount]),
    [
      ['E26-0001', 1, 2],
      ['E26-0002', 2, 1],
    ]
  )
  assert.deepEqual(f.writes, [
    { jobId: 1, fileName: 'E26-0001.pdf', categories: [2, 4] },
    { jobId: 2, fileName: 'e26-0002.pdf', categories: [10] },
  ])
})

test('UAT: bulk upload saves nothing when any index is missing, completed, duplicated or not a PDF', async (t) => {
  const f = await setup(
    t,
    [job(1), job(2, 'COMPLETED'), job(3, 'COMPLETING'), { ...job(4), INUSE: 0 }],
    [
      { INDEX_CODE: 'E26-0001', MERGE_PDF_JOB_ID: 1, INUSE: 1 },
      { INDEX_CODE: 'E26-0002', MERGE_PDF_JOB_ID: 2, INUSE: 1 },
      { INDEX_CODE: 'E26-0003', MERGE_PDF_JOB_ID: 3, INUSE: 1 },
      // งานที่ยกเลิกแล้ว record ยังอยู่ แต่ต้องถือว่าไม่พบ
      { INDEX_CODE: 'E26-0004', MERGE_PDF_JOB_ID: 4, INUSE: 0 },
    ]
  )
  const pdf = await pdfWith('COMMERCIAL INVOICE')
  const result = await upload(t, [
    ['E26-0001.pdf', pdf],
    ['E26-0002.pdf', pdf],
    ['E26-0003.pdf', pdf],
    ['E26-0004.pdf', pdf],
    ['E26-0999.pdf', pdf],
    ['Invoice.pdf', pdf],
    ['E26-0005.xlsx', pdf],
  ])
  assert.equal(result.status, 400)
  assert.match(result.body.Message, /^Nothing was saved/)
  assert.deepEqual(result.body.ResultOnDb, [
    'Invoice.pdf: file name must be the index, for example E26-0001.pdf',
    'E26-0005.xlsx: only PDF files can be uploaded',
    'E26-0002.pdf: index E26-0002 is already completed',
    'E26-0003.pdf: index E26-0003 is being completed',
    'E26-0004.pdf: index E26-0004 was not found',
    'E26-0999.pdf: index E26-0999 was not found',
  ])
  assert.equal(f.committed(), false)
  assert.deepEqual(f.writes, [])

  const duplicate = await upload(t, [
    ['E26-0001.pdf', pdf],
    ['e26-0001.pdf', pdf],
  ])
  assert.equal(duplicate.status, 400)
  assert.deepEqual(duplicate.body.ResultOnDb, ['E26-0001: 2 files use this index. Upload one file per index'])
})

test('UAT: bulk upload rejects an index used by two active drafts and a damaged PDF without saving', async (t) => {
  const f = await setup(
    t,
    [job(1), job(2), job(5)],
    [
      { INDEX_CODE: 'E26-0001', MERGE_PDF_JOB_ID: 1, INUSE: 1 },
      { INDEX_CODE: 'E26-0001', MERGE_PDF_JOB_ID: 2, INUSE: 1 },
      { INDEX_CODE: 'E26-0005', MERGE_PDF_JOB_ID: 5, INUSE: 1 },
    ]
  )
  const ambiguous = await upload(t, [['E26-0001.pdf', await pdfWith('HAWB')]])
  assert.deepEqual(ambiguous.body.ResultOnDb, ['E26-0001.pdf: index E26-0001 has more than one document. Cancel the duplicate first'])
  const damaged = await upload(t, [['E26-0005.pdf', Buffer.from('not a pdf')]])
  assert.equal(damaged.status, 400)
  assert.equal(damaged.body.ResultOnDb.length, 1)
  assert.match(damaged.body.ResultOnDb[0], /^E26-0005\.pdf: /)
  assert.deepEqual(f.writes, [])
})

test('UAT: a draft changed or completed during the upload rolls back every file', async (t) => {
  const jobs = [job(1), job(2)]
  const f = await setup(t, jobs)
  const pdf = await pdfWith('HAWB')
  // จำลองผู้ใช้อื่นกด Complete ระหว่างอัปโหลด: ตรวจตอนแรกผ่าน แต่ตอนล็อกเป็น COMPLETED
  t.mock.method(repo, 'lockJob', async (_conn: unknown, id: number) => (id === 2 ? { ...jobs[1], STATUS: 'COMPLETED' } : jobs[0]))
  const completed = await upload(t, [
    ['E26-0001.pdf', pdf],
    ['E26-0002.pdf', pdf],
  ])
  assert.equal(completed.status, 409)
  assert.match(completed.body.Message, /E26-0002 was completed while uploading. Nothing was saved/)
  t.mock.method(repo, 'lockJob', async (_conn: unknown, id: number) => ({ ...jobs[id - 1], ROW_VERSION: 9 }))
  const changed = await upload(t, [['E26-0001.pdf', pdf]])
  assert.equal(changed.status, 409)
  assert.match(changed.body.Message, /changed while uploading/)
  assert.deepEqual(f.writes, [])
})

test('UAT: bulk upload is Oversea only and limits the number of files', async (t) => {
  await setup(t, [job(1)])
  for (const workflow of ['EXPORT_DOCUMENT', 'EXPORT_DOMESTIC', 'COMBINATION', 'GENERAL'] as const) {
    const result = await upload(t, [['E26-0001.pdf', await pdfWith('HAWB')]], workflow)
    assert.equal(result.status, 404, workflow)
  }
  const empty = await upload(t, [])
  assert.equal(empty.status, 400)
  assert.equal(empty.body.Message, 'Select at least one PDF')
  const pdf = await pdfWith('HAWB')
  const tooMany = await upload(
    t,
    Array.from({ length: 21 }, (_, index) => [`E26-${String(index + 1).padStart(4, '0')}.pdf`, pdf] as [string, Buffer])
  )
  assert.equal(tooMany.status, 400)
  assert.match(tooMany.body.Message, /at most 20 PDFs/)
})

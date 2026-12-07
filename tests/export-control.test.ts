import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as XLSX from 'xlsx'
import { readExportRecordWorkbook } from '../src/_workspace/services/merge-pdf/ExportRecordWorkbook'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { MergePdfSQL } from '../src/_workspace/sql/merge-pdf/MergePdfSQL'
import { SettingsSQL } from '../src/_workspace/sql/settings/SettingsSQL'
import { RecordRevisionSQL } from '../src/_workspace/sql/merge-pdf/RecordRevisionSQL'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { groupExportRecord, reserveExportRecord } from '../src/_workspace/services/merge-pdf/ExportRecordGrouping'
import { ExportRecordImportService } from '../src/_workspace/services/merge-pdf/ExportRecordImportService'
import { ExportRecordDataService } from '../src/_workspace/services/merge-pdf/ExportRecordDataService'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { getAuditEmployeeCode, withAuditActor } from '../src/_workspace/services/merge-pdf/AuditActor'
import { exportPdfFileName } from '../src/_workspace/services/merge-pdf/ExportPublication'
import type { JobSummary } from '../src/_workspace/types/merge-pdf/MergePdf'
import { EmailSettingsSQL } from '../src/_workspace/sql/email-settings/EmailSettingsSQL'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EmailDigestService } from '../src/_workspace/services/email-settings/EmailDigestService'
import { loadPdfJs } from '../src/_workspace/services/merge-pdf/PdfJs'
import type { DocumentSummary, PageSummary } from '../src/_workspace/types/merge-pdf/MergePdf'
import express from 'express'
import { once } from 'node:events'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'
import { getDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { classifyDocumentHeadings } from '../src/_workspace/services/merge-pdf/CombinedPdfClassification'
import { detectDocumentFileName } from '../src/_workspace/services/merge-pdf/DocumentTypeDetection'
import { hasConfirmedStatus04 } from '../src/_workspace/services/merge-pdf/EntryStatusDetection'

const exportWork = <T>(work: () => T) => withDocumentWorkflow('EXPORT', () => withAuditActor('TEST', work))
const reservationSource = (amount = 1, invalidDate = false) => {
  const workbook = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ['File no.', 'No.', 'HAWB', 'Invoice no.', 'Ship Date', 'Items', '', 'Amount'],
    [26, 879, 'HAWB-1', 'INV-1', invalidDate ? 'invalid' : '2026-12-01', 'Item 1', 'extra', amount],
    [null, null, null, null, null, 'Item 2', null, 2],
    [null, 879, null, 'INV-2', null, 'Item 3', null, 3],
    [26, 880, 'HAWB-2', 'INV-1', '2026-12-02', 'Item 4', null, 4],
  ])
  // Formula errors outside real records must not become cargo in the last draft.
  sheet.H6 = { t: 'e', v: 23, f: '#REF!' }
  sheet['!ref'] = 'A1:H6'
  XLSX.utils.book_append_sheet(workbook, sheet, 'Export Record')
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

const source = () => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ['File no.', 'No.', 'HAWB', 'Invoice no.', 'Invoice No.', '', 'Amount', 'Date'],
    ['File no.', null, 'HAWB', 'Invoice no.', 'Invoice No.', '', 'Amount', 'Date'],
    ['26', 'E26-12879', '000123', 'INV-1', 'RETURN-1', 'extra', 123.45, 46029],
    [null, null, null, null, null, 'continuation', 5],
    [],
  ])
  sheet.H3.z = 'yyyy-mm-dd'
  sheet.G4.f = '1+4'
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, ' Export Record ')
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['ignore me']]), 'Other')
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

test('reads every column and continuation row without losing repeated or empty headers', () => {
  const result = readExportRecordWorkbook(source())
  assert.deepEqual(result.identityColumns, { index: 1, hawb: 2, invoice: 3 })
  assert.equal(result.columns.length, 8)
  assert.deepEqual(result.columns[4], { key: 'E', headers: ['Invoice No.', 'Invoice No.'] })
  assert.deepEqual(result.columns[5], { key: 'F', headers: ['', ''] })
  assert.deepEqual(
    result.rows.map((row) => row.rowNumber),
    [3, 4]
  )
  assert.equal(result.rows[0].cells[2]?.value, '000123')
  assert.equal(result.rows[0].cells[6]?.value, 123.45)
  assert.equal(result.rows[0].cells[7]?.text, '2026-01-07')
  assert.equal(result.rows[0].cells[7]?.value, 46029)
  assert.equal(result.rows[1].cells[6]?.formula, '1+4')
})

test('rejects a workbook without the requested sheet or identity headers', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['No']]), 'Other')
  assert.throws(() => readExportRecordWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })), /Export Record sheet/)
  workbook.SheetNames[0] = 'Export Record'
  workbook.Sheets['Export Record'] = workbook.Sheets.Other
  assert.throws(() => readExportRecordWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })), /column headers/)
})

test('export job reads, locks, binary reads and settings stay within their workflow', () => {
  withDocumentWorkflow('EXPORT', () => {
    const reads = [
      MergePdfSQL.getJob,
      MergePdfSQL.lockJob,
      MergePdfSQL.lockLatestJobRevision,
      MergePdfSQL.getDocumentPdf,
      MergePdfSQL.getOriginalDocument,
      MergePdfSQL.getPagePdfSource,
      MergePdfSQL.getPublicationPdf,
      MergePdfSQL.dashboardStats,
      MergePdfSQL.countJobs,
    ]
    for (const read of reads) assert.match(read(), /J\.WORKFLOW = 'EXPORT'/)
    assert.match(MergePdfSQL.getDocuments(), /C\.WORKFLOW = 'EXPORT'/)
    assert.match(MergePdfSQL.getEnabledCategoryIds(), /WORKFLOW = 'EXPORT'/)
    assert.match(SettingsSQL.documentOrder(true), /WORKFLOW = 'EXPORT'/)
    assert.match(SettingsSQL.whereCategories(2), /WORKFLOW = 'EXPORT'/)
    assert.match(SettingsSQL.insertCategory(), /'EXPORT'/)
  })
  assert.match(SettingsSQL.documentOrder(), /WORKFLOW = 'COMBINATION'/)
})

test('category revisions retain their workflow and cannot retire the other department', () => {
  const rows = [{ MERGE_PDF_CATEGORY_ID: 1, WORKFLOW: 'EXPORT', REVISION_NO: 3 }]
  const retired = RecordRevisionSQL.retire('MERGE_PDF_CATEGORY', rows, 'TEST')
  assert.match(retired.sql, /\(MERGE_PDF_CATEGORY_ID, WORKFLOW, REVISION_NO\) IN/)
  assert.deepEqual(retired.params, ['TEST', 1, 'EXPORT', 3])
  const replacement = RecordRevisionSQL.insertReplacement('MERGE_PDF_CATEGORY', rows, { SORT_ORDER: 2 }, 'TEST')
  assert.match(replacement.sql, /SELECT MERGE_PDF_CATEGORY_ID, WORKFLOW,/)
  assert.deepEqual(replacement.params, [2, 'TEST', 1, 'EXPORT', 3])
})

test('export cannot accidentally allocate an import index or edit the imported identity', async () => {
  await withDocumentWorkflow('EXPORT', async () => {
    await assert.rejects(MergePdfService.create('', null), /Import Export Record/)
    await assert.rejects(MergePdfService.nextCode(), /reserved from Export Record/)
    await assert.rejects(MergePdfService.nextCode(undefined, true), /reserved from Export Record/)
    await assert.rejects(MergePdfService.create('', null, '2026-12', 'I26-1201'), /Import Export Record/)
    await assert.rejects(MergePdfService.updateHawb(1, 1, 'changed'), /imported Export Record identity/)
  })
})

test('reserves EYY-MMNo indexes and separates invoices while keeping all shared shipment columns', () => {
  const workbook = readExportRecordWorkbook(reservationSource())
  const { reservations, issues } = reserveExportRecord(workbook)
  assert.deepEqual(issues, [])
  assert.deepEqual(
    reservations.map((row) => [row.index, row.hawb, row.invoice, row.data.rows.length]),
    [
      ['E26-12879', 'HAWB-1', 'INV-1', 2],
      ['E26-12879', 'HAWB-1', 'INV-2', 1],
      ['E26-12880', 'HAWB-2', 'INV-1', 1],
    ]
  )
  assert.equal(reservations[1].data.shipmentRow?.cells[6]?.value, 'extra')
  assert.equal(reservations[0].data.rows[1].cells[5]?.text, 'Item 2')
  assert.equal(reservations[2].data.rows.length, 1)
  assert.equal(workbook.columns.length, 8)
})

test('a missing identity does not inherit the preceding shipment and invalid dates stop import', async () => {
  const workbook = readExportRecordWorkbook(reservationSource())
  workbook.rows[3].cells[2] = null
  assert.ok(groupExportRecord(workbook).issues.some((issue) => issue.rowNumber === 5))
  await exportWork(() => assert.rejects(ExportRecordImportService.import('record.xlsx', reservationSource(1, true)), /Ship Date/))
  withDocumentWorkflow('GENERAL', () => assert.throws(() => ExportRecordImportService.preview('record.xlsx', reservationSource()), /Export Control/))
})

test('preview explains each index with the shipment date and No, including invoices on continuation rows', () => {
  const preview = exportWork(() => ExportRecordImportService.preview('record.xlsx', reservationSource()))
  assert.deepEqual(
    preview.drafts.map((draft) => [draft.index, draft.number, draft.shipDate]),
    [
      ['E26-12879', '879', '2026-12-01'],
      ['E26-12879', '879', '2026-12-01'],
      ['E26-12880', '880', '2026-12-02'],
    ]
  )

  for (const date1904 of [false, true]) {
    const workbook = XLSX.utils.book_new()
    workbook.Workbook = { WBProps: { date1904 } }
    const sheet = XLSX.utils.aoa_to_sheet([
      ['File no.', 'No.', 'HAWB', 'Invoice no.', 'Ship Date'],
      [26, 1, 'HAWB-JAN', 'INV-JAN', date1904 ? 44567 : 46029],
    ])
    sheet.E2.z = 'dd-mmm-yy'
    XLSX.utils.book_append_sheet(workbook, sheet, 'Export Record')
    const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    const january = exportWork(() => ExportRecordImportService.preview('record.xlsx', bytes))
    assert.deepEqual(january.issues, [])
    assert.equal(january.drafts[0].index, 'E26-011')
    assert.equal(january.drafts[0].number, '1')
    assert.equal(january.drafts[0].shipDate, '2026-01-07')
  }
})

test('reimport does not duplicate drafts; updates revise only opted-in drafts with employee audit', async (t) => {
  const saved = new Map<string, { MERGE_PDF_EXPORT_RECORD_ID: number; MERGE_PDF_JOB_ID: number; SOURCE_DATA: unknown; STATUS: string; INUSE: number }>()
  const revisions: { sql: string; params: unknown[] }[] = []
  let nextJob = 0
  let bumps = 0
  const connection = {
    execute: async (_sql: string, params: unknown[]) => {
      assert.deepEqual(params.slice(-2), ['TEST', 'TEST'])
      const jobId = params[0] as number
      saved.set((params[4] as Buffer).toString('hex'), {
        MERGE_PDF_EXPORT_RECORD_ID: jobId,
        MERGE_PDF_JOB_ID: jobId,
        SOURCE_DATA: JSON.parse(params[8] as string),
        STATUS: 'DRAFT',
        INUSE: 1,
      })
      return [{ insertId: jobId }]
    },
    query: async (sql: string, params: unknown[]) => {
      revisions.push({ sql, params })
      if (sql.startsWith('SELECT')) return [[{ MERGE_PDF_EXPORT_RECORD_ID: params[0], REVISION_NO: 1 }]]
      return [{}]
    },
  } as unknown as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work(connection))
  t.mock.method(ExportRecordDataService, 'findIdentity', async (_conn: unknown, hash: Buffer) => saved.get(hash.toString('hex')))
  t.mock.method(repo, 'insertJob', async (_conn: unknown, _code: string, title: string, invoice: string) => {
    assert.match(title, /^E26-12/)
    assert.match(invoice, /^INV-/)
    return ++nextJob
  })
  t.mock.method(repo, 'assignImportCode', () => {
    throw new Error('Import numbering must never be used')
  })
  t.mock.method(repo, 'bumpJob', async () => {
    bumps++
  })
  const initial = await exportWork(() => ExportRecordImportService.import('record.xlsx', reservationSource()))
  assert.equal(initial.created, 3)
  const repeated = await exportWork(() => ExportRecordImportService.import('record.xlsx', reservationSource()))
  assert.equal(repeated.unchanged, 3)
  assert.equal(nextJob, 3)
  assert.equal(bumps, 0)
  const skipped = await exportWork(() => ExportRecordImportService.import('record.xlsx', reservationSource(100)))
  assert.equal(skipped.existing, 2) // invoice 2 includes the shared shipment snapshot too
  assert.equal(bumps, 0)
  const changed = await exportWork(() => ExportRecordImportService.import('record.xlsx', reservationSource(100), true))
  assert.equal(changed.updated, 2)
  assert.equal(bumps, 2)
  assert.ok(revisions.some((row) => row.sql.includes('REVISION_NO + 1') && row.params.includes('TEST')))
  for (const row of saved.values()) {
    row.STATUS = 'COMPLETED'
  }
  const completed = await exportWork(() => ExportRecordImportService.import('record.xlsx', reservationSource(101), true))
  assert.equal(completed.completed, 3)
  for (const row of saved.values()) {
    row.INUSE = 0
  }
  const cancelled = await exportWork(() => ExportRecordImportService.import('record.xlsx', reservationSource(101), true))
  assert.equal(cancelled.cancelled, 3)
  assert.equal(nextJob, 3)
})

test('database conflicts report a retry without treating an incomplete import as success', async (t) => {
  t.mock.method(MySQLExecute, 'withTransaction', async () => {
    throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })
  })
  await exportWork(() => assert.rejects(ExportRecordImportService.import('record.xlsx', reservationSource()), /no partial changes/))
})

test('multipart Export Record endpoints retain workflow and require an employee actor before reserving', async (t) => {
  const app = express()
  app.use('/export', createMergePdfRouter('EXPORT'))
  app.use('/import', createMergePdfRouter('COMBINATION'))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const root = `http://127.0.0.1:${address.port}`
  const form = (actor = false) => {
    const body = new FormData()
    body.set('file', new Blob([new Uint8Array(reservationSource())]), 'record.xlsx')
    if (actor) body.set('UPDATE_BY', 'TEST')
    body.set('updateExistingDrafts', 'true')
    return body
  }
  const preview = await fetch(`${root}/export/export-record/preview`, { method: 'POST', body: form() })
  assert.equal(preview.status, 200)
  assert.equal((await preview.json()).ResultOnDb[0].draftCount, 3)
  const missingActor = await fetch(`${root}/export/export-record/import`, { method: 'POST', body: form() })
  assert.equal(missingActor.status, 401)
  t.mock.method(ExportRecordImportService, 'import', async (_name: string, _bytes: Buffer, update: boolean) => {
    assert.equal(getDocumentWorkflow(), 'EXPORT')
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.equal(update, true)
    return { created: 3, updated: 0, unchanged: 0, existing: 0, completed: 0, cancelled: 0 }
  })
  const imported = await fetch(`${root}/export/export-record/import`, { method: 'POST', body: form(true) })
  assert.equal(imported.status, 200)
  assert.equal((await imported.json()).ResultOnDb[0].created, 3)
  const wrongWorkflow = await fetch(`${root}/import/export-record/preview`, { method: 'POST', body: form() })
  assert.equal(wrongWorkflow.status, 404)
})

test('export file names separate invoices and sanitize unsafe names without losing stable identity', () => {
  const job = { JOB_ID: 99, EXPORT_INDEX: 'E26-12879', EXPORT_HAWB: 'HAWB-1', EXPORT_INVOICE: 'INV-1' } as JobSummary
  assert.equal(exportPdfFileName(job), 'E26-12879_HAWB-1_INV-1.pdf')
  assert.equal(exportPdfFileName({ ...job, EXPORT_INVOICE: 'INV-2' }), 'E26-12879_HAWB-1_INV-2.pdf')
  assert.equal(exportPdfFileName({ ...job, EXPORT_INVOICE: 'INV/1' }), 'E26-12879_HAWB-1_INV_1__99.pdf')
  assert.throws(() => exportPdfFileName({ ...job, EXPORT_INDEX: null }), /reservation/)
  assert.match(EmailSettingsSQL.enqueuePublishedPublication(), /J\.WORKFLOW = 'COMBINATION'/)
  assert.match(EmailSettingsSQL.queuedItemCount(), /J\.WORKFLOW = 'COMBINATION'/)
  assert.match(EmailSettingsSQL.digestItems(), /J\.WORKFLOW = 'COMBINATION'/)
})

test('export entry filenames, headings and labelled Status 04 are recognized by the shared editor', () => {
  assert.equal(detectDocumentFileName('Export Entry.pdf').categoryId, 1)
  assert.equal(classifyDocumentHeadings(['EXPORT DECLARATION']).categoryId, 1)
  assert.equal(classifyDocumentHeadings(['ใบขนสินค้าขาออก']).categoryId, 1)
  assert.equal(hasConfirmedStatus04(['EXPORT DECLARATION STATUS: 04']), true)
  assert.equal(hasConfirmedStatus04(['EXPORT DECLARATION STATUS: 02']), false)
})

test('reserved export drafts complete, revise, cancel and restore a real shared PDF without import numbering or email', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'merge-pdf-export-test-'))
  const oldDirectory = process.env.MERGE_PDF_OUTPUT_DIR
  process.env.MERGE_PDF_OUTPUT_DIR = directory
  t.after(async () => {
    if (oldDirectory === undefined) delete process.env.MERGE_PDF_OUTPUT_DIR
    else process.env.MERGE_PDF_OUTPUT_DIR = oldDirectory
    // Only remove this test's verified, freshly allocated temporary directory.
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(directory).startsWith('merge-pdf-export-test-'))
    await rm(directory, { recursive: true, force: true })
  })
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['FIRST', 'SECOND', 'THIRD']) pdf.addPage([600, 800]).drawText(label, { x: 20, y: 300, font })
  const sourceBytes = Buffer.from(await pdf.save())
  const job: JobSummary = {
    JOB_ID: 1,
    WORKFLOW: 'EXPORT',
    INUSE: 1,
    JOB_CODE: 'reserved-uuid',
    JOB_TITLE: 'E26-12879',
    JOB_REFERENCE: 'INV-1',
    HAWB_OVERRIDE: null,
    STATUS: 'DRAFT',
    ROW_VERSION: 1,
    REVISION_NO: 0,
    UPDATE_DATE: '',
    UPDATE_BY: 'TEST',
    DOCUMENT_COUNT: 1,
    PAGE_COUNT: 3,
    EXPORT_INDEX: 'E26-12879',
    EXPORT_HAWB: 'HAWB-1',
    EXPORT_INVOICE: 'INV-1',
  }
  const pages: PageSummary[] = [1, 2, 4].map((category, index) => ({
    PAGE_ID: index + 1,
    DOCUMENT_ID: 1,
    SOURCE_PAGE_NUMBER: index + 1,
    CATEGORY_ID: category,
    ROTATION_DEGREES: 0,
    DESKEW_DEGREES: 0,
    SORT_ORDER: index + 1,
    CLASSIFICATION_SOURCE: 'USER',
    CLASSIFICATION_CONFIDENCE: null,
    DESCRIPTION: null,
    EDITOR_ANNOTATIONS: [],
  }))
  const documents: DocumentSummary[] = [
    {
      DOCUMENT_ID: 1,
      JOB_ID: 1,
      CATEGORY_ID: 1,
      CATEGORY_NAME: 'Export entry',
      ORIGINAL_FILE_NAME: 'source.pdf',
      SOURCE_TYPE: 'PDF',
      PDF_PAGE_COUNT: 3,
      ENTRY_STATUS_CODE: '04',
      ENTRY_STATUS_SOURCE: 'USER',
      DESCRIPTION: null,
      UPLOAD_ORDER: 1,
    },
  ]
  type Publication = {
    PUBLICATION_ID: number
    PUBLICATION_VERSION: number
    STATUS: string
    OUTPUT_FILE_NAME: string
    NETWORK_PATH: string | null
    OUTPUT_PDF_BYTES: Buffer
    OUTPUT_SHA256: Buffer
  }
  const publications: Publication[] = []
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work({} as PoolConnection))
  t.mock.method(repo, 'getJob', async () => (job.INUSE ? { ...job } : undefined))
  t.mock.method(repo, 'lockJob', async () => (job.INUSE ? { ...job } : undefined))
  t.mock.method(repo, 'getDocuments', async () => documents)
  t.mock.method(repo, 'getPages', async () => pages)
  t.mock.method(repo, 'getPublications', async () => publications)
  t.mock.method(ExportRecordDataService, 'byJob', async () => undefined)
  t.mock.method(repo, 'getAllPdfBytes', async () => [{ DOCUMENT_ID: 1, NORMALIZED_PDF_BYTES: sourceBytes }])
  t.mock.method(repo, 'getPendingPublication', async () => undefined)
  t.mock.method(repo, 'getRequiredCategoryIds', async () => [1, 2, 4])
  t.mock.method(repo, 'getEnabledCategoryIds', async () => new Set([1, 2, 4]))
  t.mock.method(repo, 'countActiveDocumentPages', async () => 3)
  t.mock.method(repo, 'reorderPages', async () => undefined)
  t.mock.method(repo, 'getLatestPublished', async () => publications.find((row) => row.STATUS === 'PUBLISHED'))
  t.mock.method(repo, 'allocateNextPublicationVersion', async () => publications.length + 1)
  t.mock.method(repo, 'insertPublication', async (_conn: unknown, _id: number, version: number, name: string, bytes: Buffer, hash: Buffer, _count: number, networkPath: string) => {
    publications.unshift({
      PUBLICATION_ID: version,
      PUBLICATION_VERSION: version,
      STATUS: 'PENDING',
      OUTPUT_FILE_NAME: name,
      NETWORK_PATH: networkPath,
      OUTPUT_PDF_BYTES: bytes,
      OUTPUT_SHA256: hash,
    })
    return version
  })
  t.mock.method(repo, 'finishPublication', async (_conn: unknown, _id: number, publicationId: number, networkPath: string | null) => {
    const row = publications.find((item) => item.PUBLICATION_ID === publicationId)!
    row.STATUS = networkPath ? 'PUBLISHED' : 'FAILED'
    row.NETWORK_PATH = networkPath
    job.STATUS = networkPath ? 'COMPLETED' : 'DRAFT'
    job.ROW_VERSION++
    job.REVISION_NO++
    job.LAST_COMPLETED_AT = networkPath ? '2026-12-03' : null
  })
  t.mock.method(repo, 'assignImportCode', () => {
    throw new Error('Must keep the reserved export index')
  })
  t.mock.method(repo, 'updateJob', () => {
    throw new Error('Must keep the imported identity')
  })
  t.mock.method(EmailDigestService, 'enqueuePublishedPublication', () => {
    throw new Error('Export must not enqueue email')
  })
  t.mock.method(EmailDigestService, 'cancelJobQueue', () => {
    throw new Error('Export must not access email')
  })
  const completed = await exportWork(() => MergePdfService.complete(1, 1, { title: 'ignored', reference: 'ignored' }))
  assert.equal(completed.job.STATUS, 'COMPLETED')
  const destination = path.join(directory, 'E26-12879_HAWB-1_INV-1.pdf')
  const output = await readFile(destination)
  assert.equal((await PDFDocument.load(output)).getPageCount(), 3)
  const task = await loadPdfJs(output)
  try {
    const pdf = await task.promise
    const content = await (await pdf.getPage(1)).getTextContent()
    const text = content.items.flatMap((item) => ('str' in item ? [item.str] : [])).join(' ')
    assert.match(text, /E26-12879/)
    assert.doesNotMatch(text, /reserved-uuid/)
  } finally {
    await task.destroy()
  }
  await exportWork(() =>
    MergePdfService.completeEditor(1, job.ROW_VERSION, {
      pages,
      documents: documents.map((doc) => ({ ...doc, ENTRY_STATUS_CODE: '04' as const, ENTRY_STATUS_SOURCE: 'USER' as const })),
      uploads: [],
    })
  )
  assert.equal(publications[0].OUTPUT_FILE_NAME, 'E26-12879_HAWB-1_INV-1.pdf')
  assert.equal(publications[0].PUBLICATION_VERSION, 2)
  t.mock.method(repo, 'getDeletionPublications', async () => publications)
  t.mock.method(repo, 'softDeleteJob', async () => {
    job.INUSE = 0
    job.ROW_VERSION++
  })
  t.mock.method(repo, 'restoreJob', async () => {
    job.INUSE = 1
    job.ROW_VERSION++
  })
  await exportWork(() => MergePdfService.deleteJob(1, job.ROW_VERSION))
  await assert.rejects(readFile(destination), /ENOENT/)
  const restored = await exportWork(() => MergePdfService.restoreJob(1, job.ROW_VERSION))
  assert.equal(restored.job.INUSE, 1)
  assert.deepEqual(await readFile(destination), publications[0].OUTPUT_PDF_BYTES)
})

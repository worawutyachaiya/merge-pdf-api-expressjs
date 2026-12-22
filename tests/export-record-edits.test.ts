import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import * as XLSX from 'xlsx'
import type { PoolConnection } from 'mysql2/promise'
import { MySQLExecute } from '../src/businessData/dbExecute'
import { withAuditActor, getAuditEmployeeCode } from '../src/_workspace/services/merge-pdf/AuditActor'
import { withDocumentWorkflow } from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { effectiveExportInvoices, exportInvoiceChanges } from '../src/_workspace/services/merge-pdf/ExportRecordOverrides'
import { reserveExportRecord, exportRecordInvoices } from '../src/_workspace/services/merge-pdf/ExportRecordGrouping'
import { readExportRecordWorkbook } from '../src/_workspace/services/merge-pdf/ExportRecordWorkbook'
import { ExportRecordDataService } from '../src/_workspace/services/merge-pdf/ExportRecordDataService'
import { ExportRecordImportService, exportIdentityHash } from '../src/_workspace/services/merge-pdf/ExportRecordImportService'
import { MergePdfService } from '../src/_workspace/services/merge-pdf/MergePdfService'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { createMergePdfRouter } from '../src/_workspace/routes/merge-pdf/MergePdfRoutes'
import { RecordRevisionSQL } from '../src/_workspace/sql/merge-pdf/RecordRevisionSQL'
import { MergePdfSQL } from '../src/_workspace/sql/merge-pdf/MergePdfSQL'
import { exportPdfFileName } from '../src/_workspace/services/merge-pdf/ExportPublication'
import type { ExistingExportRecord, ExportRecordInvoice, ExportRecordSnapshot } from '../src/_workspace/types/merge-pdf/ExportRecord'
import type { JobSummary } from '../src/_workspace/types/merge-pdf/MergePdf'

const work = <T>(callback: () => T) => withDocumentWorkflow('EXPORT', () => withAuditActor('TEST', callback))
const invoices = (...names: string[]): ExportRecordInvoice[] =>
  names.map((number, i) => ({
    number,
    date: '2026-12-01',
    firstRow: i + 2,
    rowCount: 1,
  }))
const numbers = (values: ExportRecordInvoice[]) => values.map((invoice) => invoice.number)
const workbook = (names = ['A', 'B', 'C']) => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([['No.', 'HAWB', 'Invoice no.', 'Inv Date'], ...names.map((name, i) => [i ? null : 1, i ? null : 'SOURCE-HAWB', name, '2026-12-01'])]),
    'Export Record'
  )
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

// SQL layout may vary; these repository mocks inspect statement structure.
const compactSql = (sql: string) => sql.replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim()

test('manual additions merge with new Excel invoices without freezing the set or duplicating D', () => {
  const changes = exportInvoiceChanges(invoices('A', 'B', 'C'), ['A', 'B', 'C', 'D'], [], [])
  assert.deepEqual(changes, { additions: ['D'], removals: [] })
  const latest = invoices('A', 'B', 'C', 'D', 'E')
  const effective = effectiveExportInvoices(latest, changes.additions, changes.removals)
  assert.deepEqual(numbers(effective), ['A', 'B', 'C', 'D', 'E'])
  assert.equal(effective[3].firstRow, latest[3].firstRow)
  const absent = effectiveExportInvoices(invoices('A', 'B', 'C', 'E'), changes.additions, [])
  assert.deepEqual(numbers(absent), ['A', 'B', 'C', 'E', 'D'])
  assert.equal(absent.at(-1)?.date, '2026-12-01')
})

test('manual exclusions and renames persist; editing again and resetting use the latest Excel source', () => {
  const changes = exportInvoiceChanges(invoices('A', 'B', 'C'), ['A', 'Z', 'D'], [], [])
  assert.deepEqual(changes, { additions: ['Z', 'D'], removals: ['B', 'C'] })
  assert.deepEqual(numbers(effectiveExportInvoices(invoices('A', 'B', 'C', 'D', 'E'), changes.additions, changes.removals)), ['A', 'D', 'E', 'Z'])
  const retained = exportInvoiceChanges(invoices('A', 'C', 'D', 'E'), ['A', 'D', 'E', 'Z'], changes.additions, changes.removals)
  assert.ok(retained.removals.includes('B'))
  assert.ok(retained.additions.includes('D'))
  assert.deepEqual(numbers(effectiveExportInvoices(invoices('A', 'B', 'C', 'D', 'E'), [], [])), ['A', 'B', 'C', 'D', 'E'])
  assert.throws(() => exportInvoiceChanges(invoices('A'), ['A', 'a'], [], []), /duplicated/)
  assert.deepEqual(numbers(effectiveExportInvoices(invoices('A', 'B'), ['a'], [])), ['a', 'B'])
})

test('draft metadata saves preserve workbook identity, index and PDFs, revise employee audit and reset fields independently', async (t) => {
  const source = reserveExportRecord(readExportRecordWorkbook(workbook())).reservations[0]
  const original = JSON.stringify(source.data)
  let record: ExportRecordSnapshot = {
    INDEX_CODE: source.index,
    HAWB: source.hawb,
    SOURCE_HAWB: source.hawb,
    HAWB_OVERRIDE: null,
    INVOICE_NO: source.invoice,
    INVOICES: source.invoices,
    SOURCE_INVOICES: source.invoices,
    INVOICE_ADDITIONS: [],
    INVOICE_REMOVALS: [],
    SOURCE_DATA: source.data,
    SOURCE_FILE_NAME: 'record.xlsx',
    SOURCE_SHEET_NAME: 'Export Record',
    REVISION_NO: 1,
    CREATE_BY: 'ORIGINAL',
    UPDATE_BY: 'ORIGINAL',
    CREATE_DATE: '2026-12-01',
    UPDATE_DATE: '2026-12-01',
  }
  const job = {
    JOB_ID: 1,
    WORKFLOW: 'EXPORT',
    STATUS: 'DRAFT',
    ROW_VERSION: 1,
    INUSE: 1,
    EXPORT_INDEX: source.index,
    EXPORT_HAWB: source.hawb,
    EXPORT_INVOICE: source.invoice,
  } as JobSummary
  let edits = 0
  const connection = {} as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (callback: (conn: PoolConnection) => unknown) => callback(connection))
  t.mock.method(repo, 'lockJob', async () => ({ ...job }))
  t.mock.method(repo, 'getJob', async () => ({ ...job }))
  t.mock.method(repo, 'getDocuments', async () => [])
  t.mock.method(repo, 'getPages', async () => [])
  t.mock.method(repo, 'getPublications', async () => [])
  t.mock.method(ExportRecordDataService, 'byJob', async () => record)
  t.mock.method(ExportRecordDataService, 'revise', async (conn: PoolConnection, id: number, changes: Record<string, unknown>, actor: string) => {
    assert.equal(conn, connection)
    assert.equal(id, 1)
    assert.equal(actor, 'TEST')
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.equal(Object.hasOwn(changes, 'SOURCE_DATA'), false)
    assert.equal(Object.hasOwn(changes, 'HAWB'), false)
    assert.equal(Object.hasOwn(changes, 'INDEX_CODE'), false)
    const additions = changes.INVOICE_ADDITIONS ? (JSON.parse(changes.INVOICE_ADDITIONS as string) as string[]) : []
    const removals = changes.INVOICE_REMOVALS ? (JSON.parse(changes.INVOICE_REMOVALS as string) as string[]) : []
    const hawb = changes.HAWB_OVERRIDE as string | null
    assert.deepEqual(changes.IDENTITY_SHA256, exportIdentityHash({ index: source.index, hawb: hawb ?? source.hawb }))
    record = {
      ...record,
      HAWB_OVERRIDE: hawb,
      HAWB: hawb ?? source.hawb,
      INVOICE_ADDITIONS: additions,
      INVOICE_REMOVALS: removals,
      INVOICE_NO: changes.INVOICE_NO as string,
      INVOICES: effectiveExportInvoices(record.SOURCE_INVOICES, additions, removals),
      REVISION_NO: record.REVISION_NO + 1,
      UPDATE_BY: actor,
    }
    job.EXPORT_HAWB = record.HAWB
    job.EXPORT_INVOICE = record.INVOICE_NO
    edits++
  })
  t.mock.method(repo, 'bumpJob', async () => {
    job.ROW_VERSION++
  })
  t.mock.method(repo, 'getAllPdfBytes', () => {
    throw new Error('Metadata edits must not touch PDFs')
  })
  const result = await work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 1, fields: { hawb: 'CORRECTED', invoices: ['A', 'B', 'C', 'D'] } }))
  assert.equal(result.job.HAWB, 'CORRECTED')
  assert.deepEqual(numbers(result.exportRecord!.INVOICES), ['A', 'B', 'C', 'D'])
  assert.equal(JSON.stringify(record.SOURCE_DATA), original)
  assert.equal(record.CREATE_BY, 'ORIGINAL')
  assert.equal(exportPdfFileName(job), 'E26-0001.pdf')
  await work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 2, fields: { hawb: 'CORRECTED', invoices: ['A', 'B', 'C', 'D'] } }))
  assert.equal(edits, 1)
  await work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 2, fields: { hawb: null } }))
  assert.equal(record.HAWB, 'SOURCE-HAWB')
  assert.deepEqual(record.INVOICE_ADDITIONS, ['D'])
  await work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 3, fields: { invoices: null } }))
  assert.deepEqual(numbers(record.INVOICES), ['A', 'B', 'C'])
  assert.equal(edits, 3)
  await assert.rejects(
    work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 4, fields: { invoices: ['A', 'a'] } })),
    /duplicated/
  )
  t.mock.method(ExportRecordDataService, 'revise', async () => {
    throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })
  })
  await assert.rejects(
    work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 4, fields: { hawb: 'COLLISION' } })),
    (error) => error instanceof Error && 'statusCode' in error && error.statusCode === 409 && error.message.includes('already uses')
  )
  assert.equal(job.ROW_VERSION, 4)
})

test('server rejects Completed, Completing, stale, missing and non-Export edits before changing records', async (t) => {
  const job = { JOB_ID: 1, STATUS: 'COMPLETED', ROW_VERSION: 2 } as JobSummary
  t.mock.method(MySQLExecute, 'withTransaction', async (callback: (conn: PoolConnection) => unknown) => callback({} as PoolConnection))
  t.mock.method(repo, 'lockJob', async () => (job.JOB_ID ? job : undefined))
  const read = t.mock.method(ExportRecordDataService, 'byJob', () => {
    throw new Error('Invalid edits cannot reach records')
  })
  await assert.rejects(
    work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 2, fields: { hawb: 'NEW' } })),
    /Only Draft/
  )
  job.STATUS = 'COMPLETING'
  await assert.rejects(
    work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 2, fields: { hawb: 'NEW' } })),
    /being completed/
  )
  job.STATUS = 'DRAFT'
  await assert.rejects(
    work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 1, fields: { hawb: 'NEW' } })),
    /Reload/
  )
  job.JOB_ID = 0
  await assert.rejects(
    work(() => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 2, fields: { hawb: 'NEW' } })),
    /not found/
  )
  await assert.rejects(
    withDocumentWorkflow('COMBINATION', () => MergePdfService.updateExportRecord({ jobId: 1, rowVersion: 2, fields: { hawb: 'NEW' } })),
    /only in Export/
  )
  assert.equal(read.mock.callCount(), 0)
  assert.doesNotMatch(
    withDocumentWorkflow('COMBINATION', () => MergePdfSQL.getJob()),
    /E\.HAWB_OVERRIDE/
  )
  assert.match(
    withDocumentWorkflow('EXPORT', () => MergePdfSQL.getJob()),
    /COALESCE\(E\.HAWB_OVERRIDE, E\.HAWB\)/
  )
})

test('Excel update matches the same index, replaces a manual HAWB with the Excel value and merges invoices into the same reservation', async (t) => {
  const source = reserveExportRecord(readExportRecordWorkbook(workbook())).reservations[0]
  const saved: ExistingExportRecord = {
    MERGE_PDF_EXPORT_RECORD_ID: 9,
    MERGE_PDF_JOB_ID: 4,
    INDEX_CODE: source.index,
    HAWB: source.hawb,
    HAWB_OVERRIDE: 'CORRECTED',
    INVOICE_NO: 'A, B, C, D',
    INVOICE_ADDITIONS: '["D"]',
    INVOICE_REMOVALS: null,
    SOURCE_DATA: source.data,
    STATUS: 'DRAFT',
    INUSE: 1,
  }
  const writes: { sql: string; values: unknown[] }[] = []
  const conn = {
    query: async (sql: string, values: unknown[]) => {
      sql = compactSql(sql)

      if (sql.startsWith('SELECT')) return [[{ MERGE_PDF_EXPORT_RECORD_ID: 9, REVISION_NO: 2 }]]
      writes.push({ sql, values })
      return [{}]
    },
  } as unknown as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (callback: (conn: PoolConnection) => unknown) => callback(conn))
  t.mock.method(ExportRecordDataService, 'matching', async (identities) => {
    assert.equal(identities[0].hawb, 'SOURCE-HAWB')
    return [saved]
  })
  t.mock.method(ExportRecordDataService, 'insertReservations', () => {
    throw new Error('Must retain the reserved job')
  })
  const bump = t.mock.method(repo, 'bumpJob', async () => undefined)
  const updated = workbook(['A', 'B', 'C', 'D', 'E'])
  assert.equal((await work(() => ExportRecordImportService.preview({ fileName: 'updated.xlsx', bytes: updated }))).duplicateCount, 1)
  assert.equal((await work(() => ExportRecordImportService.import({ fileName: 'updated.xlsx', bytes: updated }))).existing, 1)
  assert.equal(writes.length, 0)
  const imported = await work(() => ExportRecordImportService.import({ fileName: 'updated.xlsx', bytes: updated, updateExistingDrafts: true }))
  assert.equal(imported.created, 0)
  assert.equal(imported.updated, 1)
  assert.equal(bump.mock.callCount(), 1)
  const replacement = writes.find((write) => write.sql.includes('INSERT INTO MERGE_PDF_EXPORT_RECORD'))!
  assert.ok(replacement.values.includes('A, B, C, D, E'))
  assert.ok(replacement.values.some((value) => Buffer.isBuffer(value) && value.equals(exportIdentityHash({ index: source.index }))))
  // UAT (ข): HAWB จาก Excel เป็นค่าล่าสุด จึงล้าง HAWB ที่แก้ในระบบ (CORRECTED)
  assert.deepEqual(replacement.values.slice(0, 2), ['SOURCE-HAWB', null])
  assert.ok(!replacement.values.includes('CORRECTED'))
  assert.ok(replacement.values.includes('TEST'))
  assert.equal(saved.HAWB, 'SOURCE-HAWB')
})

test('record reads combine manual edits while preserving every original Excel row; revision SQL copies override fields', async (t) => {
  const source = reserveExportRecord(readExportRecordWorkbook(workbook())).reservations[0]
  t.mock.method(MySQLExecute, 'queryParams', async () => [
    { SOURCE_DATA: JSON.stringify(source.data), HAWB: 'CORRECTED', SOURCE_HAWB: source.hawb, INVOICE_ADDITIONS: '["D"]', INVOICE_REMOVALS: '["B"]' },
  ])
  const result = (await ExportRecordDataService.byJob(1))!
  assert.deepEqual(numbers(result.INVOICES), ['A', 'C', 'D'])
  assert.deepEqual(numbers(result.SOURCE_INVOICES), ['A', 'B', 'C'])
  assert.deepEqual(result.SOURCE_DATA, source.data)
  assert.deepEqual(exportRecordInvoices(result.SOURCE_DATA), source.invoices)
  const revision = RecordRevisionSQL.insertReplacement('MERGE_PDF_EXPORT_RECORD', [{ MERGE_PDF_EXPORT_RECORD_ID: 1, REVISION_NO: 1 }], { INVOICE_NO: 'A, C, D' }, 'TEST')
  assert.match(compactSql(revision.sql), /HAWB_OVERRIDE/)
  assert.match(compactSql(revision.sql), /INVOICE_ADDITIONS, INVOICE_REMOVALS/)
  assert.match(compactSql(revision.sql), /REVISION_NO \+ 1/)
})

test('metadata endpoint is Export-only, validates inputs and requires audit actor', async (t) => {
  const app = express()
  app.use(express.json())
  app.use('/export', createMergePdfRouter('EXPORT'))
  app.use('/import', createMergePdfRouter('COMBINATION'))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const root = `http://127.0.0.1:${address.port}`
  const call = (body: unknown, menu = 'export') =>
    fetch(`${root}/${menu}/jobs/1/export-record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const update = t.mock.method(MergePdfService, 'updateExportRecord', async ({ jobId: id, rowVersion, fields }) => {
    assert.equal(id, 1)
    assert.equal(rowVersion, 2)
    assert.equal(getAuditEmployeeCode(), 'TEST')
    assert.deepEqual(fields.invoices, ['A', 'D'])
    return {} as Awaited<ReturnType<typeof MergePdfService.updateExportRecord>>
  })
  assert.equal((await call({ rowVersion: 2, hawb: 'NEW' })).status, 401)
  for (const values of [{ invoices: [] }, { invoices: ['A,B'] }, { hawb: '' }, { rowVersion: 0 }, { invoices: ['A\nB'] }, {}])
    assert.equal((await call({ rowVersion: 2, UPDATE_BY: 'TEST', ...values })).status, 400)
  assert.equal((await call({ rowVersion: 2, UPDATE_BY: 'TEST', hawb: 'NEW' }, 'import')).status, 404)
  assert.equal((await call({ rowVersion: 2, UPDATE_BY: 'TEST', invoices: ['A', 'D'] })).status, 200)
  assert.equal(update.mock.callCount(), 1)
})

test('UAT: a changed HAWB in Excel updates the HAWB of the same index instead of creating a duplicate index', async (t) => {
  // ข้อมูลสมมติ: ระบบมี E26-0001 กับ HAWB เดิม ส่วน Excel ใหม่เปลี่ยน HAWB ของ No 1
  const source = reserveExportRecord(readExportRecordWorkbook(workbook(['A']))).reservations[0]
  const saved: ExistingExportRecord = {
    MERGE_PDF_EXPORT_RECORD_ID: 9,
    MERGE_PDF_JOB_ID: 4,
    INDEX_CODE: 'E26-0001',
    HAWB: 'OLD-HAWB',
    HAWB_OVERRIDE: 'MANUAL-HAWB',
    INVOICE_NO: 'A',
    INVOICE_ADDITIONS: null,
    INVOICE_REMOVALS: null,
    SOURCE_DATA: {
      ...source.data,
      rows: source.data.rows.map((row) => ({ ...row, cells: row.cells.map((cell, i) => (i === 1 && cell ? { ...cell, value: 'OLD-HAWB', text: 'OLD-HAWB' } : cell)) })),
    },
    STATUS: 'DRAFT',
    INUSE: 1,
  }
  const writes: { sql: string; values: unknown[] }[] = []
  const conn = {
    query: async (sql: string, values: unknown[]) => {
      sql = compactSql(sql)
      if (sql.startsWith('SELECT')) return [[{ MERGE_PDF_EXPORT_RECORD_ID: 9, REVISION_NO: 2 }]]
      writes.push({ sql, values })
      return [{}]
    },
  } as unknown as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (callback: (conn: PoolConnection) => unknown) => callback(conn))
  t.mock.method(ExportRecordDataService, 'matching', async (identities: { index: string; hawb: string }[]) => {
    // ต้องส่ง Index ไปค้นด้วย ไม่งั้นหา record ที่ HAWB เปลี่ยนไม่เจอ
    assert.deepEqual(
      identities.map(({ index, hawb }) => [index, hawb]),
      [['E26-0001', 'SOURCE-HAWB']]
    )
    return [saved]
  })
  const insert = t.mock.method(ExportRecordDataService, 'insertReservations', async () => undefined)
  t.mock.method(repo, 'bumpJob', async () => undefined)
  const preview = await work(() => ExportRecordImportService.preview({ fileName: 'changed.xlsx', bytes: workbook(['A']) }))
  assert.equal(preview.duplicateCount, 1)
  assert.equal(preview.newCount, 0)
  assert.equal(preview.drafts[0].index, 'E26-0001')
  const result = await work(() => ExportRecordImportService.import({ fileName: 'changed.xlsx', bytes: workbook(['A']), updateExistingDrafts: true }))
  assert.equal(result.updated, 1)
  assert.equal(result.created, 0)
  assert.equal(insert.mock.callCount(), 0)
  const replacement = writes.find((write) => write.sql.includes('INSERT INTO MERGE_PDF_EXPORT_RECORD'))!
  assert.deepEqual(replacement.values.slice(0, 2), ['SOURCE-HAWB', null])
  assert.ok(replacement.values.some((value) => Buffer.isBuffer(value) && value.equals(exportIdentityHash({ index: 'E26-0001' }))))
})

test('UAT: one index with two HAWBs in the same Excel is rejected; the same No in another year is a different index', () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([
      ['No', 'HAWB', 'Invoice no.', 'Inv Date'],
      [5, 'HAWB-A', 'INV-1', '2026-12-01'],
      [5, 'HAWB-B', 'INV-2', '2026-12-01'],
      [5, 'HAWB-C', 'INV-3', '2027-01-02'],
      [6, 'HAWB-D', 'INV-4', '2026-12-01'],
    ]),
    'Export Record'
  )
  const { reservations, issues } = reserveExportRecord(readExportRecordWorkbook(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer))
  assert.deepEqual(
    reservations.map((row) => [row.index, row.hawb]),
    [
      ['E27-0005', 'HAWB-C'],
      ['E26-0006', 'HAWB-D'],
    ]
  )
  assert.deepEqual(
    issues.map((issue) => issue.rowNumber),
    [2, 3]
  )
  assert.ok(issues.every((issue) => /E26-0005 .*HAWB-A, HAWB-B/.test(issue.message)))
})

test('UAT: the identity hash depends on the index only', () => {
  assert.ok(exportIdentityHash({ index: 'E26-0001' }).equals(exportIdentityHash({ index: 'E26-0001' })))
  assert.ok(!exportIdentityHash({ index: 'E26-0001' }).equals(exportIdentityHash({ index: 'E26-0002' })))
})

test("the migration formula CONCAT('[\"', INDEX_CODE, '\"]') matches the API identity hash", async () => {
  const { createHash } = await import('node:crypto')
  const { readFile } = await import('node:fs/promises')
  const migration = await readFile(new URL('../src/_workspace/sql/merge-pdf/migrations/20261222_export_identity_by_index.sql', import.meta.url), 'utf8')
  assert.match(migration, /UNHEX\(SHA2\(CONCAT\('\["', INDEX_CODE, '"\]'\), 256\)\)/)
  for (const index of ['E26-0001', 'E26-10000', 'E26-12879']) assert.ok(createHash('sha256').update(`["${index}"]`).digest().equals(exportIdentityHash({ index })), index)
})

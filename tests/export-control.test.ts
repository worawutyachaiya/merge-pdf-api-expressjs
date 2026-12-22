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
import { groupExportRecord, isExportIndex, reserveExportRecord } from '../src/_workspace/services/merge-pdf/ExportRecordGrouping'
import { exportIdentityHash, ExportRecordImportService } from '../src/_workspace/services/merge-pdf/ExportRecordImportService'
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
import type { ExistingExportRecord } from '../src/_workspace/types/merge-pdf/ExportRecord'

const exportWork = <T>(work: () => T) => withDocumentWorkflow('EXPORT', () => withAuditActor('TEST', work))
const reservationSource = (amount = 1, invalidDate = false, extraInvoice = false, secondInvoiceDate: string | null = '2026-12-01') => {
  const workbook = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ['File no.', 'No.', 'HAWB', 'Invoice no.', 'Ship Date', 'Items', '', 'Amount', 'Inv Date'],
    [27, 879, 'HAWB-1', 'INV-1', '2027-01-01', 'Item 1', 'extra', amount, invalidDate ? 'invalid' : '2026-12-01'],
    [null, null, null, null, null, 'Item 2', null, 2],
    [null, 879, null, 'INV-2', null, 'Item 3', null, 3, secondInvoiceDate],
    [26, 880, 'HAWB-2', 'INV-1', '2026-12-02', 'Item 4', null, 4, '2026-12-02'],
  ])
  // Formula errors outside real records must not become cargo in the last draft.
  sheet.H6 = { t: 'e', v: 23, f: '#REF!' }
  sheet['!ref'] = 'A1:I6'
  if (extraInvoice) {
    XLSX.utils.sheet_add_aoa(sheet, [[26, 879, 'HAWB-1', 'INV-3', null, 'Extra invoice', null, 5, '2026-12-01']], { origin: 'A7' })
  }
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

// SQL layout may vary; these repository mocks inspect statement structure.
const compactSql = (sql: string) => sql.replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim()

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

test('rejects a workbook without any sheet that has the identity headers', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['No']]), 'Other')
  assert.throws(() => readExportRecordWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })), /No sheet has No, HAWB and Invoice no\./)
  workbook.SheetNames[0] = 'Export Record'
  workbook.Sheets['Export Record'] = workbook.Sheets.Other
  assert.throws(() => readExportRecordWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })), /column headers/)
})

const identitySheet = (hawb: string) =>
  XLSX.utils.aoa_to_sheet([
    ['No', 'HAWB', 'Invoice no.', 'Inv Date'],
    [1, hawb, 'INV-1', '2026-12-01'],
  ])
const write = (workbook: XLSX.WorkBook) => XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer

test('reads a sheet with any name when it is the only one with the identity headers', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['notes']]), 'Notes')
  XLSX.utils.book_append_sheet(workbook, identitySheet('H-1'), 'ธันวาคม 2026')
  const result = readExportRecordWorkbook(write(workbook))
  assert.equal(result.sheetName, 'ธันวาคม 2026')
  assert.equal(result.rows[0].cells[1]?.value, 'H-1')
})

test('a sheet named Export Record wins over other sheets with the headers', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, identitySheet('FROM-OTHER'), 'Copy')
  XLSX.utils.book_append_sheet(workbook, identitySheet('FROM-NAMED'), 'export record')
  const result = readExportRecordWorkbook(write(workbook))
  assert.equal(result.sheetName, 'export record')
  assert.equal(result.rows[0].cells[1]?.value, 'FROM-NAMED')
})

test('several unnamed sheets with the headers are rejected instead of guessing', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, identitySheet('A'), 'Sheet A')
  XLSX.utils.book_append_sheet(workbook, identitySheet('B'), 'Sheet B')
  assert.throws(() => readExportRecordWorkbook(write(workbook)), /Several sheets .*Sheet A, Sheet B/)
})

test('hidden sheets are ignored when looking for the headers', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, identitySheet('HIDDEN'), 'Old data')
  XLSX.utils.book_append_sheet(workbook, identitySheet('VISIBLE'), 'Data')
  workbook.Workbook = { Sheets: [{ Hidden: 1 }, { Hidden: 0 }] }
  const result = readExportRecordWorkbook(write(workbook))
  assert.equal(result.sheetName, 'Data')
  // ถ้ามีแต่ sheet ที่ซ่อน ถือว่าไม่เจอ
  const onlyHidden = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(onlyHidden, identitySheet('HIDDEN'), 'Old data')
  onlyHidden.Workbook = { Sheets: [{ Hidden: 1 }] }
  assert.throws(() => readExportRecordWorkbook(write(onlyHidden)), /No sheet has/)
})

test('an empty workbook sheet is rejected', () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([]), 'Export Record')
  assert.throws(() => readExportRecordWorkbook(write(workbook)), /empty|column headers/)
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
  assert.match(compactSql(retired.sql), /\(MERGE_PDF_CATEGORY_ID, WORKFLOW, REVISION_NO\) IN/)
  assert.deepEqual(retired.params, ['TEST', 1, 'EXPORT', 3])
  const replacement = RecordRevisionSQL.insertReplacement('MERGE_PDF_CATEGORY', rows, { SORT_ORDER: 2 }, 'TEST')
  assert.match(compactSql(replacement.sql), /SELECT MERGE_PDF_CATEGORY_ID, WORKFLOW,/)
  assert.deepEqual(replacement.params, [2, 'TEST', 1, 'EXPORT', 3])
})

test('export cannot accidentally allocate an import index or edit the imported identity', async () => {
  await withDocumentWorkflow('EXPORT', async () => {
    await assert.rejects(MergePdfService.create({ title: '', reference: null }), /Import Export Record/)
    await assert.rejects(MergePdfService.create({ title: '', reference: null, year: '2026', jobCode: 'I26-0001' }), /Import Export Record/)
    await assert.rejects(MergePdfService.nextCode({}), /reserved from Export Record/)
    await assert.rejects(MergePdfService.updateHawb({ jobId: 1, rowVersion: 1, hawb: 'changed' }), /imported Export Record identity/)
  })
})

test('reserves one annual draft for each No and HAWB containing all invoices and source rows', () => {
  const workbook = readExportRecordWorkbook(reservationSource())
  const { reservations, issues } = reserveExportRecord(workbook)
  assert.deepEqual(issues, [])
  assert.deepEqual(
    reservations.map((row) => [row.index, row.hawb, row.invoice, row.data.rows.length]),
    [
      ['E26-0879', 'HAWB-1', 'INV-1, INV-2', 3],
      ['E26-0880', 'HAWB-2', 'INV-1', 1],
    ]
  )
  assert.equal(reservations[0].data.shipmentRow?.cells[6]?.value, 'extra')
  assert.equal(reservations[0].data.rows[1].cells[5]?.text, 'Item 2')
  assert.equal(reservations[1].data.rows.length, 1)
  assert.deepEqual(reservations[0].invoices, [
    { number: 'INV-1', date: '2026-12-01', firstRow: 2, rowCount: 2 },
    { number: 'INV-2', date: '2026-12-01', firstRow: 4, rowCount: 1 },
  ])
  assert.equal(workbook.columns.length, 9)
})

test('a missing identity does not inherit the preceding shipment and invalid dates stop import', async () => {
  const workbook = readExportRecordWorkbook(reservationSource())
  workbook.rows[3].cells[2] = null
  assert.ok(groupExportRecord(workbook).issues.some((issue) => issue.rowNumber === 5))
  await exportWork(() => assert.rejects(ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(1, true) }), /Inv Date/))
  await withDocumentWorkflow('GENERAL', () => assert.rejects(ExportRecordImportService.preview({ fileName: 'record.xlsx', bytes: reservationSource() }), /Export Control/))
})

test('preview explains each annual index with its own Inv Date and No, including continuation invoices', async (t) => {
  t.mock.method(ExportRecordDataService, 'matching', async () => [])
  const preview = await exportWork(() => ExportRecordImportService.preview({ fileName: 'record.xlsx', bytes: reservationSource() }))
  assert.deepEqual(
    preview.drafts.map((draft) => [draft.index, draft.number, draft.invoiceDate]),
    [
      ['E26-0879', '879', '2026-12-01'],
      ['E26-0880', '880', '2026-12-02'],
    ]
  )

  for (const date1904 of [false, true]) {
    const workbook = XLSX.utils.book_new()
    workbook.Workbook = { WBProps: { date1904 } }
    const sheet = XLSX.utils.aoa_to_sheet([
      ['File no.', 'No.', 'HAWB', 'Invoice no.', 'Inv Date'],
      [26, 1, 'HAWB-JAN', 'INV-JAN', date1904 ? 44567 : 46029],
    ])
    sheet.E2.z = 'dd-mmm-yy'
    XLSX.utils.book_append_sheet(workbook, sheet, 'Export Record')
    const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    const january = await exportWork(() => ExportRecordImportService.preview({ fileName: 'record.xlsx', bytes }))
    assert.deepEqual(january.issues, [])
    assert.equal(january.drafts[0].index, 'E26-0001')
    assert.equal(january.drafts[0].number, '1')
    assert.equal(january.drafts[0].invoiceDate, '2026-01-07')
  }
})

test('reimport does not duplicate drafts; updates revise only opted-in drafts with employee audit', async (t) => {
  const saved = new Map<string, ExistingExportRecord>()
  const revisions: { sql: string; params: unknown[] }[] = []
  let nextJob = 0
  let bumps = 0
  const jobs = new Map<string, number>()
  const connection = {
    query: async (sql: string, params: unknown[]) => {
      sql = compactSql(sql)

      if (sql.startsWith('INSERT INTO MERGE_PDF_JOB')) {
        for (let i = 0; i < params.length; i += 5) {
          assert.deepEqual(params.slice(i + 3, i + 5), ['TEST', 'TEST'])
          jobs.set(params[i] as string, ++nextJob)
        }
        return [{ insertId: 1 }]
      }
      if (sql.startsWith('SELECT MERGE_PDF_JOB_ID AS JOB_ID')) return [[...params].reverse().map((code) => ({ JOB_ID: jobs.get(code as string), JOB_CODE: code }))]
      if (sql.startsWith('INSERT INTO MERGE_PDF_EXPORT_RECORD') && sql.includes('VALUES')) {
        for (let i = 0; i < params.length; i += 13) {
          const values = params.slice(i, i + 13)
          assert.deepEqual(values.slice(-2), ['TEST', 'TEST'])
          const jobId = values[0] as number
          saved.set((values[4] as Buffer).toString('hex'), {
            MERGE_PDF_EXPORT_RECORD_ID: jobId,
            MERGE_PDF_JOB_ID: jobId,
            INDEX_CODE: values[1] as string,
            HAWB: values[2] as string,
            INVOICE_NO: values[3] as string,
            SOURCE_DATA: JSON.parse(values[8] as string),
            STATUS: 'DRAFT',
            INUSE: 1,
          })
        }
        return [{ affectedRows: params.length / 13 }]
      }
      revisions.push({ sql, params })
      if (sql.startsWith('SELECT')) return [[{ MERGE_PDF_EXPORT_RECORD_ID: params[0], REVISION_NO: 1 }]]
      return [{}]
    },
  } as unknown as PoolConnection
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work(connection))
  t.mock.method(ExportRecordDataService, 'matching', async () => [...saved.values()])
  t.mock.method(repo, 'insertJob', () => {
    throw new Error('Export imports use batched creation')
  })
  t.mock.method(repo, 'assignImportCode', () => {
    throw new Error('Import numbering must never be used')
  })
  t.mock.method(repo, 'bumpJob', async () => {
    bumps++
  })
  const initial = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource() }))
  assert.equal(initial.created, 2)
  const repeated = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource() }))
  assert.equal(repeated.unchanged, 2)
  assert.equal(nextJob, 2)
  assert.equal(bumps, 0)
  const skipped = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(100) }))
  assert.equal(skipped.existing, 1)
  assert.equal(bumps, 0)
  const changed = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(100), updateExistingDrafts: true }))
  assert.equal(changed.updated, 1)
  assert.equal(bumps, 1)
  assert.ok(revisions.some((row) => row.sql.includes('REVISION_NO + 1') && row.params.includes('TEST')))
  const extra = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(1, false, true), updateExistingDrafts: true }))
  assert.equal(extra.created, 0)
  assert.equal(extra.updated, 1)
  assert.equal(nextJob, 2)
  assert.ok(revisions.some((row) => row.params.includes('INV-1, INV-2, INV-3')))
  for (const row of saved.values()) {
    row.STATUS = 'COMPLETED'
  }
  const completed = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(101), updateExistingDrafts: true }))
  assert.equal(completed.completed, 2)
  for (const row of saved.values()) {
    row.INUSE = 0
  }
  const cancelled = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(101), updateExistingDrafts: true }))
  assert.equal(cancelled.cancelled, 2)
  assert.equal(nextJob, 2)
})

test('bulk Export creation stores 965 snapshots with sparse IDs, employee audit and at most 30 SQL calls', async () => {
  const template = reserveExportRecord(readExportRecordWorkbook(reservationSource())).reservations[0]
  const items = Array.from({ length: 965 }, (_, i) => {
    const record = { ...template, index: `E26-${String(i + 1).padStart(4, '0')}`, number: String(i + 1) }
    return { code: `reservation-${i}`, record, hash: exportIdentityHash(record) }
  })
  const byIndex = new Map(items.map((item) => [item.record.index, item]))
  const ids = new Map<string, number>()
  let calls = 0
  let inserted = 0
  const conn = {
    query: async (sql: string, values: unknown[]) => {
      sql = compactSql(sql)

      calls++
      if (sql.startsWith('INSERT INTO MERGE_PDF_JOB')) {
        assert.match(sql, /WORKFLOW, CREATE_BY, UPDATE_BY/)
        assert.match(sql, /'EXPORT'/)
        assert.ok(values.length / 5 <= 100)
        for (let i = 0; i < values.length; i += 5) {
          assert.equal(values[i + 2], 25)
          assert.deepEqual(values.slice(i + 3, i + 5), ['TEST', 'TEST'])
          ids.set(values[i] as string, 10000 + ids.size * 7)
        }
        return [{ insertId: 42 }]
      }
      if (sql.startsWith('SELECT')) {
        assert.match(sql, /WORKFLOW = 'EXPORT' AND IS_CURRENT = 1 AND INUSE = 1/)
        return [[...values].reverse().map((code) => ({ JOB_CODE: code, JOB_ID: ids.get(code as string) }))]
      }
      assert.match(sql, /^INSERT INTO MERGE_PDF_EXPORT_RECORD/)
      assert.doesNotMatch(sql, /IGNORE|ON DUPLICATE/)
      for (let i = 0; i < values.length; i += 13) {
        const row = values.slice(i, i + 13)
        const item = byIndex.get(row[1] as string)!
        assert.equal(row[0], ids.get(item.code))
        assert.equal(row[2], item.record.hawb)
        assert.equal(row[3], item.record.invoice)
        assert.deepEqual(row[4], item.hash)
        assert.equal(row[5], 'record.xlsx')
        assert.deepEqual(row[6], Buffer.alloc(32, 1))
        assert.equal(row[7], 'Export Record')
        assert.deepEqual(JSON.parse(row[8] as string), item.record.data)
        assert.equal(row[9], item.record.invoiceDate)
        assert.equal(row[10], item.record.remark)
        assert.deepEqual(row.slice(11), ['TEST', 'TEST'])
        inserted++
      }
      return [{ affectedRows: values.length / 13 }]
    },
  } as unknown as PoolConnection
  await ExportRecordDataService.insertReservations(conn, items, { fileName: 'record.xlsx', sourceHash: Buffer.alloc(32, 1), actor: 'TEST' })
  assert.equal(inserted, 965)
  assert.ok(calls <= 30, `Expected at most 30 SQL calls, got ${calls}`)
})

test('bulk Export creation limits large payload batches and stops when a parent ID cannot be resolved', async () => {
  const template = reserveExportRecord(readExportRecordWorkbook(reservationSource())).reservations[0]
  const data = {
    ...template.data,
    rows: Array.from({ length: 150 }, (_, i) => ({
      ...template.data.rows[0],
      rowNumber: i + 2,
      cells: template.data.rows[0].cells.map((cell, column) => (column === 5 ? { type: 's', value: 'x'.repeat(2000), text: 'x'.repeat(2000) } : cell)),
    })),
  }
  const items = [1, 2].map((i) => ({ code: `large-${i}`, record: { ...template, data, index: `E26-000${i}` }, hash: Buffer.alloc(32, i) }))
  let insertBatches = 0
  let storedBatches = 0
  const conn = {
    query: async (sql: string, values: unknown[]) => {
      sql = compactSql(sql)

      if (sql.startsWith('INSERT INTO MERGE_PDF_JOB')) {
        insertBatches++
        assert.equal(values.length, 5)
        return [{}]
      }
      if (sql.startsWith('SELECT')) return [values.map((code) => ({ JOB_CODE: code, JOB_ID: code === 'large-1' ? 10 : 20 }))]
      storedBatches++
      return [{}]
    },
  } as unknown as PoolConnection
  const source = { fileName: 'record.xlsx', sourceHash: Buffer.alloc(32), actor: 'TEST' }
  await ExportRecordDataService.insertReservations(conn, items, source)
  assert.equal(insertBatches, 2)
  assert.equal(storedBatches, 2)
  let writes = 0
  const unresolved = {
    query: async (sql: string) => {
      sql = compactSql(sql)

      if (sql.startsWith('INSERT')) {
        writes++
        return [{}]
      }
      return [[]]
    },
  } as unknown as PoolConnection
  await assert.rejects(ExportRecordDataService.insertReservations(unresolved, items.slice(0, 1), source), /resolve a newly reserved/)
  assert.equal(writes, 1)
})

test('annual indexes retain No across months, restart by invoice year and require Inv Date rather than Ship Date', () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([
      ['No', 'HAWB', 'Invoice no.', 'Inv Date', 'Ship Date'],
      [1, 'HAWB-1', 'INV-1', '2026-01-01', '2027-01-01'],
      [1, 'HAWB-1', 'INV-1', '2026-01-01', '2027-02-01'],
      [1, 'HAWB-2027', 'INV-1', '2027-01-01', '2027-02-01'],
      [879, 'HAWB-2', 'INV-2', '2026-02-30', '2026-03-01'],
      [880, 'HAWB-3', 'INV-3', null, '2026-03-01'],
    ]),
    'Export Record'
  )
  const source = readExportRecordWorkbook(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
  const result = reserveExportRecord(source)
  assert.deepEqual(
    result.reservations.map((row) => [row.index, row.data.rows.length]),
    [
      ['E26-0001', 2],
      ['E27-0001', 1],
    ]
  )
  assert.deepEqual(
    result.issues.map((issue) => issue.rowNumber),
    [5, 6]
  )
  assert.ok(result.issues.every((issue) => issue.message.includes('Inv Date')))
  for (const code of ['E26-0001', 'E26-0879', 'E26-10000', 'E26-011', 'E26-12879']) assert.equal(isExportIndex(code), true)
  for (const code of ['I26-0001', 'E26-001', '../E26-0001', 'E26-ABC']) assert.equal(isExportIndex(code), false)
})

test('missing or different invoice dates block the whole import before any writes, including differences within the same month and year', async (t) => {
  const transaction = t.mock.method(MySQLExecute, 'withTransaction', () => {
    throw new Error('Invalid dates must not start a write transaction')
  })
  t.mock.method(ExportRecordDataService, 'matching', async () => [])
  for (const value of [null, '2026-12-02', '2026-11-01', '2027-12-01']) {
    const source = readExportRecordWorkbook(reservationSource())
    source.rows[2].cells[8] = value === null ? null : { type: 's', value, text: value }
    const result = reserveExportRecord(source)
    assert.equal(result.reservations.length, 1)
    assert.equal(result.reservations[0].index, 'E26-0880')
    assert.equal(result.issues.length, 1)
    assert.match(result.issues[0].message, value === null ? /missing for invoice INV-2/ : /values differ/)
    assert.match(result.issues[0].message, /879 \/ HAWB-1/)
    assert.equal(result.issues[0].number, '879')
    assert.equal(result.issues[0].hawb, 'HAWB-1')
    assert.equal(result.issues[0].summary, value === null ? 'Missing Inv Date' : 'Inv Date differs')
    assert.deepEqual(
      result.issues[0].details?.map((detail) => detail.label),
      value === null ? ['INV-2'] : ['2026-12-01', value]
    )
    const bytes = reservationSource(1, false, false, value)
    const preview = await exportWork(() => ExportRecordImportService.preview({ fileName: 'record.xlsx', bytes }))
    assert.equal(preview.issues.length, 1)
    await assert.rejects(
      exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes })),
      /Inv Date/
    )
  }
  assert.equal(transaction.mock.callCount(), 0)
  const source = readExportRecordWorkbook(reservationSource())
  source.rows[0].cells[8] = null
  source.rows[2].cells[8] = null
  assert.equal(reserveExportRecord(source).issues.length, 2)
  const valid = reserveExportRecord(readExportRecordWorkbook(reservationSource()))
  assert.deepEqual(valid.issues, [])
  assert.equal(valid.reservations[0].data.rows[1].cells[8], null)
  const sameDate = readExportRecordWorkbook(reservationSource())
  const serial = (Date.UTC(2026, 11, 1) - Date.UTC(1899, 11, 30)) / 86_400_000
  sameDate.rows[2].cells[8] = { type: 'n', value: serial, text: '01-Dec-26' }
  assert.deepEqual(reserveExportRecord(sameDate).issues, [])
  sameDate.rows[1].cells[8] = { type: 's', value: '2026-12-02', text: '2026-12-02' }
  assert.match(reserveExportRecord(sameDate).issues[0].message, /values differ/)
})

test('document sets retain invoice lists longer than 255 characters and return every invoice in action view', async (t) => {
  const book = XLSX.utils.book_new()
  const invoiceNumbers = Array.from({ length: 18 }, (_, i) => `INVOICE-2026-NUMBER-${String(i + 1).padStart(3, '0')}`)
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([
      ['No', 'HAWB', 'Invoice no.', 'Inv Date', 'Custom detail'],
      ...invoiceNumbers.map((invoice, i) => [i ? null : 1, i ? null : 'HAWB-1', invoice, '2026-12-01', `Cargo ${i}`]),
    ]),
    'Export Record'
  )
  const parsed = reserveExportRecord(readExportRecordWorkbook(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })))
  assert.deepEqual(parsed.issues, [])
  assert.equal(parsed.reservations.length, 1)
  const record = parsed.reservations[0]
  assert.ok(record.invoice.length > 255)
  t.mock.method(MySQLExecute, 'queryParams', async () => [
    {
      INDEX_CODE: record.index,
      HAWB: record.hawb,
      INVOICE_NO: record.invoice,
      SOURCE_DATA: JSON.stringify(record.data),
    },
  ])
  const detail = await exportWork(() => ExportRecordDataService.byJob(1))
  assert.deepEqual(
    detail?.INVOICES.map((invoice) => invoice.number),
    invoiceNumbers
  )
  assert.equal(detail?.SOURCE_DATA.rows.length, 18)
  assert.equal(detail?.SOURCE_DATA.rows[17].cells[4]?.value, 'Cargo 17')
})

test('preview flags duplicates and reimport preserves legacy indexes, including cancelled and completed reservations', async (t) => {
  const records: ExistingExportRecord[] = reserveExportRecord(readExportRecordWorkbook(reservationSource())).reservations.map((record, i) => ({
    MERGE_PDF_EXPORT_RECORD_ID: i + 1,
    MERGE_PDF_JOB_ID: i + 1,
    INDEX_CODE: i === 0 ? 'E27-01879' : record.index,
    HAWB: record.hawb.toLowerCase(),
    INVOICE_NO: record.invoice.toLowerCase(),
    SOURCE_DATA: JSON.stringify(record.data),
    STATUS: i === 1 ? 'COMPLETED' : 'DRAFT',
    INUSE: 1,
  }))
  t.mock.method(ExportRecordDataService, 'matching', async () => records)
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work({} as PoolConnection))
  t.mock.method(repo, 'insertJob', () => {
    throw new Error('Duplicate must not create a job')
  })
  t.mock.method(repo, 'bumpJob', () => {
    throw new Error('Unchanged duplicate must not create a revision')
  })

  const preview = await exportWork(() => ExportRecordImportService.preview({ fileName: 'record.xlsx', bytes: reservationSource() }))
  assert.equal(preview.duplicateCount, 2)
  assert.equal(preview.newCount, 0)
  assert.deepEqual(
    preview.drafts.map((draft) => [draft.index, draft.duplicate, draft.existingStatus]),
    [
      ['E27-01879', true, 'DRAFT'],
      ['E26-0880', true, 'COMPLETED'],
    ]
  )
  const imported = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(), updateExistingDrafts: true }))
  assert.deepEqual(imported, { created: 0, updated: 0, unchanged: 1, existing: 0, completed: 1, cancelled: 0 })
  assert.equal(records[0].INDEX_CODE, 'E27-01879')
  records[1].INUSE = 0
  const cancelled = await exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource(), updateExistingDrafts: true }))
  assert.equal(cancelled.cancelled, 1)
})

test('ambiguous old reservations block preview and import instead of choosing or renumbering a job', async (t) => {
  const record = reserveExportRecord(readExportRecordWorkbook(reservationSource())).reservations[0]
  t.mock.method(ExportRecordDataService, 'matching', async () =>
    [1, 2].map((id) => ({
      MERGE_PDF_EXPORT_RECORD_ID: id,
      MERGE_PDF_JOB_ID: id,
      INDEX_CODE: `E26-0${id}879`,
      HAWB: record.hawb,
      INVOICE_NO: record.invoice,
      SOURCE_DATA: record.data,
      STATUS: 'DRAFT',
      INUSE: 1,
    }))
  )
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => work({} as PoolConnection))
  t.mock.method(repo, 'insertJob', () => {
    throw new Error('Ambiguous reservation must not create a job')
  })
  const preview = await exportWork(() => ExportRecordImportService.preview({ fileName: 'record.xlsx', bytes: reservationSource() }))
  assert.match(preview.issues[0].message, /Multiple existing reservations/)
  await assert.rejects(
    exportWork(() => ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource() })),
    /Multiple existing reservations/
  )
})

test('duplicate lookup scopes current Export revisions and includes cancelled jobs using bound identity parameters', async (t) => {
  // ค้นจาก Index ก่อน แล้วตามด้วย HAWB (ใช้กับ Index รายเดือนแบบเก่า)
  const expected = ['E26-0001', "HAWB'1"]
  const verify = (sql: string, params: unknown[]) => {
    sql = compactSql(sql)

    assert.match(sql, /R\.INUSE = 1 AND R\.IS_CURRENT = 1/)
    assert.match(sql, /J\.WORKFLOW = 'EXPORT' AND J\.IS_CURRENT = 1/)
    assert.doesNotMatch(sql, /J\.INUSE = 1/)
    assert.doesNotMatch(sql, /HAWB'1/)
    assert.deepEqual(params, expected)
  }
  t.mock.method(MySQLExecute, 'queryParams', async (sql: string, params: unknown[]) => {
    sql = compactSql(sql)

    verify(sql, params)
    assert.doesNotMatch(sql, /FOR UPDATE/)
    return []
  })
  const conn = {
    query: async (sql: string, params: unknown[]) => {
      sql = compactSql(sql)

      verify(sql, params)
      assert.match(sql, /FOR UPDATE$/)
      return [[], []]
    },
  } as unknown as PoolConnection
  const identities = [
    { index: 'E26-0001', hawb: "hawb'1" },
    { index: 'E26-0001', hawb: "HAWB'1" },
  ]
  assert.deepEqual(await ExportRecordDataService.matching(identities), [])
  assert.deepEqual(await ExportRecordDataService.matching(identities, conn), [])
})

test('database conflicts report a retry without treating an incomplete import as success', async (t) => {
  t.mock.method(MySQLExecute, 'withTransaction', async () => {
    throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })
  })
  await exportWork(() => assert.rejects(ExportRecordImportService.import({ fileName: 'record.xlsx', bytes: reservationSource() }), /no partial changes/))
})

test('multipart Export Record endpoints retain workflow and require an employee actor before reserving', async (t) => {
  t.mock.method(ExportRecordDataService, 'matching', async () => [])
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
  assert.equal((await preview.json()).ResultOnDb[0].draftCount, 2)
  const missingActor = await fetch(`${root}/export/export-record/import`, { method: 'POST', body: form() })
  assert.equal(missingActor.status, 401)
  t.mock.method(ExportRecordImportService, 'import', async ({ updateExistingDrafts: update }) => {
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

test('UAT: export file names are the index only, whatever the HAWB and invoices are', () => {
  const job = { JOB_ID: 99, EXPORT_INDEX: 'E26-12879', EXPORT_HAWB: 'HAWB-1', EXPORT_INVOICE: 'INV-1' } as JobSummary
  assert.equal(exportPdfFileName(job), 'E26-12879.pdf')
  for (const invoice of ['INV-2', 'INV-1, INV-2', 'INV/1']) assert.equal(exportPdfFileName({ ...job, EXPORT_INVOICE: invoice }), 'E26-12879.pdf')
  assert.equal(exportPdfFileName({ ...job, EXPORT_INDEX: 'E26-0993', EXPORT_HAWB: '8601 0205 1530' }), 'E26-0993.pdf')
  assert.throws(() => exportPdfFileName({ ...job, EXPORT_INDEX: 'E26-0001/..' }), /reservation/)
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
    JOB_TITLE: 'E26-0879',
    JOB_REFERENCE: 'INV-1',
    HAWB_OVERRIDE: null,
    STATUS: 'DRAFT',
    ROW_VERSION: 1,
    REVISION_NO: 0,
    UPDATE_DATE: '',
    UPDATE_BY: 'TEST',
    DOCUMENT_COUNT: 1,
    PAGE_COUNT: 3,
    EXPORT_INDEX: 'E26-0879',
    EXPORT_HAWB: 'HAWB-1',
    EXPORT_INVOICE: 'INV-1, INV-2',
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
  const completed = await exportWork(() => MergePdfService.complete({ jobId: 1, rowVersion: 1, fields: { title: 'ignored', reference: 'ignored' } }))
  assert.equal(completed.job.STATUS, 'COMPLETED')
  const destination = path.join(directory, 'E26-0879.pdf')
  const output = await readFile(destination)
  assert.equal((await PDFDocument.load(output)).getPageCount(), 3)
  const task = await loadPdfJs(output)
  try {
    const pdf = await task.promise
    const content = await (await pdf.getPage(1)).getTextContent()
    const text = content.items.flatMap((item) => ('str' in item ? [item.str] : [])).join(' ')
    assert.match(text, /E26-0879/)
    assert.doesNotMatch(text, /reserved-uuid/)
  } finally {
    await task.destroy()
  }
  await exportWork(() =>
    MergePdfService.completeEditor({
      jobId: 1,
      rowVersion: job.ROW_VERSION,
      changes: {
        pages,
        documents: documents.map((doc) => ({ ...doc, ENTRY_STATUS_CODE: '04' as const, ENTRY_STATUS_SOURCE: 'USER' as const })),
        uploads: [],
      },
    })
  )
  assert.equal(publications[0].OUTPUT_FILE_NAME, 'E26-0879.pdf')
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
  await exportWork(() => MergePdfService.deleteJob({ jobId: 1, rowVersion: job.ROW_VERSION }))
  await assert.rejects(readFile(destination), /ENOENT/)
  const restored = await exportWork(() => MergePdfService.restoreJob({ jobId: 1, rowVersion: job.ROW_VERSION }))
  assert.equal(restored.job.INUSE, 1)
  assert.deepEqual(await readFile(destination), publications[0].OUTPUT_PDF_BYTES)
})

test('the Export Record template is an empty Export Record sheet the importer accepts', async () => {
  const { exportRecordTemplateWorkbook, EXPORT_RECORD_TEMPLATE_HEADERS } = await import('../src/_workspace/services/merge-pdf/ExportRecordTemplate')
  const bytes = await exportRecordTemplateWorkbook()
  const book = XLSX.read(bytes, { type: 'buffer' })
  assert.deepEqual(book.SheetNames, ['Export Record'])
  const rows = XLSX.utils.sheet_to_json<string[]>(book.Sheets['Export Record'], { header: 1, blankrows: false })
  assert.equal(rows.length, 1, 'only the header row, no sample data')
  assert.deepEqual(rows[0], [...EXPORT_RECORD_TEMPLATE_HEADERS])
  assert.equal(EXPORT_RECORD_TEMPLATE_HEADERS.length, 46)
  // importer หา header เจอ และไม่มีแถวข้อมูล
  const parsed = readExportRecordWorkbook(bytes)
  assert.equal(parsed.sheetName, 'Export Record')
  assert.equal(parsed.rows.length, 0)
  assert.deepEqual(parsed.identityColumns, { index: 1, hawb: 2, invoice: 7 })
  // user กรอกข้อมูลตาม template แล้ว import ได้
  const filled = XLSX.read(bytes, { type: 'buffer' })
  const row = EXPORT_RECORD_TEMPLATE_HEADERS.map((header) => ({ No: 5, HAWB: '0012345', 'Invoice no.': 'INV-1', 'Inv Date': '2026-12-01' })[header as 'No'] ?? null)
  XLSX.utils.sheet_add_aoa(filled.Sheets['Export Record'], [row], { origin: 'A2' })
  const { reservations, issues } = reserveExportRecord(readExportRecordWorkbook(XLSX.write(filled, { type: 'buffer', bookType: 'xlsx' }) as Buffer))
  assert.deepEqual(issues, [])
  assert.equal(reservations[0].index, 'E26-0005')
  assert.equal(reservations[0].hawb, '0012345')
})

test('UAT: Download template works without an employee code and only in Oversea', async (t) => {
  const app = express()
  for (const workflow of ['EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC', 'COMBINATION'] as const) app.use(`/${workflow}`, createMergePdfRouter(workflow))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  // ปุ่มในหน้าจอส่ง POST เปล่า ไม่มี UPDATE_BY เพราะไม่ได้แก้ข้อมูล
  const response = await fetch(`http://127.0.0.1:${address.port}/EXPORT/export-record/template`, { method: 'POST' })
  assert.equal(response.status, 200, await response.clone().text())
  assert.match(response.headers.get('content-type') ?? '', /spreadsheetml/)
  assert.match(response.headers.get('content-disposition') ?? '', /Export_Record_Template\.xlsx/)
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' })
  assert.deepEqual(book.SheetNames, ['Export Record'])
  for (const workflow of ['EXPORT_DOCUMENT', 'EXPORT_DOMESTIC', 'COMBINATION']) {
    const other = await fetch(`http://127.0.0.1:${address.port}/${workflow}/export-record/template`, { method: 'POST' })
    assert.equal(other.status, 404, workflow)
  }
})

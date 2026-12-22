import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as XLSX from 'xlsx'
import type { PoolConnection } from 'mysql2/promise'
import { readExportRecordWorkbook } from '../src/_workspace/services/merge-pdf/ExportRecordWorkbook'
import { exportRecordRemark, reserveExportRecord } from '../src/_workspace/services/merge-pdf/ExportRecordGrouping'
import { formatImportCode, getImportPrefix, isImportCode, prefixForYear } from '../src/_workspace/services/merge-pdf/ImportFileName'
import { findDeclarationNumber } from '../src/_workspace/services/merge-pdf/DeclarationNumberDetection'
import { MergePdfSQL } from '../src/_workspace/sql/merge-pdf/MergePdfSQL'
import { MergePdfDataService as repo } from '../src/_workspace/services/merge-pdf/MergePdfDataService'
import { MySQLExecute } from '../src/businessData/dbExecute'
import {
  categoryWorkflow,
  isExportDocument,
  isExportFamily,
  requiredCategoryCodes,
  requiresEntryStatus04,
  sendsEmailDigest,
  withDocumentWorkflow,
} from '../src/_workspace/services/merge-pdf/DocumentWorkflow'
import { withAuditActor } from '../src/_workspace/services/merge-pdf/AuditActor'
import { RecordRevisionSQL } from '../src/_workspace/sql/merge-pdf/RecordRevisionSQL'

const workbook = (rows: unknown[][]) => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Export Record')
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

test('import codes run per year from 0001 and earlier monthly codes stay valid', () => {
  assert.equal(getImportPrefix(new Date('2026-12-31T16:59:59Z')), 'I26-')
  assert.equal(getImportPrefix(new Date('2026-12-31T17:00:00Z')), 'I27-', 'Bangkok new year')
  assert.equal(prefixForYear('2027'), 'I27-')
  assert.equal(formatImportCode('I27-', 1), 'I27-0001')
  assert.equal(formatImportCode('I27-', 12345), 'I27-12345')
  for (const code of ['I27-0001', 'I26-1201', 'I27-12345']) assert.ok(isImportCode(code), code)
  for (const code of ['I27-001', 'E26-0001', 'New document']) assert.ok(!isImportCode(code), code)
})

test('annual allocation skips numbers already used by earlier monthly codes', async () => {
  const queries: { sql: string; params: unknown[] }[] = []
  const connection = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes('FOR UPDATE') && sql.includes('MERGE_PDF_FILE_SEQUENCE')) return [[{ NEXT_VALUE: 101, INUSE: 1 }]]
      if (sql === MergePdfSQL.importCodesWithPrefix()) return [[{ JOB_CODE: 'I26-0101' }, { JOB_CODE: 'I26-0102' }, { JOB_CODE: 'I26-1201' }]]
      if (sql.includes('SELECT') && sql.includes('FOR UPDATE')) return [[{ MERGE_PDF_FILE_SEQUENCE_ID: 1, MERGE_PDF_JOB_ID: 9, REVISION_NO: 1 }]]
      return [{ affectedRows: 1 }]
    },
  } as unknown as PoolConnection
  const code = await withAuditActor('TEST', () => repo.assignImportCode(connection, 9, 'I26-'))
  assert.equal(code, 'I26-0103')
  assert.deepEqual(queries.find(({ sql }) => sql === MergePdfSQL.importCodesWithPrefix())?.params, ['I26-%'])
  const sequenceUpdate = queries.find(({ sql }) => sql.startsWith('INSERT INTO MERGE_PDF_FILE_SEQUENCE') && sql.includes('REVISION_NO + 1'))
  assert.ok(sequenceUpdate?.params.includes(104), 'sequence continues after the allocated number')
})

test('Export Record keeps its invoice date and the Remark (MER No.) values of each set', () => {
  const data = readExportRecordWorkbook(
    workbook([
      ['No.', 'HAWB', 'Invoice no.', 'Inv Date', 'Remark'],
      [1, 'HAWB-1', 'INV-1', '2026-12-01', 'MER No. 26-0101'],
      [null, null, 'INV-2', '2026-12-01', '  mer no. 26-0101 '],
      [null, null, null, null, 'MER-26-0102'],
      [2, 'HAWB-2', 'INV-3', '2026-12-02', null],
    ])
  )
  const { reservations, issues } = reserveExportRecord(data)
  assert.deepEqual(issues, [])
  assert.deepEqual(
    reservations.map(({ index, invoiceDate, remark }) => ({ index, invoiceDate, remark })),
    [
      { index: 'E26-0001', invoiceDate: '2026-12-01', remark: 'MER No. 26-0101\nMER-26-0102' },
      { index: 'E26-0002', invoiceDate: '2026-12-02', remark: null },
    ]
  )
  const noRemarkColumn = readExportRecordWorkbook(
    workbook([
      ['No.', 'HAWB', 'Invoice no.', 'Inv Date'],
      [1, 'H', 'I', '2026-12-01'],
    ])
  )
  assert.equal(exportRecordRemark(noRemarkColumn), null)
})

test('search filters by invoice date and MER No. and binds every placeholder', async (t) => {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  t.mock.method(MySQLExecute, 'queryParams', async (sql: string, params: readonly unknown[] = []) => {
    calls.push({ sql, params })
    return sql.includes('COUNT(*) AS TOTAL') ? [{ TOTAL: 0 }] : []
  })
  await withDocumentWorkflow('EXPORT', () =>
    repo.listJobs('', 'ALL', 1, 10, '', '', 'UPDATE_DATE', true, false, '', null, null, '', null, null, true, {
      invoiceDateFrom: '2026-12-01',
      invoiceDateTo: '2026-12-31',
      merNo: '26-0101',
    })
  )
  assert.equal(calls.length, 2)
  for (const { sql, params } of calls) {
    assert.equal(sql.split('?').length - 1, params.length, 'every placeholder is bound')
    assert.match(sql, /E\.INVOICE_DATE >= \?/)
    assert.match(sql, /E\.REMARK LIKE \?/)
    assert.ok(params.includes('2026-12-01') && params.includes('2026-12-31') && params.includes('%26-0101%'))
  }
})

test('Export INDEX sorts by year, then numerically; other workflows keep the plain column sort', () => {
  const exportOrder = withDocumentWorkflow('EXPORT', () => MergePdfSQL.listJobsOrderBy('JOB_TITLE', true))
    .replace(/\s+/g, ' ')
    .replace(/ ,/g, ',')
  assert.match(exportOrder, /^SUBSTRING_INDEX\(J\.MERGE_PDF_JOB_TITLE, '-', 1\) DESC, CAST\(SUBSTRING_INDEX\(J\.MERGE_PDF_JOB_TITLE, '-', -1\) AS UNSIGNED\) DESC/)
  assert.equal(
    withDocumentWorkflow('COMBINATION', () => MergePdfSQL.listJobsOrderBy('JOB_TITLE', true)),
    'JOB_TITLE DESC, J.MERGE_PDF_JOB_ID DESC'
  )
  assert.equal(
    withDocumentWorkflow('EXPORT', () => MergePdfSQL.listJobsOrderBy('UPDATE_DATE', false)),
    'J.UPDATE_DATE ASC, J.MERGE_PDF_JOB_ID DESC'
  )
})

test('Document and Domestics sort their displayed ED/D code by year, then numerically', () => {
  for (const workflow of ['EXPORT_DOCUMENT', 'EXPORT_DOMESTIC'] as const) {
    const order = withDocumentWorkflow(workflow, () => MergePdfSQL.listJobsOrderBy('JOB_TITLE', true)).replace(/\s+/g, ' ')
    assert.match(order, /^SUBSTRING_INDEX\(\(CASE .*MERGE_PDF_JOB_CODE.* END\), '-', 1\) DESC/)
    assert.match(order, /CAST\(SUBSTRING_INDEX\(\(CASE .* END\), '-', -1\) AS UNSIGNED\) DESC/)
    assert.match(order, /J\.MERGE_PDF_JOB_ID DESC$/)
    const ascending = withDocumentWorkflow(workflow, () => MergePdfSQL.listJobsOrderBy('JOB_TITLE', false))
    assert.match(ascending, /^SUBSTRING_INDEX\([\s\S]*\) ASC/)
    assert.match(ascending, /UNSIGNED\) ASC/)
    // คอลัมน์อื่นยังเรียงแบบเดิม
    assert.equal(
      withDocumentWorkflow(workflow, () => MergePdfSQL.listJobsOrderBy('UPDATE_DATE', true)),
      'J.UPDATE_DATE DESC, J.MERGE_PDF_JOB_ID DESC'
    )
  }
})

test('Export Record revisions carry the search fields forward', () => {
  const sql = RecordRevisionSQL.insertReplacement('MERGE_PDF_EXPORT_RECORD', [{ MERGE_PDF_EXPORT_RECORD_ID: 1, REVISION_NO: 1 }], {}, 'TEST').sql
  assert.match(sql, /INVOICE_DATE, REMARK/)
})

test('reads the 14-character customs declaration number in any printed form', () => {
  assert.equal(findDeclarationNumber(['เลขที่ใบขนฯ', 'QDYF103375254', 'A007-0-6909-10159']), 'A0070690910159')
  assert.equal(findDeclarationNumber(['เลขี่ใบขนฯ', 'A0210690921452']), 'A0210690921452')
  assert.equal(findDeclarationNumber(['*A0071691212345*']), 'A0071691212345')
  // Tax IDs, invoice numbers, reference numbers and invalid months are not declarations.
  assert.equal(findDeclarationNumber(['0105544014620 00000', '132013700', 'PPLA200076879', 'A0070691310159', 'XA0070690910159']), null)
})

test('Export Document and Domestics number per year with their own prefixes', () => {
  withDocumentWorkflow('EXPORT_DOCUMENT', () => {
    assert.equal(getImportPrefix(new Date('2026-06-01T00:00:00Z')), 'ED26-')
    assert.equal(prefixForYear('2027'), 'ED27-')
    assert.ok(isImportCode('ED26-0001'))
    assert.ok(!isImportCode('D26-0001'))
    assert.ok(!isImportCode('I26-0001'))
  })
  withDocumentWorkflow('EXPORT_DOMESTIC', () => {
    assert.equal(prefixForYear('2026'), 'D26-')
    assert.ok(isImportCode('D26-0001'))
    assert.ok(!isImportCode('ED26-0001'))
  })
  assert.ok(isImportCode('I26-0001'), 'Import is unchanged')
  const title = MergePdfSQL.listJobs('UPDATE_DATE', true)
  assert.match(title, /'EXPORT_DOCUMENT' AND J\.MERGE_PDF_JOB_CODE REGEXP '\^ED/)
  assert.match(title, /'EXPORT_DOMESTIC' AND J\.MERGE_PDF_JOB_CODE REGEXP '\^D/)
})

test('Export Document and Domestics use Export types without Oversea-only rules', () => {
  const rules = (workflow: Parameters<typeof withDocumentWorkflow>[0]) =>
    withDocumentWorkflow(workflow, () => ({
      category: categoryWorkflow(),
      oversea: isExportDocument(),
      family: isExportFamily(),
      required: requiredCategoryCodes(),
      status04: requiresEntryStatus04(),
      email: sendsEmailDigest(),
    }))
  assert.deepEqual(rules('EXPORT_DOCUMENT'), { category: 'EXPORT', oversea: false, family: true, required: ['HAWB_AWB'], status04: false, email: false })
  assert.deepEqual(rules('EXPORT_DOMESTIC'), { category: 'EXPORT', oversea: false, family: true, required: [], status04: false, email: false })
  assert.deepEqual(rules('EXPORT'), { category: 'EXPORT', oversea: true, family: true, required: undefined, status04: true, email: false })
  assert.deepEqual(rules('COMBINATION'), { category: 'COMBINATION', oversea: false, family: false, required: undefined, status04: true, email: true })
})

test('Export Document requires only an enabled HAWB type; Domestics requires none', async () => {
  const categories = [
    { CATEGORY_ID: 1, CATEGORY_CODE: 'EXPORT_ENTRY' },
    { CATEGORY_ID: 4, CATEGORY_CODE: 'HAWB_AWB' },
    { CATEGORY_ID: 10, CATEGORY_CODE: 'OTHER' },
  ]
  const queries: string[] = []
  const conn = { query: async (sql: string) => (queries.push(sql), [categories]) } as unknown as PoolConnection
  assert.deepEqual(await withDocumentWorkflow('EXPORT_DOCUMENT', () => repo.getRequiredCategoryIds(conn)), [4])
  assert.match(queries[0], /WORKFLOW = 'EXPORT'/)
  assert.doesNotMatch(queries[0], /REQUIRED_FOR_COMPLETE/, 'the Oversea required flags are ignored')
  assert.deepEqual(await withDocumentWorkflow('EXPORT_DOMESTIC', () => repo.getRequiredCategoryIds(conn)), [])
  assert.equal(queries.length, 1, 'Domestics needs no query')
})

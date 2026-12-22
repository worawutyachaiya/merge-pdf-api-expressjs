import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as XLSX from 'xlsx'
import { EXPORT_DATA_COLUMNS, compareExportIndex, exportDataRows, exportDataWorkbook, sortExportDataSets } from '../src/_workspace/services/merge-pdf/ExportData'
import { readExportRecordWorkbook } from '../src/_workspace/services/merge-pdf/ExportRecordWorkbook'
import { exportRecordInvoices } from '../src/_workspace/services/merge-pdf/ExportRecordGrouping'
import { effectiveExportInvoices } from '../src/_workspace/services/merge-pdf/ExportRecordOverrides'

// Header shape of the real Export Record (two header rows, blank helper columns).
const headers = [
  'File no.',
  'No',
  'HAWB',
  'MAWB',
  'Flight no.',
  'Ship Date',
  'Exp. Entry',
  'Invoice no.',
  'Inv Date',
  'Items',
  'Column2',
  'Type',
  "Q'ty",
  'Unit',
  'Unit price',
  'Amount',
  'currency',
  'Forwarder',
  'Terms',
  'Purpose',
  'Port',
  'Remark',
  "Package Q'ty",
  'Gross Weight',
  'Chargeable Weight',
  'Rate Charges',
  'Freight Amount',
  'Fuel Surcharge',
  'Terminal Charges',
  'AWB,B/L Fee',
  'Customs Fee / OT',
  'Transport Charges',
  'Forwarder Expense',
  'Forwarder Vat',
  'Others',
  'Total',
  'BILLING NO.',
  'Invoice No.2',
]
const row = (values: Record<string, unknown>) => headers.map((header) => values[header] ?? '')

const source = () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([
      headers,
      row({ HAWB: 'HAWB', 'Invoice no.': 'Invoice no.' }),
      row({
        No: 993,
        HAWB: 'YTH001',
        MAWB: '217-1',
        'Flight no.': 'TG640',
        'Ship Date': '1-Dec-26',
        'Exp. Entry': 'A0271690815465',
        'Invoice no.': 'INV-A',
        'Inv Date': '30-Nov-26',
        Items: 'Cable',
        Type: 'C1',
        "Q'ty": 10,
        Unit: 'PCS',
        'Unit price': 2.5,
        Amount: 25,
        currency: 'USD',
        Forwarder: 'FWD',
        Terms: 'FOB',
        Purpose: 'Sale',
        Port: 'BKK',
        Remark: 'MER-1',
        "Package Q'ty": 3,
        'Gross Weight': 120.5,
        'Chargeable Weight': 130,
        Total: 9999,
        'BILLING NO.': 'B-77',
        'Invoice No.2': 'IGNORED',
      }),
      row({ Items: 'Plug', Type: 'P1', "Q'ty": 4, Unit: 'PCS', 'Unit price': 1, Amount: 4 }),
      row({ 'Invoice no.': 'INV-B', Items: 'Wire', "Q'ty": 1, Amount: 7, currency: 'JPY' }),
      row({ 'Invoice no.': 'INV-C', Items: 'Removed', "Q'ty": 1, Amount: 1 }),
    ]),
    'Export Record'
  )
  const workbook = readExportRecordWorkbook(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer)
  return { ...workbook, shipmentRow: workbook.rows[0] }
}

const column = (name: string) => EXPORT_DATA_COLUMNS.findIndex((item) => item.header === name)

test('Export Data writes one row per item with the values edited in the system', () => {
  const data = source()
  const invoices = effectiveExportInvoices(exportRecordInvoices(data), ['INV-D'], ['INV-C'])
  const rows = exportDataRows({
    index: 'E26-0993',
    record: { HAWB: 'YTH001-FIXED', INVOICES: invoices, SOURCE_DATA: data, DECLARATION_NO_OVERRIDE: null },
  })
  assert.deepEqual(
    rows.map((values) => [values[column('Invoice no.')], values[column('Items')]]),
    [
      ['INV-A', 'Cable'],
      ['INV-A', 'Plug'],
      ['INV-B', 'Wire'],
      ['INV-D', null],
    ],
    'removed INV-C skipped, added INV-D last'
  )
  for (const values of rows) {
    assert.equal(values[column('Index no.')], 'E26-0993')
    assert.equal(values[column('HAWB')], 'YTH001-FIXED', 'edited HAWB')
    assert.equal(values[column('MAWB')], '217-1', 'shipment values repeat on every row')
    assert.equal(values[column('Exp. Entry')], 'A0271690815465')
    assert.equal(values[column('BILLING NO.')], 'B-77')
  }
  assert.equal(rows[2][column('currency')], 'JPY', 'a value on the row wins over the carried one')
  assert.equal(rows[1][column('currency')], 'USD')
  assert.equal(rows[0][column('Amount')], 25, 'numbers stay numbers')
  assert.equal(rows[1][column('Amount')], 4)
  // Shipment totals stay on the first row only, so a sum is not multiplied.
  assert.deepEqual(
    rows.map((values) => values[column('Total')]),
    [9999, null, null, null]
  )
  assert.deepEqual(
    rows.map((values) => values[column('Gross Weight')]),
    [120.5, null, null, null]
  )
  assert.equal(rows[0][column('Remark')], 'MER-1')
  assert.equal(rows[1][column('Remark')], null, 'item values are not carried down')
})

test('Exp. Entry typed in the system replaces the Excel value', () => {
  const data = source()
  const rows = exportDataRows({
    index: 'E26-0993',
    record: { HAWB: 'YTH001', INVOICES: exportRecordInvoices(data), SOURCE_DATA: data, DECLARATION_NO_OVERRIDE: 'A0000000000001' },
  })
  assert.ok(rows.every((values) => values[column('Exp. Entry')] === 'A0000000000001'))
})

test('the Excel file has the 35 requested columns in order, then the data', async () => {
  const data = source()
  const bytes = await exportDataWorkbook([{ index: 'E26-0993', record: { HAWB: 'YTH001', INVOICES: exportRecordInvoices(data), SOURCE_DATA: data } }])
  const sheet = XLSX.read(bytes, { type: 'buffer' }).Sheets['Export Data']
  const [header, first] = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null })
  assert.equal(header.length, 35)
  assert.deepEqual(
    header,
    EXPORT_DATA_COLUMNS.map((item) => item.header)
  )
  assert.equal(header[0], 'Index no.')
  assert.equal(header[34], 'BILLING NO.')
  assert.equal(first[0], 'E26-0993')
  assert.equal(sheet['!autofilter']?.ref, 'A1:AI1')
})

test('Export Data sets are sorted A to Z by index: year first, then number', () => {
  const sets = ['E26-1000', 'E26-0999', 'E25-1200', 'E26-0002', 'BAD', 'E26-0001'].map((index) => ({ index }))
  assert.deepEqual(
    sortExportDataSets(sets).map((set) => set.index),
    ['E25-1200', 'E26-0001', 'E26-0002', 'E26-0999', 'E26-1000', 'BAD']
  )
  // ไม่แก้ลำดับของ array เดิม
  assert.equal(sets[0].index, 'E26-1000')
})

test('compareExportIndex handles edge values', () => {
  assert.equal(compareExportIndex('E26-0001', 'E26-0001'), 0)
  assert.ok(compareExportIndex('E26-9999', 'E26-10000') < 0)
  assert.ok(compareExportIndex(' E26-0002', 'E26-0001') > 0)
  assert.ok(compareExportIndex('', 'E26-0001') > 0)
  assert.deepEqual(sortExportDataSets([]), [])
})

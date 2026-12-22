import ExcelJS from 'exceljs'
import type { ExportRecordCell, ExportRecordSnapshot, ExportRecordWorkbook } from '@src/_workspace/types/merge-pdf/ExportRecord'

// Oversea > Export Data: one row per Export Record item, in the order of the Excel.
// Columns are found by their header text, so a reordered Export Record still exports correctly.

type Fill = 'repeat' | 'first' | 'row'
interface ExportDataColumn {
  header: string
  /** Normalized header names to look for in the Export Record. */
  source?: string[]
  /**
   * repeat: shown on every item row of the set, carried down from the row above when blank.
   * first: shipment totals, kept only where Excel has them (normally the set's first row), so sums stay correct.
   * row: item values, exactly as on that row.
   */
  fill: Fill
  date?: boolean
}

export const EXPORT_DATA_COLUMNS: readonly ExportDataColumn[] = [
  { header: 'Index no.', fill: 'repeat' },
  { header: 'HAWB', fill: 'repeat' },
  { header: 'MAWB', source: ['mawb'], fill: 'repeat' },
  { header: 'Flight no.', source: ['flightno'], fill: 'repeat' },
  { header: 'Ship Date', source: ['shipdate'], fill: 'repeat', date: true },
  { header: 'Exp. Entry', source: ['expentry'], fill: 'repeat' },
  { header: 'Invoice no.', fill: 'repeat' },
  { header: 'Inv Date', source: ['invdate'], fill: 'repeat', date: true },
  { header: 'Items', source: ['items'], fill: 'row' },
  { header: 'Type', source: ['type'], fill: 'row' },
  { header: "Q'ty", source: ['qty'], fill: 'row' },
  { header: 'Unit', source: ['unit'], fill: 'row' },
  { header: 'Unit price', source: ['unitprice'], fill: 'row' },
  { header: 'Amount', source: ['amount'], fill: 'row' },
  { header: 'currency', source: ['currency'], fill: 'repeat' },
  { header: 'Forwarder', source: ['forwarder'], fill: 'repeat' },
  { header: 'Terms', source: ['terms'], fill: 'repeat' },
  { header: 'Purpose', source: ['purpose'], fill: 'repeat' },
  { header: 'Port', source: ['port'], fill: 'repeat' },
  { header: 'Remark', source: ['remark', 'remarks'], fill: 'row' },
  { header: "Package Q'ty", source: ['packageqty'], fill: 'first' },
  { header: 'Gross Weight', source: ['grossweight'], fill: 'first' },
  { header: 'Chargeable Weight', source: ['chargeableweight'], fill: 'first' },
  { header: 'Rate Charges', source: ['ratecharges'], fill: 'first' },
  { header: 'Freight Amount', source: ['freightamount'], fill: 'first' },
  { header: 'Fuel Surcharge', source: ['fuelsurcharge'], fill: 'first' },
  { header: 'Terminal Charges', source: ['terminalcharges'], fill: 'first' },
  { header: 'AWB,B/L Fee', source: ['awbblfee'], fill: 'first' },
  { header: 'Customs Fee / OT', source: ['customsfeeot'], fill: 'first' },
  { header: 'Transport Charges', source: ['transportcharges'], fill: 'first' },
  { header: 'Forwarder Expense', source: ['forwarderexpense'], fill: 'first' },
  { header: 'Forwarder Vat', source: ['forwardervat'], fill: 'first' },
  { header: 'Others', source: ['others'], fill: 'first' },
  { header: 'Total', source: ['total'], fill: 'first' },
  { header: 'BILLING NO.', source: ['billingno'], fill: 'repeat' },
]

const normalized = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')
const invoiceKey = (value: string) => value.trim().toUpperCase()

/** The leftmost column whose header (either header row) matches. */
const findColumn = (workbook: ExportRecordWorkbook, names: readonly string[]): number =>
  workbook.columns.findIndex((column) => column.headers.some((header) => names.includes(normalized(header))))

type Value = string | number | null
const cellValue = (cell: ExportRecordCell | null | undefined, date = false): Value => {
  if (!cell) return null
  const text = cell.text.trim()
  // Dates and codes keep the text Excel shows; plain numbers stay numbers for sums.
  if (!date && typeof cell.value === 'number' && text !== '' && Number(text.replace(/,/g, '')) === cell.value) return cell.value
  return text === '' ? null : text
}

export interface ExportDataSet {
  index: string
  /** Effective HAWB, Exp. Entry typed in the system, if any. */
  record: Pick<ExportRecordSnapshot, 'HAWB' | 'INVOICES' | 'SOURCE_DATA' | 'DECLARATION_NO_OVERRIDE'>
}

/** Rows of one Export Record set, in Excel order, using the values edited in the system. */
export const exportDataRows = ({ index, record }: ExportDataSet): Value[][] => {
  const workbook = record.SOURCE_DATA
  const columns = EXPORT_DATA_COLUMNS.map((column) => (column.source ? findColumn(workbook, column.source) : -1))
  const invoiceColumn = workbook.identityColumns.invoice
  // Effective invoices: Excel invoices removed in the system are skipped, renamed ones use the new spelling.
  const invoices = new Map(record.INVOICES.map((invoice) => [invoiceKey(invoice.number), invoice]))
  const declaration = record.DECLARATION_NO_OVERRIDE?.trim() || null
  const fixed = (header: string, invoice: string): Value | undefined =>
    header === 'Index no.' ? index : header === 'HAWB' ? record.HAWB : header === 'Invoice no.' ? invoice : header === 'Exp. Entry' && declaration ? declaration : undefined

  const rows: Value[][] = []
  const carried: Value[] = EXPORT_DATA_COLUMNS.map((column, position) =>
    column.fill === 'repeat' && workbook.shipmentRow && columns[position] >= 0 ? cellValue(workbook.shipmentRow.cells[columns[position]], column.date) : null
  )
  let currentInvoice = ''
  const written = new Set<string>()
  for (const row of workbook.rows) {
    const rawInvoice = row.cells[invoiceColumn]?.text.trim()
    if (rawInvoice) currentInvoice = rawInvoice
    const invoice = invoices.get(invoiceKey(currentInvoice))
    if (!invoice) continue
    written.add(invoiceKey(invoice.number))
    rows.push(
      EXPORT_DATA_COLUMNS.map((column, position) => {
        const own = columns[position] >= 0 ? cellValue(row.cells[columns[position]], column.date) : null
        if (column.fill === 'repeat' && own !== null) carried[position] = own
        return fixed(column.header, invoice.number) ?? (column.fill === 'repeat' ? carried[position] : own)
      })
    )
  }
  // Invoices added in the system have no Excel rows: one row with the set's details.
  for (const invoice of record.INVOICES) {
    if (written.has(invoiceKey(invoice.number))) continue
    rows.push(
      EXPORT_DATA_COLUMNS.map(
        (column, position) =>
          fixed(column.header, invoice.number) ?? (column.header === 'Inv Date' ? (invoice.date ?? carried[position]) : column.fill === 'repeat' ? carried[position] : null)
      )
    )
  }
  return rows
}

// เทียบเป็นตัวเลขเพื่อให้ E26-1000 ตามหลัง E26-0999 และปีเก่าขึ้นก่อนปีใหม่ (UAT ขอ A→Z)
const indexParts = (index: string) => {
  const match = /^([A-Z]+)(\d+)-(\d+)$/i.exec(index.trim())
  return match ? { prefix: match[1].toUpperCase(), year: Number(match[2]), number: Number(match[3]) } : null
}

export const compareExportIndex = (left: string, right: string): number => {
  const a = indexParts(left)
  const b = indexParts(right)
  if (a && b) return a.prefix.localeCompare(b.prefix) || a.year - b.year || a.number - b.number || left.localeCompare(right)
  // รูปแบบไม่ตรงให้ไปท้ายสุด ไม่ให้แทรกกลางลำดับเลข
  if (a || b) return a ? -1 : 1
  return left.localeCompare(right)
}

export const sortExportDataSets = <T extends Pick<ExportDataSet, 'index'>>(sets: readonly T[]): T[] => [...sets].sort((left, right) => compareExportIndex(left.index, right.index))

// Company export style (master data system): grey header, thin borders, autofilter, widths fitted to content.
export const exportDataWorkbook = async (sets: readonly ExportDataSet[]): Promise<Buffer> => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Export Data')
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as const
  const headerRow = sheet.addRow(EXPORT_DATA_COLUMNS.map((column) => column.header))
  headerRow.eachCell((cell) => {
    cell.alignment = { vertical: 'middle', horizontal: 'center' }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } }
    cell.border = border
  })
  for (const set of sets) for (const values of exportDataRows(set)) sheet.addRow(values)
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: EXPORT_DATA_COLUMNS.length } }
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  sheet.columns.forEach((column) => {
    let length = 10
    column.eachCell?.({ includeEmpty: false }, (cell) => {
      length = Math.max(length, String(cell.value ?? '').length)
    })
    column.width = Math.min(length + 10, 80)
  })
  sheet.eachRow((row) =>
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.font = { name: 'Aptos Display', size: 11, color: { argb: 'FF000000' } }
    })
  )
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

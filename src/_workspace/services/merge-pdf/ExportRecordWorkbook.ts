import * as XLSX from 'xlsx'
import type { ExportRecordCell, ExportRecordWorkbook } from '@src/_workspace/types/merge-pdf/ExportRecord'

const normalizedHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')
const cellText = (cell: XLSX.CellObject | undefined): string => (cell ? XLSX.utils.format_cell(cell) : '')

// Read the source independently of the reservation/grouping policy. Column
// letters distinguish repeated/blank headers; cached values and formulas are
// retained alongside Excel's display text, including dates and leading zeros.
const MAX_HEADER_SCAN_ROWS = 20

const findIdentityHeaders = (sheet: XLSX.WorkSheet) => {
  if (!sheet['!ref']) return undefined
  const range = XLSX.utils.decode_range(sheet['!ref'])
  for (let row = range.s.r; row <= Math.min(range.e.r, range.s.r + MAX_HEADER_SCAN_ROWS - 1); row++) {
    const headers = Array.from({ length: Math.min(range.e.c, 511) + 1 }, (_, column) =>
      normalizedHeader(cellText(sheet[XLSX.utils.encode_cell({ r: row, c: column })] as XLSX.CellObject | undefined))
    )
    const index = headers.findIndex((name) => name === 'no')
    const hawb = headers.findIndex((name) => name === 'hawb')
    const invoice = headers.findIndex((name) => name === 'invoiceno' || name === 'invoicenumber')
    if (index >= 0 && hawb >= 0 && invoice >= 0) return { headerRow: row, identityColumns: { index, hawb, invoice } }
  }
  return undefined
}

// UAT: user ตั้งชื่อ sheet เองได้ จึงใช้ sheet ชื่อ Export Record ก่อนเพื่อคงพฤติกรรมเดิม
// ถ้าไม่มี ให้หา sheet ที่มองเห็นและมีหัวคอลัมน์ครบ; เจอหลาย sheet ต้องให้ user เลือกเอง เพื่อไม่ให้อ่านผิด sheet เงียบๆ
const selectSheet = (workbook: XLSX.WorkBook): string => {
  const named = workbook.SheetNames.find((name) => name.trim().toLowerCase() === 'export record')
  if (named) return named
  const hidden = new Set((workbook.Workbook?.Sheets ?? []).flatMap((info, position) => (info.Hidden ? [workbook.SheetNames[position]] : [])))
  const candidates = workbook.SheetNames.filter((name) => !hidden.has(name) && findIdentityHeaders(workbook.Sheets[name]))
  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) throw new Error(`Several sheets have No, HAWB and Invoice no. headers (${candidates.join(', ')}). Keep one sheet or name it Export Record`)
  throw new Error('No sheet has No, HAWB and Invoice no. column headers. Use the Export Record template')
}

export const readExportRecordWorkbook = (bytes: Buffer): ExportRecordWorkbook => {
  const workbook = XLSX.read(bytes, { type: 'buffer', cellFormula: true, cellText: true, cellNF: true })
  const sheetName = selectSheet(workbook)
  const sheet = workbook.Sheets[sheetName]
  if (!sheet['!ref']) throw new Error(`${sheetName} is empty`)
  const range = XLSX.utils.decode_range(sheet['!ref'])
  if (range.e.r >= 20000 || range.e.c >= 512) throw new Error(`${sheetName} exceeds 20,000 rows or 512 columns`)
  const readRow = (row: number) => Array.from({ length: range.e.c + 1 }, (_, column) => sheet[XLSX.utils.encode_cell({ r: row, c: column })] as XLSX.CellObject | undefined)
  const found = findIdentityHeaders(sheet)
  if (!found) throw new Error('Export Record must have No, HAWB and Invoice no. column headers')
  const { headerRow, identityColumns } = found
  const firstHeaders = readRow(headerRow).map(cellText)
  const secondHeaders = readRow(headerRow + 1).map(cellText)
  const repeatedHeader = normalizedHeader(secondHeaders[identityColumns.hawb]) === 'hawb' && normalizedHeader(secondHeaders[identityColumns.invoice]) === 'invoiceno'
  const columns = firstHeaders.map((header, column) => ({
    key: XLSX.utils.encode_col(column),
    headers: repeatedHeader ? [header, secondHeaders[column]] : [header],
  }))
  const rows: ExportRecordWorkbook['rows'] = []
  for (let row = headerRow + (repeatedHeader ? 2 : 1); row <= range.e.r; row++) {
    const source = readRow(row)
    if (!source.some((cell) => cell && (cell.f || (cell.v !== undefined && cell.v !== null && cell.v !== '')))) continue
    const cells = source.map((cell): ExportRecordCell | null =>
      cell
        ? {
            value: typeof cell.v === 'string' || typeof cell.v === 'number' || typeof cell.v === 'boolean' ? cell.v : null,
            text: cellText(cell),
            type: cell.t,
            ...(cell.f ? { formula: cell.f } : {}),
          }
        : null
    )
    rows.push({ rowNumber: row + 1, cells })
  }
  return { sheetName, date1904: workbook.Workbook?.WBProps?.date1904 === true, columns, rows, identityColumns }
}

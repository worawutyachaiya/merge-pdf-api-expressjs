import * as XLSX from 'xlsx'
import type { ExportRecordCell, ExportRecordGroup, ExportRecordIssue, ExportRecordReservation, ExportRecordWorkbook } from '@src/_workspace/types/merge-pdf/ExportRecord'

const text = (cell: ExportRecordCell | null | undefined): string => (cell && cell.type !== 'e' && cell.value !== null ? String(cell.value).trim() : '')
const header = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

export const groupExportRecord = (workbook: ExportRecordWorkbook) => {
  const groups = new Map<string, ExportRecordGroup>()
  const issues: ExportRecordIssue[] = []
  const { index, hawb: hawbColumn, invoice: invoiceColumn } = workbook.identityColumns
  let number = '',
    hawb = '',
    invoice = ''
  let shipmentRow: ExportRecordGroup['shipmentRow'] | undefined
  for (const row of workbook.rows) {
    // Preformatted trailing rows can contain only blank/error formulas. Keep
    // those cells on real data rows, but never append phantom cargo to a draft.
    if (!row.cells.some((cell) => text(cell) !== '')) continue
    const rawNo = text(row.cells[index])
    const rawHawb = text(row.cells[hawbColumn])
    const rawInvoice = text(row.cells[invoiceColumn])
    if (header(rawHawb) === 'hawb' && header(rawInvoice) === 'invoiceno') continue
    if (rawNo) {
      if (!/^\d+$/.test(rawNo) || !Number.isSafeInteger(Number(rawNo)) || Number(rawNo) <= 0) {
        issues.push({ rowNumber: row.rowNumber, message: 'No must be a positive whole number' })
        number = ''
        hawb = ''
        invoice = ''
        shipmentRow = undefined
        continue
      }
      const nextNo = String(Number(rawNo))
      if (nextNo !== number || (rawHawb && rawHawb.toUpperCase() !== hawb.toUpperCase())) {
        number = nextNo
        hawb = ''
        invoice = ''
        shipmentRow = row
      }
    }
    if (rawHawb) {
      if (rawHawb.toUpperCase() !== hawb.toUpperCase()) invoice = ''
      hawb = rawHawb
    }
    if (rawInvoice) invoice = rawInvoice
    if (!number || !hawb || !invoice || !shipmentRow) {
      issues.push({ rowNumber: row.rowNumber, message: 'Cannot associate this row with No, HAWB and Invoice no.' })
      continue
    }
    if (hawb.length > 255 || invoice.length > 255) {
      issues.push({ rowNumber: row.rowNumber, message: 'HAWB and Invoice no. must be at most 255 characters' })
      continue
    }
    const key = JSON.stringify([number, hawb.toUpperCase(), invoice.toUpperCase()])
    const group = groups.get(key) ?? { number, hawb, invoice, shipmentRow, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }
  return { groups: [...groups.values()], issues }
}

export const isExportIndex = (value: string) => /^E\d{2}-(0[1-9]|1[0-2])\d+$/.test(value)

export const reserveExportRecord = (workbook: ExportRecordWorkbook) => {
  const { groups, issues } = groupExportRecord(workbook)
  const shipColumn = workbook.columns.findIndex((column) => column.headers.some((name) => header(name) === 'shipdate'))
  const yearColumn = workbook.columns.findIndex((column) => column.headers.some((name) => header(name) === 'fileno'))
  const reservations: ExportRecordReservation[] = []
  for (const group of groups) {
    const cell = group.shipmentRow.cells[shipColumn]
    const serial = cell?.type === 'n' && typeof cell.value === 'number' ? cell.value : null
    const date = serial !== null ? XLSX.SSF.parse_date_code(serial, { date1904: workbook.date1904 }) : null
    // Accept unambiguous ISO dates from user-authored workbooks too.
    const iso = serial === null ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(cell)) : null
    const year = date?.y ?? (iso ? Number(iso[1]) : 0)
    const month = date?.m ?? (iso ? Number(iso[2]) : 0)
    const day = date?.d ?? (iso ? Number(iso[3]) : 0)
    const validDate = year >= 2000 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
    const fileYear = text(group.shipmentRow.cells[yearColumn])
    if (!validDate || (fileYear && Number(fileYear) !== year && Number(fileYear) !== year % 100)) {
      issues.push({ rowNumber: group.shipmentRow.rowNumber, message: 'Ship Date must be a valid date and agree with File no. year' })
      continue
    }
    const index = `E${String(year % 100).padStart(2, '0')}-${String(month).padStart(2, '0')}${group.number}`
    if (index.length > 32) {
      issues.push({ rowNumber: group.shipmentRow.rowNumber, message: 'The reserved index is too long' })
      continue
    }
    reservations.push({
      index,
      number: group.number,
      shipDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      hawb: group.hawb,
      invoice: group.invoice,
      data: { ...workbook, shipmentRow: group.shipmentRow, rows: group.rows },
    })
  }
  return { reservations, issues }
}

import * as XLSX from 'xlsx'
import type {
  ExportRecordCell,
  ExportRecordGroup,
  ExportRecordInvoice,
  ExportRecordIssue,
  ExportRecordReservation,
  ExportRecordWorkbook,
} from '@src/_workspace/types/merge-pdf/ExportRecord'

const text = (cell: ExportRecordCell | null | undefined): string => (cell && cell.type !== 'e' && cell.value !== null ? String(cell.value).trim() : '')
const header = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

const parseDate = (cell: ExportRecordCell | null | undefined, date1904?: boolean): string | null => {
  const serial = cell?.type === 'n' && typeof cell.value === 'number' ? cell.value : null
  const date = serial !== null ? XLSX.SSF.parse_date_code(serial, { date1904 }) : null
  const iso = serial === null ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(cell)) : null
  const year = date?.y ?? (iso ? Number(iso[1]) : 0)
  const month = date?.m ?? (iso ? Number(iso[2]) : 0)
  const day = date?.d ?? (iso ? Number(iso[3]) : 0)
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

const invoiceDateColumn = (workbook: ExportRecordWorkbook) => workbook.columns.findIndex((column) => column.headers.some((name) => header(name) === 'invdate'))

export const exportRecordInvoiceDate = (workbook: ExportRecordWorkbook): string | null => {
  const column = invoiceDateColumn(workbook)
  const row = workbook.rows.find((row) => text(row.cells[column]) !== '')
  return parseDate(row?.cells[column], workbook.date1904)
}

// Remark carries the MER No. Keep every distinct non-empty value of the set so
// users can search any MER reference written there, whatever its format.
const remarkColumns = (workbook: ExportRecordWorkbook) =>
  workbook.columns.flatMap((column, index) => (column.headers.some((name) => /^remarks?$/.test(header(name))) ? [index] : []))

export const exportRecordRemark = (workbook: ExportRecordWorkbook): string | null => {
  const columns = remarkColumns(workbook)
  const values = new Map<string, string>()
  for (const row of workbook.rows)
    for (const column of columns) {
      const value = text(row.cells[column]).replace(/\s+/g, ' ')
      if (value && !values.has(value.toUpperCase())) values.set(value.toUpperCase(), value)
    }
  const remark = [...values.values()].join('\n')
  if (!remark) return null
  // Fits the TEXT column; a remark this long is not a MER reference list.
  return Buffer.byteLength(remark, 'utf8') > 65535 ? Buffer.from(remark, 'utf8').subarray(0, 65535).toString('utf8').replace(/�$/, '') : remark
}

export const exportRecordInvoices = (workbook: ExportRecordWorkbook): ExportRecordInvoice[] => {
  const invoices = new Map<string, ExportRecordInvoice>()
  const dateColumn = invoiceDateColumn(workbook)
  let currentInvoice = ''
  for (const row of workbook.rows) {
    const rawInvoice = text(row.cells[workbook.identityColumns.invoice])
    if (rawInvoice) currentInvoice = rawInvoice
    if (!currentInvoice) continue
    const key = currentInvoice.toUpperCase()
    const entry = invoices.get(key) ?? { number: currentInvoice, date: null, firstRow: row.rowNumber, rowCount: 0 }
    entry.date ??= parseDate(row.cells[dateColumn], workbook.date1904)
    entry.rowCount++
    invoices.set(key, entry)
  }
  return [...invoices.values()]
}

export const formatExportIndex = (year: string, number: string) => `E${year.slice(-2)}-${number.padStart(4, '0')}`

// UAT: 1 Index ผูกกับ 1 HAWB ถ้า HAWB เปลี่ยนให้แก้ HAWB ของ Index เดิม จึงใช้ Index อย่างเดียวเป็นตัวระบุ
export const exportRecordKey = (record: { index: string }) => JSON.stringify([record.index])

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
      if (rawHawb.toUpperCase() !== hawb.toUpperCase()) {
        invoice = ''
      }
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
    const key = JSON.stringify([number, hawb.toUpperCase()])
    const group = groups.get(key) ?? { number, hawb, shipmentRow, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }
  return { groups: [...groups.values()], issues }
}

// Keep previously reserved monthly indexes valid for existing PDFs and publications.
export const isExportIndex = (value: string) => /^E\d{2}-(?:\d{4,}|(?:0[1-9]|1[0-2])\d+)$/.test(value)

export const reserveExportRecord = (workbook: ExportRecordWorkbook) => {
  const { groups, issues } = groupExportRecord(workbook)
  const reservations: ExportRecordReservation[] = []
  for (const group of groups) {
    const data = { ...workbook, shipmentRow: group.shipmentRow, rows: group.rows }
    const dateColumn = invoiceDateColumn(workbook)
    const dateRows = group.rows.filter((row) => text(row.cells[dateColumn]) !== '')
    const invalidDates = dateRows.filter((row) => !parseDate(row.cells[dateColumn], workbook.date1904))
    if (invalidDates.length) {
      for (const row of invalidDates)
        issues.push({
          rowNumber: row.rowNumber,
          message: 'Inv Date must be a valid date',
          number: group.number,
          hawb: group.hawb,
          summary: 'Invalid Inv Date',
          details: [{ label: row.cells[dateColumn]?.text ?? '', rows: [row.rowNumber] }],
        })
      continue
    }
    const invoices = exportRecordInvoices(data)
    const missingDates = invoices.filter((entry) => !entry.date)
    if (missingDates.length) {
      for (const entry of missingDates)
        issues.push({
          rowNumber: entry.firstRow,
          message: `Inv Date is missing for invoice ${entry.number} in No. ${group.number} / ${group.hawb}. All invoices in the set must have the same date.`,
          number: group.number,
          hawb: group.hawb,
          summary: 'Missing Inv Date',
          details: [{ label: entry.number, rows: [entry.firstRow] }],
        })
      continue
    }
    const invoiceDate = exportRecordInvoiceDate(data)
    if (!invoiceDate) {
      issues.push({ rowNumber: group.rows[0].rowNumber, message: 'At least one Inv Date is required for this No. and HAWB' })
      continue
    }
    const dates = new Map<string, number[]>()
    for (const row of dateRows) {
      const value = parseDate(row.cells[dateColumn], workbook.date1904)!
      dates.set(value, [...(dates.get(value) ?? []), row.rowNumber])
    }
    if (dates.size > 1) {
      const details = [...dates].map(([date, rows]) => `${date} (rows ${rows.join(', ')})`).join('; ')
      issues.push({
        rowNumber: group.rows[0].rowNumber,
        message: `Inv Date values differ in No. ${group.number} / ${group.hawb}: ${details}. All invoices in the set must have the same date.`,
        number: group.number,
        hawb: group.hawb,
        summary: 'Inv Date differs',
        details: [...dates].map(([label, rows]) => ({ label, rows })),
      })
      continue
    }
    const invoice = invoices.map((entry) => entry.number).join(', ')
    if (Buffer.byteLength(invoice, 'utf8') > 65535) {
      issues.push({ rowNumber: group.rows[0].rowNumber, message: 'The invoice list exceeds 65,535 bytes' })
      continue
    }
    const index = formatExportIndex(invoiceDate.slice(0, 4), group.number)
    if (index.length > 32) {
      issues.push({ rowNumber: group.shipmentRow.rowNumber, message: 'The reserved index is too long' })
      continue
    }
    reservations.push({
      index,
      number: group.number,
      invoiceDate,
      hawb: group.hawb,
      invoice,
      invoices,
      remark: exportRecordRemark(data),
      data,
    })
  }
  // UAT: 1 Index ต้องมี HAWB เดียว ถ้าไฟล์ให้ Index เดียวกันกับหลาย HAWB ให้ user แก้ไฟล์ แทนการเดาว่าแถวไหนถูก
  // เช็คหลังคำนวณ Index เพราะ No เดียวกันคนละปีของ Inv Date เป็นคนละ Index ได้
  const byIndex = new Map<string, ExportRecordReservation[]>()
  for (const reservation of reservations) byIndex.set(reservation.index, [...(byIndex.get(reservation.index) ?? []), reservation])
  const conflicts = new Set<string>()
  for (const [index, shared] of byIndex) {
    if (shared.length < 2) continue
    conflicts.add(index)
    const hawbs = shared.map((reservation) => reservation.hawb).join(', ')
    for (const reservation of shared)
      issues.push({
        rowNumber: reservation.data.rows[0].rowNumber,
        message: `Index ${index} (No ${reservation.number}) has more than one HAWB: ${hawbs}. One index can have only one HAWB.`,
        number: reservation.number,
        hawb: reservation.hawb,
        summary: 'More than one HAWB',
        details: [{ label: reservation.hawb, rows: reservation.data.rows.map((row) => row.rowNumber) }],
      })
  }
  return { reservations: reservations.filter((reservation) => !conflicts.has(reservation.index)), issues }
}

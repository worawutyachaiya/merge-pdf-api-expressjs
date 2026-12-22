import ExcelJS from 'exceljs'

// หัวคอลัมน์ตามไฟล์ Export Record จริงของ user (UAT 2026-12) รวม Column2-4 ที่เว้นไว้ เพื่อให้ copy ข้อมูลจากไฟล์เดิมมาวางได้ตรงคอลัมน์
export const EXPORT_RECORD_TEMPLATE_HEADERS: readonly string[] = [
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
  'Column3',
  'Column4',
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
  'พิกัด',
  'T & เลขที่ อก.',
  'Invoice No.2',
  'Invoice Date',
  'Import Date',
  'repair chgs.',
  'Receive by',
]

// คอลัมน์เลขอ้างอิงต้องเป็น text ไม่งั้น Excel ตัดเลข 0 นำหน้าและแปลงเลขยาวเป็น 1.23E+11
const TEXT_COLUMNS = new Set(['HAWB', 'MAWB', 'Exp. Entry', 'Invoice no.', 'BILLING NO.', 'Invoice No.2'])
const DATE_COLUMNS = new Set(['Ship Date', 'Inv Date', 'Invoice Date', 'Import Date'])

export const exportRecordTemplateWorkbook = async (): Promise<Buffer> => {
  const workbook = new ExcelJS.Workbook()
  // ชื่อ sheet ต้องเป็น Export Record เพื่อให้ระบบเลือก sheet นี้ก่อนเสมอ
  const sheet = workbook.addWorksheet('Export Record')
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as const
  sheet.columns = EXPORT_RECORD_TEMPLATE_HEADERS.map((header) => ({
    header,
    width: Math.min(Math.max(header.length + 6, 12), 40),
    style: TEXT_COLUMNS.has(header) ? { numFmt: '@' } : DATE_COLUMNS.has(header) ? { numFmt: 'd-mmm-yy' } : {},
  }))
  const headerRow = sheet.getRow(1)
  headerRow.eachCell((cell) => {
    cell.alignment = { vertical: 'middle', horizontal: 'center' }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } }
    cell.border = border
    cell.font = { name: 'Aptos Display', size: 11, bold: true, color: { argb: 'FF000000' } }
  })
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: EXPORT_RECORD_TEMPLATE_HEADERS.length } }
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

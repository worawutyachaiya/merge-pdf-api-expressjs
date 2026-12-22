import type { JobSummary } from '@src/_workspace/types/merge-pdf/MergePdf'
import { isExportIndex } from './ExportRecordGrouping'

export const exportIndex = (job: JobSummary): string => {
  if (!job.EXPORT_INDEX || !isExportIndex(job.EXPORT_INDEX) || !job.EXPORT_HAWB || !job.EXPORT_INVOICE) throw new Error('This export draft has no valid Export Record reservation')
  return job.EXPORT_INDEX
}

export const exportPdfFileName = (job: JobSummary): string => {
  const index = exportIndex(job)
  // UAT ข้อ 5: ชื่อไฟล์ = Index อย่างเดียว เพราะ 1 Index ผูก 1 HAWB และการค้นหาใช้ข้อมูลใน DB ไม่ใช่ชื่อไฟล์
  const raw = index
  const clean = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '')
  let shortened = ''
  for (const character of clean) {
    if (Buffer.byteLength(shortened + character, 'utf8') > 180) break
    shortened += character
  }
  // Sanitized/truncated names retain a stable discriminator instead of silently
  // overwriting another document set whose original characters were different.
  return `${shortened}${shortened !== raw ? `__${job.JOB_ID}` : ''}.pdf`
}

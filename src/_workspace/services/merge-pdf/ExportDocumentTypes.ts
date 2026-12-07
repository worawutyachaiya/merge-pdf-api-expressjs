import type { PageClassification } from '@src/_workspace/types/merge-pdf/MergePdf'

// Detection uses logical IDs. PO/MER database IDs are resolved by their stable
// category codes so an existing company's custom category ID is never reused.
export const EXPORT_DOCUMENT_TYPES = [
  { id: 1, code: 'EXPORT_ENTRY', name: 'ใบขน Status04', required: true },
  { id: 2, code: 'INVOICE', name: 'Invoice & Packing', required: true },
  { id: 4, code: 'HAWB_AWB', name: 'HAWB', required: true },
  { id: 12, code: 'EXPORT_PO', name: 'PO', required: false },
  { id: 13, code: 'EXPORT_MER', name: 'Machine export request sheet (MER)', required: false },
  { id: 10, code: 'OTHER', name: 'Other (non-DGR, MSDS)', required: false },
] as const

export const mapDetectedCategory = (page: PageClassification, ids?: ReadonlyMap<number, number>): PageClassification => {
  if (!ids) return page
  const id = ids.get(page.categoryId)
  return id === undefined ? { categoryId: 10, source: 'UNKNOWN', confidence: null } : { ...page, categoryId: id }
}

export const detectExportFileName = (fileName: string): PageClassification => {
  const name = fileName
    .split(/[\\/]/)
    .pop()!
    .replace(/\.[^.]+$/, '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[._()\[\]\u2013\u2014-]/g, ' ')
    .replace(/([A-Z])(\d)|(\d)([A-Z])/g, '$1$3 $2$4')
    .replace(/\s+/g, ' ')
    .trim()
  const rules: [number, RegExp][] = [
    [1, /\b(?:EXPORT (?:ENTRY|DECLARATION)|CUSTOMS EXPORT DECLARATION)\b|ใบขน/],
    [2, /\b(?:INVOICE|INV|PACKING\s*(?:LIST|SLIP)?|PL|P L)\b/],
    [4, /\b(?:HAWB|AWB|(?:HOUSE )?AIR WAY ?BILL)\b/],
    [12, /\b(?:PURCHASE ORDER|PURCHASEORDER|PO|P O)\b/],
    [13, /\b(?:MACHINE EXPORT REQUEST(?: SHEET| FORM)?|MER)\b/],
    [10, /\b(?:OTHER|NON DGR|NON DANGEROUS(?: GOODS)?|MSDS|MATERIAL SAFETY DATA SHEET|SAFETY DATA SHEET)\b/],
  ]
  const matches = new Set(rules.filter(([, pattern]) => pattern.test(name)).map(([id]) => id))
  if (/\b(?:MAWB|MASTER)\b/.test(name) && !/\b(?:HAWB|HOUSE)\b/.test(name)) matches.delete(4)
  return matches.size === 1 ? { categoryId: [...matches][0], source: 'FILENAME', confidence: 0.95 } : { categoryId: 10, source: 'UNKNOWN', confidence: null }
}

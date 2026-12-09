import type { ExportRecordInvoice } from '@src/_workspace/types/merge-pdf/ExportRecord'

const key = (value: string) => value.trim().toUpperCase()

export const invoiceOverrideList = (value: string[] | string | null | undefined): string[] =>
  typeof value === 'string' ? JSON.parse(value) as string[] : value ?? []

export const effectiveExportInvoices = (
  source: readonly ExportRecordInvoice[],
  additions: readonly string[],
  removals: readonly string[]
): ExportRecordInvoice[] => {
  const excluded = new Set(removals.map(key))
  const original = new Map(source.map(invoice => [key(invoice.number), invoice]))
  const invoices = new Map(source.filter(invoice => !excluded.has(key(invoice.number))).map(invoice => [key(invoice.number), invoice]))
  for (const number of additions) {
    const saved = original.get(key(number))
    invoices.set(key(number), saved ? { ...saved, number } : {
      number, date: source[0]?.date ?? null, firstRow: 0, rowCount: 0,
    })
  }
  return [...invoices.values()]
}

// Save the user's changes relative to Excel, preserving earlier exclusions and
// additions even when the next workbook temporarily includes or omits them.
export const exportInvoiceChanges = (
  source: readonly ExportRecordInvoice[],
  desired: readonly string[],
  previousAdditions: readonly string[],
  previousRemovals: readonly string[]
) => {
  const sourceValues = new Map(source.map(invoice => [key(invoice.number), invoice.number]))
  const desiredKeys = new Set(desired.map(key))
  if (desiredKeys.size !== desired.length) throw new Error('Invoice numbers must not be duplicated')
  const previousAdded = new Set(previousAdditions.map(key))
  const additions = desired.filter(number => sourceValues.get(key(number)) !== number || previousAdded.has(key(number)))
  const removals = new Map(previousRemovals.filter(number => !desiredKeys.has(key(number))).map(number => [key(number), number]))
  for (const invoice of source) if (!desiredKeys.has(key(invoice.number))) removals.set(key(invoice.number), invoice.number)
  return { additions, removals: [...removals.values()] }
}

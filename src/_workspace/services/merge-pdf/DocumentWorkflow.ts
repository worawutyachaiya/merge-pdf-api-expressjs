import { AsyncLocalStorage } from 'node:async_hooks'

// EXPORT is Export Documents > Oversea (indexes reserved from Export Record).
// EXPORT_DOCUMENT and EXPORT_DOMESTIC are Export Documents > Document / Domestics:
// they use the Export document types but number and work like Import.
export type DocumentWorkflow = 'COMBINATION' | 'GENERAL' | 'EXPORT' | 'EXPORT_DOCUMENT' | 'EXPORT_DOMESTIC'
export const DOCUMENT_WORKFLOWS: readonly DocumentWorkflow[] = ['COMBINATION', 'GENERAL', 'EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC']

// Like AuditActor, the workflow belongs to one request, including async uploads.
const workflows = new AsyncLocalStorage<DocumentWorkflow>()
export const withDocumentWorkflow = <T>(workflow: DocumentWorkflow, work: () => T): T => workflows.run(workflow, work)
export const getDocumentWorkflow = (): DocumentWorkflow => workflows.getStore() ?? 'COMBINATION'
export const isGeneralDocument = (): boolean => getDocumentWorkflow() === 'GENERAL'
/** Oversea only: Export Record, indexes, declaration number. */
export const isExportDocument = (): boolean => getDocumentWorkflow() === 'EXPORT'
/** Oversea, Document and Domestics: Export document types and detection. */
export const isExportFamily = (): boolean => ['EXPORT', 'EXPORT_DOCUMENT', 'EXPORT_DOMESTIC'].includes(getDocumentWorkflow())
export const categoryWorkflow = (): 'COMBINATION' | 'EXPORT' => (isExportFamily() ? 'EXPORT' : 'COMBINATION')

// Annual running codes: Import I26-0001, Document ED26-0001, Domestics D26-0001.
const annualCodeLetters: Partial<Record<DocumentWorkflow, string>> = { COMBINATION: 'I', EXPORT_DOCUMENT: 'ED', EXPORT_DOMESTIC: 'D' }
export const annualCodeLetter = (workflow = getDocumentWorkflow()): string => annualCodeLetters[workflow] ?? 'I'

/** Entry (ใบขน) pages must be status 04 before Complete. */
export const requiresEntryStatus04 = (): boolean => ['COMBINATION', 'EXPORT'].includes(getDocumentWorkflow())
/** Completed PDFs join the daily accounting email (Import only). */
export const sendsEmailDigest = (): boolean => getDocumentWorkflow() === 'COMBINATION'

// Document types required before Complete. undefined = use REQUIRED_FOR_COMPLETE from Settings.
// Document and Domestics share the Oversea type settings, so their rule is fixed here.
const requiredCategoryCodeRules: Partial<Record<DocumentWorkflow, readonly string[]>> = {
  EXPORT_DOCUMENT: ['HAWB_AWB'],
  EXPORT_DOMESTIC: [],
}
export const requiredCategoryCodes = (): readonly string[] | undefined => requiredCategoryCodeRules[getDocumentWorkflow()]

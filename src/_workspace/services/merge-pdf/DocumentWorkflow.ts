import { AsyncLocalStorage } from 'node:async_hooks'

export type DocumentWorkflow = 'COMBINATION' | 'GENERAL'

// Like AuditActor, the workflow belongs to one request, including async uploads.
const workflows = new AsyncLocalStorage<DocumentWorkflow>()
export const withDocumentWorkflow = <T>(workflow: DocumentWorkflow, work: () => T): T => workflows.run(workflow, work)
export const getDocumentWorkflow = (): DocumentWorkflow => workflows.getStore() ?? 'COMBINATION'
export const isGeneralDocument = (): boolean => getDocumentWorkflow() === 'GENERAL'

import { Router } from 'express'

import mergePdfRoutes, { createMergePdfRouter } from './routes/merge-pdf/MergePdfRoutes'
import emailSettingsRoutes from './routes/email-settings/EmailSettingsRoutes'
import userTeamRoutes from './routes/user-teams/UserTeamRoutes'
import settingsRoutes from './routes/settings/SettingsRoutes'
import { SettingsController } from './controllers/settings/SettingsController'
import { withDocumentWorkflow, type DocumentWorkflow } from './services/merge-pdf/DocumentWorkflow'

const Routers = Router()

// Export Document / Domestics share the Oversea document types: read only, with their own required rule.
const readOnlyDocumentTypes = (workflow: DocumentWorkflow) => {
  const router = Router()
  router.use((_req, _res, next) => withDocumentWorkflow(workflow, next))
  router.post('/document-order/get', SettingsController.documentOrder)
  router.post('/other-descriptions/get', SettingsController.otherDescriptions)
  return router
}

Routers.use('/settings', settingsRoutes)

Routers.use('/email-settings', emailSettingsRoutes)
Routers.use('/user-teams', userTeamRoutes)
Routers.use('/merge-pdf', mergePdfRoutes)
Routers.use('/general-documents', createMergePdfRouter('GENERAL'))
Routers.use('/export-control/settings', (_req, _res, next) => withDocumentWorkflow('EXPORT', next), settingsRoutes)
Routers.use('/export-control/combination', createMergePdfRouter('EXPORT'))
Routers.use('/export-control/document/settings', readOnlyDocumentTypes('EXPORT_DOCUMENT'))
Routers.use('/export-control/document', createMergePdfRouter('EXPORT_DOCUMENT'))
Routers.use('/export-control/domestics/settings', readOnlyDocumentTypes('EXPORT_DOMESTIC'))
Routers.use('/export-control/domestics', createMergePdfRouter('EXPORT_DOMESTIC'))

export default Routers

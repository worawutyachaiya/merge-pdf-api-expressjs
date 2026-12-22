import { Router } from 'express'
import { SettingsController } from '@src/_workspace/controllers/settings/SettingsController'

const router = Router()
router.post('/document-order/get', SettingsController.documentOrder)
router.post('/document-order/update', SettingsController.saveDocumentOrder)
router.post('/other-descriptions/get', SettingsController.otherDescriptions)
router.post('/other-descriptions/update', SettingsController.saveOtherDescriptions)
export default router

import { Router } from 'express'
import { UserTeamController } from '@src/_workspace/controllers/user-teams/UserTeamController'

const router = Router()
router.post('/get', UserTeamController.members)
router.post('/update', UserTeamController.save)
router.post('/mine', UserTeamController.teamOf)
export default router

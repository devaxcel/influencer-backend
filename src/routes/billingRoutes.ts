import { Router } from 'express'
import { getMyBilling, getPlans, openPortal, startCheckout } from '../controllers/billingController'
import { cachePublic } from '../middlewares/cachePublic'
import { requireAuth } from '../middlewares/requireAuth'
import { requireRole } from '../middlewares/requireRole'

const router = Router()

router.get('/plans', cachePublic(300, 900), getPlans)
router.get('/me', requireAuth, getMyBilling)
router.post('/checkout', requireAuth, requireRole('business', 'representative', 'talent'), startCheckout)
router.post('/portal', requireAuth, openPortal)

export default router
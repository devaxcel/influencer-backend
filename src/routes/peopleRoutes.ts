import { Router, type Request } from 'express'
import {
  createPerson,
  deletePerson,
  getPersonBySlug,
  getPersonPhoto,
  listPeople,
  refreshPersonFollowers,
  updatePerson,
} from '../controllers/peopleController'
import { listPersonReviews } from '../controllers/agreementController'
import { cachePublic } from '../middlewares/cachePublic'
import { audit } from '../middlewares/audit'
import { requireAuth } from '../middlewares/requireAuth'
import { requireRole } from '../middlewares/requireRole'
import { validate } from '../middlewares/validate'
import { createPersonSchema } from '../validators/personValidator'
import { getPersonSnapshot } from '../services/auditSnapshots'
import { removePersonPhoto, uploadPersonPhoto } from '../controllers/uploadController'
import { uploadImage } from '../middlewares/upload'
import { getFeaturedWeek, trackProfileView } from '../controllers/featuredController'

const router = Router()

// Sirf verified ya sirf visibility badli ho to us ka apna naam, warna "person.update"
function personUpdateAction(req: Request) {
  const body = (req.body ?? {}) as { verified?: boolean; visibility?: string }
  const keys = Object.keys(body)
  if (keys.length === 1 && keys[0] === 'verified') {
    return body.verified ? 'person.verify' : 'person.unverify'
  }
  if (keys.length === 1 && keys[0] === 'visibility') {
    return body.visibility === 'hidden' ? 'person.hide' : 'person.unhide'
  }
  return 'person.update'
}

// Mehman: CDN ka jawab zyada se zyada 60s purana (verified / claimed ek minute mein dikhe; admin "_fresh" se foran).
// Kam traffic pe lamba cache = kam function chalte = kam Vercel CPU
router.get('/', cachePublic(60, 300), listPeople)
// /:slug se pehle: is hafte ke maqbool profiles, aur profile view ki ginti
router.get('/featured-week', cachePublic(300, 600), getFeaturedWeek)
router.post('/:slug/view', trackProfileView)
router.get('/photos/:id', getPersonPhoto)
// Talent (ya us ka manager / admin unclaimed pe) profile photo upload karta hai: form field "photo"
router.put('/:id/photo', requireAuth, uploadImage, uploadPersonPhoto)
router.delete('/:id/photo', requireAuth, removePersonPhoto)
// Followers abhi dobara lao (maalik / manager / admin, ghante mein ek dafa)
router.post('/:id/refresh-followers', requireAuth, refreshPersonFollowers)
router.get('/:slug/reviews', cachePublic(60, 300), listPersonReviews)
router.get('/:slug', cachePublic(60, 300), getPersonBySlug)
router.post(
  '/',
  requireAuth,
  requireRole('admin'),
  validate(createPersonSchema),
  audit({ action: 'person.create', targetType: 'person', pickTarget: (d) => d.person }),
  createPerson,
)
router.patch(
  '/:id',
  requireAuth,
  audit({
    action: personUpdateAction,
    targetType: 'person',
    pickTarget: (d) => d.person,
    loadBefore: (req) => getPersonSnapshot(String(req.params.id)),
    // Owner ki apni edit admin action nahi
    when: (req) => req.user?.role === 'admin',
  }),
  updatePerson,
)
router.delete(
  '/:id',
  requireAuth,
  requireRole('admin'),
  audit({
    action: 'person.delete',
    targetType: 'person',
    pickTarget: () => null,
    loadBefore: (req) => getPersonSnapshot(String(req.params.id)),
  }),
  deletePerson,
)

export default router

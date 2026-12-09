import { migrateLegacyClaims } from '../models/ProfileClaim'
import { migrateLegacyBusinessRoles } from '../models/User'
import { syncVerifiedWithClaims } from './personModerationService'

// Purane data ki safai. Pehle har cold start pe chalti thi (CPU zaya); ab roz ek dafa cron mein
export async function runMaintenance() {
  const results = await Promise.allSettled([migrateLegacyClaims(), migrateLegacyBusinessRoles(), syncVerifiedWithClaims()])
  const failed = results.filter((r) => r.status === 'rejected').length
  for (const r of results) if (r.status === 'rejected') console.warn('[maintenance] step failed:', r.reason instanceof Error ? r.reason.message : r.reason)
  return { steps: results.length, failed }
}

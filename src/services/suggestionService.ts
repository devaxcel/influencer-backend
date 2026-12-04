import { randomUUID } from 'node:crypto'
import Suggestion, { type SuggestionSocial } from '../models/Suggestion'
import SuggestionSetting from '../models/SuggestionSetting'
import { Person } from '../models/Person'
import { env } from '../config/env'
import type { FollowerPlatform } from '../constants/people'
import { handleFromUrl, handleLooksLikeName } from '../utils/socialHandle'
import { fitText } from '../utils/fitText'
import { tavilyFollowers } from './followers/tavily'
import { canonicalYoutube, youtubeChannel } from './followers/youtube'

import { recordStat } from './suggestionStats'
import { hasSearchKey, secret } from './apiSettings'
import { askLlm } from './llm'
import { webSearch } from './webSearch'
import { CATEGORY_CONFIG, GROUP_SIZE, categoryOrder, professionFor, type SuggestionCategory } from './suggestionCategories'

export { GROUP_SIZE }
const PLATFORM_ORDER: FollowerPlatform[] = ['youtube', 'instagram', 'tiktok', 'x', 'facebook']
const SOCIAL_DOMAINS = ['instagram.com', 'youtube.com', 'tiktok.com', 'x.com', 'twitter.com', 'facebook.com']

const TOPICS = [
  'technology', 'food', 'fashion and beauty', 'cricket and sports', 'comedy and entertainment',
  'education', 'travel', 'gaming', 'fitness and health', 'music', 'news and journalism',
  'business and finance', 'lifestyle and vlogging', 'motivation and self improvement',
]

const MAX_ROUNDS = 3
const MAX_LOOKUPS_PER_PERSON = 4
const GENERATION_BUDGET_MS = 240_000
const STALE_LOCK_MS = 10 * 60 * 1000

export const todayKey = () => new Date().toISOString().slice(0, 10)

const norm = (value: string) =>
  value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '')

const nameTokens = (name: string) =>
  name.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3)

const PROFILE_URL: Record<FollowerPlatform, (handle: string) => string> = {
  instagram: (h) => `https://www.instagram.com/${h}/`,
  youtube: (h) => (/^UC[\w-]{22}$/.test(h) ? `https://www.youtube.com/channel/${h}` : `https://www.youtube.com/@${h}`),
  tiktok: (h) => `https://www.tiktok.com/@${h}`,
  x: (h) => `https://x.com/${h}`,
  facebook: (h) => `https://www.facebook.com/${h}`,
}

export const identityOf = (platform: string, handle: string) => `${platform}:${handle.toLowerCase()}`

// ---------- Settings ----------

async function ensureSetting() {
  try {
    await SuggestionSetting.updateOne(
      { key: 'global' },
      { $setOnInsert: { key: 'global', enabled: true, generationStatus: 'idle' } },
      { upsert: true },
    )
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error
  }
  return SuggestionSetting.findOne({ key: 'global' }).lean()
}

export async function suggestionsEnabled() {
  const setting = await SuggestionSetting.findOne({ key: 'global' }).lean()
  return setting?.enabled ?? true
}

export async function setSuggestionsEnabled(enabled: boolean) {
  return SuggestionSetting.findOneAndUpdate(
    { key: 'global' },
    { $set: { enabled } },
    { upsert: true, returnDocument: 'after' },
  ).lean()
}

export function suggestionIntervalMs() {
  return env.suggestionsIntervalSeconds * 1000
}

export function missingKeys() {
  // Kam az kam ek search provider (Tavily / Brave / Serper) chahiye; AI (Anthropic / Groq) optional hai
  return hasSearchKey() ? [] : ['a search API key (Tavily, Brave or Serper)']
}

const retryAfterMs = () => Math.min(suggestionIntervalMs(), 10 * 60 * 1000)

export async function generationStatus() {
  const setting = await ensureSetting()
  const now = Date.now()
  const running = setting?.generationStatus === 'running' && Boolean(setting.generationStartedAt) && now - setting!.generationStartedAt!.getTime() < STALE_LOCK_MS
  let nextAt: Date | null = null
  if (setting?.enabled) {
    const fromSuccess = setting.lastGeneratedAt ? setting.lastGeneratedAt.getTime() + suggestionIntervalMs() : now
    const fromError = setting.lastError && setting.lastAttemptAt ? setting.lastAttemptAt.getTime() + retryAfterMs() : 0
    nextAt = new Date(Math.max(fromSuccess, fromError))
  }
  return {
    enabled: setting?.enabled ?? true,
    generating: running,
    lastGeneratedAt: setting?.lastGeneratedAt ?? null,
    nextGenerationAt: nextAt,
    lastError: setting?.lastError ?? null,
    intervalSeconds: env.suggestionsIntervalSeconds,
    missingKeys: missingKeys(),
  }
}

function isDue(setting: Awaited<ReturnType<typeof ensureSetting>>, now: number) {
  if (!setting?.enabled) return false
  if (setting.lastError && setting.lastAttemptAt && now - setting.lastAttemptAt.getTime() < retryAfterMs()) return false
  return !setting.lastGeneratedAt || now - setting.lastGeneratedAt.getTime() >= suggestionIntervalMs()
}

async function acquireLock() {
  const now = new Date()
  return SuggestionSetting.findOneAndUpdate(
    {
      key: 'global',
      $or: [
        { generationStatus: { $ne: 'running' } },
        { generationStartedAt: { $lt: new Date(now.getTime() - STALE_LOCK_MS) } },
        { generationStartedAt: { $exists: false } },
      ],
    },
    { 
      $set: { generationStatus: 'running', generationStartedAt: now, lastAttemptAt: now },
      $inc: { cycle: 1 }
    },
    { returnDocument: 'after' },
  ).lean()
}

export type GenerationResult =
  | { status: 'generated'; batchId: string; count: number }
  | { status: 'not_due' | 'busy' | 'disabled' }
  | { status: 'failed'; error: string }

export async function generateIfDue(force = false, userCountry = 'PK'): Promise<GenerationResult> {
  const setting = await ensureSetting()
  if (!force && !setting?.enabled) return { status: 'disabled' }
  
  if (force && setting?.lastGeneratedAt) {
    const timeSinceLast = Date.now() - setting.lastGeneratedAt.getTime()
    if (timeSinceLast < 5000) return { status: 'not_due' }
  }

  if (!force && !isDue(setting, Date.now())) return { status: 'not_due' }

  const missing = missingKeys()
  if (missing.length) {
    const error = `No search API key is set (${missing.join(' and ')}). Add one in Admin → API settings.`
    await SuggestionSetting.updateOne({ key: 'global' }, { $set: { lastError: error, lastAttemptAt: new Date() } })
    return { status: 'failed', error }
  }

  const lock = await acquireLock()
  if (!lock) return { status: 'busy' }

  try {
    const docs = await buildGroup(lock.cycle ?? 0, lock.rotation ?? 0, userCountry)
    const batchId = `${new Date().toISOString()}-${randomUUID().slice(0, 8)}`
    const generatedAt = new Date()
    
    await Suggestion.insertMany(
      docs.map((doc: any) => ({ ...doc, batchId, generatedAt, date: todayKey(), status: 'pending' })),
    )
    
    // Roz ka hisaab (admin stats): kis category ki kitni bani
    for (const doc of docs) await recordStat('generated', (doc as { category?: string }).category)

    // ✅ SMART CLEANUP: Purana fizool data delete karo taake DB full na ho
    await Suggestion.deleteMany({
      batchId: { $ne: batchId },
      status: { $ne: 'pending' }, 
    })

    await SuggestionSetting.updateOne(
      { key: 'global' },
      { $set: { lastGeneratedAt: generatedAt, lastError: null }, $inc: { rotation: 1 } },
    )
    return { status: 'generated', batchId, count: docs.length }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[suggestions] generation failed:', message)
    await SuggestionSetting.updateOne({ key: 'global' }, { $set: { lastError: message.slice(0, 500) } })
    return { status: 'failed', error: message }
  } finally {
    await SuggestionSetting.updateOne({ key: 'global' }, { $set: { generationStatus: 'idle' } })
  }
}

// ---------- 1. Discovery (Tavily) ----------

async function discover(category: SuggestionCategory, round: number, seed: number) {
  if (!hasSearchKey()) return ''
  const config = CATEGORY_CONFIG[category]
  // Seed (rotation) aur round se roz alag query / topic, taake roz naye log milen
  const template = config.queries[(seed + round) % config.queries.length]
  const topic = TOPICS[(seed * 2 + round) % TOPICS.length]
  const query = template.replace('{topic}', topic)
  // Provider Admin → API settings ki tarteeb se; ek ki limit ho to agla khud chalta hai
  const data = await webSearch({ query, answer: true, maxResults: 6, news: config.news, days: 7 })
  const parts = [data.answer ?? '', ...data.results.map((r) => `${r.title}\n${r.content.slice(0, 1500)}`)]
  return parts.join('\n\n').slice(0, 12_000)
}

// ---------- 2. Extract Candidates (Anthropic OR Tavily Regex) ----------

interface Candidate {
  name: string
  category: SuggestionCategory
  country?: string
  headline?: string
  reason?: string
}

async function extractWithLlm(category: SuggestionCategory, evidence: string, want: number): Promise<Candidate[]> {
  const who = CATEGORY_CONFIG[category].who

  const prompt = `From the following web search text, list up to ${want} individual people who are ${who}.
  Rules:
  - Only people whose full name is written in the text. Never add anyone from memory.
  - Individuals only (no brands, TV channels, agencies, parties or lists).
  - Do not include follower counts.
  - "country" is the person's 2-letter ISO country code, only if the text says it (otherwise leave it out).
  - Return JSON only: {"candidates":[{"name": "Full Name", "headline": "Short bio based on text", "country": "PK"}]}

  Search text:
  ${evidence}`

  // Anthropic (paid) ya Groq (free tier): Admin → API settings ka "AI provider"
  const text = await askLlm(prompt, { maxTokens: 1000 })
  if (!text) return []
  try {
    const jsonStart = text.indexOf('{')
    const jsonEnd = text.lastIndexOf('}')
    if (jsonStart === -1 || jsonEnd === -1) return []
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1))
    return (parsed.candidates || []).map((c: { name: string; headline?: string; country?: string }) => ({
      name: c.name,
      category,
      headline: c.headline,
      country: typeof c.country === 'string' && /^[A-Za-z]{2}$/.test(c.country) ? c.country.toUpperCase() : undefined,
    }))
  } catch (error) {
    console.warn('[suggestions] could not read the AI answer', (error as Error).message)
    return []
  }
}

async function extractCandidates(
  category: SuggestionCategory,
  evidence: string,
  want: number,
  avoid: string[],
): Promise<Candidate[]> {
  if (!evidence) return []

  let candidates: Candidate[] = []

  // 1. AI (Anthropic ya Groq) agar koi key lagi ho
  candidates = await extractWithLlm(category, evidence, want)

  // 2. AI nahi hai ya kuch na mila: regex se (kam sahi, magar mehnga nahi)
  if (candidates.length === 0) {
    const out: Candidate[] = []
    const lines = evidence.split('\n')
    const seen = new Set<string>()
    const stopWords = new Set(['top', 'best', 'content', 'united', 'states', 'focus', 'creators', 'influencers', 'pakistani', 'international', 'social', 'media', 'youtube', 'instagram', 'tiktok', 'tech', 'pakistan', 'news', 'digital', 'marketing', 'agency', 'brand', 'city', 'cantt', 'museum', 'crafts', 'history', 'group', 'daily', 'life', 'vlog', 'channel', 'official', 'account', 'followers', 'verified'])

    for (const line of lines) {
      if (out.length >= want) break
      const cleanLine = line.trim()
      if (cleanLine.length < 5 || cleanLine.startsWith('#') || cleanLine.startsWith('http')) continue
      const match = cleanLine.match(/([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})/)
      if (match) {
        const name = match[1].trim()
        const parts = name.split(' ')
        if (parts.some(part => stopWords.has(part.toLowerCase()))) continue
        const normName = norm(name)
        if (avoid.some(a => norm(a) === normName) || seen.has(normName) || parts.length < 2) continue
        seen.add(normName)
        out.push({ name, category, headline: cleanLine.slice(0, 150), reason: 'Verified via web search' })
      }
    }
    candidates = out
  }

  return candidates.filter(c => !avoid.some(a => norm(a) === norm(c.name)))
}

// ---------- 3 + 4. Verify Social Accounts ----------

export interface VerifiedAccount extends SuggestionSocial {
  platform: FollowerPlatform
  handle: string
  followers: number
}

interface Verified {
  candidate: Candidate
  accounts: VerifiedAccount[]
  photoUrl?: string
  total: number
}

async function findHandles(candidate: Candidate) {
  const tokens = nameTokens(candidate.name)
  const scored = new Map<FollowerPlatform, Map<string, number>>()
  const add = (platform: FollowerPlatform, handle: string, score: number) => {
    const byHandle = scored.get(platform) ?? new Map<string, number>()
    byHandle.set(handle, (byHandle.get(handle) ?? 0) + score)
    scored.set(platform, byHandle)
  }

  try {
    const data = await webSearch({
      query: `${candidate.name} official account`,
      domains: SOCIAL_DOMAINS,
      depth: 'basic',
      maxResults: 6,
      timeoutMs: 15_000,
    })
    for (const result of data.results) {
      if (!result.url) continue
      const titleOnly = result.title.toLowerCase()
      const title = `${result.title} ${result.content.slice(0, 300)}`.toLowerCase()
      const nameInPage = tokens.length > 0 && tokens.every((token) => title.includes(token))
      const nameInTitle = tokens.length > 0 && tokens.every((token) => titleOnly.includes(token))
      for (const platform of PLATFORM_ORDER) {
        // handleFromUrl platform ke apne pages (popular, explore, watch...) ko account nahi maanta
        const handle = handleFromUrl(platform, result.url)
        if (!handle) continue
        const looksLikeName = handleLooksLikeName(candidate.name, handle)
        // Account tab maana jata hai jab handle naam se milta ho, ya (na milta ho to) us account ke apne page ke
        // TITLE mein poora naam ho. Sirf "page ke text mein naam aaya" kaafi nahi: "E! News" ke page pe Kevin Hart ka
        // zikr hota hai magar wo uska account nahi (pehle ye galat accounts aur galat followers ban jate the)
        if (!looksLikeName && !nameInTitle) continue
        add(platform, handle, (looksLikeName ? 3 : 0) + (nameInPage ? 1 : 0) + (nameInTitle ? 1 : 0))
      }
    }
  } catch (error) {
    console.warn('[suggestions] social search failed for', candidate.name, (error as Error).message)
  }

  return PLATFORM_ORDER.flatMap((platform) =>
    [...(scored.get(platform) ?? new Map()).entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([handle]) => ({ platform, handle })),
  )
}

async function verifyCandidate(candidate: Candidate, known: Set<string>): Promise<Verified | null> {
  const options = await findHandles(candidate)
  const accounts: VerifiedAccount[] = []
  let photoUrl: string | undefined
  let lookups = 0
  const tokens = nameTokens(candidate.name)

  for (const platform of PLATFORM_ORDER) {
    if (accounts.some((account) => account.platform === platform)) continue
    for (const option of options.filter((o) => o.platform === platform)) {
      if (lookups >= MAX_LOOKUPS_PER_PERSON) break
      if (known.has(identityOf(platform, option.handle))) return null
      lookups += 1
      const now = new Date()
      if (platform === 'youtube') {
        if (!secret('youtube')) continue
        try {
          const channel = await youtubeChannel(option.handle)
          if (!channel || channel.subscribers === null) continue
          const title = channel.title.toLowerCase()
          if (tokens.length && !tokens.some((token) => title.includes(token))) continue
          // Channel ka asal handle (@casey), search mein mila purana naam (caseyneistat) nahi: wo link 404 deta hai
          const real = canonicalYoutube(channel)
          accounts.push({
            platform,
            handle: real.handle,
            url: real.url,
            followers: channel.subscribers,
            followersSourceUrl: `https://www.youtube.com/channel/${channel.id}`,
            followersUpdatedAt: now,
          })
          photoUrl = photoUrl ?? channel.thumbnail
          break
        } catch {
          continue
        }
      }
      const result = await tavilyFollowers(platform as Exclude<FollowerPlatform, 'youtube'>, option.handle)
      if (result.status !== 'ok') continue
      accounts.push({
        platform,
        handle: option.handle,
        url: PROFILE_URL[platform](option.handle),
        followers: result.count,
        followersSourceUrl: result.sourceUrl,
        followersUpdatedAt: now,
      })
      break
    }
  }

  const total = accounts.reduce((sum, account) => sum + account.followers, 0)
  
  // ✅ Kam az kam 50,000 followers wala hi select hoga
  if (accounts.length === 0 || total < 50000) return null
  
  return { candidate, accounts, photoUrl, total }
}

// Ek handle ko is platform pe parakho: YouTube channel API se (naam mile, subscribers dikhein), baqi platforms search se
// (us account ke apne page se followers). Pass ho to account (asal handle, link, followers), warna null
async function verifyOption(platform: FollowerPlatform, handle: string, tokens: string[]): Promise<VerifiedAccount | null> {
  const now = new Date()
  if (platform === 'youtube') {
    if (!secret('youtube')) return null
    try {
      const channel = await youtubeChannel(handle)
      if (!channel || channel.subscribers === null) return null
      if (tokens.length && !tokens.some((token) => channel.title.toLowerCase().includes(token))) return null
      const real = canonicalYoutube(channel)
      return {
        platform,
        handle: real.handle,
        url: real.url,
        followers: channel.subscribers,
        followersSourceUrl: `https://www.youtube.com/channel/${channel.id}`,
        followersUpdatedAt: now,
      }
    } catch {
      return null
    }
  }
  const result = await tavilyFollowers(platform as Exclude<FollowerPlatform, 'youtube'>, handle)
  if (result.status !== 'ok') return null
  return { platform, handle, url: PROFILE_URL[platform](handle), followers: result.count, followersSourceUrl: result.sourceUrl, followersUpdatedAt: now }
}

// Admin ke "Check accounts" ke liye: is naam ka sahi account is platform pe dhoondo aur followers ke saath verify karo.
// Na mile to null (zabardasti koi account nahi lagta)
export async function findVerifiedAccount(
  name: string,
  platform: FollowerPlatform,
  exclude: string[] = [],
): Promise<VerifiedAccount | null> {
  const options = (await findHandles({ name, category: 'influencer' }))
    .filter((option) => option.platform === platform && !exclude.includes(option.handle.toLowerCase()))
    .slice(0, 2)
  const tokens = nameTokens(name)
  for (const option of options) {
    const account = await verifyOption(platform, option.handle, tokens)
    if (account) return account
  }
  return null
}

// Is naam ke saare verified accounts (har platform pe ek), jin platforms / handles ko skip karna ho wo chhor kar.
// Admin ke "Find accounts" ke liye: ek search, phir har platform pe sab se achhe handle ko verify
export async function findVerifiedAccounts(
  name: string,
  options: { skipPlatforms?: string[]; excludeHandles?: string[] } = {},
): Promise<VerifiedAccount[]> {
  const skip = new Set(options.skipPlatforms ?? [])
  const exclude = new Set((options.excludeHandles ?? []).map((handle) => handle.toLowerCase()))
  const found = (await findHandles({ name, category: 'influencer' })).filter(
    (option) => !skip.has(option.platform) && !exclude.has(option.handle.toLowerCase()),
  )
  const tokens = nameTokens(name)
  const accounts: VerifiedAccount[] = []
  let lookups = 0
  for (const platform of PLATFORM_ORDER) {
    if (skip.has(platform)) continue
    for (const option of found.filter((o) => o.platform === platform)) {
      if (lookups >= 8) break
      lookups += 1
      const account = await verifyOption(platform, option.handle, tokens)
      if (account) {
        accounts.push(account)
        break
      }
    }
  }
  return accounts
}

async function knownIdentities() {
  const [people, past] = await Promise.all([
    Person.find().select('name socialAccounts.platform socialAccounts.handle').limit(5000).lean(),
    Suggestion.find().select('name socials.platform socials.handle').limit(5000).lean(),
  ])
  const names = new Set<string>()
  const handles = new Set<string>()
  for (const item of [...people.map((p) => ({ name: p.name, socials: p.socialAccounts })), ...past]) {
    names.add(norm(item.name))
    for (const social of item.socials ?? []) {
      if (social.handle) handles.add(identityOf(social.platform, social.handle))
    }
  }
  return { names, handles, avoid: [...people, ...past].map((p) => p.name) }
}

// Ek category ka ek verified insaan: is category ke queries chalao, candidates nikalo, accounts verify karo
async function pickForCategory(
  category: SuggestionCategory,
  rounds: number,
  rotation: number,
  state: { started: number; known: Awaited<ReturnType<typeof knownIdentities>>; tried: Set<string> },
): Promise<Verified | null> {
  for (let round = 0; round < rounds; round += 1) {
    if (Date.now() - state.started > GENERATION_BUDGET_MS) return null
    let evidence: string
    try {
      evidence = await discover(category, round, rotation)
    } catch (error) {
      console.warn(`[suggestions] ${category} search failed:`, (error as Error).message)
      continue
    }
    const candidates = (await extractCandidates(category, evidence, 5, state.known.avoid)).filter(
      (candidate) => !state.known.names.has(norm(candidate.name)) && !state.tried.has(norm(candidate.name)),
    )
    for (let i = 0; i < candidates.length; i += 3) {
      if (Date.now() - state.started > GENERATION_BUDGET_MS) return null
      const batch = candidates.slice(i, i + 3)
      batch.forEach((candidate) => state.tried.add(norm(candidate.name)))
      const results = await Promise.all(batch.map((c) => verifyCandidate(c, state.known.handles)))
      const found = results.find((result): result is Verified => Boolean(result))
      if (found) {
        state.known.names.add(norm(found.candidate.name))
        found.accounts.forEach((a) => state.known.handles.add(identityOf(a.platform, a.handle)))
        return found
      }
    }
  }
  return null
}

// Roz ke 3: rotation ki pehli 3 categories se ek ek. Koi category verify na ho to baqi 2 (backup) mein se bharte hain
async function buildGroup(_cycle: number, rotation: number, userCountry: string) {
  const state = { started: Date.now(), known: await knownIdentities(), tried: new Set<string>() }
  const order = categoryOrder(rotation)
  const picked: Verified[] = []
  const gaps: SuggestionCategory[] = []

  for (const category of order.slice(0, GROUP_SIZE)) {
    const found = await pickForCategory(category, MAX_ROUNDS, rotation, state)
    if (found) picked.push(found)
    else gaps.push(category)
  }
  for (const category of order.slice(GROUP_SIZE)) {
    if (picked.length >= GROUP_SIZE) break
    const found = await pickForCategory(category, 1, rotation, state)
    if (found) picked.push(found)
  }
  if (picked.length < GROUP_SIZE) {
    throw new Error(`Only ${picked.length} of ${GROUP_SIZE} could be verified${gaps.length ? ` (no match for: ${gaps.join(', ')})` : ''}.`)
  }

  return picked.map(({ candidate, accounts, photoUrl, total }) => {
    const top = [...accounts].sort((a, b) => b.followers - a.followers)[0]
    const country = candidate.country || ''
    return {
      name: candidate.name.trim(),
      category: candidate.category,
      scope: country === userCountry ? ('national' as const) : ('international' as const),
      country,
      // Profile headline 160 se lambi nahi ho sakti: pehle approve par "Person validation failed" aata tha
      headline: fitText(candidate.headline, 150) || CATEGORY_CONFIG[candidate.category].label,
      reason: candidate.reason?.trim() || `${CATEGORY_CONFIG[candidate.category].label}, verified on ${accounts.map((a) => a.platform).join(', ')}`,
      photoUrl,
      username: top.handle,
      followerCount: total,
      identityKey: identityOf(top.platform, top.handle),
      socials: accounts,
      profession: professionFor(candidate.category, candidate.headline),
      industry: CATEGORY_CONFIG[candidate.category].industry,
      topics: [],
    }
  })
}

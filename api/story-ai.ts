import type { VercelRequest, VercelResponse } from '@vercel/node'
import { del } from '@vercel/blob'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'
import { chatJson, httpError, speechToText } from './_ai.js'

/**
 * Transcription and writing for new stories. It runs here so phones never talk to OpenAI directly
 * (failures there surfaced only as "Connection error"), and to keep the key private.
 *
 * POST /api/story-ai?action=transcribe  body: raw audio, or JSON { audioUrl } → { text }
 * POST /api/story-ai?action=upload-token { pathname } → { token }  for audio over Vercel's 4.5 MB limit
 * POST /api/story-ai?action=clean   { transcript } → { title, cleanedTranscript }
 * POST /api/story-ai?action=moments { transcript } → { moments }
 *   All need `Authorization: Bearer <supabase access token>`.
 * GET /api/story-ai → health check: transcribes a sample clip and runs a tiny prompt for real
 */

const MAX_AUDIO_BYTES = 25_000_000
const MAX_TRANSCRIPT_CHARS = 30_000

const CLEAN_PROMPT = `You clean up bedtime story transcripts while PRESERVING THE PARENT'S EXACT WORDS.

This is critical: A parent told this story to their child. Their words are precious and must be kept exactly as spoken. Their children will read this years from now.

DO:
- Remove filler words: "um", "uh", "like", "you know", "so", "well" (when used as filler)
- Remove repeated/stuttered words: "the the" → "the"
- Remove child interruptions: "Daddy I need water", "What's that?"
- Remove parent asides: "Hold on sweetie", "One second", "Where was I"
- Fix obvious transcription errors ONLY if the intended word is 100% clear
- Add paragraph breaks at natural story beats
- Generate a short catchy title (3-6 words)

DO NOT:
- Rewrite sentences
- Add words that weren't spoken
- Change the storyteller's vocabulary or style
- "Improve" the prose
- Make it sound more "book-like"

The output should be the parent's authentic voice, just cleaned up.

Return JSON:
{
  "title": "Short Catchy Title",
  "cleanedTranscript": "The cleaned story text with their exact words..."
}`

const MOMENTS_PROMPT = `You extract EXACTLY 3 key visual moments from bedtime stories for illustration.

For each moment, provide:
1. A brief description of what's happening
2. Characters present with DETAILED appearance descriptions (be specific: colors, clothing, features)
3. The setting/background
4. The mood (silly, adventurous, peaceful, exciting, etc.)

CRITICAL RULES:
- You MUST return EXACTLY 3 moments, no more, no less
- Character descriptions must be CONSISTENT across all 3 moments
- If the bear is "a large brown bear with a red scarf" in moment 1, use that EXACT description in moments 2 and 3

Return a JSON object with a "moments" array containing exactly 3 objects:
{
  "moments": [
    {
      "index": 1,
      "description": "Scene 1 description",
      "characters": [{"name": "Bobby", "appearance": "detailed appearance", "position": "position in scene"}],
      "setting": "Setting description",
      "mood": "mood"
    },
    {
      "index": 2,
      "description": "Scene 2 description",
      "characters": [{"name": "Bobby", "appearance": "SAME detailed appearance", "position": "position"}],
      "setting": "Setting description",
      "mood": "mood"
    },
    {
      "index": 3,
      "description": "Scene 3 description",
      "characters": [{"name": "Bobby", "appearance": "SAME detailed appearance", "position": "position"}],
      "setting": "Setting description",
      "mood": "mood"
    }
  ]
}`

const blobToken = () => process.env.BLOB_READ_WRITE_TOKEN || process.env.VITE_BLOB_READ_WRITE_TOKEN

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === 'GET') return res.status(200).json(await healthCheck(req))
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

    await requireUser(req)

    switch (req.query.action) {
      case 'transcribe':
        return res.status(200).json({ text: await transcribe(req) })
      case 'upload-token': {
        const pathname = String(req.body?.pathname || '')
        if (!/^recordings\/[\w-]+\.(webm|mp4)$/.test(pathname)) throw httpError(400, 'Invalid recording name')
        const token = await generateClientTokenFromReadWriteToken({
          token: blobToken(),
          pathname,
          maximumSizeInBytes: MAX_AUDIO_BYTES,
          addRandomSuffix: true,
        })
        return res.status(200).json({ token })
      }
      case 'clean':
        return res.status(200).json(await chatJson(CLEAN_PROMPT, transcriptOf(req), 0.2))
      case 'moments':
        return res.status(200).json(await chatJson(MOMENTS_PROMPT, transcriptOf(req), 0.5))
      default:
        return res.status(400).json({ error: 'Unknown action' })
    }
  } catch (error: any) {
    console.error('/api/story-ai failed:', req.query.action, error.message)
    return res.status(error.status || 500).json({ error: error.message || 'Request failed' })
  }
}

async function requireUser(req: VercelRequest) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!token) throw httpError(401, 'Please sign in again')
  const response = await fetch(`${process.env.VITE_SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: process.env.VITE_SUPABASE_ANON_KEY || '', Authorization: `Bearer ${token}` }
  })
  if (!response.ok) throw httpError(401, 'Your sign-in expired. Please sign in again')
}

function transcriptOf(req: VercelRequest): string {
  const transcript = String(req.body?.transcript || '')
  if (!transcript.trim()) throw httpError(400, 'No transcript provided')
  if (transcript.length > MAX_TRANSCRIPT_CHARS) throw httpError(413, 'Story is too long')
  return transcript
}

async function transcribe(req: VercelRequest): Promise<string> {
  if (Buffer.isBuffer(req.body)) {
    return speechToText(req.body, String(req.query.ext) === 'mp4' ? 'mp4' : 'webm')
  }

  // Large recordings arrive through Blob storage and are deleted once transcribed
  const audioUrl = String(req.body?.audioUrl || '')
  const url = URL.canParse(audioUrl) ? new URL(audioUrl) : null
  if (url?.protocol !== 'https:' || !url.hostname.endsWith('.public.blob.vercel-storage.com') || !url.pathname.startsWith('/recordings/')) {
    throw httpError(400, 'No audio provided')
  }
  const response = await fetch(url)
  if (!response.ok) throw httpError(502, `Could not read the uploaded recording (${response.status})`)
  try {
    return await speechToText(Buffer.from(await response.arrayBuffer()), url.pathname.endsWith('.mp4') ? 'mp4' : 'webm')
  } finally {
    await del(url.href, { token: blobToken() }).catch(err => console.error('Could not delete recording:', err.message))
  }
}

// Remembered per instance so repeated visits don't cost anything
let lastHealth: { at: number, result: unknown } | null = null

async function healthCheck(req: VercelRequest) {
  if (lastHealth && Date.now() - lastHealth.at < 5 * 60_000) return lastHealth.result
  const sample = await fetch(`https://${req.headers.host}/health-check.mp4`)
  if (!sample.ok) throw httpError(500, 'Health check sample is missing')
  const providers: string[] = []
  const heard = await speechToText(Buffer.from(await sample.arrayBuffer()), 'mp4', p => providers.push(`transcription: ${p}`))
  const reply = await chatJson('Reply with JSON only.', 'Return {"ok":true}', 0, p => providers.push(`writing: ${p}`))
  const result = { status: heard && reply.ok ? 'OK' : 'ERROR', heard, providers }
  lastHealth = { at: Date.now(), result }
  return result
}

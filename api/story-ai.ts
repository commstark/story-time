import type { VercelRequest, VercelResponse } from '@vercel/node'
import { del } from '@vercel/blob'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'

/**
 * All OpenAI work for new stories. It runs here so phones never talk to OpenAI directly
 * (failures there surfaced only as "Connection error"), and to keep the key private.
 *
 * POST /api/story-ai?action=transcribe  body: raw audio, or JSON { audioUrl } → { text }
 * POST /api/story-ai?action=upload-token { pathname } → { token }  for audio over Vercel's 4.5 MB limit
 * POST /api/story-ai?action=clean   { transcript } → { title, cleanedTranscript }
 * POST /api/story-ai?action=moments { transcript } → { moments }
 *   All need `Authorization: Bearer <supabase access token>`.
 * GET /api/story-ai → health check: is the OpenAI account usable right now?
 */

const OPENAI = 'https://api.openai.com/v1'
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

const openaiKey = () => (process.env.OPENAI_API_KEY || process.env.VITE_OPENAI_API_KEY || '').trim()
const blobToken = () => process.env.BLOB_READ_WRITE_TOKEN || process.env.VITE_BLOB_READ_WRITE_TOKEN

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (!openaiKey()) throw httpError(503, 'The OpenAI key is not set in Vercel')

    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'public, s-maxage=60')
      await chat('Reply with JSON.', 'Return {"ok":true}', 0)
      return res.status(200).json({ status: 'OK' })
    }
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
        return res.status(200).json(await chat(CLEAN_PROMPT, transcriptOf(req), 0.2))
      case 'moments':
        return res.status(200).json(await chat(MOMENTS_PROMPT, transcriptOf(req), 0.5))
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
    return whisper(req.body, String(req.query.ext) === 'mp4' ? 'mp4' : 'webm')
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
    return await whisper(Buffer.from(await response.arrayBuffer()), url.pathname.endsWith('.mp4') ? 'mp4' : 'webm')
  } finally {
    await del(url.href, { token: blobToken() }).catch(err => console.error('Could not delete recording:', err.message))
  }
}

function whisper(audio: Buffer, ext: 'mp4' | 'webm'): Promise<string> {
  if (!audio.length) throw httpError(400, 'The recording is empty')
  const send = (fields: Record<string, string>) => {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(audio)], { type: `audio/${ext}` }), `story.${ext}`)
    for (const [name, value] of Object.entries(fields)) form.append(name, value)
    return fetch(`${OPENAI}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey()}` },
      body: form,
    })
  }
  return withFallback(
    () => send({ model: 'whisper-1', language: 'en' }),
    () => send({ model: 'gpt-transcribe' })
  ).then(data => String(data.text || ''))
}

async function chat(system: string, user: string, temperature: number): Promise<any> {
  const send = (model: Record<string, string>) => fetch(`${OPENAI}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${openaiKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...model,
      temperature,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  })
  const data = await withFallback(
    () => send({ model: 'gpt-4o' }),
    // gpt-6-luna only accepts a custom temperature with reasoning off
    () => send({ model: 'gpt-6-luna', reasoning_effort: 'none' })
  )
  return JSON.parse(data.choices?.[0]?.message?.content || '{}')
}

// OpenAI retires gpt-4o on 2027-01-14 and whisper-1 on 2027-02-26. When a model is
// rejected, use its replacement so the app keeps working through the switch.
async function withFallback(current: () => Promise<Response>, replacement: () => Promise<Response>): Promise<any> {
  let response = await current()
  if ([400, 403, 404, 410].includes(response.status)) {
    console.warn('Trying the replacement model:', (await response.text()).slice(0, 300))
    response = await replacement()
  }
  if (response.ok) return response.json()

  const detail: any = await response.json().catch(() => ({}))
  const code = detail.error?.code || detail.error?.type || response.status
  console.error('OpenAI error', response.status, code)
  if (response.status === 401) throw httpError(502, 'OpenAI rejected the API key. It needs replacing in Vercel')
  if (response.status === 429 && /quota|billing/.test(String(code))) {
    throw httpError(502, 'The OpenAI account is out of credit. Add credit at platform.openai.com, then try again')
  }
  if (response.status === 429) throw httpError(502, 'OpenAI is busy. Please try again in a minute')
  throw httpError(502, `OpenAI returned an error (${response.status}, ${code})`)
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

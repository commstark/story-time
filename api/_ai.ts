import { fal } from '@fal-ai/client'

/**
 * Speech-to-text and JSON chat. Uses OpenAI when its key works, otherwise fal.ai (which
 * already paints the pictures), so one dead key or empty account can't stop stories.
 */
const OPENAI = 'https://api.openai.com/v1'
const FAL_CHAT_MODEL = 'anthropic/claude-opus-5.5'

type OnProvider = (provider: 'openai' | 'fal') => void

const openaiKey = () => (process.env.OPENAI_API_KEY || process.env.VITE_OPENAI_API_KEY || '').trim()

export function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

export function speechToText(audio: Buffer, ext: 'mp4' | 'webm', onProvider?: OnProvider): Promise<string> {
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
  return firstWorking(
    async () => {
      const data = await openai(
        () => send({ model: 'whisper-1', language: 'en' }),
        () => send({ model: 'gpt-transcribe' })
      )
      return String(data.text || '')
    },
    async () => {
      configureFal()
      const audioUrl = await fal.storage.upload(
        new File([new Uint8Array(audio)], `story.${ext}`, { type: `audio/${ext}` }),
        { lifecycle: { expiresIn: '1h' } }
      )
      const data = await runFal('fal-ai/whisper', {
        audio_url: audioUrl,
        task: 'transcribe',
        language: 'en',
      })
      return String(data.text || '').trim()
    },
    onProvider
  )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function chatJson(system: string, user: string, temperature: number, onProvider?: OnProvider): Promise<any> {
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
  return firstWorking(
    async () => {
      const data = await openai(
        () => send({ model: 'gpt-4o' }),
        // gpt-6-luna only accepts a custom temperature with reasoning off
        () => send({ model: 'gpt-6-luna', reasoning_effort: 'none' })
      )
      return parseJson(data.choices?.[0]?.message?.content)
    },
    async () => {
      const data = await runFal('openrouter/router', {
        model: FAL_CHAT_MODEL,
        reasoning: true, // this model refuses requests without it
        system_prompt: `${system}\n\nRespond with the JSON object only, no other text.`,
        prompt: user,
      })
      if (data.error) throw new Error(data.error)
      return parseJson(data.output)
    },
    onProvider
  )
}

async function firstWorking<T>(viaOpenai: () => Promise<T>, viaFal: () => Promise<T>, onProvider?: OnProvider): Promise<T> {
  if (openaiKey()) {
    try {
      const result = await viaOpenai()
      onProvider?.('openai')
      return result
    } catch (error: any) {
      console.warn('OpenAI unavailable, using fal.ai:', error.message)
    }
  }
  try {
    const result = await viaFal()
    onProvider?.('fal')
    return result
  } catch (error: any) {
    const detail = error.body?.detail
    const reason = String(Array.isArray(detail) ? detail[0]?.msg : detail || error.message).slice(0, 200)
    console.error('fal.ai failed too:', error.message, JSON.stringify(error.body || '').slice(0, 500))
    throw httpError(502, `Both OpenAI and fal.ai failed (${reason}). Check the credit and keys on both accounts`)
  }
}

// OpenAI retires gpt-4o on 2027-01-14 and whisper-1 on 2027-02-26. When a model is
// rejected, use its replacement so the app keeps working through the switch.
async function openai(current: () => Promise<Response>, replacement: () => Promise<Response>): Promise<any> {
  let response = await current()
  if ([400, 403, 404, 410].includes(response.status)) response = await replacement()
  if (response.ok) return response.json()
  const detail: any = await response.json().catch(() => ({}))
  throw new Error(`${response.status} ${detail.error?.code || detail.error?.type || ''}`)
}

function configureFal() {
  if (!process.env.FAL_AI_API_KEY) throw new Error('FAL_AI_API_KEY is not set')
  fal.config({ credentials: process.env.FAL_AI_API_KEY })
}

async function runFal(endpoint: string, input: Record<string, unknown>): Promise<any> {
  configureFal()
  const result: any = await fal.subscribe(endpoint, { input })
  return result.data ?? result
}

function parseJson(content: unknown) {
  const text = String(content || '')
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  if (!json) throw new Error('The model returned no JSON')
  return JSON.parse(json)
}

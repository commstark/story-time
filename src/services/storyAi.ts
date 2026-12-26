import { put } from '@vercel/blob/client'
import { supabase } from '../lib/supabase'

// Vercel rejects request bodies over 4.5 MB; bigger recordings go through Blob storage
const MAX_DIRECT_BYTES = 4_000_000

async function call<T>(action: string, body: BodyInit, contentType: string): Promise<T> {
  const { data } = supabase ? await supabase.auth.getSession() : { data: { session: null } }
  const token = data.session?.access_token
  if (!token) throw new Error('Please sign in again')

  const send = () => fetch(`/api/story-ai?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': contentType, Authorization: `Bearer ${token}` },
    body,
  })
  // One retry covers a brief drop in mobile signal
  const response = await send()
    .catch(() => new Promise(resolve => setTimeout(resolve, 2000)).then(send))
    .catch(() => { throw new Error("Couldn't reach Story Time. Check your internet and try again") })

  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.error || `Something went wrong (${response.status})`)
  return result as T
}

const callJson = <T>(action: string, body: unknown) => call<T>(action, JSON.stringify(body), 'application/json')

// iPhones sometimes refuse one way of reading a saved recording but allow another
async function readAudio(audio: Blob): Promise<ArrayBuffer> {
  const objectUrl = URL.createObjectURL(audio)
  const attempts = [
    () => audio.arrayBuffer(),
    () => new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(audio)
    }),
    () => fetch(objectUrl).then(r => r.arrayBuffer()),
  ]
  try {
    for (const attempt of attempts) {
      try {
        const bytes = await attempt()
        if (bytes.byteLength > 0) return bytes
      } catch (err) {
        console.warn('Could not read the recording, trying another way:', err)
      }
    }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
  throw new Error("This phone couldn't read the saved recording. Don't delete it: close the app fully, reopen it and tap Resume")
}

export async function transcribeAudio(audio: Blob): Promise<string> {
  // iPhones may record mp4; OpenAI uses the extension to pick a decoder
  const ext = audio.type.includes('mp4') ? 'mp4' : 'webm'

  if (audio.size <= MAX_DIRECT_BYTES) {
    const bytes = await readAudio(audio)
    const { text } = await call<{ text: string }>(`transcribe&ext=${ext}`, bytes, 'application/octet-stream')
    return text
  }

  const pathname = `recordings/${Date.now()}.${ext}`
  const { token } = await callJson<{ token: string }>('upload-token', { pathname })
  const { url } = await put(pathname, audio, { access: 'public', token, contentType: `audio/${ext}` })
  const { text } = await callJson<{ text: string }>('transcribe', { audioUrl: url })
  return text
}

export async function cleanTranscript(transcript: string): Promise<{ title: string, cleanedTranscript: string }> {
  const result = await callJson<{ title?: string, cleanedTranscript?: string }>('clean', { transcript })
  if (!result.cleanedTranscript) throw new Error('Failed to clean transcript')
  return { title: result.title || 'A Bedtime Story', cleanedTranscript: result.cleanedTranscript }
}

export function requestMoments(transcript: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return callJson<any>('moments', { transcript })
}

import type { Story, StoryMoment, StoryPanel } from '../types'
import * as storage from './storyStorage'
import { cleanTranscript, requestMoments, transcribeAudio } from './storyAi'

// Trigger phrases
const START_PHRASE = 'once upon a time'
const END_PHRASE = 'the end'

type StatusCallback = (status: Story['status']) => void

// Progress saving helpers — now async via storyStorage
async function saveProgressData(storyId: string, story: Partial<Story>) {
  try {
    const { audioBlob, ...saveableStory } = story as any
    await storage.saveProgress(storyId, saveableStory)
    console.log(`Progress saved at stage: ${story.status}`)
  } catch (err) {
    console.error('Failed to save progress:', err)
  }
}

export function getProgressForStory(storyId: string): Promise<Partial<Story> | null> {
  return storage.getProgress(storyId)
}

export async function hasProgressForStory(storyId: string): Promise<boolean> {
  const progress = await storage.getProgress(storyId)
  return progress !== null
}

export async function processStory(
  story: Story,
  onStatus: StatusCallback
): Promise<Story> {
  const storyId = story.id

  console.log('Progress will be saved at each step. If something fails, your work is preserved!')

  try {
    // Step 1: Transcribe audio (or resume from saved transcript)
    let storyContent: string
    let rawTranscript: string | undefined = story.rawTranscript

    if (story.transcript) {
      console.log('Resuming from saved transcript')
      storyContent = story.transcript
      onStatus('transcribing')
    } else {
      if (!story.audioBlob) {
        throw new Error('No audio to process')
      }

      onStatus('transcribing')
      rawTranscript = await transcribeAudio(story.audioBlob)

      await saveProgressData(storyId, { ...story, rawTranscript, status: 'transcribing' })

      if (!rawTranscript.trim()) {
        throw new Error("We couldn't hear any words in this recording")
      }

      // Without "Once upon a time" the whole recording is kept

      storyContent = extractStoryContent(rawTranscript)
      await saveProgressData(storyId, { ...story, rawTranscript, transcript: storyContent, status: 'transcribing' })
    }

    // Step 2: Clean transcript (or resume from saved)
    let title: string
    let cleanedTranscript: string

    if (story.cleanedTranscript && story.title) {
      console.log('Resuming from cleaned transcript')
      title = story.title
      cleanedTranscript = story.cleanedTranscript
      onStatus('cleaning')
    } else {
      onStatus('cleaning')
      const cleanResult = await cleanTranscript(storyContent)
      title = cleanResult.title
      cleanedTranscript = cleanResult.cleanedTranscript

      await saveProgressData(storyId, {
        ...story,
        rawTranscript,
        transcript: storyContent,
        title,
        cleanedTranscript,
        status: 'cleaning'
      })
    }

    // Step 3: Extract 3 key moments (or resume from saved)
    let moments: StoryMoment[]

    if (story.storyMoments && story.storyMoments.length > 0) {
      console.log('Resuming from extracted moments')
      moments = story.storyMoments
      onStatus('extracting')
    } else {
      onStatus('extracting')
      moments = await extractMoments(cleanedTranscript)

      await saveProgressData(storyId, {
        ...story,
        rawTranscript,
        transcript: storyContent,
        title,
        cleanedTranscript,
        storyMoments: moments,
        status: 'extracting'
      })
    }

    // Step 4: Generate images (or continue from partial)
    onStatus('generating')
    const existingPanels = story.panels || []
    const panels = await generatePanels(moments, storyId, existingPanels)

    // Clear progress on success
    await storage.clearProgress(storyId)

    return {
      ...story,
      audioBlob: undefined,
      title,
      rawTranscript,
      transcript: storyContent,
      cleanedTranscript,
      storyMoments: moments,
      panels,
      status: 'ready',
      revealed: false
    }
  } catch (error) {
    console.error('Story processing failed at:', story.status || 'unknown stage')
    throw error
  }
}

function extractStoryContent(transcript: string): string {
  const lower = transcript.toLowerCase()

  const startIndex = lower.indexOf(START_PHRASE)
  if (startIndex === -1) {
    return transcript
  }

  let endIndex = lower.lastIndexOf(END_PHRASE)

  if (endIndex > startIndex) {
    endIndex = endIndex + END_PHRASE.length
    return transcript.substring(startIndex, endIndex).trim()
  }

  return transcript.substring(startIndex).trim()
}

async function extractMoments(transcript: string): Promise<StoryMoment[]> {
  const parsed = await requestMoments(transcript)

  let moments: StoryMoment[] | undefined

  if (Array.isArray(parsed)) {
    moments = parsed
  } else if (typeof parsed === 'object' && parsed !== null) {
    if (parsed.index !== undefined && parsed.description) {
      moments = [parsed]
    } else {
      for (const key of Object.keys(parsed)) {
        if (Array.isArray(parsed[key])) {
          moments = parsed[key]
          break
        }
      }
    }
  }

  if (!moments || moments.length === 0) {
    throw new Error('Could not parse story moments from AI response')
  }

  // Ensure we have exactly 3 moments
  while (moments.length < 3) {
    const lastMoment = moments[moments.length - 1]
    moments.push({
      ...lastMoment,
      index: moments.length + 1,
      description: lastMoment.description + ' (continued)'
    })
  }

  return moments
}

async function generatePanels(
  moments: StoryMoment[],
  storyId: string,
  existingPanels: StoryPanel[] = []
): Promise<StoryPanel[]> {
  const allCharacters = moments[0].characters
  const characterRef = allCharacters
    .map(c => `${c.name}: ${c.appearance}`)
    .join('. ')

  const completedPanels: StoryPanel[] = [...existingPanels]
  const completedIndices = new Set(completedPanels.map(p => p.index))

  console.log(`Starting image generation. Already have ${completedPanels.length}/3 images`)

  for (const moment of moments) {
    if (completedIndices.has(moment.index)) {
      console.log(`Image ${moment.index}/3 already exists, skipping`)
      continue
    }

    const characterPositions = moment.characters
      .map(c => `${c.name} is ${c.position}`)
      .join('. ')

    const stylePrefix = "children's book watercolor illustration, soft warm colors, consistent characters, whimsical, gentle lighting — "
    const fullPrompt = `${stylePrefix}${moment.description}. Characters: ${characterRef}. ${characterPositions}. Setting: ${moment.setting}. Mood: ${moment.mood}.`
    const simplePrompt = `${stylePrefix}Cheerful scene: ${moment.description.split('.')[0]}. Bright colors, friendly characters, kid-friendly.`

    const permanentUrl = await generateAndUploadImage(fullPrompt, simplePrompt, moment.index)

    if (!permanentUrl) {
      console.warn(`Skipping panel ${moment.index}/3 — could not generate or store image after all retries`)
      continue
    }

    const panel: StoryPanel = {
      index: moment.index,
      imageUrl: permanentUrl,
      caption: moment.description
    }

    completedPanels.push(panel)

    // Save progress after each successful panel
    const progressData = await storage.getProgress(storyId)
    await storage.saveProgress(storyId, {
      ...progressData,
      panels: completedPanels,
      status: 'generating'
    })

    console.log(`Image ${moment.index}/3 complete and saved`)
  }

  return completedPanels.sort((a, b) => a.index - b.index)
}

async function generateAndUploadImage(
  fullPrompt: string,
  simplePrompt: string,
  imageIndex: number
): Promise<string | null> {
  const MAX_GEN_ATTEMPTS = 3

  let tempUrl: string | null = null

  for (let attempt = 1; attempt <= MAX_GEN_ATTEMPTS; attempt++) {
    const prompt = attempt < MAX_GEN_ATTEMPTS ? fullPrompt : simplePrompt
    const label = attempt < MAX_GEN_ATTEMPTS ? 'full' : 'simple fallback'

    try {
      console.log(`Image ${imageIndex}: generation attempt ${attempt}/${MAX_GEN_ATTEMPTS} (${label} prompt)`)

      const response = await fetch('/api/generate-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt })
      })

      if (!response.ok) {
        const err = await response.json().catch(() => ({}))
        throw new Error(err.error || `API returned ${response.status}`)
      }

      const { imageUrl } = await response.json()

      if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.startsWith('http')) {
        throw new Error('API returned invalid or missing image URL')
      }

      tempUrl = imageUrl
      console.log(`Image ${imageIndex} generated on attempt ${attempt}`)
      break

    } catch (err: any) {
      console.error(`Image ${imageIndex} generation attempt ${attempt} failed:`, err.message)
      if (attempt < MAX_GEN_ATTEMPTS) {
        await delay(1500 * attempt)
      }
    }
  }

  if (!tempUrl) {
    console.error(`Image ${imageIndex}: all ${MAX_GEN_ATTEMPTS} generation attempts failed`)
    return null
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`Image ${imageIndex}: blob upload attempt ${attempt}`)

      const uploadResponse = await fetch('/api/upload-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageUrl: tempUrl, index: imageIndex })
      })

      if (!uploadResponse.ok) {
        const errData = await uploadResponse.json().catch(() => ({}))
        throw new Error(errData.error || `Upload returned ${uploadResponse.status}`)
      }

      const { url } = await uploadResponse.json()

      if (!url || typeof url !== 'string' || !url.startsWith('http')) {
        throw new Error('Upload succeeded but returned invalid URL')
      }

      console.log(`Image ${imageIndex} stored permanently at: ${url}`)
      return url

    } catch (err: any) {
      console.error(`Image ${imageIndex} blob upload attempt ${attempt} failed:`, err.message)
      if (attempt < 2) {
        await delay(1000)
      }
    }
  }

  console.error(`Image ${imageIndex}: blob upload failed after 2 attempts — panel will be skipped`)
  return null
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

import { useEffect, useRef, useState } from 'react'
import { Loader2, CheckCircle, Sparkles } from 'lucide-react'
import type { Story } from '../types'
import { getProgressForStory, processStory } from '../services/storyProcessor'

interface ProcessingScreenProps {
  story: Story
  onComplete: (story: Story) => void
  onError: () => void
  onDiscard: () => void
}

const STEPS = [
  { key: 'transcribing', label: 'Listening to your story...' },
  { key: 'cleaning', label: 'Cleaning up the transcript...' },
  { key: 'extracting', label: 'Finding the best moments...' },
  { key: 'generating', label: 'Creating illustrations...' },
]

export function ProcessingScreen({ story, onComplete, onError, onDiscard }: ProcessingScreenProps) {
  const [currentStep, setCurrentStep] = useState(0)
  const [error, setError] = useState<string | null>(null)

  const [attempt, setAttempt] = useState(1)
  const startedAttemptRef = useRef(0)
  const onCompleteRef = useRef(onComplete)

  useEffect(() => {
    onCompleteRef.current = onComplete
  }, [onComplete])

  useEffect(() => {
    // Run once per attempt, however often the parent re-renders
    if (startedAttemptRef.current === attempt) return
    startedAttemptRef.current = attempt

    const process = async () => {
      try {
        console.log('Starting story processing:', story.id)
        const saved = attempt > 1 ? await getProgressForStory(story.id) : null
        const toProcess = { ...story, ...saved, audioBlob: story.audioBlob }
        const result = await processStory(toProcess, (status) => {
          console.log('Processing status:', status)
          const stepIndex = STEPS.findIndex(s => s.key === status)
          if (stepIndex >= 0) setCurrentStep(stepIndex)
        })
        console.log('Processing complete, calling onComplete')
        onCompleteRef.current(result)
      } catch (err) {
        console.error('Processing failed:', err)
        setError(err instanceof Error ? err.message : 'Processing failed')
      }
    }

    process()
  }, [story, attempt])

  if (error) {
    return (
      <div className="screen processing-screen">
        <div className="processing-error">
          <Sparkles size={64} className="error-icon" />
          <h2>Oops! Let's try that again</h2>
          <p>{error}</p>
          <p>Your recording is still here. You can retry now or finish it later from the home screen.</p>
          <button className="btn btn-reveal" onClick={() => { setError(null); setAttempt(a => a + 1) }}>
            Try Again
          </button>
          <button className="btn btn-secondary" onClick={onError}>
            Finish Later
          </button>
          <button
            className="btn btn-danger"
            onClick={() => { if (confirm('Delete this recording for good?')) onDiscard() }}
          >
            Delete Recording
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="screen processing-screen">
      <div className="processing-content">
        <h2>Creating your storybook...</h2>
        <p className="processing-subtitle">This takes about a minute</p>

        <div className="processing-steps">
          {STEPS.map((step, index) => (
            <div 
              key={step.key}
              className={`processing-step ${
                index < currentStep ? 'complete' : 
                index === currentStep ? 'active' : 'pending'
              }`}
            >
              {index < currentStep ? (
                <CheckCircle size={20} className="step-icon complete" />
              ) : index === currentStep ? (
                <Loader2 size={20} className="step-icon spinning" />
              ) : (
                <div className="step-icon pending" />
              )}
              <span>{step.label}</span>
            </div>
          ))}
        </div>

        <div className="processing-note">
          <p>🌙 You can close the app and come back later</p>
          <p>We'll have everything ready for the morning reveal!</p>
        </div>
      </div>
    </div>
  )
}

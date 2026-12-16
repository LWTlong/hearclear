import { frameSamples, utterances } from '../shared/live.mjs'

// Capture this element only. A muted, protected or unavailable track has no system-audio fallback.
export function captureVideo(video: HTMLVideoElement, send: (pcm: Int16Array, end: number) => void, denied: () => void) {
  if (video.mediaKeys || video.srcObject || !('captureStream' in video) || typeof video.captureStream !== 'function') throw Error('Unsupported video')
  const stream: MediaStream = video.captureStream()
  const audio = stream.getAudioTracks()
  for (const track of stream.getVideoTracks()) track.stop()
  let context: AudioContext | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    clearTimeout(timer)
    for (const track of audio) {
      track.onended = track.onmute = null
      track.stop()
    }
    void context?.close().catch(() => {})
    context = undefined
  }
  try {
    if (audio.length !== 1 || audio[0].muted) throw Error('No readable audio')
    audio[0].onended = audio[0].onmute = denied
    context = new AudioContext({ sampleRate: 16000 })
    const source = context.createMediaStreamSource(new MediaStream(audio))
    // The isolated preload cannot require a worklet URL to be allowed by a third-party CSP.
    const processor = context.createScriptProcessor(frameSamples, 1, 1)
    const feed = utterances()
    timer = setTimeout(denied, 6000)
    processor.onaudioprocess = event => {
      if (!context || video.paused || video.seeking || video.readyState < 3) return
      clearTimeout(timer)
      const pcm = feed(event.inputBuffer.getChannelData(0))
      if (pcm) send(pcm, video.currentTime)
    }
    // Leave the output buffer silent. The page continues to play the original once.
    source.connect(processor).connect(context.destination)
    void context.resume().catch(() => { if (context) denied() })
    return stop
  } catch (error) {
    stop()
    throw error
  }
}

import { describe, expect, it } from 'vitest'
import { hasNoPicture } from '../src/client/video-support'

const video = (networkState: number, readyState: number, videoWidth: number) => ({ networkState, readyState, videoWidth })

describe('hasNoPicture', () => {
  it('is true when no source could be loaded', () => {
    expect(hasNoPicture(video(3, 0, 0))).toBe(true)
  })

  it('is true for sound without a picture', () => {
    expect(hasNoPicture(video(1, 4, 0))).toBe(true)
  })

  it('is false while a video loads, and for one that plays', () => {
    expect(hasNoPicture(video(2, 0, 0))).toBe(false)
    expect(hasNoPicture(video(1, 1, 640))).toBe(false)
  })
})

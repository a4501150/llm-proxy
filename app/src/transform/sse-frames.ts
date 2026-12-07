/**
 * Shared upstream SSE frame reader.
 *
 * A JSON payload may span multiple `data:` lines (joined per the SSE spec
 * with '\n'); a blank line terminates the event. Bare `data:` framing only
 * — event-name lines are ignored (both cloudcode-pa and OpenAI's responses
 * stream use them; Anthropic's events are `event:`-named but the JSON body
 * carries the type anyway).
 */
export async function* assembleSseFrames(response: Response): AsyncGenerator<Record<string, unknown>> {
  const reader = response.body?.getReader()
  if (!reader) {
    throw new Error('No response body')
  }
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines: string[] = []

  const flushEvent = (): Record<string, unknown> | null => {
    if (dataLines.length === 0) return null
    const joined = dataLines.join('\n')
    dataLines = []
    if (joined === '[DONE]' || joined.trim() === '') return null
    try {
      return JSON.parse(joined) as Record<string, unknown>
    } catch {
      return null
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (line.trim() === '') {
          const frame = flushEvent()
          if (frame) yield frame
          continue
        }
        const trimmed = line.trim()
        if (trimmed.startsWith('data:')) {
          dataLines.push(trimmed.slice(5).trimStart())
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }

  const tail = flushEvent()
  if (tail) yield tail
}

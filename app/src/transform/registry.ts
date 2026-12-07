/**
 * Upstream registry: X-LLM-Provider value → adapter.
 */
import type { UpstreamAdapter, UpstreamId } from './upstreams/types.js'
import { anthropicUpstream } from './upstreams/anthropic.js'
import { antigravityUpstream } from './upstreams/antigravity.js'
import { openaiUpstream } from './upstreams/openai.js'
import { googleUpstream, vertexUpstream } from './upstreams/google.js'
import { taskforceUpstream } from './upstreams/taskforce.js'

const REGISTRY: Record<UpstreamId, UpstreamAdapter> = {
  claude: anthropicUpstream,
  openai: openaiUpstream,
  google: googleUpstream,
  'vertex-ai': vertexUpstream,
  antigravity: antigravityUpstream,
  taskforce: taskforceUpstream
}

export const VALID_UPSTREAM_IDS = Object.keys(REGISTRY) as UpstreamId[]

export function getUpstreamAdapter(id: string): UpstreamAdapter | null {
  return (REGISTRY as Record<string, UpstreamAdapter | undefined>)[id] ?? null
}

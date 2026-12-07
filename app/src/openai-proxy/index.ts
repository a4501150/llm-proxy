import type express from 'express'
import type { Application } from '../declarations.js'
import { createReverseProxy } from '../shared/reverse-proxy.js'
import { openaiQuotaHandler } from '../shared/quota/quota-routes.js'
import { openaiModelsHandler } from '../shared/models/models-routes.js'

const openaiProxyHandler = createReverseProxy({
  providerId: 'openai',
  upstreamBaseUrl: 'https://api.openai.com',
  stripPrefix: '/openai',
  requestIdPrefix: 'openai'
})

export const setupOpenAIDirectProxy = (app: Application): void => {
  const expressApp = app as unknown as express.Application
  expressApp.get('/openai/quota', openaiQuotaHandler)
  expressApp.get('/openai/models', openaiModelsHandler)
  expressApp.use('/openai', openaiProxyHandler)
}

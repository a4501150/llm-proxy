import type express from 'express'
import type { Application } from '../declarations'
import { claudeProxyHandler } from './proxy'
import { claudeQuotaHandler } from '../shared/quota/quota-routes.js'
import { claudeModelsHandler } from '../shared/models/models-routes.js'

export const setupClaudeProxy = (app: Application): void => {
  const expressApp = app as unknown as express.Application
  expressApp.get('/claude/quota', claudeQuotaHandler)
  expressApp.get('/claude/models', claudeModelsHandler)
  expressApp.use('/claude', claudeProxyHandler)
}

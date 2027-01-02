import type { Request, RequestHandler, Response } from 'express'
import put from './put'
import quote from './quote'
import upload from './upload'
import list from './list'
import renew from './renew'
import find from './find'

// Express 4 does not forward rejected async handlers to error middleware.
function route<T extends Request, R> (endpoint: {
  type: string
  path: string
  func: (req: T, res: Response<R>) => Promise<unknown>
}) {
  const handle: RequestHandler = (req, res, next) => {
    endpoint.func(req as T, res).catch(next)
  }
  return { type: endpoint.type, path: endpoint.path, handle }
}

export default {
  preAuth: { put: route(put), quote: route(quote) },
  postAuth: [route(upload), route(list), route(renew), route(find)]
}

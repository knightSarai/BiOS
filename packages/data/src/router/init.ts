import { initTRPC } from "@trpc/server"
import type { DataContext } from "./context"
import { translateError } from "./error-translator"

const t = initTRPC.context<DataContext>().create({
  errorFormatter({ shape }) {
    const { stack: _stack, ...data } = shape.data
    return { ...shape, data }
  },
})

const errorTranslator = t.middleware(async ({ next }) => {
  const result = await next()
  if (result.ok) return result
  throw translateError(result.error)
})

export const createDataRouter = t.router
export const createCallerFactory = t.createCallerFactory
export const baseProcedure = t.procedure.use(errorTranslator)

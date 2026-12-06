import { TRPCClientError } from "@trpc/client"
import { GENERIC_ERROR_MESSAGE } from "@knight-os/core"
import type { AppRouter } from "@knight-os/server/trpc"
import { isNetworkError, OFFLINE_ACTION_MESSAGE } from "@/data/connection"

export type TRPCErrorCode = NonNullable<
  TRPCClientError<AppRouter>["data"]
>["code"]

export const isTRPCClientError = (
  error: unknown
): error is TRPCClientError<AppRouter> => error instanceof TRPCClientError

export const isUnauthorizedError = (error: unknown) =>
  isTRPCClientError(error) && error.data?.code === "UNAUTHORIZED"

export const getUserFacingErrorMessage = (error: unknown) => {
  if (isTRPCClientError(error)) {
    const status = error.data?.httpStatus
    if (status && status >= 400 && status < 500) return error.message
    if (isNetworkError(error)) return OFFLINE_ACTION_MESSAGE
  }
  return GENERIC_ERROR_MESSAGE
}

import { CredoError } from '@credo-ts/core'

export class VerifiedDrpcProofError extends CredoError {}

export class VerifiedDrpcRecordNotFoundError extends CredoError {}

export class VerifiedDrpcDuplicateRequestError extends CredoError {}

export class VerifiedDrpcResponseInProgressError extends CredoError {}

export class VerifiedDrpcInvalidResponseError extends CredoError {}

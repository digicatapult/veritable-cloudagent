import { Agent } from '@credo-ts/core'
import {
  type CreateProofRequestOptions as CredoCreateProofRequestOptions,
  type DidCommProofProtocol,
} from '@credo-ts/didcomm'
import { verifiedDrpcRequestSchema, verifiedDrpcResponseSchema } from '@digicatapult/verified-drpc'
import { Body, Controller, Path, Post, Query, Request, Response, Route, Tags } from '@tsoa/runtime'
import express from 'express'
import { injectable } from 'tsyringe'

import { RestAgent } from '../../../agent.js'
import {
  BadGatewayError,
  ConflictError,
  GatewayTimeout,
  NotFoundError,
  UnprocessableEntityError,
} from '../../../error.js'
import { transformProofFormats, validatePexV1Presentation } from '../../../utils/proofs.js'
import type { CreateProofRequestOptions as ApiCreateProofRequestOptions, UUID } from '../../types/index.js'

interface VerifiedDrpcRequest {
  jsonrpc: '2.0'
  method: string
  params?: unknown[] | Record<string, unknown>
  id: UUID | number | null
}

type VerifiedDrpcResponse =
  | { jsonrpc: '2.0'; result: unknown; id: UUID | number | null }
  | { jsonrpc: '2.0'; error: { code: number; message: string; data?: unknown }; id: UUID | number | null }

interface VerifiedDrpcRequestOptions {
  drpcRequest: VerifiedDrpcRequest
  proofRequestOptions?: ApiCreateProofRequestOptions
}

@Tags('Verified DRPC')
@Route('/v1/verified-drpc')
@injectable()
export class VerifiedDrpcController extends Controller {
  private agent: RestAgent

  public constructor(agent: Agent) {
    super()
    this.agent = agent
  }

  /**
   * sends a request object to the connection
   *
   * @param connectionId the connection to send the request to
   * @param request The request object
   * @param timeout The timeout for receiving a response
   */
  @Post('/request/:connectionId')
  @Response<NotFoundError>(404)
  @Response<BadGatewayError>(502)
  @Response<GatewayTimeout>(504)
  @Response<UnprocessableEntityError>(422)
  public async sendRequest(
    @Request() req: express.Request,
    @Path('connectionId') connectionId: UUID,
    @Body() requestOptions: VerifiedDrpcRequestOptions,
    @Query('async') async_ = false,
    @Query('timeout') timeout?: number
  ) {
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)) {
      throw new UnprocessableEntityError('timeout must be an integer between 1 and 2147483647 milliseconds')
    }
    const parsedRequest = verifiedDrpcRequestSchema.safeParse(requestOptions.drpcRequest)
    if (!parsedRequest.success) throw new UnprocessableEntityError('Validation Failed', parsedRequest.error.issues)

    let proofOptions: CredoCreateProofRequestOptions<DidCommProofProtocol[]> | undefined
    if (requestOptions.proofRequestOptions) {
      const {
        proofRequestOptions: { proofFormats, ...rest },
      } = requestOptions

      if (proofFormats.presentationExchange?.presentationDefinition) {
        const errors = validatePexV1Presentation(proofFormats.presentationExchange.presentationDefinition)
        if (errors) throw new UnprocessableEntityError('Validation Failed', errors)
      }

      proofOptions = {
        // Defensive: keep transformed proofFormats authoritative
        ...rest,
        proofFormats: transformProofFormats(proofFormats),
      }
      req.log.info('sending DRPC request with options %j', proofOptions)
    }

    const responseListener = proofOptions
      ? await this.agent.modules.verifiedDrpc.sendRequest(connectionId, parsedRequest.data, proofOptions)
      : await this.agent.modules.verifiedDrpc.sendRequest(connectionId, parsedRequest.data)
    const responsePromise = responseListener(timeout).then((response?: VerifiedDrpcResponse) => {
      if (response === undefined) {
        req.log.warn('responseListener just hit a timeout %j', { timeout, response })
        throw new GatewayTimeout('Response from peer timed out')
      }
      req.log.debug('DRPC response listener %j', response)
      return response
    })
    let response: VerifiedDrpcResponse | undefined
    if (async_) {
      this.setStatus(202)
      void responsePromise.catch((error: unknown) => req.log.error({ error }, 'Async verified DRPC request failed'))
    } else {
      response = await responsePromise
    }
    return response
  }

  /**
   * Sends a verified drpc response to a connection
   * @param connectionId the connection id to use
   * @param threadId the thread id to respond to
   * @param response the verified drpc response object to send
   */
  @Post('/response/:connectionId')
  @Response<NotFoundError>(404)
  @Response<ConflictError>(409)
  @Response<UnprocessableEntityError>(422)
  public async sendResponse(
    @Request() req: express.Request,
    @Path('connectionId') connectionId: UUID,
    @Query() threadId: UUID,
    @Body() response: VerifiedDrpcResponse
  ) {
    const parsedResponse = verifiedDrpcResponseSchema.safeParse(response)
    if (!parsedResponse.success) throw new UnprocessableEntityError('Validation Failed', parsedResponse.error.issues)

    req.log.info('send DRPC response %j', { connectionId, threadId, response })
    await this.agent.modules.verifiedDrpc.sendResponse({ connectionId, threadId, response: parsedResponse.data })
  }
}

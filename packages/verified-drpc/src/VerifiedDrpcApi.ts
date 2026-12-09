import type {
  VerifiedDrpcRequest,
  VerifiedDrpcRequestMessage,
  VerifiedDrpcResponse,
  VerifiedDrpcResponseMessage,
} from './messages/index.js'
import type { VerifiedDrpcRecord } from './repository/VerifiedDrpcRecord.js'

import { AgentContext, CredoError, injectable } from '@credo-ts/core'
import {
  DidCommConnectionsApi,
  DidCommMessageSender,
  DidCommOutboundMessageContext,
  type CreateProofRequestOptions,
  type DidCommConnectionRecord,
  type DidCommProofProtocol,
} from '@credo-ts/didcomm'

import {
  VerifiedDrpcInvalidResponseError,
  VerifiedDrpcProofError,
  VerifiedDrpcRecordNotFoundError,
  VerifiedDrpcResponseInProgressError,
} from './errors.js'
import { VerifiedDrpcRole, VerifiedDrpcState } from './models/index.js'
import { VerifiedDrpcService } from './services/index.js'
import { VerifiedDrpcModuleConfig } from './VerifiedDrpcModuleConfig.js'

export interface VerifiedDrpcIncomingRequest {
  request: VerifiedDrpcRequest
  connectionId: string
  threadId: string
}

export type VerifiedDrpcRequestListener = (
  incoming: VerifiedDrpcIncomingRequest,
  agentContext: AgentContext
) => VerifiedDrpcResponse | Promise<VerifiedDrpcResponse>

@injectable()
export class VerifiedDrpcApi<PPs extends DidCommProofProtocol[]> {
  private config: VerifiedDrpcModuleConfig<PPs>
  private verifiedDrpcMessageService: VerifiedDrpcService<PPs>
  private messageSender: DidCommMessageSender
  private connectionsApi: DidCommConnectionsApi
  private agentContext: AgentContext
  private readonly pending = new Set<() => void>()
  private readonly responsesInFlight = new Set<string>()
  private stopped = false

  public constructor(
    verifiedDrpcModuleConfig: VerifiedDrpcModuleConfig<PPs>,
    verifiedDrpcMessageService: VerifiedDrpcService<PPs>,
    messageSender: DidCommMessageSender,
    connectionsApi: DidCommConnectionsApi,
    agentContext: AgentContext
  ) {
    this.config = verifiedDrpcModuleConfig
    this.verifiedDrpcMessageService = verifiedDrpcMessageService
    this.messageSender = messageSender
    this.connectionsApi = connectionsApi
    this.agentContext = agentContext
  }

  /**
   * sends the request object to the connection and returns a function that will resolve to the response
   * @param connectionId the connection to send the request to
   * @param request the request object
   * @param proofOptions the proof options against which to verify the server
   * @param proofTimeoutMs the time in milliseconds to wait for a proof
   * @returns curried function that waits for the response with an optional timeout in milliseconds
   */
  public async sendRequest(
    connectionId: string,
    request: VerifiedDrpcRequest,
    proofOptions: CreateProofRequestOptions<PPs> = this.config.proofRequestOptions,
    proofTimeoutMs: number = this.config.proofTimeoutMs
  ): Promise<(timeout?: number) => Promise<VerifiedDrpcResponse | undefined>> {
    if (this.stopped) throw new CredoError('Verified DRPC module shut down')
    const connection = await this.connectionsApi.getById(connectionId)
    const { requestMessage: verifiedDrpcMessage, record: verifiedDrpcMessageRecord } =
      await this.verifiedDrpcMessageService.createRequestMessage(this.agentContext, request, connection.id)
    await this.verifiedDrpcMessageService.verifyServer(
      this.agentContext,
      connection.id,
      proofOptions,
      verifiedDrpcMessageRecord,
      proofTimeoutMs
    )
    if (verifiedDrpcMessageRecord.state === VerifiedDrpcState.Abandoned) {
      throw new VerifiedDrpcProofError('Server proof verification failed')
    }
    verifiedDrpcMessageRecord.assertState(VerifiedDrpcState.RequestSent)
    const messageId = verifiedDrpcMessage.id
    await this.sendMessage(connection, verifiedDrpcMessage, verifiedDrpcMessageRecord)
    return async (timeout?: number) => {
      return await this.recvResponse(connection.id, messageId, timeout)
    }
  }

  /**
   * Listen for a response that has a thread id matching the provided messageId
   * @param messageId the id to match the response to
   * @param timeoutMs the time in milliseconds to wait for a response
   * @returns the response object
   */
  private async recvResponse(
    connectionId: string,
    messageId: string,
    timeoutMs = this.config.requestTimeoutMs
  ): Promise<VerifiedDrpcResponse | undefined> {
    if (this.stopped) throw new CredoError('Verified DRPC module shut down')
    return new Promise((resolve, reject) => {
      let settled = false
      let cancelListener = () => {}
      const finish = (response?: VerifiedDrpcResponse, error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(handle)
        cancelListener()
        this.pending.delete(cancel)
        if (error !== undefined) reject(error)
        else resolve(response)
      }
      const cancel = () => finish(undefined, new CredoError('Verified DRPC module shut down'))
      const handle = setTimeout(() => finish(), timeoutMs)
      const listener = ({
        verifiedDrpcMessageRecord,
      }: {
        verifiedDrpcMessageRecord: VerifiedDrpcRecord
        removeListener: () => void
      }) => {
        if (
          verifiedDrpcMessageRecord.threadId === messageId &&
          verifiedDrpcMessageRecord.connectionId === connectionId &&
          verifiedDrpcMessageRecord.role === VerifiedDrpcRole.Client &&
          verifiedDrpcMessageRecord.state === VerifiedDrpcState.Completed &&
          verifiedDrpcMessageRecord.response
        ) {
          finish(verifiedDrpcMessageRecord.response)
        }
      }

      this.pending.add(cancel)
      try {
        cancelListener = this.verifiedDrpcMessageService.createResponseListener(
          listener,
          this.agentContext.contextCorrelationId
        )
        void this.verifiedDrpcMessageService
          .findByThreadAndConnectionId(this.agentContext, connectionId, messageId)
          .then(
            (record) => {
              if (record) listener({ verifiedDrpcMessageRecord: record, removeListener: cancelListener })
            },
            (error: unknown) => finish(undefined, error)
          )
      } catch (error) {
        finish(undefined, error)
      }
    })
  }

  /**
   * Register a handler to fully verified (both client and server) DRPC requests
   * @param handler receives a verified request and its connection/thread identifiers, not a storage record
   * @return a function to cancel the listener
   */

  public addRequestListener(handler: VerifiedDrpcRequestListener): () => void {
    if (this.stopped) throw new CredoError('Verified DRPC module shut down')
    const listener = async ({ verifiedDrpcMessageRecord }: { verifiedDrpcMessageRecord: VerifiedDrpcRecord }) => {
      const { connectionId, threadId } = verifiedDrpcMessageRecord
      const logger = this.agentContext.config.logger
      try {
        const incoming = this.getVerifiedRequest(verifiedDrpcMessageRecord)
        if (!incoming) return
        const { request } = incoming
        let response: VerifiedDrpcResponse
        try {
          response = await handler(incoming, this.agentContext)
        } catch (error) {
          logger.error(`Verified DRPC request handler failed for ${threadId}: ${error}`)
          response = { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: request.id }
        }

        try {
          await this.sendResponse({ connectionId, threadId, response })
        } catch (error) {
          if (!(error instanceof VerifiedDrpcInvalidResponseError)) throw error
          logger.error(`Verified DRPC request handler returned an invalid response for ${threadId}: ${error}`)
          await this.sendResponse({
            connectionId,
            threadId,
            response: { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: request.id },
          })
        }
      } catch (error) {
        if (error instanceof VerifiedDrpcResponseInProgressError) return
        logger.error(`Error processing verified DRPC request ${threadId}: ${error}`)
        try {
          await this.verifiedDrpcMessageService.abandonUnansweredRequest(this.agentContext, connectionId, threadId)
        } catch (abandonError) {
          logger.error(`Error abandoning verified DRPC request ${threadId}: ${abandonError}`)
        }
      }
    }

    const unsubscribe = this.verifiedDrpcMessageService.createRequestListener(
      listener,
      this.agentContext.contextCorrelationId
    )
    const cancel = () => {
      this.pending.delete(cancel)
      unsubscribe()
    }
    this.pending.add(cancel)
    return cancel
  }

  /**
   * Listen for a request and returns the request object and a function to send the response
   * @param timeoutMs the time in milliseconds to wait for a request
   * @returns the request object and a function to send the response
   */
  public async recvRequest(timeoutMs?: number): Promise<
    | {
        request: VerifiedDrpcRequest
        sendResponse: (response: VerifiedDrpcResponse) => Promise<void>
      }
    | undefined
  > {
    if (this.stopped) throw new CredoError('Verified DRPC module shut down')
    return new Promise((resolve, reject) => {
      let settled = false
      let cancelListener = () => {}
      let handle: ReturnType<typeof setTimeout> | undefined
      const finish = (
        result?: { request: VerifiedDrpcRequest; sendResponse: (response: VerifiedDrpcResponse) => Promise<void> },
        error?: unknown
      ) => {
        if (settled) return
        settled = true
        if (handle) clearTimeout(handle)
        cancelListener()
        this.pending.delete(cancel)
        if (error !== undefined) reject(error)
        else resolve(result)
      }
      const cancel = () => finish(undefined, new CredoError('Verified DRPC module shut down'))
      const listener = async ({
        verifiedDrpcMessageRecord,
      }: {
        verifiedDrpcMessageRecord: VerifiedDrpcRecord
        removeListener: () => void
      }) => {
        try {
          const incoming = this.getVerifiedRequest(verifiedDrpcMessageRecord)
          if (!incoming) return
          finish({
            sendResponse: async (response: VerifiedDrpcResponse) => {
              await this.sendResponse({
                connectionId: incoming.connectionId,
                threadId: incoming.threadId,
                response,
              })
            },
            request: incoming.request,
          })
        } catch (error) {
          finish(undefined, error)
        }
      }

      this.pending.add(cancel)
      if (timeoutMs !== undefined) handle = setTimeout(() => finish(), timeoutMs)
      try {
        cancelListener = this.verifiedDrpcMessageService.createRequestListener(
          listener,
          this.agentContext.contextCorrelationId
        )
      } catch (error) {
        finish(undefined, error)
      }
    })
  }

  private getVerifiedRequest(record: VerifiedDrpcRecord): VerifiedDrpcIncomingRequest | undefined {
    if (record.role !== VerifiedDrpcRole.Server || record.state !== VerifiedDrpcState.ClientProofReceived) return
    if (!record.request) throw new CredoError('Verified DRPC request is missing')
    return { request: record.request, connectionId: record.connectionId, threadId: record.threadId }
  }

  /**
   * Sends a verified drpc response to a connection
   * @param connectionId the connection id to use
   * @param threadId the thread id to respond to
   * @param response the verified drpc response object to send
   */
  public async sendResponse(options: {
    connectionId: string
    threadId: string
    response: VerifiedDrpcResponse
  }): Promise<void> {
    if (this.stopped) throw new CredoError('Verified DRPC module shut down')
    const key = JSON.stringify([options.connectionId, options.threadId])
    if (this.responsesInFlight.has(key)) {
      throw new VerifiedDrpcResponseInProgressError('A response is already being sent for this request')
    }
    this.responsesInFlight.add(key)
    try {
      const connection = await this.connectionsApi.getById(options.connectionId)
      const verifiedDrpcMessageRecord = await this.verifiedDrpcMessageService.findByThreadAndConnectionId(
        this.agentContext,
        options.connectionId,
        options.threadId
      )
      if (!verifiedDrpcMessageRecord) {
        throw new VerifiedDrpcRecordNotFoundError(`no request found for threadId ${options.threadId}`)
      }
      const { responseMessage, record } = await this.verifiedDrpcMessageService.createResponseMessage(
        this.agentContext,
        options.response,
        verifiedDrpcMessageRecord
      )
      await this.sendMessage(connection, responseMessage, record)
      await this.verifiedDrpcMessageService.completeResponseMessage(this.agentContext, options.response, record)
    } finally {
      this.responsesInFlight.delete(key)
    }
  }

  private async sendMessage(
    connection: DidCommConnectionRecord,
    message: VerifiedDrpcRequestMessage | VerifiedDrpcResponseMessage,
    messageRecord: VerifiedDrpcRecord
  ): Promise<void> {
    const outboundMessageContext = new DidCommOutboundMessageContext(message, {
      agentContext: this.agentContext,
      connection,
      associatedRecord: messageRecord,
    })
    await this.messageSender.sendMessage(outboundMessageContext)
  }

  public shutdown() {
    this.stopped = true
    for (const cancel of this.pending) cancel()
  }

  public start() {
    this.stopped = false
  }
}

import { VerifiedDrpcModuleConfig } from '../VerifiedDrpcModuleConfig.js'

import { type AgentContext, EventEmitter, injectable, type Query } from '@credo-ts/core'
import {
  type CreateProofRequestOptions,
  type DidCommInboundMessageContext,
  DidCommProblemReportError,
  DidCommProofEventTypes,
  type DidCommProofExchangeRecord,
  type DidCommProofProtocol,
  DidCommProofsApi,
  DidCommProofState,
  type DidCommProofStateChangedEvent,
} from '@credo-ts/didcomm'
import { ZodError } from 'zod'

import {
  VerifiedDrpcDuplicateRequestError,
  VerifiedDrpcInvalidResponseError,
  VerifiedDrpcRecordNotFoundError,
} from '../errors.js'
import {
  type VerifiedDrpcRequest,
  VerifiedDrpcRequestMessage,
  type VerifiedDrpcResponse,
  VerifiedDrpcResponseMessage,
} from '../messages/index.js'
import {
  isValidVerifiedDrpcRequest,
  isValidVerifiedDrpcResponse,
  verifiedDrpcRequestSchema,
  verifiedDrpcResponseSchema,
  VerifiedDrpcRole,
  VerifiedDrpcState,
} from '../models/index.js'
import { VerifiedDrpcRecord, VerifiedDrpcRepository } from '../repository/index.js'
import {
  VerifiedDrpcRequestEventTypes,
  type VerifiedDrpcRequestStateChangedEvent,
} from '../VerifiedDrpcRequestEvents.js'
import {
  VerifiedDrpcResponseEventTypes,
  type VerifiedDrpcResponseStateChangedEvent,
} from '../VerifiedDrpcResponseEvents.js'

@injectable()
export class VerifiedDrpcService<PPs extends DidCommProofProtocol[]> {
  private config: VerifiedDrpcModuleConfig<PPs>
  private verifiedDrpcMessageRepository: VerifiedDrpcRepository
  private eventEmitter: EventEmitter
  private pendingProofs = new Set<() => void>()
  private activeVerifications = new Set<Promise<void>>()

  public constructor(
    verifiedDrpcModuleConfig: VerifiedDrpcModuleConfig<PPs>,
    verifiedDrpcMessageRepository: VerifiedDrpcRepository,
    eventEmitter: EventEmitter
  ) {
    this.config = verifiedDrpcModuleConfig
    this.verifiedDrpcMessageRepository = verifiedDrpcMessageRepository
    this.eventEmitter = eventEmitter
  }

  public async createRequestMessage(agentContext: AgentContext, request: VerifiedDrpcRequest, connectionId: string) {
    const verifiedDrpcMessage = new VerifiedDrpcRequestMessage({ request })

    const verifiedDrpcMessageRecord = new VerifiedDrpcRecord({
      request,
      connectionId,
      state: VerifiedDrpcState.ServerProofRequestSent,
      threadId: verifiedDrpcMessage.threadId,
      role: VerifiedDrpcRole.Client,
    })

    await this.verifiedDrpcMessageRepository.save(agentContext, verifiedDrpcMessageRecord)
    this.emitStateChangedEvent(agentContext, verifiedDrpcMessageRecord)

    return { requestMessage: verifiedDrpcMessage, record: verifiedDrpcMessageRecord }
  }

  private async verifyConnection(
    agentContext: AgentContext,
    connectionId: string,
    proofOptions: CreateProofRequestOptions<PPs>,
    timeoutMs: number
  ) {
    const proofsApi = agentContext.dependencyManager.resolve(DidCommProofsApi) as DidCommProofsApi<PPs>
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let proofRecordId: string | undefined
      const earlyResults = new Map<string, DidCommProofExchangeRecord>()

      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(proofTimeout)
        this.eventEmitter.off(DidCommProofEventTypes.ProofStateChanged, onProofStateChanged)
        this.pendingProofs.delete(cancel)
        if (error) reject(error)
        else resolve()
      }

      const proofTimeout = setTimeout(() => {
        finish(new Error('Proof verification timed out'))
      }, timeoutMs)
      const cancel = () => finish(new Error('Verified DRPC module shut down'))
      const acceptResult = (proofRecord: DidCommProofExchangeRecord) => {
        if (proofRecord.state === DidCommProofState.Done) {
          finish(proofRecord.isVerified === true ? undefined : new Error('Proof was not verified'))
        } else if (proofRecord.state === DidCommProofState.Abandoned) {
          finish(new Error('Proof verification abandoned'))
        }
      }
      const onProofStateChanged = ({ payload: { proofRecord }, metadata }: DidCommProofStateChangedEvent) => {
        if (metadata?.contextCorrelationId !== agentContext.contextCorrelationId) return
        if (proofRecord.state !== DidCommProofState.Done && proofRecord.state !== DidCommProofState.Abandoned) return
        if (proofRecordId === undefined) earlyResults.set(proofRecord.id, proofRecord)
        else if (proofRecord.id === proofRecordId) acceptResult(proofRecord)
      }

      this.pendingProofs.add(cancel)
      this.eventEmitter.on(DidCommProofEventTypes.ProofStateChanged, onProofStateChanged)
      void Promise.resolve()
        .then(() => (settled ? undefined : proofsApi.requestProof({ ...proofOptions, connectionId })))
        .then(
          (proofRecord) => {
            if (!proofRecord || settled) return
            proofRecordId = proofRecord.id
            const earlyResult = earlyResults.get(proofRecordId)
            earlyResults.clear()
            if (earlyResult) acceptResult(earlyResult)
          },
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error)))
        )
    })
  }

  public async shutdown() {
    for (const cancel of this.pendingProofs) cancel()
    await Promise.all(this.activeVerifications)
  }

  public verifyServer(
    agentContext: AgentContext,
    connectionId: string,
    proofOptions: CreateProofRequestOptions<PPs>,
    verifiedDrpcRecord: VerifiedDrpcRecord,
    timeoutMs: number = 5000
  ): Promise<void> {
    return this.trackVerification(
      this.verifyPeer(agentContext, connectionId, proofOptions, verifiedDrpcRecord, timeoutMs, 'server')
    )
  }

  public verifyClient(
    agentContext: AgentContext,
    connectionId: string,
    proofOptions: CreateProofRequestOptions<PPs>,
    verifiedDrpcRecord: VerifiedDrpcRecord,
    timeoutMs: number = 5000
  ): Promise<void> {
    return this.trackVerification(
      this.verifyPeer(agentContext, connectionId, proofOptions, verifiedDrpcRecord, timeoutMs, 'client')
    )
  }

  private trackVerification(verification: Promise<void>): Promise<void> {
    this.activeVerifications.add(verification)
    return verification.finally(() => this.activeVerifications.delete(verification))
  }

  private async verifyPeer(
    agentContext: AgentContext,
    connectionId: string,
    proofOptions: CreateProofRequestOptions<PPs>,
    verifiedDrpcRecord: VerifiedDrpcRecord,
    timeoutMs: number,
    peer: 'server' | 'client'
  ) {
    try {
      await this.verifyConnection(agentContext, connectionId, proofOptions, timeoutMs)
    } catch (e) {
      await this.updateState(agentContext, verifiedDrpcRecord, VerifiedDrpcState.Abandoned)
      agentContext.config.logger.warn(`Error verifying DRPC ${peer}: ${e}`)
      return
    }
    verifiedDrpcRecord.isVerified = true
    await this.updateState(
      agentContext,
      verifiedDrpcRecord,
      peer === 'server' ? VerifiedDrpcState.RequestSent : VerifiedDrpcState.ClientProofReceived
    )
  }

  public async createResponseMessage(
    _agentContext: AgentContext,
    response: VerifiedDrpcResponse,
    verifiedDrpcRecord: VerifiedDrpcRecord
  ) {
    let verifiedDrpcMessage: VerifiedDrpcResponseMessage
    try {
      verifiedDrpcMessage = new VerifiedDrpcResponseMessage({ response, threadId: verifiedDrpcRecord.threadId })
    } catch (error) {
      if (!(error instanceof ZodError)) throw error
      throw new VerifiedDrpcInvalidResponseError('Invalid verified DRPC response', { cause: error })
    }

    verifiedDrpcRecord.assertState(VerifiedDrpcState.ClientProofReceived)
    if (!verifiedDrpcRecord.request || response.id !== verifiedDrpcRecord.request.id) {
      throw new VerifiedDrpcInvalidResponseError('Verified DRPC response id does not match the request')
    }

    return { responseMessage: verifiedDrpcMessage, record: verifiedDrpcRecord }
  }

  public async completeResponseMessage(
    agentContext: AgentContext,
    response: VerifiedDrpcResponse,
    verifiedDrpcRecord: VerifiedDrpcRecord
  ) {
    verifiedDrpcRecord.response = response
    verifiedDrpcRecord.request = undefined
    await this.updateState(agentContext, verifiedDrpcRecord, VerifiedDrpcState.Completed)
  }

  public async abandonUnansweredRequest(agentContext: AgentContext, connectionId: string, threadId: string) {
    const verifiedDrpcRecord = await this.findByThreadAndConnectionId(agentContext, connectionId, threadId)
    if (
      verifiedDrpcRecord?.role === VerifiedDrpcRole.Server &&
      verifiedDrpcRecord.state === VerifiedDrpcState.ClientProofReceived
    ) {
      await this.updateState(agentContext, verifiedDrpcRecord, VerifiedDrpcState.Abandoned)
    }
  }

  public createRequestListener(
    callback: (params: {
      verifiedDrpcMessageRecord: VerifiedDrpcRecord
      removeListener: () => void
    }) => void | Promise<void>,
    contextCorrelationId?: string
  ) {
    const listener = async (event: VerifiedDrpcRequestStateChangedEvent) => {
      if (contextCorrelationId !== undefined && event.metadata.contextCorrelationId !== contextCorrelationId) return
      const { verifiedDrpcMessageRecord } = event.payload
      await callback({
        verifiedDrpcMessageRecord,
        removeListener: () =>
          this.eventEmitter.off(VerifiedDrpcRequestEventTypes.VerifiedDrpcRequestStateChanged, listener),
      })
    }
    this.eventEmitter.on(VerifiedDrpcRequestEventTypes.VerifiedDrpcRequestStateChanged, listener)

    return () => {
      this.eventEmitter.off(VerifiedDrpcRequestEventTypes.VerifiedDrpcRequestStateChanged, listener)
    }
  }

  public createResponseListener(
    callback: (params: {
      verifiedDrpcMessageRecord: VerifiedDrpcRecord
      removeListener: () => void
    }) => void | Promise<void>,
    contextCorrelationId?: string
  ) {
    const listener = async (event: VerifiedDrpcResponseStateChangedEvent) => {
      if (contextCorrelationId !== undefined && event.metadata.contextCorrelationId !== contextCorrelationId) return
      const { verifiedDrpcMessageRecord } = event.payload
      await callback({
        verifiedDrpcMessageRecord,
        removeListener: () =>
          this.eventEmitter.off(VerifiedDrpcResponseEventTypes.VerifiedDrpcResponseStateChanged, listener),
      })
    }
    this.eventEmitter.on(VerifiedDrpcResponseEventTypes.VerifiedDrpcResponseStateChanged, listener)
    return () => {
      this.eventEmitter.off(VerifiedDrpcResponseEventTypes.VerifiedDrpcResponseStateChanged, listener)
    }
  }

  public async receiveResponse(messageContext: DidCommInboundMessageContext<VerifiedDrpcResponseMessage>) {
    if (!verifiedDrpcResponseSchema.safeParse(messageContext.message.response).success) {
      throw new DidCommProblemReportError('Invalid verified DRPC response', { problemCode: 'message-parse-failure' })
    }
    const connection = messageContext.assertReadyConnection()
    const verifiedDrpcMessageRecord = await this.findByThreadAndConnectionId(
      messageContext.agentContext,
      connection.id,
      messageContext.message.threadId
    )

    if (!verifiedDrpcMessageRecord) {
      throw new VerifiedDrpcRecordNotFoundError('verified DRPC message record not found')
    }

    verifiedDrpcMessageRecord.assertRole(VerifiedDrpcRole.Client)
    verifiedDrpcMessageRecord.assertState(VerifiedDrpcState.RequestSent)
    if (
      !verifiedDrpcMessageRecord.request ||
      messageContext.message.response.id !== verifiedDrpcMessageRecord.request.id
    ) {
      throw new DidCommProblemReportError('Verified DRPC response id does not match the request', {
        problemCode: 'message-parse-failure',
      })
    }
    verifiedDrpcMessageRecord.response = messageContext.message.response
    verifiedDrpcMessageRecord.request = undefined

    await this.updateState(messageContext.agentContext, verifiedDrpcMessageRecord, VerifiedDrpcState.Completed)
    return verifiedDrpcMessageRecord
  }

  public async receiveRequest(messageContext: DidCommInboundMessageContext<VerifiedDrpcRequestMessage>) {
    if (!verifiedDrpcRequestSchema.safeParse(messageContext.message.request).success) {
      throw new DidCommProblemReportError('Invalid verified DRPC request', { problemCode: 'message-parse-failure' })
    }
    const connection = messageContext.assertReadyConnection()
    const record = await this.findByThreadAndConnectionId(
      messageContext.agentContext,
      connection.id,
      messageContext.message.threadId
    )

    if (record) {
      throw new VerifiedDrpcDuplicateRequestError('verified DRPC message record already exists')
    }

    const verifiedDrpcMessageRecord = new VerifiedDrpcRecord({
      request: messageContext.message.request,
      connectionId: connection.id,
      role: VerifiedDrpcRole.Server,
      state: VerifiedDrpcState.RequestReceived,
      threadId: messageContext.message.id,
    })
    await this.verifiedDrpcMessageRepository.save(messageContext.agentContext, verifiedDrpcMessageRecord)
    this.emitStateChangedEvent(messageContext.agentContext, verifiedDrpcMessageRecord)
    void this.verifyClient(
      messageContext.agentContext,
      connection.id,
      this.config.proofRequestOptions,
      verifiedDrpcMessageRecord,
      this.config.proofTimeoutMs
    ).catch((error: unknown) => {
      messageContext.agentContext.config.logger.error(`Error processing verified DRPC client proof: ${error}`)
    })

    return verifiedDrpcMessageRecord
  }

  private emitStateChangedEvent(agentContext: AgentContext, verifiedDrpcMessageRecord: VerifiedDrpcRecord) {
    if (verifiedDrpcMessageRecord.request && isValidVerifiedDrpcRequest(verifiedDrpcMessageRecord.request)) {
      const eventRecord = verifiedDrpcMessageRecord.clone()
      // Inbound requests are only actionable once the client proof is verified
      if (eventRecord.role === VerifiedDrpcRole.Server && eventRecord.state !== VerifiedDrpcState.ClientProofReceived) {
        eventRecord.request = undefined
      }
      this.eventEmitter.emit<VerifiedDrpcRequestStateChangedEvent>(agentContext, {
        type: VerifiedDrpcRequestEventTypes.VerifiedDrpcRequestStateChanged,
        payload: { verifiedDrpcMessageRecord: eventRecord },
      })
    } else if (verifiedDrpcMessageRecord.response && isValidVerifiedDrpcResponse(verifiedDrpcMessageRecord.response)) {
      this.eventEmitter.emit<VerifiedDrpcResponseStateChangedEvent>(agentContext, {
        type: VerifiedDrpcResponseEventTypes.VerifiedDrpcResponseStateChanged,
        payload: { verifiedDrpcMessageRecord: verifiedDrpcMessageRecord.clone() },
      })
    }
  }

  private async updateState(
    agentContext: AgentContext,
    verifiedDrpcRecord: VerifiedDrpcRecord,
    newState: VerifiedDrpcState
  ) {
    verifiedDrpcRecord.state = newState
    await this.verifiedDrpcMessageRepository.update(agentContext, verifiedDrpcRecord)

    this.emitStateChangedEvent(agentContext, verifiedDrpcRecord)
  }

  public findByThreadAndConnectionId(
    agentContext: AgentContext,
    connectionId: string,
    threadId: string
  ): Promise<VerifiedDrpcRecord | null> {
    return this.verifiedDrpcMessageRepository.findSingleByQuery(agentContext, {
      connectionId,
      threadId,
    })
  }

  public async findAllByQuery(agentContext: AgentContext, query: Query<VerifiedDrpcRecord>) {
    return this.verifiedDrpcMessageRepository.findByQuery(agentContext, query)
  }

  public async getById(agentContext: AgentContext, verifiedDrpcMessageRecordId: string) {
    return this.verifiedDrpcMessageRepository.getById(agentContext, verifiedDrpcMessageRecordId)
  }

  public async deleteById(agentContext: AgentContext, verifiedDrpcMessageRecordId: string) {
    const verifiedDrpcMessageRecord = await this.getById(agentContext, verifiedDrpcMessageRecordId)
    return this.verifiedDrpcMessageRepository.delete(agentContext, verifiedDrpcMessageRecord)
  }
}

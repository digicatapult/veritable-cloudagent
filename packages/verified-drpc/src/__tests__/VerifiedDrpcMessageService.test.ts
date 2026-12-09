import { expect } from 'chai'
import { describe, it } from 'mocha'
import type { SinonStubbedInstance } from 'sinon'
import * as sinon from 'sinon'

import type { AnonCredsDidCommProofFormatService } from '@credo-ts/anoncreds'
import { EventEmitter, JsonTransformer, type AgentContext } from '@credo-ts/core'
import {
  DidCommConnectionRecord,
  DidCommDidExchangeRole,
  DidCommDidExchangeState,
  DidCommInboundMessageContext,
  DidCommProblemReportError,
  DidCommProblemReportMessage,
  DidCommProofEventTypes,
  DidCommProofsApi,
  DidCommProofState,
  type DidCommConnectionRecordProps,
  type DidCommProofV2Protocol,
} from '@credo-ts/didcomm'

import { withMockedAgentContext } from './fixtures/agentContext.js'
import { withMockProofExchangeRecord } from './fixtures/mockProofExchangeRecord.js'
import { withMockVerifiedDrpcRecord } from './fixtures/mockVerifiedDrpcRecord.js'

import { VerifiedDrpcRequestMessage, VerifiedDrpcResponseMessage, type VerifiedDrpcRequest } from '../messages/index.js'
import { VerifiedDrpcRole } from '../models/VerifiedDrpcRole.js'
import { VerifiedDrpcState } from '../models/VerifiedDrpcState.js'
import { VerifiedDrpcRecord } from '../repository/VerifiedDrpcRecord.js'
import { VerifiedDrpcRepository } from '../repository/VerifiedDrpcRepository.js'
import { VerifiedDrpcService } from '../services/index.js'
import { VerifiedDrpcModuleConfig } from '../VerifiedDrpcModuleConfig.js'

export function getMockConnection({
  state = DidCommDidExchangeState.InvitationReceived,
  role = DidCommDidExchangeRole.Requester,
  id = 'test',
  did = 'test-did',
  threadId = 'threadId',
  tags = {},
  theirLabel,
  theirDid = 'their-did',
}: Partial<DidCommConnectionRecordProps> = {}) {
  return new DidCommConnectionRecord({
    did,
    threadId,
    theirDid,
    id,
    role,
    state,
    tags,
    theirLabel,
  })
}

const expectProblemReport = async (promise: Promise<unknown>, description: string) => {
  try {
    await promise
    expect.fail('Expected a problem report error')
  } catch (error) {
    expect(error).to.be.instanceOf(DidCommProblemReportError)
    const { problemReport } = error as DidCommProblemReportError
    expect(problemReport).to.be.instanceOf(DidCommProblemReportMessage)
    expect(problemReport.description).to.deep.equal({ en: description, code: 'message-parse-failure' })
  }
}

describe('VerifiedDrpcService', () => {
  let verifiedDrpcMessageService: VerifiedDrpcService<[DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]>
  const mockConnectionRecord = new DidCommConnectionRecord({
    did: 'did:sov:C2SsBf5QUQpqSAQfhu3sd2',
    threadId: 'threadId',
    theirDid: 'their-did',
    id: 'd3849ac3-c981-455b-a1aa-a10bea6cead8',
    role: DidCommDidExchangeRole.Requester,
    state: DidCommDidExchangeState.Completed,
    tags: {},
  })
  let mockVerifiedDrpcRepository: SinonStubbedInstance<VerifiedDrpcRepository>
  let mockEventEmitter: SinonStubbedInstance<EventEmitter>
  let mockVerifiedDrpcModuleConfig: VerifiedDrpcModuleConfig<
    [DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]
  >
  let agentContext: AgentContext

  beforeEach(() => {
    mockVerifiedDrpcRepository = sinon.createStubInstance(VerifiedDrpcRepository)
    mockEventEmitter = sinon.createStubInstance(EventEmitter)
    mockVerifiedDrpcModuleConfig = new VerifiedDrpcModuleConfig({
      proofRequestOptions: { protocolVersion: 'v2', proofFormats: {} },
    })
    agentContext = withMockedAgentContext()
    verifiedDrpcMessageService = new VerifiedDrpcService(
      mockVerifiedDrpcModuleConfig,
      mockVerifiedDrpcRepository,
      mockEventEmitter
    )
  })

  describe('message serialization', () => {
    it('serializes a request message payload', () => {
      const message = new VerifiedDrpcRequestMessage({
        request: { jsonrpc: '2.0', method: 'hello', id: 1 },
      })

      expect(JsonTransformer.toJSON(message)).to.have.deep.property('request', {
        jsonrpc: '2.0',
        method: 'hello',
        id: 1,
      })
    })

    it('serializes a response message payload', () => {
      const message = new VerifiedDrpcResponseMessage({
        response: { jsonrpc: '2.0', result: 'hello', id: 1 },
        threadId: 'thread-id',
      })

      expect(JsonTransformer.toJSON(message)).to.have.deep.property('response', {
        jsonrpc: '2.0',
        result: 'hello',
        id: 1,
      })
    })

    it('reads an existing verified DRPC record without changing its storage type or tags', () => {
      const record = JsonTransformer.fromJSON(
        {
          id: 'existing-id',
          createdAt: '2026-01-01T00:00:00.000Z',
          type: 'VerifiedDrpcRecord',
          connectionId: 'connection-id',
          threadId: 'thread-id',
          role: 'client',
          state: 'request-sent',
          isVerified: true,
          request: { jsonrpc: '2.0', method: 'hello', id: 1 },
        },
        VerifiedDrpcRecord
      )
      expect(record.type).to.equal('VerifiedDrpcRecord')
      expect(record.isVerified).to.equal(true)
      expect(record.getTags()).to.include({ connectionId: 'connection-id', threadId: 'thread-id' })
      expect(record.request).to.deep.equal({ jsonrpc: '2.0', method: 'hello', id: 1 })
    })
  })

  describe('createMessage', () => {
    it(`creates message and record, and emits message and basic message record`, async () => {
      const messageRequest: VerifiedDrpcRequest = {
        jsonrpc: '2.0',
        method: 'hello',
        id: 1,
      }
      const { requestMessage } = await verifiedDrpcMessageService.createRequestMessage(
        agentContext,
        messageRequest,
        mockConnectionRecord.id
      )

      expect(requestMessage).to.be.an.instanceof(VerifiedDrpcRequestMessage)
      expect(requestMessage.request.method).to.equal('hello')

      sinon.assert.calledWith(mockVerifiedDrpcRepository.save, agentContext, sinon.match.instanceOf(VerifiedDrpcRecord))
      sinon.assert.calledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: {
          verifiedDrpcMessageRecord: sinon.match({
            connectionId: mockConnectionRecord.id,
            request: {
              id: 1,
              jsonrpc: '2.0',
              method: 'hello',
            },
            role: VerifiedDrpcRole.Client,
          }),
        },
      })
    })
  })

  describe('receive request', () => {
    it('rejects an invalid inbound request with a problem report and does not store it', async () => {
      const requestMessage = JsonTransformer.fromJSON(
        {
          '@id': 'request-message-id',
          '@type': VerifiedDrpcRequestMessage.type.messageTypeUri,
          request: { jsonrpc: '1.0', method: 'hello', id: 1 },
        },
        VerifiedDrpcRequestMessage
      )
      const messageContext = new DidCommInboundMessageContext(requestMessage, {
        agentContext,
        connection: mockConnectionRecord,
      })

      await expectProblemReport(
        verifiedDrpcMessageService.receiveRequest(messageContext),
        'Invalid verified DRPC request'
      )
      sinon.assert.notCalled(mockVerifiedDrpcRepository.save)
      sinon.assert.notCalled(mockEventEmitter.emit)
    })

    it('does not emit a verified request or allow a response before the client proof completes', async () => {
      const mockProofsApi: SinonStubbedInstance<
        DidCommProofsApi<[DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]>
      > = sinon.createStubInstance(DidCommProofsApi)
      const proofRecord = withMockProofExchangeRecord({ state: DidCommProofState.Done })
      mockProofsApi.requestProof.resolves(proofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const messageContext = new DidCommInboundMessageContext(
        new VerifiedDrpcRequestMessage({ request: { jsonrpc: '2.0', method: 'hello', id: 1 } }),
        { agentContext, connection: mockConnectionRecord }
      )

      const record = await verifiedDrpcMessageService.receiveRequest(messageContext)

      expect(record.state).to.equal(VerifiedDrpcState.RequestReceived)
      sinon.assert.calledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: {
          verifiedDrpcMessageRecord: sinon.match({ state: VerifiedDrpcState.RequestReceived, request: undefined }),
        },
      })
      sinon.assert.neverCalledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: { verifiedDrpcMessageRecord: sinon.match({ state: VerifiedDrpcState.ClientProofReceived }) },
      })
      try {
        await verifiedDrpcMessageService.createResponseMessage(
          agentContext,
          { jsonrpc: '2.0', result: 'hello', id: 1 },
          record
        )
        expect.fail('Response creation must wait for a verified client proof')
      } catch (error) {
        expect(error).to.have.property('message').that.includes('invalid state')
      }

      await Promise.resolve()
      const onProofStateChanged = mockEventEmitter.on.withArgs(DidCommProofEventTypes.ProofStateChanged).firstCall
        .args[1]
      await onProofStateChanged({
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: { proofRecord, previousState: null },
        metadata: { contextCorrelationId: agentContext.contextCorrelationId },
      })
      await new Promise((resolve) => setImmediate(resolve))

      expect(record.state).to.equal(VerifiedDrpcState.ClientProofReceived)
      sinon.assert.calledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: {
          verifiedDrpcMessageRecord: sinon.match({
            state: VerifiedDrpcState.ClientProofReceived,
            request: { jsonrpc: '2.0', method: 'hello', id: 1 },
          }),
        },
      })
      await verifiedDrpcMessageService.createResponseMessage(
        agentContext,
        { jsonrpc: '2.0', result: 'hello', id: 1 },
        record
      )
      expect(record.state).to.equal(VerifiedDrpcState.ClientProofReceived)
      await verifiedDrpcMessageService.completeResponseMessage(
        agentContext,
        { jsonrpc: '2.0', result: 'hello', id: 1 },
        record
      )
      expect(record.state).to.equal(VerifiedDrpcState.Completed)
    })

    it('does not permit a response when client proof verification fails', async () => {
      const mockProofsApi: SinonStubbedInstance<
        DidCommProofsApi<[DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]>
      > = sinon.createStubInstance(DidCommProofsApi)
      mockProofsApi.requestProof.rejects(new Error('proof rejected'))
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const messageContext = new DidCommInboundMessageContext(
        new VerifiedDrpcRequestMessage({ request: { jsonrpc: '2.0', method: 'hello', id: 1 } }),
        { agentContext, connection: mockConnectionRecord }
      )

      const record = await verifiedDrpcMessageService.receiveRequest(messageContext)
      await new Promise((resolve) => setImmediate(resolve))

      expect(record.state).to.equal(VerifiedDrpcState.Abandoned)
      expect(record.isVerified).to.equal(false)
      sinon.assert.calledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: { verifiedDrpcMessageRecord: sinon.match({ state: VerifiedDrpcState.Abandoned, request: undefined }) },
      })
      sinon.assert.neverCalledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: { verifiedDrpcMessageRecord: sinon.match({ state: VerifiedDrpcState.ClientProofReceived }) },
      })
      try {
        await verifiedDrpcMessageService.createResponseMessage(
          agentContext,
          { jsonrpc: '2.0', result: 'hello', id: 1 },
          record
        )
        expect.fail('Response creation must reject failed client proofs')
      } catch (error) {
        expect(error).to.have.property('message').that.includes('invalid state')
      }
    })

    it(`stores a record and emits message and basic message record`, async () => {
      const testProofId = 'test-proof-id'
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Done,
      })
      const mockProofsApi: SinonStubbedInstance<
        DidCommProofsApi<[DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]>
      > = sinon.createStubInstance(DidCommProofsApi)
      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsArgWith(1, proofEvent)
      const verifiedDrpcMessage = new VerifiedDrpcRequestMessage({
        request: { jsonrpc: '2.0', method: 'hello', id: 1 },
      })
      const messageContext = new DidCommInboundMessageContext(verifiedDrpcMessage, {
        agentContext,
        connection: mockConnectionRecord,
      })

      await verifiedDrpcMessageService.receiveRequest(messageContext)
      await new Promise((resolve) => setImmediate(resolve))

      sinon.assert.calledWith(mockVerifiedDrpcRepository.save, agentContext, sinon.match.instanceOf(VerifiedDrpcRecord))
      sinon.assert.calledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcRequestStateChanged',
        payload: {
          verifiedDrpcMessageRecord: {
            connectionId: mockConnectionRecord.id,
            request: {
              id: 1,
              jsonrpc: '2.0',
              method: 'hello',
            },
            role: VerifiedDrpcRole.Server,
            state: VerifiedDrpcState.ClientProofReceived,
          },
        },
      })
    })
  })

  describe('abandonUnansweredRequest', () => {
    it('abandons a verified server request that has not been answered', async () => {
      const record = withMockVerifiedDrpcRecord({
        connectionId: mockConnectionRecord.id,
        role: VerifiedDrpcRole.Server,
        state: VerifiedDrpcState.ClientProofReceived,
      })
      mockVerifiedDrpcRepository.findSingleByQuery.resolves(record)

      await verifiedDrpcMessageService.abandonUnansweredRequest(agentContext, record.connectionId, record.threadId)

      expect(record.state).to.equal(VerifiedDrpcState.Abandoned)
      sinon.assert.calledOnceWithExactly(mockVerifiedDrpcRepository.update, agentContext, record)
    })

    it('does not abandon a request that has already been answered', async () => {
      const record = withMockVerifiedDrpcRecord({
        connectionId: mockConnectionRecord.id,
        role: VerifiedDrpcRole.Server,
        state: VerifiedDrpcState.Completed,
      })
      mockVerifiedDrpcRepository.findSingleByQuery.resolves(record)

      await verifiedDrpcMessageService.abandonUnansweredRequest(agentContext, record.connectionId, record.threadId)

      expect(record.state).to.equal(VerifiedDrpcState.Completed)
      sinon.assert.notCalled(mockVerifiedDrpcRepository.update)
    })
  })

  describe('receive response', () => {
    it('rejects an invalid inbound response with a problem report and does not update the record', async () => {
      const responseMessage = JsonTransformer.fromJSON(
        {
          '@id': 'response-message-id',
          '@type': VerifiedDrpcResponseMessage.type.messageTypeUri,
          '~thread': { thid: 'request-thread-id' },
          response: { jsonrpc: '2.0', id: 1, result: 'ok', error: { code: -32000, message: 'failed' } },
        },
        VerifiedDrpcResponseMessage
      )
      const messageContext = new DidCommInboundMessageContext(responseMessage, {
        agentContext,
        connection: mockConnectionRecord,
      })

      await expectProblemReport(
        verifiedDrpcMessageService.receiveResponse(messageContext),
        'Invalid verified DRPC response'
      )
      sinon.assert.notCalled(mockVerifiedDrpcRepository.update)
      sinon.assert.notCalled(mockEventEmitter.emit)
    })

    it('emits a state change event for a valid response object', async () => {
      const response = { jsonrpc: '2.0' as const, result: 'hello', id: 1 }
      const record = withMockVerifiedDrpcRecord({
        connectionId: mockConnectionRecord.id,
        role: VerifiedDrpcRole.Client,
        state: VerifiedDrpcState.RequestSent,
        request: { jsonrpc: '2.0', method: 'hello', id: 1 },
      })

      mockVerifiedDrpcRepository.findSingleByQuery.resolves(record)
      const responseMessage = new VerifiedDrpcResponseMessage({
        response,
        threadId: record.threadId,
      })
      const messageContext = new DidCommInboundMessageContext(responseMessage, {
        agentContext,
        connection: mockConnectionRecord,
      })

      await verifiedDrpcMessageService.receiveResponse(messageContext)

      sinon.assert.calledWithMatch(mockEventEmitter.emit, agentContext, {
        type: 'VerifiedDrpcResponseStateChanged',
        payload: {
          verifiedDrpcMessageRecord: sinon.match({
            response,
            role: VerifiedDrpcRole.Client,
          }),
        },
      })
    })

    it('rejects a response whose JSON-RPC id does not match the request', async () => {
      const record = withMockVerifiedDrpcRecord({
        connectionId: mockConnectionRecord.id,
        role: VerifiedDrpcRole.Client,
        state: VerifiedDrpcState.RequestSent,
        request: { jsonrpc: '2.0', method: 'hello', id: 1 },
      })
      mockVerifiedDrpcRepository.findSingleByQuery.resolves(record)
      const message = new VerifiedDrpcResponseMessage({
        response: { jsonrpc: '2.0', result: 'hello', id: 2 },
        threadId: record.threadId,
      })
      await expectProblemReport(
        verifiedDrpcMessageService.receiveResponse(
          new DidCommInboundMessageContext(message, { agentContext, connection: mockConnectionRecord })
        ),
        'Verified DRPC response id does not match the request'
      )
      sinon.assert.notCalled(mockVerifiedDrpcRepository.update)
    })
  })

  describe('verifyServer', async () => {
    const testProofId = 'test-proof-id'
    let mockProofsApi: SinonStubbedInstance<
      DidCommProofsApi<[DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]>
    > = sinon.createStubInstance(DidCommProofsApi)
    let mockVerifiedDrpcRecord: VerifiedDrpcRecord

    beforeEach(async () => {
      mockProofsApi = sinon.createStubInstance(DidCommProofsApi)
      mockVerifiedDrpcRecord = withMockVerifiedDrpcRecord({
        connectionId: mockConnectionRecord.id,
        role: VerifiedDrpcRole.Client,
        state: VerifiedDrpcState.ServerProofRequestSent,
      })
    })

    it('should send a proof request to the server peer', async () => {
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Done,
      })

      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsArgWith(1, proofEvent)

      await verifiedDrpcMessageService.verifyServer(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )

      sinon.assert.calledWithMatch(mockProofsApi.requestProof, {
        ...mockVerifiedDrpcModuleConfig.proofRequestOptions,
        connectionId: mockConnectionRecord.id,
      })
      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.RequestSent)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(true)
    })

    it('observes proof completion before requestProof returns', async () => {
      const proofRecord = withMockProofExchangeRecord({ id: testProofId, state: DidCommProofState.Done })
      mockProofsApi.requestProof.callsFake(async () => {
        const listener = mockEventEmitter.on.withArgs(DidCommProofEventTypes.ProofStateChanged).firstCall.args[1]
        await listener({
          type: DidCommProofEventTypes.ProofStateChanged,
          payload: { proofRecord, previousState: null },
          metadata: { contextCorrelationId: agentContext.contextCorrelationId },
        })
        return proofRecord
      })
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      await verifiedDrpcMessageService.verifyServer(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )
      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.RequestSent)
      sinon.assert.calledOnce(mockEventEmitter.off)
    })

    it('rejects a completed proof that was not verified', async () => {
      const proofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Done,
        isVerified: false,
      })
      mockProofsApi.requestProof.resolves(proofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      mockEventEmitter.on.withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func).callsArgWith(1, {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: { proofRecord, previousState: null },
        metadata: { contextCorrelationId: agentContext.contextCorrelationId },
      })
      await verifiedDrpcMessageService.verifyServer(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )
      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.Abandoned)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(false)
    })

    it('cancels a pending proof and persists abandonment before shutdown returns', async () => {
      mockProofsApi.requestProof.returns(new Promise(() => {}))
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const verifying = verifiedDrpcMessageService.verifyServer(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )
      await verifiedDrpcMessageService.shutdown()
      await verifying
      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.Abandoned)
      sinon.assert.calledOnce(mockVerifiedDrpcRepository.update)
      sinon.assert.calledOnce(mockEventEmitter.off)
    })

    it('should fail if the proof request fails', async () => {
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Abandoned,
      })
      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsArgWith(1, proofEvent)

      await verifiedDrpcMessageService.verifyServer(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )

      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.Abandoned)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(false)
    })

    it('should fail if the proof request times out', async () => {
      const testTimeout = 500
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Done,
      })
      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
        metadata: {
          contextCorrelationId: agentContext.contextCorrelationId,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsFake((_event, callback) => {
          setTimeout(() => callback(proofEvent), testTimeout + 100)
        })

      await verifiedDrpcMessageService.verifyServer(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord,
        testTimeout
      )

      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.Abandoned)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(false)
    })
  })

  describe('verifyClient', async () => {
    const testProofId = 'test-proof-id'
    let mockProofsApi: SinonStubbedInstance<
      DidCommProofsApi<[DidCommProofV2Protocol<[AnonCredsDidCommProofFormatService]>]>
    >
    let mockVerifiedDrpcRecord: VerifiedDrpcRecord

    beforeEach(async () => {
      mockProofsApi = sinon.createStubInstance(DidCommProofsApi)
      mockVerifiedDrpcRecord = withMockVerifiedDrpcRecord({
        connectionId: mockConnectionRecord.id,
        role: VerifiedDrpcRole.Server,
        state: VerifiedDrpcState.RequestReceived,
      })
    })

    it('should send a proof request to the client peer', async () => {
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Done,
      })
      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsArgWith(1, proofEvent)

      await verifiedDrpcMessageService.verifyClient(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )

      sinon.assert.calledWithMatch(mockProofsApi.requestProof, {
        ...mockVerifiedDrpcModuleConfig.proofRequestOptions,
        connectionId: mockConnectionRecord.id,
      })
      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.ClientProofReceived)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(true)
    })

    it('should fail if the proof request fails', async () => {
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Abandoned,
      })
      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsArgWith(1, proofEvent)

      await verifiedDrpcMessageService.verifyClient(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord
      )

      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.Abandoned)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(false)
    })

    it('should fail if the proof request times out', async () => {
      const testTimeout = 500
      const testProofRecord = withMockProofExchangeRecord({
        id: testProofId,
        state: DidCommProofState.Done,
      })
      mockProofsApi.requestProof.resolves(testProofRecord)
      agentContext.dependencyManager.resolve = sinon.stub().withArgs(DidCommProofsApi).returns(mockProofsApi)
      const proofEvent = {
        type: DidCommProofEventTypes.ProofStateChanged,
        payload: {
          proofRecord: testProofRecord,
          previousState: null,
        },
        metadata: {
          contextCorrelationId: agentContext.contextCorrelationId,
        },
      }
      mockEventEmitter.on
        .withArgs(DidCommProofEventTypes.ProofStateChanged, sinon.match.func)
        .callsFake((_event, callback) => {
          setTimeout(() => callback(proofEvent), testTimeout + 100)
        })

      await verifiedDrpcMessageService.verifyClient(
        agentContext,
        mockConnectionRecord.id,
        mockVerifiedDrpcModuleConfig.proofRequestOptions,
        mockVerifiedDrpcRecord,
        testTimeout
      )

      expect(mockVerifiedDrpcRecord.state).to.equal(VerifiedDrpcState.Abandoned)
      expect(mockVerifiedDrpcRecord.isVerified).to.equal(false)
    })
  })
})

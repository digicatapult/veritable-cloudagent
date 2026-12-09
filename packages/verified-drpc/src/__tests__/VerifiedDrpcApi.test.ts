import { expect } from 'chai'
import { describe, it } from 'mocha'
import * as sinon from 'sinon'

import {
  DidCommConnectionRecord,
  DidCommConnectionsApi,
  DidCommDidExchangeRole,
  DidCommDidExchangeState,
  DidCommMessageSender,
} from '@credo-ts/didcomm'

import { withMockedAgentContext } from './fixtures/agentContext.js'
import { withMockVerifiedDrpcRecord } from './fixtures/mockVerifiedDrpcRecord.js'

import { VerifiedDrpcProofError, VerifiedDrpcResponseInProgressError } from '../errors.js'
import { VerifiedDrpcRequestMessage, VerifiedDrpcResponseMessage } from '../messages/index.js'
import { VerifiedDrpcRole, VerifiedDrpcState } from '../models/index.js'
import { VerifiedDrpcService } from '../services/index.js'
import { VerifiedDrpcApi } from '../VerifiedDrpcApi.js'
import { VerifiedDrpcModuleConfig } from '../VerifiedDrpcModuleConfig.js'

const setup = (requestTimeoutMs = 5000) => {
  const agentContext = withMockedAgentContext()
  const config = new VerifiedDrpcModuleConfig({
    proofRequestOptions: { protocolVersion: 'v2', proofFormats: {} },
    requestTimeoutMs,
  })
  const service = sinon.createStubInstance(VerifiedDrpcService)
  const sender = sinon.createStubInstance(DidCommMessageSender)
  const connections = sinon.createStubInstance(DidCommConnectionsApi)
  const connection = new DidCommConnectionRecord({
    id: 'connection-id',
    did: 'did:example:alice',
    theirDid: 'did:example:bob',
    threadId: 'connection-thread',
    role: DidCommDidExchangeRole.Requester,
    state: DidCommDidExchangeState.Completed,
    tags: {},
  })
  connections.getById.resolves(connection)
  const api = new VerifiedDrpcApi(config, service, sender, connections, agentContext)
  return { agentContext, service, sender, connection, api }
}

describe('VerifiedDrpcApi.sendRequest', () => {
  it('does not send a request when server proof verification fails', async () => {
    const { service, sender, connection, api } = setup()
    const record = withMockVerifiedDrpcRecord({ connectionId: connection.id })
    service.createRequestMessage.resolves({
      requestMessage: new VerifiedDrpcRequestMessage({ request: { jsonrpc: '2.0', method: 'hello', id: 1 } }),
      record,
    })

    service.verifyServer.callsFake(async () => {
      record.state = VerifiedDrpcState.Abandoned
    })

    try {
      await api.sendRequest(connection.id, { jsonrpc: '2.0', method: 'hello', id: 1 })
      expect.fail('Request must not be sent after a failed server proof')
    } catch (error) {
      expect(error).to.be.instanceOf(VerifiedDrpcProofError)
      expect(error).to.have.property('message', 'Server proof verification failed')
    }

    sinon.assert.notCalled(sender.sendMessage)
  })

  it('finds a response received before the caller starts waiting', async () => {
    const { service, connection, api } = setup()
    const request = { jsonrpc: '2.0', method: 'hello', id: 1 } as const
    const message = new VerifiedDrpcRequestMessage({ request })
    const record = withMockVerifiedDrpcRecord({
      connectionId: connection.id,
      threadId: message.id,
      state: VerifiedDrpcState.RequestSent,
      request,
    })
    service.createRequestMessage.resolves({ requestMessage: message, record })
    service.createResponseListener.returns(() => {})
    const response = { jsonrpc: '2.0', result: 'ok', id: 1 } as const
    service.findByThreadAndConnectionId.resolves(
      withMockVerifiedDrpcRecord({
        connectionId: connection.id,
        threadId: message.id,
        role: VerifiedDrpcRole.Client,
        state: VerifiedDrpcState.Completed,
        response,
      })
    )
    const waitForResponse = await api.sendRequest(connection.id, request)
    expect(await waitForResponse()).to.deep.equal(response)
  })

  it('uses the configured default timeout and removes the listener', async () => {
    const clock = sinon.useFakeTimers()
    try {
      const { service, connection, api } = setup(42)
      const request = { jsonrpc: '2.0', method: 'hello', id: 1 } as const
      const message = new VerifiedDrpcRequestMessage({ request })
      const record = withMockVerifiedDrpcRecord({ connectionId: connection.id, state: VerifiedDrpcState.RequestSent })
      service.createRequestMessage.resolves({ requestMessage: message, record })
      service.findByThreadAndConnectionId.resolves(null)
      const unsubscribe = sinon.spy()
      service.createResponseListener.returns(unsubscribe)
      const waitForResponse = await api.sendRequest(connection.id, request)
      const response = waitForResponse()
      await clock.tickAsync(42)
      expect(await response).to.equal(undefined)
      sinon.assert.calledOnce(unsubscribe)
    } finally {
      clock.restore()
    }
  })

  it('cancels a pending request listener on shutdown', async () => {
    const { service, api } = setup()
    const unsubscribe = sinon.spy()
    service.createRequestListener.returns(unsubscribe)
    const waiting = api.recvRequest().catch((error: unknown) => error)
    api.shutdown()
    expect(await waiting).to.have.property('message', 'Verified DRPC module shut down')
    sinon.assert.calledOnce(unsubscribe)
  })
})

describe('VerifiedDrpcApi.addRequestListener', () => {
  const internalError = { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: 1 } as const

  const setupListener = (handler: Parameters<VerifiedDrpcApi<never>['addRequestListener']>[0]) => {
    const context = setup()
    const record = withMockVerifiedDrpcRecord({
      connectionId: context.connection.id,
      role: VerifiedDrpcRole.Server,
      state: VerifiedDrpcState.ClientProofReceived,
      isVerified: true,
    })

    const request = { jsonrpc: '2.0', method: 'hello', id: 1 } as const
    record.request = request
    context.service.findByThreadAndConnectionId.resolves(record)
    context.service.createResponseMessage.callsFake(VerifiedDrpcService.prototype.createResponseMessage)
    context.api.addRequestListener(handler)
    const listener = context.service.createRequestListener.firstCall.args[0]
    const deliver = () => listener({ verifiedDrpcMessageRecord: record, removeListener: () => {} })
    return { ...context, record, request, deliver }
  }

  it('passes a required request and routing metadata without exposing the storage record', async () => {
    const handler = sinon.spy<Parameters<VerifiedDrpcApi<never>['addRequestListener']>[0]>(({ request }) => ({
      jsonrpc: '2.0',
      result: 'ok',
      id: request.id,
    }))
    const { record, request, agentContext, deliver } = setupListener(handler)

    await deliver()

    sinon.assert.calledOnceWithExactly(
      handler,
      { request, connectionId: record.connectionId, threadId: record.threadId },
      agentContext
    )
  })

  it('does not deliver requests before the client proof completes', async () => {
    const handler = sinon.stub().returns({ jsonrpc: '2.0', result: 'ok', id: 1 })
    const { record, deliver, service } = setupListener(handler)
    record.state = VerifiedDrpcState.RequestReceived

    await deliver()

    sinon.assert.notCalled(handler)
    sinon.assert.notCalled(service.createResponseMessage)
    sinon.assert.notCalled(service.abandonUnansweredRequest)
  })

  it('logs and abandons a verified-state record with a missing request without invoking the handler', async () => {
    const handler = sinon.stub().returns({ jsonrpc: '2.0', result: 'ok', id: 1 })
    const { record, deliver, service, agentContext } = setupListener(handler)
    const logError = sinon.stub()
    agentContext.config.logger.error = logError
    record.request = undefined

    await deliver()

    sinon.assert.notCalled(handler)
    sinon.assert.notCalled(service.createResponseMessage)
    sinon.assert.calledOnce(logError)
    sinon.assert.calledOnceWithExactly(
      service.abandonUnansweredRequest,
      agentContext,
      record.connectionId,
      record.threadId
    )
  })

  it('sends a JSON-RPC internal error when the handler throws', async () => {
    const { service, sender, deliver } = setupListener(() => {
      throw new Error('handler failed')
    })

    await deliver()

    sinon.assert.calledWithMatch(service.createResponseMessage, sinon.match.any, internalError)
    sinon.assert.calledOnce(sender.sendMessage)
    sinon.assert.notCalled(service.abandonUnansweredRequest)
  })

  it('sends a JSON-RPC internal error when the handler returns an invalid response', async () => {
    const { service, sender, deliver } = setupListener(() => ({ jsonrpc: '1.0', id: 1 }) as never)

    await deliver()

    sinon.assert.calledWithMatch(service.createResponseMessage, sinon.match.any, internalError)
    sinon.assert.calledTwice(service.createResponseMessage)
    sinon.assert.calledOnce(sender.sendMessage)
    sinon.assert.notCalled(service.abandonUnansweredRequest)
  })

  it('sends a JSON-RPC internal error when the handler uses the wrong request id', async () => {
    const { service, sender, deliver } = setupListener(() => ({ jsonrpc: '2.0', result: 'ok', id: 2 }))
    await deliver()
    sinon.assert.calledWithMatch(service.createResponseMessage, sinon.match.any, internalError)
    sinon.assert.calledTwice(service.createResponseMessage)
    sinon.assert.calledOnce(sender.sendMessage)
    sinon.assert.notCalled(service.abandonUnansweredRequest)
  })

  it('abandons the request when no response can be sent', async () => {
    const { service, sender, record, deliver } = setupListener(() => ({ jsonrpc: '2.0', result: 'ok', id: 1 }))
    sender.sendMessage.rejects(new Error('transport failed'))

    await deliver()

    sinon.assert.calledOnceWithExactly(
      service.abandonUnansweredRequest,
      sinon.match.any,
      record.connectionId,
      record.threadId
    )
    sinon.assert.notCalled(service.completeResponseMessage)
    sinon.assert.calledOnce(sender.sendMessage)
  })
})

describe('VerifiedDrpcApi.recvRequest', () => {
  it('returns a verified request and a response function without requiring record access', async () => {
    const { api, service, connection, agentContext } = setup()
    const unsubscribe = sinon.spy()
    service.createRequestListener.returns(unsubscribe)
    const waiting = api.recvRequest()
    const record = withMockVerifiedDrpcRecord({
      connectionId: connection.id,
      role: VerifiedDrpcRole.Server,
      state: VerifiedDrpcState.ClientProofReceived,
      isVerified: true,
      request: { jsonrpc: '2.0', method: 'hello', id: null },
    })
    const sendResponse = sinon.stub(api, 'sendResponse').resolves()

    await service.createRequestListener.firstCall.args[0]({
      verifiedDrpcMessageRecord: record,
      removeListener: unsubscribe,
    })
    const incoming = await waiting
    expect(incoming?.request).to.deep.equal(record.request)
    const response = { jsonrpc: '2.0', result: 'ok', id: null } as const
    await incoming?.sendResponse(response)
    sinon.assert.calledOnceWithExactly(sendResponse, {
      connectionId: connection.id,
      threadId: record.threadId,
      response,
    })
    sinon.assert.calledOnce(unsubscribe)
    sinon.assert.calledWith(service.createRequestListener, sinon.match.func, agentContext.contextCorrelationId)
  })

  it('rejects a record with a missing request and removes its listener', async () => {
    const { api, service, connection } = setup()
    const unsubscribe = sinon.spy()
    service.createRequestListener.returns(unsubscribe)
    const waiting = api.recvRequest().catch((error: unknown) => error)
    const record = withMockVerifiedDrpcRecord({
      connectionId: connection.id,
      role: VerifiedDrpcRole.Server,
      state: VerifiedDrpcState.ClientProofReceived,
      isVerified: true,
    })

    await service.createRequestListener.firstCall.args[0]({
      verifiedDrpcMessageRecord: record,
      removeListener: unsubscribe,
    })

    expect(await waiting).to.have.property('message', 'Verified DRPC request is missing')
    sinon.assert.calledOnce(unsubscribe)
  })
})

describe('VerifiedDrpcApi.sendResponse', () => {
  it('rejects concurrent responses and completes only after the send', async () => {
    const { api, service, sender, connection } = setup()
    const record = withMockVerifiedDrpcRecord({
      connectionId: connection.id,
      role: VerifiedDrpcRole.Server,
      state: VerifiedDrpcState.ClientProofReceived,
      request: { jsonrpc: '2.0', method: 'hello', id: 1 },
    })
    const response = { jsonrpc: '2.0', result: 'ok', id: 1 } as const
    service.findByThreadAndConnectionId.resolves(record)
    service.createResponseMessage.resolves({
      responseMessage: new VerifiedDrpcResponseMessage({ response, threadId: record.threadId }),
      record,
    })
    let releaseSend = () => {}
    sender.sendMessage.callsFake(() => new Promise<void>((resolve) => (releaseSend = resolve)))
    const options = { connectionId: connection.id, threadId: record.threadId, response }
    const first = api.sendResponse(options)
    await new Promise((resolve) => setImmediate(resolve))
    sinon.assert.notCalled(service.completeResponseMessage)

    const duplicateError = await api.sendResponse(options).catch((error: unknown) => error)
    expect(duplicateError).to.be.instanceOf(VerifiedDrpcResponseInProgressError)
    releaseSend()
    await first
    sinon.assert.calledOnce(sender.sendMessage)
    sinon.assert.calledOnce(service.completeResponseMessage)
  })
})

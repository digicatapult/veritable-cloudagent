import { expect } from 'chai'
import { describe, it } from 'mocha'
import sinon from 'sinon'

import type { VerifiedDrpcRequest, VerifiedDrpcResponse } from '@digicatapult/verified-drpc'
import { UnprocessableEntityError } from '../../../../error.js'
import { VerifiedDrpcController } from '../VerifiedDrpcController.js'

describe('VerifiedDrpcController', () => {
  const connectionId = 'connection-id'

  it('rejects invalid request input with 422 before starting the protocol', async () => {
    const sendRequest = sinon.stub()
    const controller = new VerifiedDrpcController({ modules: { verifiedDrpc: { sendRequest } } } as never)

    try {
      await controller.sendRequest({} as never, connectionId, {
        drpcRequest: { jsonrpc: '2.0', method: 'hello' } as VerifiedDrpcRequest,
      })
      expect.fail('Expected invalid request input to be rejected')
    } catch (error) {
      expect(error).to.be.instanceOf(UnprocessableEntityError)
      expect(error).to.include({ code: 422, message: 'Validation Failed' })
      expect((error as UnprocessableEntityError).details).to.be.an('array')
    }
    sinon.assert.notCalled(sendRequest)
  })

  it('rejects invalid response input with 422 before sending a response', async () => {
    const sendResponse = sinon.stub()
    const controller = new VerifiedDrpcController({ modules: { verifiedDrpc: { sendResponse } } } as never)

    try {
      await controller.sendResponse({} as never, connectionId, 'thread-id', {
        jsonrpc: '2.0',
        id: 1,
      } as VerifiedDrpcResponse)
      expect.fail('Expected invalid response input to be rejected')
    } catch (error) {
      expect(error).to.be.instanceOf(UnprocessableEntityError)
      expect(error).to.include({ code: 422, message: 'Validation Failed' })
      expect((error as UnprocessableEntityError).details).to.be.an('array')
    }
    sinon.assert.notCalled(sendResponse)
  })

  it('lets the module apply its configured timeout when the query parameter is omitted', async () => {
    const responseListener = sinon.stub().resolves({ jsonrpc: '2.0', result: 'ok', id: 1 })
    const sendRequest = sinon.stub().resolves(responseListener)
    const controller = new VerifiedDrpcController({ modules: { verifiedDrpc: { sendRequest } } } as never)
    const req = { log: { debug: sinon.stub(), warn: sinon.stub() } }

    await controller.sendRequest(req as never, connectionId, {
      drpcRequest: { jsonrpc: '2.0', method: 'hello', id: 1 },
    })

    sinon.assert.calledOnceWithExactly(responseListener, undefined)
  })

  it('rejects invalid response timeout values before sending', async () => {
    const sendRequest = sinon.stub()
    const controller = new VerifiedDrpcController({ modules: { verifiedDrpc: { sendRequest } } } as never)
    const error = await controller
      .sendRequest({} as never, connectionId, { drpcRequest: { jsonrpc: '2.0', method: 'hello', id: 1 } }, false, 0)
      .catch((error: unknown) => error)
    expect(error).to.be.instanceOf(UnprocessableEntityError)
    sinon.assert.notCalled(sendRequest)
  })

  it('logs asynchronous response failures instead of leaving a rejected promise unhandled', async () => {
    const responseListener = sinon.stub().rejects(new Error('response failed'))
    const sendRequest = sinon.stub().resolves(responseListener)
    const controller = new VerifiedDrpcController({ modules: { verifiedDrpc: { sendRequest } } } as never)
    const req = { log: { debug: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } }

    await controller.sendRequest(
      req as never,
      connectionId,
      { drpcRequest: { jsonrpc: '2.0', method: 'hello', id: 1 } },
      true
    )
    await new Promise((resolve) => setImmediate(resolve))
    sinon.assert.calledOnce(req.log.error)
  })
})

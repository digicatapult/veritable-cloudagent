import { describe, it } from 'mocha'
import type { SinonStubbedInstance } from 'sinon'
import * as sinon from 'sinon'

import { DependencyManager } from '@credo-ts/core'
import { DidCommFeatureRegistry, DidCommMessageHandlerRegistry } from '@credo-ts/didcomm'

import { withMockedAgentContext } from './fixtures/agentContext.js'
import { withVerifiedDrpcModuleConfig } from './fixtures/verifiedDrpcModuleConfig.js'

import { VerifiedDrpcApi } from '../VerifiedDrpcApi.js'
import { VerifiedDrpcModule } from '../VerifiedDrpcModule.js'
import { VerifiedDrpcRepository } from '../repository/index.js'
import { VerifiedDrpcService } from '../services/index.js'

describe('VerifiedDrpcModule', () => {
  it('registers dependencies on the dependency manager', () => {
    const mockDependencyManager: SinonStubbedInstance<DependencyManager> = sinon.createStubInstance(DependencyManager)

    new VerifiedDrpcModule(withVerifiedDrpcModuleConfig()).register(mockDependencyManager)

    sinon.assert.calledTwice(mockDependencyManager.registerSingleton)
    sinon.assert.calledOnce(mockDependencyManager.registerInstance)
    sinon.assert.calledWith(mockDependencyManager.registerSingleton, VerifiedDrpcService)
    sinon.assert.calledWith(mockDependencyManager.registerSingleton, VerifiedDrpcRepository)
  })

  it('registers message handlers only once when initialized again', async () => {
    const agentContext = withMockedAgentContext()
    const registry = sinon.createStubInstance(DidCommMessageHandlerRegistry)
    const features = sinon.createStubInstance(DidCommFeatureRegistry)
    const service = sinon.createStubInstance(VerifiedDrpcService)
    const api = sinon.createStubInstance(VerifiedDrpcApi)
    const resolve = sinon.stub()
    resolve.withArgs(DidCommMessageHandlerRegistry).returns(registry)
    resolve.withArgs(DidCommFeatureRegistry).returns(features)
    resolve.withArgs(VerifiedDrpcService).returns(service)
    resolve.withArgs(VerifiedDrpcApi).returns(api)
    agentContext.dependencyManager.resolve = resolve
    const module = new VerifiedDrpcModule(withVerifiedDrpcModuleConfig())

    await module.initialize(agentContext)
    await module.initialize(agentContext)

    sinon.assert.calledTwice(registry.registerMessageHandler)
    sinon.assert.calledTwice(api.start)
  })
})

import { type AgentContext, type DependencyManager, type Module } from '@credo-ts/core'
import {
  DidCommFeatureRegistry,
  DidCommMessageHandlerRegistry,
  type DidCommProofProtocol,
  DidCommProtocol,
} from '@credo-ts/didcomm'

import { VerifiedDrpcApi } from './VerifiedDrpcApi.js'
import { VerifiedDrpcModuleConfig, VerifiedDrpcModuleConfigOptions } from './VerifiedDrpcModuleConfig.js'
import { VerifiedDrpcRequestHandler, VerifiedDrpcResponseHandler } from './handlers/index.js'
import { VerifiedDrpcRole } from './models/VerifiedDrpcRole.js'
import { VerifiedDrpcRepository } from './repository/index.js'
import { VerifiedDrpcService } from './services/index.js'

export class VerifiedDrpcModule<PPs extends DidCommProofProtocol[]> implements Module {
  public readonly api = VerifiedDrpcApi
  public readonly config: VerifiedDrpcModuleConfig<PPs>
  private readonly initializedRegistries = new WeakSet<DidCommMessageHandlerRegistry>()

  public constructor(config: VerifiedDrpcModuleConfigOptions<PPs>) {
    this.config = new VerifiedDrpcModuleConfig(config)
  }

  /**
   * Registers the dependencies of the verified-drpc message module on the dependency manager.
   */
  public register(dependencyManager: DependencyManager) {
    // Config
    dependencyManager.registerInstance(VerifiedDrpcModuleConfig, this.config)

    // Services
    dependencyManager.registerSingleton(VerifiedDrpcService)

    // Repositories
    dependencyManager.registerSingleton(VerifiedDrpcRepository)
  }

  public async initialize(agentContext: AgentContext): Promise<void> {
    const featureRegistry = agentContext.dependencyManager.resolve(DidCommFeatureRegistry)
    const messageHandlerRegistry = agentContext.dependencyManager.resolve(DidCommMessageHandlerRegistry)
    const service = agentContext.dependencyManager.resolve(VerifiedDrpcService)
    if (!this.initializedRegistries.has(messageHandlerRegistry)) {
      messageHandlerRegistry.registerMessageHandler(new VerifiedDrpcRequestHandler(service))
      messageHandlerRegistry.registerMessageHandler(new VerifiedDrpcResponseHandler(service))
      this.initializedRegistries.add(messageHandlerRegistry)
    }
    agentContext.dependencyManager.resolve(VerifiedDrpcApi).start()

    // Features
    featureRegistry.register(
      new DidCommProtocol({
        id: 'https://didcomm.org/verified-drpc/1.0',
        roles: [VerifiedDrpcRole.Client, VerifiedDrpcRole.Server],
      })
    )
  }

  public async shutdown(agentContext: AgentContext): Promise<void> {
    agentContext.dependencyManager.resolve(VerifiedDrpcApi).shutdown()
    await agentContext.dependencyManager.resolve(VerifiedDrpcService).shutdown()
  }
}

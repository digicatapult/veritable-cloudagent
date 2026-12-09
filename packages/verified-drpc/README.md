# Verified DRPC for Credo

This package provides a Credo module for `https://didcomm.org/verified-drpc/1.0`. It is independent of cloudagent's HTTP API and does not depend on `@credo-ts/drpc`. It targets Credo 0.7.x and requires compatible `@credo-ts/core` and `@credo-ts/didcomm` peer dependencies.

The package is currently a workspace package. Build it with `npm run build --workspace @digicatapult/verified-drpc`. Publish a compatible package version to the intended registry before publishing a cloudagent release that depends on it.

Register `VerifiedDrpcModule` alongside a configured `DidCommModule` and storage module. Supply a proof request with formats supported by the agent:

```ts
const verifiedDrpc = new VerifiedDrpcModule({
  proofRequestOptions: {
    protocolVersion: 'v2',
    proofFormats: {
      // Supply the application's supported proof format and trust restrictions.
    },
  },
  proofTimeoutMs: 5000,
  requestTimeoutMs: 5000,
})
```

The client requests and verifies a server proof before sending a request. The server verifies a client proof before exposing the request to its handler. Both peers must support the verified DRPC message types; ordinary Credo DRPC is a different protocol.

Applications explicitly register their own request handler. The callback receives a `VerifiedDrpcIncomingRequest` containing a required `request`, `connectionId` and `threadId`, plus the agent context as its second argument. The module checks the verified state and presence of the request before invoking the callback; applications do not need to inspect storage records.

```ts
const unsubscribe = agent.modules.verifiedDrpc.addRequestListener(async ({ request }) => ({
  jsonrpc: '2.0',
  id: request.id,
  result: await handleApplicationRequest(request),
}))
```

Return a response whose JSON-RPC `id` matches `request.id`. Response creation validates the payload and ID; invalid handler responses produce a JSON-RPC internal error. The returned function removes the listener. Alternatively, `recvRequest` returns a request and a response function. Only one response can be sent for an exchange; competing response attempts are rejected. The consumer is responsible for coordinating its handlers and external responders. No application handler or canned response is installed by the module.

`sendRequest` returns a function that waits for the response. Its optional timeout is in milliseconds and defaults to `requestTimeoutMs`; it returns `undefined` on timeout. Timeout values are passed to Node timers without module-level validation; callers are responsible for supplying suitable millisecond durations. Agent shutdown removes listeners and rejects pending waits. A transport failure can leave delivery uncertain; the package does not promise exactly-once delivery.

Proof validity alone is not authorization. Consumers must select proof requirements and trusted issuers appropriate to their application. Requests are individual JSON-RPC objects with an explicit ID; batches and notifications are not supported. The initial package supports a single agent context; multi-tenant operation has not been validated.

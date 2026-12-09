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

Applications can register a handler using `agent.modules.verifiedDrpc.addRequestListener(handler)`. The callback receives a `VerifiedDrpcRecord` and the agent context; the returned function removes the listener. Alternatively, `recvRequest` returns a request and a response function.

`sendRequest` returns a function that waits for the response. Its optional timeout is in milliseconds and defaults to `requestTimeoutMs`; it returns `undefined` on timeout. Timeout values are passed to Node timers without module-level validation; callers are responsible for supplying suitable millisecond durations. Agent shutdown removes listeners and rejects pending waits. A transport failure can leave delivery uncertain; the package does not promise exactly-once delivery.

Proof validity alone is not authorization. Consumers must select proof requirements and trusted issuers appropriate to their application. Requests are individual JSON-RPC objects with an explicit ID; batches and notifications are not supported. The initial package supports a single agent context; multi-tenant operation has not been validated.

import { isDeepStrictEqual } from 'node:util';
import { isJSONRPCErrorResponse, isJSONRPCResultResponse, serializeMessage } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

export class AuditStdioTransport extends StdioServerTransport {
  #pending = new Map();
  #closed = false;
  #output;

  constructor(input = process.stdin, output = process.stdout) {
    super(input, output);
    this.#output = output;
  }

  expectReply({ id, signal }, reply) {
    if (this.#closed || signal.aborted || this.#pending.has(id)) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers();
    const pending = { reply, settle: sent => {
      if (this.#pending.get(id) !== pending) return;
      this.#pending.delete(id);
      signal.removeEventListener('abort', abort);
      resolve(sent);
    } };
    const abort = () => pending.settle(false);
    this.#pending.set(id, pending);
    signal.addEventListener('abort', abort, { once: true });
    return promise;
  }

  async send(message) {
    const isResult = isJSONRPCResultResponse(message);
    const pending = isResult || isJSONRPCErrorResponse(message) ? this.#pending.get(message.id) : undefined;
    if (!pending) return super.send(message);
    let acknowledged = false;
    try {
      if (this.#closed) throw new Error('Stdio transport is closed');
      // The SDK may resolve send when a write is buffered. Wait for this frame's write callback.
      await new Promise((resolve, reject) => {
        this.#output.write(serializeMessage(message), error => error ? reject(error) : resolve());
      });
      acknowledged = isResult && message.result.isError === false &&
        isDeepStrictEqual(message.result.content, pending.reply.content) &&
        isDeepStrictEqual(message.result.structuredContent, pending.reply.structuredContent);
    } finally {
      pending.settle(acknowledged);
    }
  }

  async close() {
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.settle(false);
    await super.close();
  }
}

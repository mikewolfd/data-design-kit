/** The engine may fall back to downloading a whole file. A large one must be refused before the download starts. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { runInNewContext } from 'node:vm';
import { mustSendParts, watchReads } from '../../src/lib/engine/reads';

const large = 283_241_328;

/** A worker whose server answers a HEAD as told. Returns what was really sent. */
function worker(head: { status: number; size?: number }) {
  const sent: string[] = [];
  const told: number[] = [];
  class Request {
    status = 0;
    response = new ArrayBuffer(0);
    method = '';
    part = '';
    ended = () => {};
    open(method: string) {
      this.method = method;
    }
    setRequestHeader(_: string, value: string) {
      this.part = value;
    }
    addEventListener(_: string, ended: () => void) {
      this.ended = ended;
    }
    getResponseHeader() {
      return this.method === 'HEAD' && head.size !== undefined ? String(head.size) : null;
    }
    send() {
      sent.push(`${this.method} ${this.part || 'whole'}`);
      this.status = this.method === 'HEAD' ? head.status : 206;
      this.response = new ArrayBuffer(this.method === 'HEAD' ? 0 : 7);
      this.ended();
    }
  }
  class Channel {
    postMessage(size: number) {
      told.push(size);
    }
  }
  runInNewContext(watchReads('reads'), { XMLHttpRequest: Request, BroadcastChannel: Channel });
  const ask = (method: string, url: string, part?: string) => {
    const request = new Request() as Request & { open: (method: string, url: string) => void };
    request.open(method, url);
    if (part) request.setRequestHeader('Range', part);
    request.send();
  };
  return { ask, sent, told };
}

test('a large file is read in parts, and never whole', () => {
  for (const status of [200, 206]) {
    const { ask, sent, told } = worker({ status, size: large });
    ask('HEAD', 'https://a.example/a.parquet', 'bytes=0-');
    ask('GET', 'https://a.example/a.parquet', 'bytes=0-0');
    assert.throws(() => ask('GET', 'https://a.example/a.parquet'), /too large to download whole/);
    assert.deepEqual(sent, ['HEAD bytes=0-', 'GET bytes=0-0']);
    assert.deepEqual(told, [0, 7]);
  }
});

test('a file of unknown size is not read whole either', () => {
  for (const head of [{ status: 206 }, { status: 503, size: 12 }]) {
    const { ask } = worker(head);
    ask('HEAD', 'https://a.example/a.parquet', 'bytes=0-');
    assert.throws(() => ask('GET', 'https://a.example/a.parquet'), /too large/);
  }
});

test('a small file and the engine’s own parts are read whole', () => {
  const { ask, sent } = worker({ status: 206, size: 5_000 });
  ask('HEAD', 'https://a.example/small.parquet', 'bytes=0-');
  ask('GET', 'https://a.example/small.parquet');
  ask('GET', 'https://engine.example/parquet.duckdb_extension.wasm');
  assert.equal(sent.length, 3);
});

test('a server that sends only whole files is refused at once, and each server is asked once', async () => {
  const cut: AbortSignal[] = [];
  const answers = mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    cut.push(init.signal!);
    return new Response('a', { status: url.includes('whole') ? 200 : 206 });
  });
  try {
    await assert.rejects(mustSendParts(['https://whole.example/a']), /can’t send part of a file/);
    assert.ok(cut[0]!.aborted, 'the rest of the file isn’t downloaded');
    await mustSendParts(['https://parts.example/a', 'https://parts.example/b']);
    await mustSendParts(['https://parts.example/c']);
    assert.equal(answers.mock.callCount(), 2);
  } finally {
    answers.mock.restore();
  }
});

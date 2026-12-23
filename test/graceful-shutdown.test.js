const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const express = require('express');
const { createGracefulShutdown } = require('../index');

function createSilentLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('createGracefulShutdown drains in-flight HTTP requests before closing resources and exiting 0', async () => {
  let releaseRequest;
  let requestEntered;
  const requestEnteredPromise = new Promise(resolve => {
    requestEntered = resolve;
  });
  const releaseRequestPromise = new Promise(resolve => {
    releaseRequest = resolve;
  });

  const app = express();
  app.get('/slow', async (_req, res) => {
    requestEntered();
    await releaseRequestPromise;
    res.status(200).json({ ok: true });
  });

  const server = await listen(http.createServer(app));
  const port = server.address().port;

  const events = [];
  const exitCodes = [];

  const shutdown = createGracefulShutdown(server, {
    stopConfigPoller: () => events.push('stopConfigPoller'),
    closeEventQueue: async () => events.push('closeEventQueue'),
    closeIdempotencyRedis: async () => events.push('closeIdempotencyRedis'),
    closeRateLimitRedis: async () => events.push('closeRateLimitRedis'),
    shutdownDbPool: async () => events.push('shutdownDbPool'),
    logger: createSilentLogger(),
    exit: code => exitCodes.push(code),
    timeoutMs: 5000,
  });

  const responsePromise = fetch(`http://127.0.0.1:${port}/slow`);
  await requestEnteredPromise;

  const shutdownPromise = shutdown('SIGTERM');

  // Allow microtasks to run; resources must still be open while request is in-flight
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(events, []);
  assert.deepEqual(exitCodes, []);

  // Complete the in-flight request
  releaseRequest();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });

  await shutdownPromise;

  assert.equal(events[0], 'stopConfigPoller');
  assert.ok(events.includes('closeEventQueue'));
  assert.ok(events.includes('closeIdempotencyRedis'));
  assert.ok(events.includes('closeRateLimitRedis'));
  assert.ok(events.includes('shutdownDbPool'));
  assert.deepEqual(exitCodes, [0]);
});

test('createGracefulShutdown is idempotent across repeated signals', async () => {
  const server = await listen(http.createServer((_req, res) => res.end('ok')));

  let dbShutdownCount = 0;
  const exitCodes = [];

  const shutdown = createGracefulShutdown(server, {
    stopConfigPoller: () => {},
    closeEventQueue: async () => {},
    closeIdempotencyRedis: async () => {},
    closeRateLimitRedis: async () => {},
    shutdownDbPool: async () => {
      dbShutdownCount += 1;
    },
    logger: createSilentLogger(),
    exit: code => exitCodes.push(code),
  });

  const first = shutdown('SIGTERM');
  const second = shutdown('SIGINT');
  assert.equal(first, second);

  await Promise.all([first, second]);
  assert.equal(dbShutdownCount, 1);
  assert.deepEqual(exitCodes, [0]);
});

test('createGracefulShutdown exits with code 1 when resource cleanup fails', async () => {
  const server = await listen(http.createServer((_req, res) => res.end('ok')));
  const exitCodes = [];

  const shutdown = createGracefulShutdown(server, {
    stopConfigPoller: () => {},
    closeEventQueue: async () => {},
    closeIdempotencyRedis: async () => {},
    closeRateLimitRedis: async () => {},
    shutdownDbPool: async () => {
      throw new Error('pool close failed');
    },
    logger: createSilentLogger(),
    exit: code => exitCodes.push(code),
  });

  await shutdown('SIGTERM');
  assert.deepEqual(exitCodes, [1]);
});

test('createGracefulShutdown forces exit with code 1 when drain exceeds timeoutMs', async t => {
  let releaseRequest;
  let requestEntered;
  const requestEnteredPromise = new Promise(resolve => {
    requestEntered = resolve;
  });
  const releaseRequestPromise = new Promise(resolve => {
    releaseRequest = resolve;
  });

  const app = express();
  app.get('/hang', async (_req, res) => {
    requestEntered();
    await releaseRequestPromise;
    res.status(200).end('done');
  });

  const server = await listen(http.createServer(app));
  const port = server.address().port;
  const exitCodes = [];

  const shutdown = createGracefulShutdown(server, {
    stopConfigPoller: () => {},
    closeEventQueue: async () => {},
    closeIdempotencyRedis: async () => {},
    closeRateLimitRedis: async () => {},
    shutdownDbPool: async () => {},
    logger: createSilentLogger(),
    exit: code => exitCodes.push(code),
    timeoutMs: 30,
  });

  const responsePromise = fetch(`http://127.0.0.1:${port}/hang`);
  await requestEnteredPromise;

  const shutdownPromise = shutdown('SIGTERM');

  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(exitCodes, [1]);

  // Clean up hung request so server finishes closing
  releaseRequest();
  await responsePromise;
  await shutdownPromise;
});

test('src/db/client does not register module-level SIGTERM or SIGINT listeners', () => {
  const beforeSigterm = process.listenerCount('SIGTERM');
  const beforeSigint = process.listenerCount('SIGINT');

  delete require.cache[require.resolve('../src/db/client')];
  require('../src/db/client');

  assert.equal(process.listenerCount('SIGTERM'), beforeSigterm);
  assert.equal(process.listenerCount('SIGINT'), beforeSigint);
});

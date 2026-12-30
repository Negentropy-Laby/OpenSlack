import { describe, expect, it } from 'vitest';
import { HostRuntime } from '../runtime.js';

describe('HostRuntime controlled replacement', () => {
  it('replaces a replaceable in-process module and increments generation', async () => {
    const runtime = new HostRuntime();
    const order: string[] = [];
    await runtime.activate({
      id: 'test.hot',
      version: '1.0.0',
      replaceable: true,
      definition: () => () => order.push('old:dispose'),
    });
    const result = await runtime.replace('test.hot', {
      id: 'test.hot',
      version: '1.1.0',
      replaceable: false,
      definition: () => () => order.push('new:dispose'),
    });
    expect(result.outcome).toBe('replaced');
    expect(result.module).toMatchObject({ version: '1.1.0', generation: 2, state: 'active' });
    expect(order).toEqual(['old:dispose']);
    await runtime.dispose();
    expect(order).toEqual(['old:dispose', 'new:dispose']);
  });

  it('rolls back to the previous definition when the replacement fails to start', async () => {
    const runtime = new HostRuntime();
    const order: string[] = [];
    await runtime.activate({
      id: 'test.rollback',
      version: '1.0.0',
      replaceable: true,
      definition: () => () => order.push('old:dispose'),
    });
    const result = await runtime.replace('test.rollback', {
      id: 'test.rollback',
      version: '2.0.0',
      replaceable: true,
      definition: () => {
        throw new Error('boom');
      },
    });
    expect(result.outcome).toBe('rolled_back');
    expect(result.module).toMatchObject({ version: '1.0.0', generation: 1, state: 'active' });
    expect(result.errorCode).toBeTruthy();
    expect(runtime.snapshot().modules[0]?.state).toBe('active');
    await runtime.dispose();
    expect(order).toEqual(['old:dispose', 'old:dispose']);
  });

  it('reports failed when rollback also fails', async () => {
    const runtime = new HostRuntime();
    let attempts = 0;
    await runtime.activate({
      id: 'test.rollback-fails',
      version: '1.0.0',
      replaceable: true,
      definition: () => {
        attempts += 1;
        if (attempts > 1) throw new Error('rollback boom');
      },
    });
    const result = await runtime.replace('test.rollback-fails', {
      id: 'test.rollback-fails',
      version: '2.0.0',
      replaceable: true,
      definition: () => {
        throw new Error('replacement boom');
      },
    });
    expect(result.outcome).toBe('failed');
    expect(result.module.state).toBe('failed');
    expect(result.module.lastErrorCode).toBeTruthy();
    await runtime.dispose();
  });

  it('rejects replacing a non-replaceable module', async () => {
    const runtime = new HostRuntime();
    await runtime.activate({
      id: 'test.fixed',
      version: '1.0.0',
      definition: () => {},
    });
    await expect(
      runtime.replace('test.fixed', {
        id: 'test.fixed',
        version: '2.0.0',
        definition: () => {},
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_NOT_REPLACEABLE' });
    await runtime.dispose();
  });
});

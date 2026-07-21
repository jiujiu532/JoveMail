import { describe, expect, it } from 'vitest';
import { parseRefreshJobSseFrame } from './refreshJobStream';

describe('parseRefreshJobSseFrame', () => {
  it('parses named job / log / done frames', () => {
    const job = parseRefreshJobSseFrame(
      'event: job\ndata: {"id":7,"status":"running","total":3,"succeeded":1,"failed":0,"concurrency":20}'
    );
    expect(job).toEqual({
      event: 'job',
      data: {
        id: 7,
        status: 'running',
        total: 3,
        succeeded: 1,
        failed: 0,
        concurrency: 20
      }
    });

    const log = parseRefreshJobSseFrame(
      'event: log\ndata: {"id":11,"job_id":7,"connection_id":2,"address":"a@b.com","status":"success","imported":3}'
    );
    expect(log?.event).toBe('log');
    if (log?.event === 'log') {
      expect(log.data.address).toBe('a@b.com');
      expect(log.data.imported).toBe(3);
    }

    const done = parseRefreshJobSseFrame(
      'event: done\ndata: {"id":7,"status":"completed","total":3,"succeeded":3,"failed":0,"concurrency":20}'
    );
    expect(done?.event).toBe('done');
  });

  it('joins multi-line data and ignores comments', () => {
    const frame = [
      ': keep-alive',
      'event: job',
      'data: {"id":1,',
      'data: "status":"running","total":1,"succeeded":0,"failed":0,"concurrency":20}'
    ].join('\n');
    // Multi-line data is joined with \n; JSON allows whitespace newlines between tokens.
    expect(parseRefreshJobSseFrame(frame)).toEqual({
      event: 'job',
      data: {
        id: 1,
        status: 'running',
        total: 1,
        succeeded: 0,
        failed: 0,
        concurrency: 20
      }
    });
    expect(parseRefreshJobSseFrame('event: job\ndata: {"id":1\n"status":"broken"}')).toBeNull();
  });

  it('returns null for empty or non-json frames', () => {
    expect(parseRefreshJobSseFrame('')).toBeNull();
    expect(parseRefreshJobSseFrame('event: job\ndata: not-json')).toBeNull();
    expect(parseRefreshJobSseFrame('event: ping\ndata: {}')).toBeNull();
  });
});

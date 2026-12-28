import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildBulkMetaBatches } from './BulkLabelsDialog';
import {
  fileContentToImportText,
  REMOTE_IMPORT_MAX_FILE_BYTES,
  REMOTE_IMPORT_MAX_ITEMS
} from './importFile';
import { analyzeImportText, maskImportLine } from './importFixer';
import { parseImportJobStreamFrame, streamRemoteImportJob } from './importJobStream';
import { REMOTE_BATCH_MAX, REMOTE_IMPORT_JOB_MAX } from './parseImport';
import {
  bulkPatchRemoteConnectionsMeta,
  createRemoteImportJob,
  getRemoteImportJob,
  importJobProgress,
  isImportJobActive,
  isImportJobStoppable,
  listRemoteImportJobs,
  listRemoteImportLogs,
  remoteMailboxKeys,
  stopRemoteImportJob
} from './remoteMailboxApi';
import { mergeImportJob } from './useExternalImportJobs';
import type { RemoteConnection, RemoteImportJob } from './types';

describe('import limits & CSV / TXT / JSON file parsing', () => {
  it('exports expected size and item limit constants', () => {
    expect(REMOTE_IMPORT_MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(REMOTE_IMPORT_MAX_ITEMS).toBe(10000);
    expect(REMOTE_BATCH_MAX).toBe(50);
    expect(REMOTE_IMPORT_JOB_MAX).toBe(10000);
  });

  it('parses CSV with English/Chinese headers, quoted fields, reordered columns and BOM', () => {
    const csv = [
      '\uFEFFid,refresh_token,email,password,client_id,note',
      '1,"M.C501_rt,with,comma",Alice@Outlook.com,"p""ass,word",cid-111,ignore-me',
      '2,rt-222,bob@outlook.com,,cid-222,second'
    ].join('\r\n');

    expect(fileContentToImportText(csv, 'accounts.csv')).toBe(
      [
        'Alice@Outlook.com----p"ass,word----cid-111----M.C501_rt,with,comma',
        'bob@outlook.com----cid-222----rt-222'
      ].join('\n')
    );

    const zhCsv = ['邮箱,应用专用密码', 'a@gmail.com,"abcd efgh ijkl mnop"'].join('\n');
    expect(fileContentToImportText(zhCsv, 'gmail.csv')).toBe('a@gmail.com----abcd efgh ijkl mnop');
  });

  it('parses headerless CSV by column order, trims Excel trailing empty columns, and supports semicolon CSV', () => {
    const gmailCsv = [
      'a@gmail.com,"abcd efgh ijkl mnop",,',
      'b@gmail.com,secret-2,'
    ].join('\n');
    expect(fileContentToImportText(gmailCsv, 'plain.csv')).toBe(
      ['a@gmail.com----abcd efgh ijkl mnop', 'b@gmail.com----secret-2'].join('\n')
    );

    const outlookSemicolonCsv = [
      'email;client_id;refresh_token',
      'u1@outlook.com;cid-1;rt-1'
    ].join('\n');
    expect(fileContentToImportText(outlookSemicolonCsv, 'eu.csv')).toBe('u1@outlook.com----cid-1----rt-1');

    const alreadyFormattedCsv = 'u1@outlook.com----cid-1----rt-1\n';
    expect(fileContentToImportText(alreadyFormattedCsv, 'misnamed.csv')).toBe('u1@outlook.com----cid-1----rt-1');
  });

  it('preserves existing TXT and JSON parsing compatibility', () => {
    const txt = 'a@gmail.com----abcd efgh ijkl mnop\n';
    expect(fileContentToImportText(txt, 'list.txt')).toBe('a@gmail.com----abcd efgh ijkl mnop');

    const json = JSON.stringify({
      accounts: [
        { email: 'U1@Outlook.com', client_id: 'cid-1', refresh_token: 'rt-1' },
        { email: 'a@gmail.com', app_password: 'abcd efgh' }
      ]
    });
    expect(fileContentToImportText(json, 'accounts.json')).toBe(
      ['u1@outlook.com----cid-1----rt-1', 'a@gmail.com----abcd efgh'].join('\n')
    );
  });
});

describe('analyzeImportText smart detector & auto-fixer', () => {
  it('returns zero fixes for clean standard lines (Gmail and Outlook 3/4-part)', () => {
    const gmail = analyzeImportText(
      'a@gmail.com----abcd efgh ijkl mnop\nb@gmail.com----secret2\n',
      'gmail',
      'gmail_imap'
    );
    expect(gmail.validItems).toHaveLength(2);
    expect(gmail.unfixableRows).toHaveLength(0);
    expect(gmail.duplicateRows).toHaveLength(0);
    expect(gmail.fixableCount).toBe(0);
    expect(gmail.fixSummary.hasFixes).toBe(false);
    expect(gmail.fixedText).toBe('a@gmail.com----abcd efgh ijkl mnop\nb@gmail.com----secret2');

    const outlook = analyzeImportText(
      'u1@outlook.com----cid-1----rt-1\nu2@outlook.com----pa,ss|;w:d----cid-2----rt-2',
      'outlook',
      'microsoft_graph'
    );
    expect(outlook.validItems).toHaveLength(2);
    expect(outlook.fixableCount).toBe(0);
    expect(outlook.fixSummary.hasFixes).toBe(false);
    expect(outlook.validItems[1].input.client_id).toBe('cid-2');
    expect(outlook.validItems[1].input.secret).toBe('rt-2');
  });

  it('preserves strict ---- rows when credentials contain --- or ----- without mis-splitting, while still repairing true ----- separators', () => {
    const uuid = '9e5f94bc-e8a4-4e73-b8be-63364c29d753';
    const outlookClean = analyzeImportText(
      [
        `tok5@outlook.com----${uuid}----tok-----en`,
        `tok3@outlook.com----${uuid}----tok---en`,
        `pwd3@outlook.com----my---pass----${uuid}----rt-token-1`,
        `pwd5@outlook.com----my-----pass----${uuid}----rt-token-2`
      ].join('\n'),
      'outlook',
      'microsoft_graph'
    );
    expect(outlookClean.unfixableRows).toHaveLength(0);
    expect(outlookClean.validItems).toHaveLength(4);
    expect(outlookClean.fixSummary.hasFixes).toBe(false);
    expect(outlookClean.validItems.every((item) => !item.wasFixed)).toBe(true);
    expect(outlookClean.validItems[0].input).toMatchObject({
      address: 'tok5@outlook.com',
      client_id: uuid,
      secret: 'tok-----en'
    });
    expect(outlookClean.validItems[1].input).toMatchObject({
      address: 'tok3@outlook.com',
      client_id: uuid,
      secret: 'tok---en'
    });
    expect(outlookClean.validItems[2].input).toMatchObject({
      address: 'pwd3@outlook.com',
      client_id: uuid,
      secret: 'rt-token-1'
    });
    expect(outlookClean.validItems[3].input).toMatchObject({
      address: 'pwd5@outlook.com',
      client_id: uuid,
      secret: 'rt-token-2'
    });

    // Gmail 密码内含 ----- 或 --- 时原样保真，不被误当错隔符拆分
    const gmailClean = analyzeImportText(
      ['g5@gmail.com----pa-----ss', 'g3@gmail.com----pa---ss'].join('\n'),
      'gmail',
      'gmail_imap'
    );
    expect(gmailClean.unfixableRows).toHaveLength(0);
    expect(gmailClean.validItems).toHaveLength(2);
    expect(gmailClean.fixSummary.hasFixes).toBe(false);
    expect(gmailClean.validItems[0].input.secret).toBe('pa-----ss');
    expect(gmailClean.validItems[1].input.secret).toBe('pa---ss');

    // 同批混合：严格 ---- 含 ----- 凭据行保持原样，真 ----- 错隔符行依然被识别并修复
    const mixedOutlook = analyzeImportText(
      [
        `keep@outlook.com----${uuid}----tok-----en`,
        `fix@outlook.com-----${uuid}-----rt-fixed`
      ].join('\n'),
      'outlook',
      'microsoft_graph'
    );
    expect(mixedOutlook.unfixableRows).toHaveLength(0);
    expect(mixedOutlook.validItems).toHaveLength(2);
    expect(mixedOutlook.validItems[0].wasFixed).toBe(false);
    expect(mixedOutlook.validItems[0].input).toMatchObject({
      address: 'keep@outlook.com',
      client_id: uuid,
      secret: 'tok-----en'
    });
    expect(mixedOutlook.validItems[1].wasFixed).toBe(true);
    expect(mixedOutlook.validItems[1].fixReasons).toContain('separator');
    expect(mixedOutlook.validItems[1].input).toMatchObject({
      address: 'fix@outlook.com',
      client_id: uuid,
      secret: 'rt-fixed'
    });
  });

  it('does not flag fixes on empty or whitespace-only input', () => {
    const empty = analyzeImportText('   \n\n\t\n', 'outlook', 'microsoft_graph');
    expect(empty.validItems).toHaveLength(0);
    expect(empty.unfixableRows).toHaveLength(0);
    expect(empty.fixableCount).toBe(0);
    expect(empty.fixSummary.hasFixes).toBe(false);
    expect(empty.fixedText).toBe('');
  });

  it('auto-fixes fullwidth dashes, 3/5-hyphens, tabs, pipes, semicolons, colons, and CSV commas', () => {
    const raw = [
      'a@outlook.com————cid-1————rt-1',
      'b@outlook.com---cid-2---rt-2',
      'c@outlook.com-----cid-3-----rt-3',
      'd@outlook.com\tcid-4\trt-4',
      'e@outlook.com|cid-5|rt-5',
      'f@outlook.com;cid-6;rt-6',
      'g@outlook.com：cid-7：rt-7',
      'h@outlook.com,pass-8,cid-8,rt-8',
      '"i@outlook.com","pass,with,comma","cid-9","rt-9"',
      'j@outlook.com----pass---cid-10----rt-10'
    ].join('\n');

    const res = analyzeImportText(raw, 'outlook', 'microsoft_graph');
    expect(res.unfixableRows).toHaveLength(0);
    expect(res.validItems).toHaveLength(10);
    expect(res.formatFixedCount).toBe(10);
    expect(res.fixSummary.separatorFixedCount).toBe(10);
    expect(res.fixSummary.hasFixes).toBe(true);

    // 确认 5 连字符不会把多余的 "-" 误粘到 client_id 或 refresh_token 上
    expect(res.validItems[2].input.client_id).toBe('cid-3');
    expect(res.validItems[2].input.secret).toBe('rt-3');
    // 确认带引号 CSV 与混用 4/3 连字符均能准确拆出 client_id 与 refresh_token
    expect(res.validItems[8].input.client_id).toBe('cid-9');
    expect(res.validItems[8].input.secret).toBe('rt-9');
    expect(res.validItems[9].input.client_id).toBe('cid-10');
    expect(res.validItems[9].input.secret).toBe('rt-10');

    expect(res.fixedText).toBe(
      [
        'a@outlook.com----cid-1----rt-1',
        'b@outlook.com----cid-2----rt-2',
        'c@outlook.com----cid-3----rt-3',
        'd@outlook.com----cid-4----rt-4',
        'e@outlook.com----cid-5----rt-5',
        'f@outlook.com----cid-6----rt-6',
        'g@outlook.com----cid-7----rt-7',
        'h@outlook.com----cid-8----rt-8',
        'i@outlook.com----cid-9----rt-9',
        'j@outlook.com----cid-10----rt-10'
      ].join('\n')
    );
  });

  it('auto-fixes Gmail CSV commas, Chinese punctuation, 5-hyphens, BOM, zero-width chars, email casing and spaces', () => {
    const raw = [
      '',
      '\uFEFF  USER @Gmail.COM  ----  abcd efgh ijkl mnop  ',
      'second@gmail.com，\u200Bpass-2',
      'third@gmail.com-----pass-3',
      'fourth@gmail.com,pass-4',
      'fifth@gmail.com：pass-5',
      ''
    ].join('\n');

    const res = analyzeImportText(raw, 'gmail', 'gmail_imap');
    expect(res.unfixableRows).toHaveLength(0);
    expect(res.validItems).toHaveLength(5);
    expect(res.validItems[0].input).toMatchObject({
      address: 'user@gmail.com',
      secret: 'abcd efgh ijkl mnop'
    });
    expect(res.validItems[1].input).toMatchObject({
      address: 'second@gmail.com',
      secret: 'pass-2'
    });
    expect(res.validItems[2].input).toMatchObject({
      address: 'third@gmail.com',
      secret: 'pass-3'
    });
    expect(res.fixSummary.blankLinesRemoved).toBe(1); // 开头空行 1 行；结尾单换行后多 0 行
    expect(res.fixSummary.emailNormalizedCount).toBe(1);
    expect(res.fixSummary.whitespaceCleanedCount).toBe(2);
    expect(res.fixedValidCount).toBe(5);
    expect(res.fixedText).toBe(
      [
        'user@gmail.com----abcd efgh ijkl mnop',
        'second@gmail.com----pass-2',
        'third@gmail.com----pass-3',
        'fourth@gmail.com----pass-4',
        'fifth@gmail.com----pass-5'
      ].join('\n')
    );
  });

  it('deduplicates repeated emails within a batch keeping the first occurrence', () => {
    const raw = [
      'alpha@outlook.com----cid-1----rt-1',
      'ALPHA@OUTLOOK.COM|cid-2|rt-2',
      'beta@outlook.com----cid-3----rt-3',
      'alpha @outlook.com----cid-4----rt-4'
    ].join('\n');

    const res = analyzeImportText(raw, 'outlook', 'microsoft_graph');
    expect(res.validItems).toHaveLength(2);
    expect(res.validItems.map((item) => item.input.address)).toEqual([
      'alpha@outlook.com',
      'beta@outlook.com'
    ]);
    expect(res.validItems[0].input.client_id).toBe('cid-1');
    expect(res.duplicateCount).toBe(2);
    expect(res.duplicateRemovedCount).toBe(2);
    expect(res.duplicateRows).toEqual([
      expect.objectContaining({ line: 2, firstLine: 1, address: 'alpha@outlook.com' }),
      expect.objectContaining({ line: 4, firstLine: 1, address: 'alpha@outlook.com' })
    ]);
    expect(res.fixedText).toBe('alpha@outlook.com----cid-1----rt-1\nbeta@outlook.com----cid-3----rt-3');
  });

  it('identifies unfixable rows without swallowing them, keeps validItems & fixedText clean', () => {
    const raw = [
      'ok@outlook.com----cid-ok----rt-ok',
      'just-garbage-token-secret',
      '@outlook.com----cid-2----SUPER_SECRET_TOKEN_2',
      'user@nodot----cid-3----SUPER_SECRET_TOKEN_3',
      'two@outlook.com----only-one-secret',
      'missing@outlook.com----cid-5----',
      'five@outlook.com----p----c----r----extra'
    ].join('\n');

    const res = analyzeImportText(raw, 'outlook', 'microsoft_graph');
    expect(res.validItems).toHaveLength(1);
    expect(res.validItems[0].line).toBe(1);
    expect(res.fixedText).toBe('ok@outlook.com----cid-ok----rt-ok');
    expect(res.unfixableCount).toBe(6);
    expect(res.unfixableRows.map((row) => ({ line: row.line, errorKey: row.errorKey }))).toEqual([
      { line: 2, errorKey: 'tooFewSegments' },
      { line: 3, errorKey: 'invalidAddress' },
      { line: 4, errorKey: 'invalidAddress' },
      { line: 5, errorKey: 'outlookNeedThreeParts' },
      { line: 6, errorKey: 'outlookMissingSecrets' },
      { line: 7, errorKey: 'outlookNeedThreeParts' }
    ]);

    // 坏行脱敏文案绝不泄露任何明文凭据
    for (const row of res.unfixableRows) {
      expect(row.masked).not.toContain('SUPER_SECRET_TOKEN');
      expect(row.masked).not.toContain('only-one-secret');
      expect(row.masked).not.toContain('cid-5');
      expect(row.masked).not.toContain('garbage-token-secret');
    }
  });

  it('masks sensitive credentials in maskImportLine without leaking secrets', () => {
    const maskedWithLine = maskImportLine(
      'User@Outlook.com----9e5f94bc-client----M.C501_SECRET_REFRESH_TOKEN',
      12
    );
    expect(maskedWithLine).toBe('user@outlook.com · 第 12 行');
    expect(maskedWithLine).not.toContain('9e5f94bc');
    expect(maskedWithLine).not.toContain('M.C501_SECRET');

    const maskedNoLine = maskImportLine('a@gmail.com----abcd efgh ijkl mnop');
    expect(maskedNoLine).toBe('a@gmail.com · ****');
    expect(maskedNoLine).not.toContain('abcd');

    const maskedNonEmail = maskImportLine('M.C501_RAW_REFRESH_TOKEN_WITHOUT_EMAIL', 7);
    expect(maskedNonEmail).toBe('M.**** · 第 7 行');
    expect(maskedNonEmail).not.toContain('RAW_REFRESH_TOKEN');

    const maskedShort = maskImportLine('bad', 3);
    expect(maskedShort).toBe('**** · 第 3 行');
  });

  it('detects lists exceeding REMOTE_IMPORT_JOB_MAX (10,000 items)', () => {
    const exactlyMaxLines = Array.from(
      { length: REMOTE_IMPORT_JOB_MAX },
      (_, idx) => `u${idx}@gmail.com----pass${idx}`
    ).join('\n');
    const atLimit = analyzeImportText(exactlyMaxLines, 'gmail', 'gmail_imap');
    expect(atLimit.validItems).toHaveLength(REMOTE_IMPORT_JOB_MAX);
    expect(atLimit.overLimit).toBe(false);

    const overMaxLines = `${exactlyMaxLines}\nu10000@gmail.com----pass10000`;
    const over = analyzeImportText(overMaxLines, 'gmail', 'gmail_imap');
    expect(over.validItems).toHaveLength(REMOTE_IMPORT_JOB_MAX + 1);
    expect(over.overLimit).toBe(true);
    expect(over.maxItems).toBe(REMOTE_IMPORT_JOB_MAX);
  });
});

describe('import job helpers, API wrappers & stream framing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('computes active/stoppable status and three-segment progress percentages safely', () => {
    expect(isImportJobActive('pending')).toBe(true);
    expect(isImportJobActive('running')).toBe(true);
    expect(isImportJobActive('completed')).toBe(false);
    expect(isImportJobStoppable('running')).toBe(true);
    expect(isImportJobStoppable('pending')).toBe(false);
    expect(isImportJobStoppable('stopped')).toBe(false);

    expect(
      importJobProgress({
        total: 0,
        processed: 0,
        created: 0,
        skipped: 0,
        rejected: 0,
        degraded: 0,
        failed: 0
      })
    ).toEqual({ done: 0, total: 0, percent: 0, okPct: 0, warnPct: 0, failPct: 0 });

    // 纯入库场景
    expect(
      importJobProgress({
        total: 100,
        processed: 40,
        created: 40,
        skipped: 0,
        degraded: 0,
        rejected: 0,
        failed: 0
      })
    ).toEqual({
      done: 40,
      total: 100,
      percent: 40,
      okPct: 40,
      warnPct: 0,
      failPct: 0
    });

    // created 已包含 degraded：total=10, processed=5, created=5, degraded=5 必须得出 50%（绝不能重复累加虚高到 100%）
    const allDegradedHalf = importJobProgress({
      total: 10,
      processed: 5,
      created: 5,
      skipped: 0,
      degraded: 5,
      rejected: 0,
      failed: 0
    });
    expect(allDegradedHalf).toEqual({
      done: 5,
      total: 10,
      percent: 50,
      okPct: 0,
      warnPct: 50,
      failPct: 0
    });

    // 常规混合场景：created=130 中含 degraded=10（纯净入库 120）
    const prog = importJobProgress({
      total: 200,
      processed: 150,
      created: 130,
      skipped: 10,
      degraded: 10,
      rejected: 5,
      failed: 5
    });
    expect(prog).toEqual({
      done: 150,
      total: 200,
      percent: 75,
      okPct: 60,
      warnPct: 10,
      failPct: 5
    });
    expect(prog.okPct + prog.warnPct + prog.failPct).toBeLessThanOrEqual(100);

    // 含 storage_stopped 场景：created=8 中含 degraded=2 与 storage_stopped=3（纯净入库 3）
    const withStorageStopped = importJobProgress({
      total: 20,
      processed: 10,
      created: 8,
      skipped: 1,
      degraded: 2,
      storage_stopped: 3,
      rejected: 1,
      failed: 0
    });
    expect(withStorageStopped).toEqual({
      done: 10,
      total: 20,
      percent: 50,
      okPct: 15,
      warnPct: 30,
      failPct: 5
    });
    expect(withStorageStopped.okPct + withStorageStopped.warnPct + withStorageStopped.failPct).toBeLessThanOrEqual(100);
  });

  it('merges out-of-order import job snapshots monotonically', () => {
    const runningHigh: RemoteImportJob = {
      id: 9,
      family: 'outlook',
      status: 'running',
      verify_live: true,
      total: 100,
      processed: 50,
      created: 45,
      skipped: 2,
      rejected: 3,
      degraded: 0,
      failed: 0,
      storage_stopped: 0,
      concurrency: 10,
      stop_requested: true
    };
    const staleRunning: RemoteImportJob = {
      ...runningHigh,
      processed: 40,
      created: 35,
      stop_requested: false
    };
    const nextRunning: RemoteImportJob = {
      ...runningHigh,
      processed: 60,
      created: 55,
      stop_requested: false
    };
    const completed: RemoteImportJob = {
      ...runningHigh,
      status: 'completed',
      processed: 100,
      created: 95
    };

    expect(mergeImportJob(runningHigh, staleRunning)).toEqual(runningHigh);
    expect(mergeImportJob(runningHigh, nextRunning).stop_requested).toBe(true);
    expect(mergeImportJob(runningHigh, completed).status).toBe('completed');
    expect(mergeImportJob(completed, runningHigh).status).toBe('completed');
  });

  it('parses import job stream frames and routes import-jobs / import-logs / bulk-meta APIs with family', async () => {
    expect(remoteMailboxKeys.importJobs('outlook')).toEqual(['remote-import-jobs', 'outlook']);
    expect(remoteMailboxKeys.importJob('gmail', 5)).toEqual(['remote-import-job', 'gmail', 5]);
    expect(remoteMailboxKeys.importLogs('gmail', 5)).toEqual(['remote-import-logs', 'gmail', 5]);

    const jobFrame = parseImportJobStreamFrame(
      'event: job\ndata: {"id":12,"family":"outlook","status":"running","verify_live":true,"total":10,"processed":3,"created":3,"skipped":0,"rejected":0,"degraded":0,"failed":0,"storage_stopped":0,"concurrency":10}'
    );
    expect(jobFrame?.event).toBe('job');
    expect(
      parseImportJobStreamFrame(
        'event: log\ndata: {"id":1,"job_id":12,"line":1,"address":"a@outlook.com","status":"created","imported_messages":2}'
      )?.event
    ).toBe('log');
    expect(parseImportJobStreamFrame('event: ping\ndata: {}')).toBeNull();

    const sampleJob: RemoteImportJob = {
      id: 12,
      family: 'outlook',
      status: 'running',
      verify_live: true,
      total: 1,
      processed: 0,
      created: 0,
      skipped: 0,
      rejected: 0,
      degraded: 0,
      failed: 0,
      storage_stopped: 0,
      concurrency: 10
    };
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : String(input);
        calls.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined });
        const ok = (data: unknown) =>
          new Response(JSON.stringify({ success: true, data }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        if (url.includes('/import-jobs/12/stream')) {
          return new Response(
            `event: done\ndata: ${JSON.stringify({ ...sampleJob, status: 'completed', processed: 1, created: 1 })}\n\n`,
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          );
        }
        if (url.includes('/import-jobs/12/stop')) return ok({ ok: true, stop_requested: true });
        if (url.includes('/import-jobs/12?')) return ok(sampleJob);
        if (url.includes('/import-jobs') && init?.method === 'POST') return ok(sampleJob);
        if (url.includes('/import-jobs?')) return ok([sampleJob]);
        if (url.includes('/import-logs?')) return ok([]);
        if (url.includes('/bulk-meta?')) return ok({ results: [{ connection_id: 1, status: 'updated' }] });
        return ok([]);
      })
    );

    await createRemoteImportJob({
      family: 'outlook',
      verify_live: true,
      connections: [{ provider_kind: 'microsoft_graph', address: 'a@outlook.com', secret: 'rt-1', client_id: 'cid-1' }]
    });
    await listRemoteImportJobs('outlook', 20);
    await getRemoteImportJob('outlook', 12);
    await stopRemoteImportJob('outlook', 12);
    await listRemoteImportLogs('outlook', { jobId: 12, onlyIssues: true, limit: 50 });
    await bulkPatchRemoteConnectionsMeta('outlook', {
      connection_ids: [1],
      group_id: 21,
      tag_mode: 'add',
      tag_ids: [7]
    });

    const streamed: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const stop = streamRemoteImportJob('outlook', 12, {
        onEvent: (evt) => {
          streamed.push(evt.event);
          if (evt.event === 'done') {
            stop();
            resolve();
          }
        },
        onError: (err) => {
          stop();
          reject(err);
        }
      });
    });

    expect(streamed).toEqual(['done']);
    expect(calls.some((c) => c.url === '/api/remote-connections/import-jobs' && c.method === 'POST')).toBe(true);
    expect(calls.some((c) => c.url.includes('/api/remote-connections/import-jobs?') && c.url.includes('family=outlook'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/api/remote-connections/import-jobs/12?') && c.url.includes('family=outlook'))).toBe(true);
    expect(calls.some((c) => c.url.includes('/api/remote-connections/import-jobs/12/stop?') && c.url.includes('family=outlook'))).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url.includes('/api/remote-connections/import-logs?') &&
          c.url.includes('family=outlook') &&
          c.url.includes('job_id=12') &&
          c.url.includes('only_issues=true')
      )
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url === '/api/remote-connections/bulk-meta?family=outlook' &&
          c.method === 'POST' &&
          c.body?.includes('"tag_mode":"add"')
      )
    ).toBe(true);
  });

  it('chunks BulkLabelsDialog meta updates by family and 50 items per request (100 items => 2 requests)', () => {
    const hundredOutlook: RemoteConnection[] = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      provider_kind: 'microsoft_graph',
      address: `u${i + 1}@outlook.com`,
      status: 'healthy'
    }));
    const batches100 = buildBulkMetaBatches({
      connections: hundredOutlook,
      outlookGroupAction: '21',
      gmailGroupAction: '__keep__',
      tagMode: 'add',
      selectedTagIds: [11]
    });
    expect(batches100).toHaveLength(2);
    expect(batches100[0].family).toBe('outlook');
    expect(batches100[0].input.connection_ids).toHaveLength(50);
    expect(batches100[1].input.connection_ids).toHaveLength(50);
    expect(batches100[0].input).toMatchObject({ group_id: 21, tag_mode: 'add', tag_ids: [11] });

    const mixed: RemoteConnection[] = [
      { id: 2, provider_kind: 'microsoft_graph', address: 'beta@outlook.com', status: 'healthy' },
      { id: 1, provider_kind: 'gmail_imap', address: 'alpha@gmail.com', status: 'healthy' }
    ];
    const mixedBatches = buildBulkMetaBatches({
      connections: mixed,
      outlookGroupAction: '21',
      gmailGroupAction: '__clear__',
      tagMode: 'add',
      selectedTagIds: [11]
    });
    expect(mixedBatches).toEqual([
      { family: 'outlook', input: { connection_ids: [2], group_id: 21, tag_mode: 'add', tag_ids: [11] } },
      { family: 'gmail', input: { connection_ids: [1], clear_group: true, tag_mode: 'add', tag_ids: [11] } }
    ]);
  });
});

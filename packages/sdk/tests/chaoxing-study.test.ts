import { describe, expect, it } from 'vitest';
import { createLearningClient } from '../src/index.js';
import { JobRunner } from '../src/services/jobs.js';
import { writeSession } from '../src/session/store.js';
import { SessionCookieJar } from '../src/http/client.js';
import { importLegacyCookies } from '../src/auth/legacy.js';
import { LearningError } from '../src/types/errors.js';
import { MemoryStateStore } from './helpers/memory.js';
import { FakeClock, FakeTransport, type FixtureInteraction } from './helpers/replay.js';
import type { Runtime } from '../src/runtime/types.js';
import type { Scope } from '../src/types/refs.js';
import {
  buildChaoxingProgressUrl,
  chaoxingReportEnc,
} from '../src/providers/chaoxing/study.js';
import {
  parseChaoxingCardsHtml,
  parseChaoxingCourseUrl,
  parseChaoxingOutlineHtml,
} from '../src/providers/chaoxing/catalog.js';
import { encryptChaoxingLoginField as encryptLoginField } from '../src/providers/chaoxing/auth.js';

const scope: Scope = { userId: 'local', profileId: 'chaoxing-1', platform: 'chaoxing' };
const courseUrl = 'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=1001&clazzid=2002&cpi=3003&enc=not-stored&t=1';

function runtime(transport: FakeTransport, clock = new FakeClock()): Runtime {
  return {
    transport,
    state: new MemoryStateStore(),
    clock,
    masterKey: new Uint8Array(32).fill(7),
    artifacts: {
      create: async () => { throw Error('unused'); },
      resume: async () => { throw Error('unused'); },
      open: async () => { throw Error('unused'); },
      remove: async () => {},
    },
    heavy: null,
    model: null,
    log: () => {},
    wake: async () => {},
  };
}

describe('chaoxing study', () => {
  it('parses a course URL into a profile-specific course locator', () => {
    expect(parseChaoxingCourseUrl(courseUrl)).toEqual({
      courseId: '1001',
      clazzId: '2002',
      cpi: '3003',
    });
    expect(() => parseChaoxingCourseUrl('https://example.com/mycourse/stu?courseid=1&clazzid=2&cpi=3')).toThrow(/Chaoxing/);
  });

  it('parses outline units and active knowledge nodes without treating folders as videos', () => {
    const html = `<div class="chapter_body">
      <div class="chapter_unit">
        <div class="chapter_item"><div class="catalog_title"><a class="clicktitle">第一单元</a></div></div>
        <div class="catalog_level">
          <ul><li><div class="chapter_item" id="cur400">
            <a class="clicktitle"><span>视频章节</span></a>
            <input type="hidden" value="1" class="knowledgeJobCount"/>
          </div></li></ul>
        </div>
      </div>
    </div>`;
    expect(parseChaoxingOutlineHtml(html)).toEqual([
      { title: '第一单元', children: [{ knowledgeId: '400', title: '视频章节', jobCount: 1 }] },
    ]);
  });

  it('parses only complete video attachments from the embedded card JSON', () => {
    const arg = {
      attachments: [
        { type: 'video', otherInfo: 'nodeId_400-cpi_3003-rt_d-ds_0&discard=1', mid: 'opaque-mid-a', jobid: '7001', attDurationEnc: 'enc-a', attDuration: 90, objectId: 'object-a', property: { name: '第一讲.mp4' }, isPassed: false },
        { type: 'document', objectId: 'object-b' },
      ],
      defaults: {
        fid: '9001',
        userid: '5005',
        cpi: 3003,
        reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003',
        reportTimeInterval: 60,
      },
      knowledgename: '视频章节',
    };
    const html = `<script>mArg = ""; try{ mArg = ${JSON.stringify(arg)}; }catch(e){}</script>`;
    expect(parseChaoxingCardsHtml(html)).toEqual({
      title: '视频章节',
      videos: [
        {
          otherInfo: 'nodeId_400-cpi_3003-rt_d-ds_0',
          mid: 'opaque-mid-a',
          jobid: '7001',
          attDurationEnc: 'enc-a',
          duration: 90,
          objectId: 'object-a',
          title: '第一讲.mp4',
          isPassed: false,
          maxPlaybackSpeed: 1,
        },
      ],
      defaults: {
        fid: '9001',
        userid: '5005',
        cpi: '3003',
        reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003',
        reportTimeInterval: 60,
      },
    });
    expect(parseChaoxingCardsHtml('<script>mArg = ""; mArg = $mArg;</script>').videos).toEqual([]);
  });

  it('rejects an incomplete video attachment instead of synthesizing progress', () => {
    const arg = {
      attachments: [{ type: 'video', objectId: 'object-incomplete' }],
      defaults: {
        fid: '9001',
        userid: '5005',
        cpi: 3003,
        reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003',
        reportTimeInterval: 60,
      },
      knowledgename: '视频章节',
    };
    expect(() => parseChaoxingCardsHtml(`<script>mArg = ${JSON.stringify(arg)};</script>`))
      .toThrow(/video attachment is incomplete/);
  });

  it('builds the official progress hash and query in the captured field order', () => {
    const options = {
      clazzId: '2002',
      userid: '5005',
      jobid: '7001',
      objectId: 'object-a',
      playingTime: 0,
      duration: 623,
      cpi: '3003',
      dtoken: 'synthetic-dtoken',
      otherInfo: 'other-info',
      courseId: '1001',
      timestampMs: 1_728_000_000_000,
      attDuration: 623,
      attDurationEnc: 'att-duration-enc',
    };
    expect(chaoxingReportEnc(options)).toBe('31942bef9ea25eec97cfc6906ae26ed2');
    expect(buildChaoxingProgressUrl(options)).toBe(
      'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003/synthetic-dtoken' +
      '?clazzId=2002&playingTime=0&duration=623&clipTime=0_623' +
      '&objectId=object-a&otherInfo=other-info' +
      '&courseId=1001&jobid=7001&userid=5005&isdrag=3&view=pc' +
      '&enc=31942bef9ea25eec97cfc6906ae26ed2&rt=0.9&dtype=Video&_t=1728000000000' +
      '&attDuration=623&attDurationEnc=att-duration-enc&courseEngineInfo=false',
    );
  });
});

describe('chaoxing SDK integration', () => {
  it('encrypts login fields with the independent AES-CBC vector and logs in exactly once', async () => {
    await expect(encryptLoginField('13800138000')).resolves.toBe('yYcVatS+4J+JGnm88UM56A==');
    await expect(encryptLoginField('p@ss w0rd!')).resolves.toBe('qRMp6h+9mkdLaCCCOm7pmA==');
    const transport = new FakeTransport();
    const clientRuntime = runtime(transport);
    const client = createLearningClient({ scope, runtime: clientRuntime });
    const form = new URLSearchParams({
      fid: '-1',
      uname: 'yYcVatS+4J+JGnm88UM56A==',
      password: 'qRMp6h+9mkdLaCCCOm7pmA==',
      refer: 'https%3A%2F%2Fi.chaoxing.com',
      t: 'true',
      forbidotherlogin: '0',
      validate: '',
      doubleFactorLogin: '0',
      independentId: '0',
    }).toString();
    transport.scriptInteractions([
      {
        request: {
          method: 'POST',
          host: 'passport2.chaoxing.com',
          path: '/fanyalogin',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36',
          },
          body: form,
        },
        response: {
          status: 200,
          headers: { 'set-cookie': 'UID=login-cookie; Domain=.chaoxing.com; Path=/; Secure; HttpOnly' },
          body: { status: true },
        },
      },
      {
        request: { method: 'GET', host: 'i.chaoxing.com', path: '/base' },
        response: { status: 200, body: '<html>welcome uid: "123456"</html>' },
      },
    ]);

    const flow = await client.auth.begin({ method: 'password', username: '13800138000', password: 'p@ss w0rd!' });
    await expect(flow.result).resolves.toMatchObject({ platformUserId: '123456', identityVerified: true });
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0]?.bodyText).toBe(form);
    transport.assertNoExtraScripts();

    const secondTransport = new FakeTransport();
    secondTransport.scriptInteractions([{
      request: { method: 'GET', host: 'i.chaoxing.com', path: '/base' },
      response: { status: 200, body: '<html>welcome uid: "123456"</html>' },
    }]);
    const persistedClient = createLearningClient({ scope, runtime: { ...clientRuntime, transport: secondTransport } });
    await expect(persistedClient.auth.probe()).resolves.toMatchObject({ state: 'valid' });
    expect(secondTransport.calls[0]?.headers.cookie).toContain('UID=login-cookie');
    secondTransport.assertNoExtraScripts();
  });

  it('rejects wrong credentials and captcha without a base probe or session write', async () => {
    const login = (body: { status: boolean; msg2: string }): FixtureInteraction => ({
      request: {
        method: 'POST',
        host: 'passport2.chaoxing.com',
        path: '/fanyalogin',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      },
      response: { status: 200, body },
    });

    for (const [payload, message] of [
      [{ status: false, msg2: '用户名或密码错误' }, /wrong credentials|用户名或密码错误/],
      [{ status: false, msg2: '请输入验证码' }, /manual verification|验证码/],
    ] as const) {
      const transport = new FakeTransport();
      transport.scriptInteractions([login(payload)]);
      const clientRuntime = runtime(transport);
      const client = createLearningClient({ scope, runtime: clientRuntime });
      const flow = await client.auth.begin({ method: 'password', username: 'fixture-user', password: 'fixture-password' });
      await expect(flow.result).rejects.toBeInstanceOf(LearningError);
      await expect(flow.result).rejects.toMatchObject({ data: { code: 'AUTH_REQUIRED', message } });
      transport.assertNoExtraScripts();
      const { readSession } = await import('../src/session/store.js');
      expect(await readSession(clientRuntime.state, clientRuntime.masterKey, scope)).toBeNull();
    }
  });

  it('reports protocol failures and network loss as distinct errors without retry', async () => {
    const request = {
      method: 'POST',
      host: 'passport2.chaoxing.com',
      path: '/fanyalogin',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    };
    const protocol = new FakeTransport();
    protocol.scriptInteractions([{ request, response: { status: 200, body: 'not-json' } }]);
    const protocolClient = createLearningClient({ scope, runtime: runtime(protocol) });
    const protocolFlow = await protocolClient.auth.begin({ method: 'password', username: 'fixture-user', password: 'fixture-password' });
    await expect(protocolFlow.result).rejects.toMatchObject({ data: { code: 'PROTOCOL' } });
    protocol.assertNoExtraScripts();

    const redirect = new FakeTransport();
    redirect.scriptInteractions([{
      request,
      response: { status: 302, headers: { location: 'https://passport2.chaoxing.com/fanyalogin' }, body: '' },
    }]);
    const redirectClient = createLearningClient({ scope, runtime: runtime(redirect) });
    const redirectFlow = await redirectClient.auth.begin({ method: 'password', username: 'fixture-user', password: 'fixture-password' });
    await expect(redirectFlow.result).rejects.toMatchObject({ data: { code: 'PROTOCOL' } });
    expect(redirect.calls).toHaveLength(1);

    const network = new FakeTransport();
    network.failNext(Error('connection reset'));
    const networkClient = createLearningClient({ scope, runtime: runtime(network) });
    const networkFlow = await networkClient.auth.begin({ method: 'password', username: 'fixture-user', password: 'fixture-password' });
    await expect(networkFlow.result).rejects.toMatchObject({ data: { code: 'UNCERTAIN' } });
    expect(network.calls).toHaveLength(1);
  });

  it('promotes imported cookies only after the Chaoxing base page exposes a safe user id', async () => {
    const transport = new FakeTransport();
    const clientRuntime = runtime(transport);
    await importLegacyCookies(clientRuntime, scope, [{ name: 'UID', value: 'fixture', domain: '.chaoxing.com', secure: true }]);
    transport.scriptInteractions([{
      request: { method: 'GET', host: 'i.chaoxing.com', path: '/base' },
      response: { status: 200, body: '<html><body>welcome, uid: "123456"</body></html>' },
    }]);
    expect(await createLearningClient({ scope, runtime: clientRuntime }).auth.probe()).toMatchObject({
      state: 'valid',
      session: { platformUserId: '123456', identityVerified: true },
    });
    transport.assertNoExtraScripts();

    const denied = new FakeTransport();
    const deniedRuntime = runtime(denied);
    await importLegacyCookies(deniedRuntime, scope, [{ name: 'UID', value: 'stale', domain: '.chaoxing.com', secure: true }]);
    denied.scriptInteractions([{
      request: { method: 'GET', host: 'i.chaoxing.com', path: '/base' },
      response: { status: 200, body: '<script src="https://passport2.chaoxing.com/login?service=base"></script>请登录' },
    }]);
    expect((await createLearningClient({ scope, runtime: deniedRuntime }).auth.probe()).state).toBe('expired');
    const { readSession } = await import('../src/session/store.js');
    expect(await readSession(deniedRuntime.state, deniedRuntime.masterKey, scope)).toMatchObject({ identityVerified: false });
    denied.assertNoExtraScripts();
  });

  it('resolves and outlines video resources with exact read requests', async () => {
    const transport = new FakeTransport();
    const client = createLearningClient({ scope, runtime: runtime(transport) });
    const course = await client.catalog.resolveCourse(courseUrl);
    expect(course.native).toEqual({ kind: 'chaoxing', courseId: '1001', clazzId: '2002', cpi: '3003' });

    const outlineHtml = `<div class="chapter_body"><div class="chapter_unit">
      <div class="catalog_title"><a class="clicktitle">第一单元</a></div>
      <div class="catalog_level"><ul><li><div id="cur400"><a class="clicktitle">视频章节</a><input class="knowledgeJobCount" value="1"/></div></li></ul></div>
      </div></div>`;
    const cardArg = {
      attachments: [{ type: 'video', otherInfo: 'other-a', mid: 'opaque-mid-a', jobid: '7001', attDurationEnc: 'enc-a', attDuration: 90, objectId: 'object-a', property: { name: '第一讲.mp4' }, isPassed: false }],
      defaults: { fid: '9001', userid: '5005', cpi: 3003, reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003', reportTimeInterval: 60 },
      knowledgename: '视频章节',
    };
    const cardHtml = `<script>mArg = ""; try{ mArg = ${JSON.stringify(cardArg)}; }</script>`;
    transport.scriptInteractions([
      {
        request: { method: 'GET', host: 'mooc2-ans.chaoxing.com', path: '/mooc2-ans/mycourse/studentcourse', query: { courseid: '1001', clazzid: '2002', cpi: '3003', ut: 's' } },
        response: { status: 200, body: outlineHtml },
      },
      {
        request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/knowledge/cards', query: { clazzid: '2002', courseid: '1001', knowledgeid: '400', num: '0', ut: 's', cpi: '3003', v: '2025-0424-1038-3', mooc2: '1' } },
        response: { status: 200, body: cardHtml },
      },
      {
        request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/knowledge/cards', query: { clazzid: '2002', courseid: '1001', knowledgeid: '400', num: '1', ut: 's', cpi: '3003', v: '2025-0424-1038-3', mooc2: '1' } },
        response: { status: 200, body: '<script>mArg = ""; mArg = $mArg;</script>' },
      },
    ]);
    const outline = await client.catalog.outline(course);
    const videos: unknown[] = [];
    const walk = (nodes: typeof outline.value.roots): void => {
      for (const node of nodes) {
        videos.push(...node.resources);
        walk(node.children);
      }
    };
    walk(outline.value.roots);
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({ title: '第一讲.mp4', kind: 'video', durationSeconds: 90 });
    transport.assertNoExtraScripts();
  });

  it.each([
    { speed: 1, interval: 60, steps: [[60000, 60], [30000, 90]] },
    { speed: 2, interval: 60, steps: [[45000, 90]] },
    { speed: 1.5, interval: 60, steps: [[60000, 90]] },
    { speed: 1.25, interval: 60, steps: [[60000, 75], [12000, 90]] },
    { speed: 0.75, interval: 60, steps: [[60000, 45], [60000, 90]] },
    { speed: 1.25, interval: 17, steps: [[17000, 21], [17000, 42], [17000, 63], [17000, 85], [4000, 90]] },
  ] as const)('honors $speed× at $interval second intervals and checks completion', async ({ speed, interval, steps }) => {
    const transport = new FakeTransport();
    const clock = new FakeClock();
    const state = new MemoryStateStore();
    const masterKey = new Uint8Array(32).fill(7);
    await writeSession(state, masterKey, {
      schemaVersion: 1,
      scope,
      generation: 1,
      platformUserId: '5005',
      identityVerified: true,
      cookieJar: await new SessionCookieJar().serialize(),
      displayName: null,
      checkedAtMs: clock.nowMs(),
    });
    const withState: Runtime = { ...runtime(transport, clock), state };
    const client = createLearningClient({ scope, runtime: withState });
    const courseRef = {
      scope,
      key: 'course-key',
      native: { kind: 'chaoxing' as const, courseId: '1001', clazzId: '2002', cpi: '3003' },
    };
    const resource = {
      course: courseRef,
      key: 'resource-key',
      native: {
        kind: 'chaoxing' as const, task: 'video' as const,
        knowledgeId: '400',
        cardIndex: 0,
        objectId: 'object-a',
        jobid: '7001',
        mid: 'opaque-mid-a',
      },
    };
    const attachment = { type: 'video', otherInfo: 'other-a', mid: 'opaque-mid-a', jobid: '7001', attDurationEnc: 'enc-a', attDuration: 90, objectId: 'object-a', property: { name: '第一讲.mp4', doublespeed: 1 }, isPassed: false };
    const cardArg = {
      attachments: [attachment],
      defaults: { fid: '9001', userid: '5005', cpi: 3003, reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003', reportTimeInterval: interval },
      knowledgename: '视频章节',
    };
    const cardHtml = `<script>mArg = ""; try{ mArg = ${JSON.stringify(cardArg)}; }</script>`;
    const card = (passed: boolean): FixtureInteraction => ({
      request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/knowledge/cards', query: { clazzid: '2002', courseid: '1001', knowledgeid: '400', num: '0', ut: 's', cpi: '3003', v: '2025-0424-1038-3', mooc2: '1' } },
      response: { status: 200, body: cardHtml.replace('"isPassed":false', `"isPassed":${passed}`) },
    });
    const status: FixtureInteraction = {
      request: {
        method: 'GET',
        host: 'mooc1.chaoxing.com',
        path: '/ananas/status/object-a',
        query: { k: '9001', flag: 'normal' },
        headers: {
          referer: 'https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=2025-0725-1842',
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
        },
      },
      response: { status: 200, body: { status: 'success', dtoken: 'status-token', duration: 90 } },
    };
    const report = (playingTime: number, passed: boolean): FixtureInteraction => ({
      request: {
        method: 'GET',
        host: 'mooc1.chaoxing.com',
        path: '/mooc-ans/multimedia/log/a/3003/status-token',
        query: {
          clazzId: '2002',
          playingTime: String(playingTime),
          duration: '90',
          clipTime: '0_90',
          objectId: 'object-a',
          otherInfo: 'other-a',
          courseId: '1001',
          jobid: '7001',
          userid: '5005',
          isdrag: '3',
          view: 'pc',
          enc: chaoxingReportEnc({ clazzId: '2002', userid: '5005', jobid: '7001', objectId: 'object-a', playingTime, duration: 90 }),
          rt: '0.9',
          dtype: 'Video',
          _t: String(clock.nowMs()),
          attDuration: '90',
          attDurationEnc: 'enc-a',
          courseEngineInfo: 'false',
        },
      },
      response: { status: 200, body: { isPassed: passed, videoTimeLimit: false, hasJobLimit: false } },
    });

    const preview = await client.actions.prepare({
      kind: 'study',
      resources: [resource],
      settings: { speed, targetFraction: 1, questionMode: 'pause', maxDurationSeconds: 300 },
    });
    const execution = await client.actions.execute(preview.id);
    if (execution.type !== 'job') throw Error('study did not create a job');

    transport.scriptInteractions([card(false), status, report(0, false)]);
    let job = await client.jobs.advance(execution.job.id);
    if (speed === 1) {
      // Pre-speed jobs have only integer seconds in their checkpoint.
      await new JobRunner(state, clock).setCursor(job.id, JSON.stringify({
        resourceKey: resource.key, seconds: 0, sequence: 1, lastReportAtMs: clock.nowMs(),
      }));
    }
    for (const [delay, seconds] of steps) {
      expect(job).toMatchObject({ status: 'waiting', nextRunAtMs: clock.nowMs() + delay });
      clock.setNow(clock.nowMs() + delay);
      transport.scriptInteractions([card(false), status, report(seconds, seconds === 90), ...(seconds === 90 ? [card(true)] : [])]);
      job = await client.jobs.advance(job.id);
    }
    expect(job).toMatchObject({ status: 'succeeded', completed: 1, items: [{ key: 'resource-key', state: 'succeeded' }] });
    transport.assertNoExtraScripts();
  });
});

describe('Chaoxing chapter tasks', () => {
  const settings = { speed: 1, targetFraction: 1, questionMode: 'pause' as const, maxDurationSeconds: 3600 };
  const defaults = { fid: '9001', userid: '5005', cpi: 3003, courseid: 1001, clazzId: 2002, knowledgeid: 400,
    reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003', reportTimeInterval: 60 };
  const doc = { type: 'document', job: true, mid: 'mid-d', jobid: '7002', jtoken: 'never-store',
    property: { name: '讲义.pptx', objectid: 'object-d', module: 'insertdoc' } };
  const video = { type: 'video', job: true, mid: 'mid-v', jobid: '7001', objectId: 'object-v', otherInfo: 'other',
    attDurationEnc: 'private-enc', attDuration: 736, playTime: 205000, headOffset: 205000, property: { name: '背景知识' } };
  const outline = (count: number): FixtureInteraction => ({
    request: { method: 'GET', host: 'mooc2-ans.chaoxing.com', path: '/mooc2-ans/mycourse/studentcourse', query: { courseid: '1001', clazzid: '2002', cpi: '3003', ut: 's' } },
    response: { status: 200, body: `<div class="chapter_unit"><div class="catalog_title"><a class="clicktitle">第二章</a></div>
      <div id="cur399"><a class="clicktitle">2.1.1 已完成章节</a></div>
      <div id="cur400"><a class="clicktitle">2.1.2 背景知识</a><input class="knowledgeJobCount" value="${count}"></div></div>` },
  });
  const card = (num: number, attachments: unknown[] | null, overrides = {}): FixtureInteraction => ({
    request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/knowledge/cards',
      query: { clazzid: '2002', courseid: '1001', knowledgeid: '400', num: String(num), ut: 's', cpi: '3003', v: '2025-0424-1038-3', mooc2: '1' } },
    response: { status: 200, body: attachments === null ? '<script>mArg = ""; mArg = $mArg; function later(){return {};}</script>'
      : `<script>mArg = "";try {mArg = ${JSON.stringify({ attachments, defaults: { ...defaults, ...overrides }, knowledgename: '背景知识', coursename: '示例课程' })};}catch(e){}</script>` },
  });
  const submitDocument: FixtureInteraction = {
    request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/job/document',
      query: { jobid: '7002', knowledgeid: '400', courseid: '1001', clazzid: '2002', jtoken: 'never-store', checkMicroTopic: 'true', microTopicId: '', courseEngineInfo: 'false' },
      headers: { referer: 'https://mooc1.chaoxing.com/ananas/modules/pdf/index.html?v=2026-1204-2000' } },
    response: { status: 200, body: { status: true } },
  };
  async function setup() {
    const transport = new FakeTransport();
    const clock = new FakeClock();
    const rt = runtime(transport, clock);
    await writeSession(rt.state, rt.masterKey, { scope, generation: 1, platformUserId: '5005', identityVerified: true,
      cookieJar: await new SessionCookieJar().serialize(), displayName: null, schemaVersion: 1, checkedAtMs: clock.nowMs() });
    const client = createLearningClient({ scope, runtime: rt });
    const course = await client.catalog.resolveCourse(courseUrl);
    return { client, transport, course, clock, rt };
  }
  it('discovers student courses and drops signed parameters, duplicate anchors and non-student links', async () => {
    const { client, transport, course } = await setup();
    const request = { method: 'POST', host: 'mooc2-ans.chaoxing.com', path: '/mooc2-ans/visit/courselistdata',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-requested-with': 'XMLHttpRequest' },
      body: 'courseType=1&courseFolderId=0&query=&pageHeader=-1&single=0&superstarClass=0&isFirefly=0&courseLevelLabelId=0&fid=&from=' };
    const link = '<a href="https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=1001&amp;clazzid=2002&amp;cpi=3003&amp;enc=private"><span class="course-name">文明经典B</span></a>';
    transport.scriptInteractions([{ request, response: { status: 200, body: '<div id="courseList"><div class="course">'+link+link+'</div></div>' } },
      { request, response: { status: 200, body: '请登录' } }, { request, response: { status: 200, body: '<div>bad gateway</div>' } }]);
    const courses = await client.catalog.courses();
    expect(courses.items).toEqual([expect.objectContaining({ ref: course, title: '文明经典B' })]);
    expect(JSON.stringify(courses)).not.toContain('private');
    await expect(client.catalog.courses()).rejects.toMatchObject({ data: { code: 'AUTH_REQUIRED' } });
    await expect(client.catalog.courses()).rejects.toMatchObject({ data: { code: 'PROTOCOL' } });
    transport.assertNoExtraScripts();
  });
  it('walks multiple cards, skips completed chapters, separates discussion, and reads milliseconds as seconds', async () => {
    const { client, transport, course } = await setup();
    const bbs = { job: true, mid: 'm', jobid: '7003', property: { module: 'insertbbs', title: '讨论主题' } };
    transport.scriptInteractions([outline(3), card(0, [video]), card(1, [doc, bbs]), card(2, null), card(0, [video])]);
    const result = await client.catalog.outline(course);
    const nodes = result.value.roots[0]!.children;
    expect(nodes[0]!.resources).toEqual([]);
    expect(nodes[1]!.resources.map(r => r.kind)).toEqual(['video', 'document', 'discussion']);
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'MANUAL_DISCUSSION', resourceKey: nodes[1]!.resources[2]!.ref.key })]);
    expect(JSON.stringify(result)).not.toMatch(/private-enc|never-store|not-stored/);
    const progress = await client.catalog.progress(nodes[1]!.resources[0]!.ref);
    expect(progress.value).toMatchObject({ serverSeconds: 205, serverFraction: 205 / 736, serverCompleted: false });
    await expect(client.actions.prepare({ kind: 'study', resources: [nodes[1]!.resources[2]!.ref], settings })).rejects.toMatchObject({ data: { code: 'INVALID_INPUT' } });
    transport.assertNoExtraScripts();
  });
  it('requires a matching card identity, rejects unrelated HTML and does not treat missing tasks as complete', async () => {
    const { client, transport, course } = await setup();
    transport.scriptInteractions([outline(1), card(0, [video], { cpi: 7007 }), outline(1), card(0, null)]);
    await expect(client.catalog.outline(course)).rejects.toMatchObject({ data: { code: 'PROTOCOL' } });
    const gap = await client.catalog.outline(course);
    expect(gap.value.completeness).toBe('unknown');
    expect(gap.warnings).toEqual([expect.objectContaining({ code: 'INCOMPLETE_CHAPTER' })]);
    expect(() => parseChaoxingCardsHtml('<html>bad response</html>')).toThrow();
    expect(() => parseChaoxingCardsHtml('<script>mArg = {"attachments": [</script>')).toThrow();
    transport.assertNoExtraScripts();
  });
  it.each([
    { flag: 1, school: undefined, cFid: '100', max: 2 },
    { flag: '1', school: '2', cFid: 259036, max: 1.5 },
    { flag: 0, school: 2, cFid: '100', max: 1 },
    { flag: 1, school: 0, cFid: '100', max: 1 },
    { flag: 0, school: 1, cFid: '100', max: 2 },
    { flag: undefined, school: undefined, cFid: '100', max: 1 },
  ])('uses task $flag and school setting $school for the menu up to $max×', async ({ flag, school, cFid, max }) => {
    const { client, transport, course } = await setup();
    const item = { ...video, property: { ...video.property, doublespeed: flag } };
    const page = card(0, [item], { schooldoublespeed: school, cFid });
    transport.scriptInteractions([outline(1), page, card(1, null), page]);
    const resource = (await client.catalog.outline(course)).value.roots[0]!.children[1]!.resources[0]!;
    expect(resource).toMatchObject({ maxPlaybackSpeed: max });
    expect((await client.catalog.progress(resource.ref)).value).toMatchObject({ maxPlaybackSpeed: max });
    for (const speed of [0.5, 1.1, 1.75, 5, 10]) {
      await expect(client.actions.prepare({ kind: 'study', resources: [resource.ref], settings: { ...settings, speed } }))
        .rejects.toMatchObject({ data: { code: 'INVALID_INPUT' } });
    }
    transport.assertNoExtraScripts();
  });
  async function prepareOne(attachment: typeof doc | typeof video, options = settings) {
    const cx = await setup();
    cx.transport.scriptInteractions([outline(1), card(0, [attachment]), card(1, null)]);
    const ref = (await cx.client.catalog.outline(cx.course)).value.roots[0]!.children[1]!.resources[0]!.ref;
    const preview = await cx.client.actions.prepare({ kind: 'study', resources: [ref], settings: options });
    const execution = await cx.client.actions.execute(preview.id);
    if (execution.type !== 'job') throw Error('missing study job');
    cx.transport.assertNoExtraScripts();
    return { ...cx, id: execution.job.id, ref };
  }
  it('uses a fresh document token only during execution and checks completion from the card', async () => {
    const { client, transport, id } = await prepareOne(doc);
    const finished = { type: 'document', mid: doc.mid, jobid: doc.jobid, property: doc.property, jtoken: 'never-store' };
    transport.scriptInteractions([card(0, [doc]), submitDocument, card(0, [finished])]);
    expect(await client.jobs.advance(id)).toMatchObject({ status: 'succeeded', completed: 1 });
    transport.assertNoExtraScripts();
    const retry = await prepareOne(doc);
    retry.transport.scriptInteractions([card(0, [doc]), submitDocument, card(0, [doc])]);
    expect(await retry.client.jobs.advance(retry.id)).toMatchObject({ status: 'needs-input', completed: 0 });
    retry.transport.assertNoExtraScripts();
  });
  it('does not repeat a document write after losing its acknowledgement', async () => {
    const { client, transport, id, ref } = await prepareOne(doc);
    transport.scriptInteractions([card(0, [doc]), { ...submitDocument, response: { status: 200, body: 'incomplete' } }]);
    await expect(client.jobs.advance(id)).rejects.toMatchObject({ data: { code: 'UNCERTAIN' } });
    const op = 'chaoxing-report:' + id + ':' + ref.key + ':1';
    await expect(client.jobs.resume(id)).rejects.toMatchObject({ data: { code: 'UNCERTAIN' } });
    transport.scriptInteractions([card(0, [doc]), card(0, [{ ...doc, job: false }])]);
    expect((await client.actions.reconcile(op)).state).toBe('uncertain');
    expect((await client.actions.reconcile(op)).state).toBe('confirmed');
    expect(transport.calls.filter(c => c.url.includes('/job/document'))).toHaveLength(1);
    transport.assertNoExtraScripts();
  });
  it('will not write for a different person or a server-side verification challenge', async () => {
    for (const overrides of [{ userid: '4444' }, { state: 1 }, { isFiled: 1 }]) {
      const { client, transport, id } = await prepareOne(video);
      transport.scriptInteractions([card(0, [video], overrides)]);
      expect(await client.jobs.advance(id)).toMatchObject({ status: 'needs-input', completed: 0 });
      expect(transport.calls).toHaveLength(4);
      transport.assertNoExtraScripts();
    }
  });

  it.each([1, 2])('resumes at %s× from the server position without counting time offline or reporting twice on an early wake', async speed => {
    const enabled = { ...video, property: { ...video.property, doublespeed: 1 } };
    const { client, transport, clock, id, rt } = await prepareOne(enabled, { ...settings, speed });
    const status: FixtureInteraction = {
      request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/ananas/status/object-v', query: { k: '9001', flag: 'normal' },
        headers: { referer: 'https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=2025-0725-1842' } },
      response: { status: 200, body: { status: 'success', dtoken: 'status-only', duration: 736 } },
    };
    const report = (seconds: number): FixtureInteraction => ({
      request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/multimedia/log/a/3003/status-only',
        query: { clazzId: '2002', playingTime: String(seconds), duration: '736', clipTime: '0_736', objectId: 'object-v', otherInfo: 'other',
          courseId: '1001', jobid: '7001', userid: '5005', isdrag: '3', view: 'pc',
          enc: chaoxingReportEnc({ clazzId: '2002', userid: '5005', jobid: '7001', objectId: 'object-v', playingTime: seconds, duration: 736 }),
          rt: '0.9', dtype: 'Video', _t: String(clock.nowMs()), attDuration: '736', attDurationEnc: 'private-enc', courseEngineInfo: 'false' } },
      response: { status: 200, body: { isPassed: false, videoTimeLimit: false, hasJobLimit: false } },
    });
    transport.scriptInteractions([card(0, [enabled]), status, report(205)]);
    expect((await client.jobs.advance(id)).status).toBe('waiting');
    expect(await client.jobs.events(id, 0)).toContainEqual(expect.objectContaining({ type: 'progress', playbackSpeed: speed }));
    expect((await client.jobs.advance(id)).status).toBe('waiting');
    expect(transport.calls).toHaveLength(6);
    await client.jobs.pause(id);
    clock.setNow(clock.nowMs() + 900_000);
    await client.jobs.resume(id);
    transport.scriptInteractions([card(0, [{ ...enabled, playTime: 214000 }]), status, report(214)]);
    expect(await client.jobs.advance(id)).toMatchObject({ status: 'waiting', nextRunAtMs: clock.nowMs() + 60_000 });
    clock.setNow(clock.nowMs() + 60_000);
    transport.scriptInteractions([card(0, [enabled], { schooldoublespeed: 0 }), status, report(274)]);
    expect((await client.jobs.advance(id)).status).toBe('waiting');
    expect((await client.jobs.events(id, 0)).filter(e => e.type === 'progress').at(-1)).toMatchObject({ playbackSpeed: 1 });
    clock.setNow(clock.nowMs() + 60_000);
    transport.scriptInteractions([card(0, [enabled]), status, report(334)]);
    expect((await client.jobs.advance(id)).status).toBe('waiting');
    expect((await client.jobs.events(id, 0)).filter(e => e.type === 'progress').at(-1)).toMatchObject({ playbackSpeed: speed });
    clock.setNow(clock.nowMs() + 90_000);
    transport.scriptInteractions([card(0, [{ ...enabled, playTime: 334000 }]), status, report(334)]);
    expect((await client.jobs.advance(id)).status).toBe('waiting');
    // A replacement client starts just one second after the scheduled wake.
    await client.close();
    clock.setNow(clock.nowMs() + 61_000);
    const restarted = createLearningClient({ scope, runtime: rt });
    transport.scriptInteractions([card(0, [{ ...enabled, playTime: 339000 }]), status, report(339)]);
    expect((await restarted.jobs.advance(id)).status).toBe('waiting');
    await restarted.close();
    transport.assertNoExtraScripts();
  });
  it('cancels long chapter reads and pauses before an effectful request', async () => {
    const { client, transport, id, course } = await prepareOne(doc);
    const signal = AbortSignal.abort();
    await expect(client.catalog.outline(course, { signal })).rejects.toMatchObject({ data: { code: 'CANCELED' } });
    expect((await client.jobs.advance(id, { signal })).status).toBe('paused');
    expect(transport.calls).toHaveLength(3);
  });
  it('skips non-job media and stops at a manual verification prompt', async () => {
    const { client, transport, course } = await setup();
    transport.scriptInteractions([outline(1), card(0, [{ ...video, job: false }, doc]), card(1, null)]);
    const tasks = (await client.catalog.outline(course)).value.roots[0]!.children[1]!.resources;
    expect(tasks.map(r => r.kind)).toEqual(['document']);
    const check = await prepareOne(video);
    check.transport.scriptInteractions([card(0, [{ ...video, randomFaceCaptureTimeList: [2] }])]);
    expect(await check.client.jobs.advance(check.id)).toMatchObject({ status: 'needs-input', completed: 0 });
    expect(check.transport.calls).toHaveLength(4);
  });

  it('freezes the selected tasks at preview and refuses duplicate or foreign resources before execution', async () => {
    const { client, transport, course } = await setup();
    transport.scriptInteractions([outline(1), card(0, [doc]), card(1, null)]);
    const ref = (await client.catalog.outline(course)).value.roots[0]!.children[1]!.resources[0]!.ref;
    const resources = [ref];
    await expect(client.actions.prepare({ kind: 'study', resources: [ref, ref], settings })).rejects.toMatchObject({ data: { code: 'INVALID_INPUT' } });
    const foreign = { ...course, scope: { ...scope, profileId: 'elsewhere' } };
    await expect(client.catalog.outline(foreign)).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    const preview = await client.actions.prepare({ kind: 'study', resources, settings });
    resources.splice(0, 1);
    const result = await client.actions.execute(preview.id);
    expect(result).toMatchObject({ type: 'job', job: { total: 1 } });
    expect(transport.calls).toHaveLength(3);
  });
});

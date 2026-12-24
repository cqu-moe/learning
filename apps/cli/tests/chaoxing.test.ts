import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const cli = resolve(import.meta.dirname, '../dist/index.js');
const preload = resolve(import.meta.dirname, 'fixture-fetch.mjs');
const courseUrl = 'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=1001&clazzid=2002&cpi=3003&enc=not-stored';
const homes: string[] = [];

function run(dir: string, args: string[], fixture?: string, expectedCookie?: string, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [
    ...(fixture ? ['--import', preload] : []),
    cli,
    '--home', dir,
    ...args,
  ], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: 'true',
      ...(fixture ? { LEARNING_FIXTURE_FILE: fixture } : {}),
      ...(expectedCookie ? { LEARNING_ASSERT_COOKIE: expectedCookie } : {}),
      ...env,
    },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('Chaoxing CLI-only-study', () => {
  it('logs in from a protected password file without echoing credentials', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'learning-chaoxing-login-'));
    homes.push(dir);
    expect(run(dir, ['init']).code).toBe(0);
    expect(run(dir, ['profile', 'add', 'alpha', '--platform', 'chaoxing', '--json']).code).toBe(0);

    const username = '13800138000';
    const password = 'p@ss w0rd!';
    const passwordFile = resolve(dir, 'chaoxing-password.txt');
    writeFileSync(passwordFile, password + '\n', { mode: 0o600 });
    const body = new URLSearchParams({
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
    const fixture = resolve(dir, 'login.json');
    writeFileSync(fixture, JSON.stringify({
      interactions: [
        {
          request: {
            method: 'POST', host: 'passport2.chaoxing.com', path: '/fanyalogin',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36',
            },
            body,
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
      ],
    }));
    const logged = run(
      dir,
      ['login', '--profile', 'alpha', '--username', username, '--json'],
      fixture,
      undefined,
      { CHAOXING_PASSWORD_FILE: passwordFile },
    );
    expect(logged.code, logged.stderr).toBe(0);
    expect(JSON.parse(logged.stdout).data).toMatchObject({ platformUserId: '123456', identityVerified: true });
    expect(logged.stdout + logged.stderr).not.toContain(username);
    expect(logged.stdout + logged.stderr).not.toContain(password);
    expect(logged.stdout + logged.stderr).not.toContain('yYcVatS');
    expect(logged.stdout + logged.stderr).not.toContain('qRMp6h');
  });

  it('imports cookies, verifies identity and previews a URL course without writes', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'learning-chaoxing-'));
    homes.push(dir);
    expect(run(dir, ['init']).code).toBe(0);
    expect(run(dir, ['profile', 'add', 'alpha', '--platform', 'chaoxing', '--json']).code).toBe(0);

    const cookieFile = resolve(dir, 'cookies.json');
    writeFileSync(cookieFile, JSON.stringify([
      { name: 'UID', value: 'chaoxing-cookie', domain: '.chaoxing.com', secure: true },
    ]));
    expect(run(dir, ['login', '--profile', 'alpha', '--import', cookieFile, '--json']).code).toBe(0);

    const identity = resolve(dir, 'identity.json');
    writeFileSync(identity, JSON.stringify({
      interactions: [{
        request: { method: 'GET', host: 'i.chaoxing.com', path: '/base' },
        response: { status: 200, body: '<html>welcome uid=123456</html>' },
      }],
    }));
    const whoami = run(dir, ['whoami', '--profile', 'alpha', '--json'], identity, 'UID=chaoxing-cookie');
    expect(whoami.code, whoami.stderr).toBe(0);
    expect(JSON.parse(whoami.stdout).data).toMatchObject({ state: 'valid', session: { platformUserId: '123456' } });

    const outlineHtml = `<div class="chapter_unit">
      <div class="catalog_title"><a class="clicktitle">第一单元</a></div>
      <ul><li><div id="cur400"><a class="clicktitle">2.1.2 视频章节</a><input class="knowledgeJobCount" value="1"></div></li></ul>
    </div>`;
    const cardArg = {
      attachments: [{
        type: 'video', otherInfo: 'other-a&discard=1', mid: 'mid-a', jobid: '7001',
        attDurationEnc: 'enc-a', attDuration: 90, objectId: 'object-a',
        property: { name: '第一讲.mp4', doublespeed: 1 }, isPassed: false,
      }],
      defaults: {
        fid: '9001', userid: '123456', cpi: 3003,
        reportUrl: 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003',
        reportTimeInterval: 60,
      },
      knowledgename: '视频章节',
    };
    const card = (num: string, hasArg: boolean) => ({
      request: {
        method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/knowledge/cards',
        query: { clazzid: '2002', courseid: '1001', knowledgeid: '400', num, ut: 's', cpi: '3003', v: '2025-0424-1038-3', mooc2: '1' },
      },
      response: {
        status: 200,
        body: hasArg
          ? `<script>mArg = ${JSON.stringify(cardArg)};</script>`
          : '<script>mArg = "";</script>',
      },
    });
    const outline = () => ({
      request: {
        method: 'GET', host: 'mooc2-ans.chaoxing.com', path: '/mooc2-ans/mycourse/studentcourse',
        query: { courseid: '1001', clazzid: '2002', cpi: '3003', ut: 's' },
      },
      response: { status: 200, body: outlineHtml },
    });
    const readSet = () => [outline(), card('0', true), card('1', false)];
    const outlineFixture = resolve(dir, 'outline.json');
    writeFileSync(outlineFixture, JSON.stringify({ interactions: readSet() }));
    const listed = run(dir, ['outline', courseUrl, '--profile', 'alpha', '--json'], outlineFixture, 'UID=chaoxing-cookie');
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).data.value.roots).toHaveLength(1);

    const previewFixture = resolve(dir, 'preview.json');
    writeFileSync(previewFixture, JSON.stringify({ interactions: readSet() }));
    const preview = run(dir, ['run', courseUrl, '--dry-run', '--yes', '--speed', '1', '--target', '1', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(preview.code, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout).data.kind).toBe('study');
    expect(preview.stdout + preview.stderr).not.toContain('multimedia/log');
    const noSpeed = run(dir, ['run', courseUrl, '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(noSpeed.code, noSpeed.stderr).toBe(0);
    expect(JSON.parse(noSpeed.stdout).data.study.speed).toBe(2);
    expect(JSON.parse(preview.stdout).data.study.speed).toBe(1);
    expect(JSON.parse(noSpeed.stdout).data.digest).not.toBe(JSON.parse(preview.stdout).data.digest);
    for (const speed of [0.75, 1.25, 1.5, 2]) {
      const custom = run(dir, ['run', courseUrl, '--dry-run', '--speed', String(speed), '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
      expect(custom.code, custom.stdout + custom.stderr).toBe(0);
      expect(JSON.parse(custom.stdout).data.study.speed).toBe(speed);
    }
    const partial = run(dir, ['run', courseUrl, '--target', '0.5', '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(JSON.parse(partial.stdout).data.study).toMatchObject({ speed: 2, targetFraction: 0.5 });
    const noNetwork = resolve(dir, 'empty.json');
    writeFileSync(noNetwork, JSON.stringify({ interactions: [] }));
    for (const speed of ['1.7', '5', '10']) {
      const fast = run(dir, ['run', courseUrl, '--speed', speed, '--dry-run', '--profile', 'alpha', '--json'], noNetwork);
      expect(fast.code, fast.stdout).toBe(2);
      expect(fast.stdout + fast.stderr).toContain('2×');
    }
    const key = JSON.parse(listed.stdout).data.value.roots[0].children[0].resources[0].ref.key;
    const disabled = card('0', true);
    disabled.response.body = disabled.response.body.replace('"doublespeed":1', '"doublespeed":0');
    writeFileSync(previewFixture, JSON.stringify({ interactions: [disabled] }));
    const single = ['run', '--resource', key, '--dry-run', '--profile', 'alpha', '--json'];
    const limited = run(dir, single, previewFixture, 'UID=chaoxing-cookie');
    expect(limited.code, limited.stdout + limited.stderr).toBe(0);
    expect(JSON.parse(limited.stdout).data.study.speed).toBe(1);
    const tooFast = run(dir, [...single, '--speed', '2'], previewFixture, 'UID=chaoxing-cookie');
    expect(tooFast.code).toBe(2);
    expect(tooFast.stdout + tooFast.stderr).toContain('1×');
    const menu = readSet();
    menu[1]!.response.body = menu[1]!.response.body.replace('"fid":', '"cFid":"259036","fid":');
    writeFileSync(previewFixture, JSON.stringify({ interactions: menu }));
    const shorter = run(dir, ['run', courseUrl, '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(JSON.parse(shorter.stdout).data.study.speed).toBe(1.5);
    const oneDoc = { type: 'document', mid: 'd', jobid: '7002', job: true, jtoken: 'doc-secret', property: { objectid: 'doc', name: '背景知识.pptx' } };
    const discussion = { mid: 'b', jobid: '7003', job: true, property: { module: 'insertbbs', title: '手动讨论' } };
    const mixed = readSet();
    mixed[0]!.response.body = outlineHtml.replace('value="1"', 'value="3"');
    mixed[1]!.response.body = `<script>mArg = ${JSON.stringify({ ...cardArg, coursename: '文明经典B', attachments: [...cardArg.attachments, oneDoc, discussion] })};</script>`;
    writeFileSync(previewFixture, JSON.stringify({ interactions: mixed }));
    const check = run(dir, ['run', courseUrl, '--dry-run', '--profile', 'alpha', '--no-interactive'], previewFixture, 'UID=chaoxing-cookie');
    expect(check.code, check.stderr).toBe(0);
    const output = check.stdout + check.stderr;
    expect(output).toContain('文明经典B');
    expect(output).toContain('视频：1 个');
    expect(output).toContain('文档：1 个');
    expect(output).toContain('手动讨论');
    expect(output).toContain('倍速：2×');
    expect(output).not.toMatch(/doc-secret|not-stored|chaoxing-cookie/);
    const chapter = run(dir, ['run', courseUrl, '--chapter', '2.1.2', '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(chapter.code, chapter.stderr).toBe(0);
    expect(JSON.parse(chapter.stdout).data).toMatchObject({ kind: 'study', digest: expect.any(String) });
    expect(JSON.parse(chapter.stdout).data.digest).not.toBe(JSON.parse(noSpeed.stdout).data.digest);
    expect(chapter.stdout).toContain('MANUAL_DISCUSSION');
    const missing = run(dir, ['run', courseUrl, '--chapter', '2.1.20', '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(missing.code).toBe(2);
    expect(missing.stdout).toContain('章节');

    const list = {
      request: { method: 'POST', host: 'mooc2-ans.chaoxing.com', path: '/mooc2-ans/visit/courselistdata',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-requested-with': 'XMLHttpRequest' },
        body: 'courseType=1&courseFolderId=0&query=&pageHeader=-1&single=0&superstarClass=0&isFirefly=0&courseLevelLabelId=0&fid=&from=' },
      response: { status: 200, body: '<div id="courseList"><div class="course"><a href="https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=1001&amp;clazzid=2002&amp;cpi=3003"><span class="course-name">文明经典B</span></a></div></div>' },
    };
    const secondOutline = { ...outline(), response: { status: 200, body: mixed[0]!.response.body.replace('</li>',
      '</li><li><div id="cur401"><a class="clicktitle">2.1.20 另一章</a><input class="knowledgeJobCount" value="1"></div></li>') } };
    const secondCards = [card('0', true), card('1', false)];
    secondCards[0]!.response.body = disabled.response.body;
    for (const item of secondCards) item.request.query.knowledgeid = '401';
    const fresh = mkdtempSync(resolve(tmpdir(), 'learning-chaoxing-guided-'));
    homes.push(fresh);
    const probe = JSON.parse(readFileSync(identity, 'utf8')).interactions;
    writeFileSync(previewFixture, JSON.stringify({ interactions: [...probe, list, secondOutline, ...mixed.slice(1), ...secondCards] }));
    const guided = spawnSync('python3', [resolve(import.meta.dirname, 'helpers/terminal-driver.py'), JSON.stringify({
      argv: [process.execPath, '--import', preload, cli], term: 'dumb',
      env: { LEARNING_HOME: fresh, LEARNING_FIXTURE_FILE: previewFixture, NO_COLOR: '1' },
      steps: [
        { wait: '请选择操作', send: '1\n' }, { wait: '选择平台', send: '4\n' },
        { wait: '账号名称', send: 'alpha\n' }, { wait: '选择登录方式', send: '2\n' },
        { wait: 'Cookie 文件路径', send: cookieFile + '\n' },
        { wait: '搜索并选择课程', send: '1\n' }, { wait: '选择学习范围', send: '2\n' },
        { wait: '按默认设置开始', send: '2\n' }, { wait: '倍速（', send: '1.25\n' },
        { wait: '目标进度（%）', send: '50\n' }, { wait: '按当前设置开始', send: '\u0003' },
      ],
    })], { encoding: 'utf8', timeout: 18_000 });
    expect(guided.status, guided.stderr).toBe(0);
    const home = JSON.parse(guided.stdout);
    expect(home, home.screen).toMatchObject({ code: 3, steps: 11 });
    expect(home.screen).toContain('超星学习通');
    expect(home.screen).toContain('按默认设置开始（2 倍速，完成本章）');
    expect(home.screen).toContain('按当前设置开始（1.25 倍速，学到 50%）');
    expect(home.screen).not.toMatch(/请扫码登录|chaoxing-cookie|doc-secret|undeclared request/);
    expect(JSON.parse(run(fresh, ['jobs', 'list', '--profile', 'alpha', '--json']).stdout).data.jobs).toEqual([]);
    writeFileSync(previewFixture, JSON.stringify({ interactions: [secondOutline, ...mixed.slice(1), ...secondCards] }));
    const all = run(dir, ['run', courseUrl, '--dry-run', '--profile', 'alpha', '--no-interactive'], previewFixture, 'UID=chaoxing-cookie');
    expect(all.code, all.stderr).toBe(0);
    expect(all.stdout + all.stderr).toContain('2× 1 个、1× 1 个');
    const gapOutline = { ...secondOutline, response: { status: 200, body: secondOutline.response.body.replace('value="1"', 'value="2"') } };
    writeFileSync(previewFixture, JSON.stringify({ interactions: [gapOutline, ...mixed.slice(1), ...secondCards] }));
    const scopedPreview = (number: string) => run(dir, ['run', courseUrl, '--chapter', number, '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    const intact = scopedPreview('2.1.2');
    expect(intact.code, intact.stdout).toBe(0);
    expect(JSON.parse(intact.stdout).data.study.incomplete).toBe(false);
    expect(intact.stdout).not.toContain('INCOMPLETE_CHAPTER');
    const gap = scopedPreview('2.1.20');
    expect(gap.code, gap.stdout).toBe(0);
    expect(JSON.parse(gap.stdout).data.study.incomplete).toBe(true);
    expect(gap.stdout).toContain('INCOMPLETE_CHAPTER');
    expect(gap.stdout).not.toContain('MANUAL_DISCUSSION');
    const slow = run(dir, ['run', courseUrl, '--speed', '0.75', '--dry-run', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(slow.code).toBe(2);
    expect(slow.stdout).toContain('超星可选倍速');
    writeFileSync(previewFixture, JSON.stringify({ interactions: [list, secondOutline, ...mixed.slice(1), ...secondCards] }));
    const terminalRun = (settings: { wait: string; send: string }[]) => spawnSync('python3', [resolve(import.meta.dirname, 'helpers/terminal-driver.py'), JSON.stringify({
      argv: [process.execPath, '--import', preload, cli, '--home', dir, '--profile', 'alpha', 'run', '--output-format', 'plain'],
      env: { LEARNING_FIXTURE_FILE: previewFixture, LEARNING_ASSERT_COOKIE: 'UID=chaoxing-cookie' },
      steps: [{ wait: '搜索并选择课程', send: '1\n' }, { wait: '选择学习范围', send: '2\n' }, ...settings, { wait: '确认执行以上操作', send: 'n\n' }],
    })], { encoding: 'utf8', timeout: 18_000 });
    const terminal = terminalRun([{ wait: '学习配置', send: '\n' }]);
    expect(terminal.status, terminal.stderr).toBe(0);
    const result = JSON.parse(terminal.stdout);
    expect(result, result.screen).toMatchObject({ code: 3, steps: 4 });
    expect(result.screen).toContain('倍速：2×');
    expect(result.screen).toContain('范围：章节 2.1.2');
    expect(result.screen).toContain('视频：1 个');
    expect(result.screen).toContain('文档：1 个');
    expect(result.screen).toContain('1 个讨论');
    expect(result.screen).not.toMatch(/doc-secret|chaoxing-cookie|not-stored|undeclared request/);
    const custom = terminalRun([{ wait: '学习配置', send: '2\n' }, { wait: '倍速（', send: '1.75\n' },
      { wait: '请输入', send: '1.25\n' }, { wait: '目标进度（', send: '0.5\n' }]);
    expect(custom.status, custom.stderr).toBe(0);
    const chosen = JSON.parse(custom.stdout);
    expect(chosen, chosen.screen).toMatchObject({ code: 3, steps: 7 });
    expect(chosen.screen).toContain('倍速：1.25×');
    expect(chosen.screen).toContain('目标进度：50%');
    expect(JSON.parse(run(dir, ['jobs', 'list', '--profile', 'alpha', '--json']).stdout).data.jobs).toEqual([]);

    const docCard = (job: boolean) => ({
      ...card('0', true), response: { status: 200, body: `<script>mArg = ${JSON.stringify({ ...cardArg, attachments: [{ ...oneDoc, job }] })};</script>` },
    });
    const complete = { request: { method: 'GET', host: 'mooc1.chaoxing.com', path: '/mooc-ans/job/document',
      query: { jobid: '7002', knowledgeid: '400', courseid: '1001', clazzid: '2002', jtoken: 'doc-secret', checkMicroTopic: 'true', microTopicId: '', courseEngineInfo: 'false' },
      headers: { referer: 'https://mooc1.chaoxing.com/ananas/modules/pdf/index.html?v=2026-1204-2000' } },
      response: { status: 200, body: { status: true } } };
    writeFileSync(previewFixture, JSON.stringify({ interactions: [outline(), docCard(true), card('1', false), docCard(true), complete, docCard(false)] }));
    const execution = run(dir, ['run', courseUrl, '--chapter', '2.1.2', '--yes', '--profile', 'alpha', '--json'], previewFixture, 'UID=chaoxing-cookie');
    expect(execution.code, execution.stdout + execution.stderr).toBe(0);
    expect(JSON.parse(execution.stdout).data).toMatchObject({ status: 'succeeded', completed: 1, total: 1 });
    expect(execution.stdout + execution.stderr).not.toMatch(/doc-secret|chaoxing-cookie|not-stored/);
  }, 30_000);
});

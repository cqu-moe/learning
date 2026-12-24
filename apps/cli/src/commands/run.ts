import { CliError, getOutput, jobStates } from '../output.js';
import { createPrompts, confirmAction, askDefaults } from '../prompts.js';
import type { PromptField } from '../prompts.js';
import { isWizard } from '../wizard.js';
import type { Command } from 'commander';
import { CourseSchema, ResourceRefSchema, chaoxingPlaybackSpeeds, createLearningClient, LearningError } from '@learning/sdk';
import type { CourseRef, OutlineNode, Resource, ResourceKind } from '@learning/sdk/public';
import { printResult, selectProfile, withCliRuntime, unwrapResult, executeAction, inferTargetScope } from '../context.js';
import { courseCacheKey, resourceCacheKey, resourceKindCacheKey, resourceTitleCacheKey, chooseCourse, cacheResources } from './catalog.js';
import { loginToChaoxing, loginWithQr } from './login.js';
import { trackWorkflowEvent, trackException } from '../telemetry.js';
import { runJobForeground } from '../foreground.js';
import type { CliRuntime } from '../context.js';

type StudyResource = Pick<Resource, 'kind' | 'ref' | 'title' | 'maxPlaybackSpeed'>;

function studyResources(nodes: OutlineNode[], includeDocuments: boolean): StudyResource[] {
  return nodes.flatMap((node) => [
    ...node.resources.filter((resource) => resource.kind === 'video' || includeDocuments && resource.kind === 'document'),
    ...studyResources(node.children, includeDocuments),
  ]);
}

function speedLabels(speeds: number[]): string {
  return speeds.map(speed => speed + '×').join('、');
}

function checkChaoxingSpeed(speed: number, choices: number[]): void {
  if (!choices.includes(speed)) throw new CliError('INVALID_INPUT', '超星可选倍速为 ' + speedLabels(choices) + '。', 2, ['speed']);
}

function speedField(maxSpeed: number, choices: number[] | null, integerOnly: boolean): PromptField {
  return {
    name: 'speed', message: choices ? `倍速（${speedLabels(choices)}）` : `倍速（1–${maxSpeed}）`, initialValue: String(maxSpeed),
    validate: value => {
      const rate = Number(value);
      const valid = choices ? choices.includes(rate) : rate >= 1 && rate <= maxSpeed && (!integerOnly || Number.isInteger(rate));
      return valid ? undefined : '请输入当前平台允许的倍速。';
    },
  };
}

async function courseTitle(runtime: CliRuntime, course: CourseRef): Promise<string> {
  const stored = await runtime.state.get(courseCacheKey(course.key));
  if (stored === null) return '课程名称暂不可用';
  const cached = CourseSchema.parse(stored.value);
  if (cached.ref.scope.profileId !== course.scope.profileId) throw new LearningError({ code: 'FORBIDDEN', message: 'course belongs to another profile', retryAfterMs: null, operationId: null });
  return cached.title;
}

async function cachedStudyResource(runtime: CliRuntime, key: string, profileId: string): Promise<StudyResource> {
  const stored = await runtime.state.get(resourceCacheKey(key));
  if (stored === null) throw new LearningError({ code: 'INVALID_INPUT', message: 'unknown resource key; run outline first', retryAfterMs: null, operationId: null });
  const ref = ResourceRefSchema.parse(stored.value);
  if (ref.course.scope.profileId !== profileId) throw new LearningError({ code: 'FORBIDDEN', message: 'resource belongs to another profile', retryAfterMs: null, operationId: null });
  const savedKind = (await runtime.state.get(resourceKindCacheKey(key)))?.value;
  if (savedKind === 'homework' || savedKind === 'exam' || savedKind === 'discussion') throw new LearningError({ code: 'INVALID_INPUT', message: 'resource kind cannot be studied', retryAfterMs: null, operationId: null });
  const kind: ResourceKind = savedKind === 'video' || savedKind === 'document' ? savedKind : 'unknown';
  const savedTitle = (await runtime.state.get(resourceTitleCacheKey(key)))?.value;
  return { kind, ref, title: typeof savedTitle === 'string' ? savedTitle : '未命名视频' };
}

export function registerRunCommands(program: Command): void {
  const run = program.command('run [course-or-resource]')
    .description('前台运行学习任务，Ctrl+C 保存暂停状态')
    .option('--resource <key>', '高级：只运行一个已缓存资源 key')
    .option('--chapter <number>', '超星章节编号，如 2.1.2，含下级小节')
    .option('--speed <number>', '倍速，超星默认使用每个视频允许的最高档')
    .option('--target <fraction>', '目标进度，大于 0、不超过 1', '1')
    .option('--dry-run', '只读进度并展示预览，不发送学习心跳')
    .option('--yes', '确认启动此学习任务');
  run.action(async (key?: string) => {
    const options = run.opts<{ speed?: string; target: string; resource?: string; chapter?: string; dryRun?: boolean; yes?: boolean }>();
    const output = getOutput(program);
    const resourceKey = options.resource;
    if (key !== undefined && resourceKey !== undefined) throw new CliError('INVALID_INPUT', '课程参数和 --resource 只能选择一个。', 2, ['course-or-resource', 'resource']);
    if (key === undefined && resourceKey === undefined && !output.mode.interactive) throw new CliError('INVALID_INPUT', '缺少课程或资源。', 2, ['course-or-resource']);
    if (resourceKey !== undefined) await inferTargetScope(program, 'resource', resourceKey);
    let speed = Number(options.speed ?? 1);
    let targetFraction = Number(options.target);
    if (!Number.isFinite(speed) || !Number.isFinite(targetFraction) || targetFraction <= 0 || targetFraction > 1) {
      throw new LearningError({ code: 'INVALID_INPUT', message: 'speed must be numeric and target must be within (0,1]', retryAfterMs: null, operationId: null });
    }
    await withCliRuntime(program, true, async (runtime, dataDir) => {
      const profile = await selectProfile(program, runtime);
      const chaoxing = profile.scope.platform === 'chaoxing';
      if (chaoxing) checkChaoxingSpeed(speed, chaoxingPlaybackSpeeds());
      else if (speed < 1 || speed > 5) throw new CliError('INVALID_INPUT', '倍速必须在 1 到 5 之间。', 2, ['speed']);
      if (options.chapter !== undefined && (!chaoxing || !/^\d+(?:\.\d+)*$/.test(options.chapter))) {
        throw new CliError('INVALID_INPUT', '--chapter 仅支持超星章节编号，如 2.1.2。', 2, ['chapter']);
      }
      if (!chaoxing && profile.scope.platform !== 'zhs' && !Number.isSafeInteger(speed)) throw new LearningError({ code: 'INVALID_INPUT', message: 'Yuketang and Xuetang speed must be an integer', retryAfterMs: null, operationId: null });
      if (profile.scope.platform === 'zhs' && speed > 1.5) throw new LearningError({ code: 'INVALID_INPUT', message: 'ZHS speed cannot exceed 1.5', retryAfterMs: null, operationId: null });
      const client = createLearningClient({ scope: profile.scope, runtime });
      try {
        if (output.mode.guided) {
          output.activity('正在检查登录…');
          const probe = await client.auth.probe({ signal: output.signal }).catch((error: unknown) => {
            trackException(output, error, { stage: 'auth.probe', recovered: true });
            if (error instanceof LearningError && ['AUTH_REQUIRED', 'AUTH_EXPIRED'].includes(error.data.code)) return { state: 'expired' as const };
            throw error;
          });
          if (probe.state === 'indeterminate') throw new LearningError({ ...probe.error, message: '暂时无法核验登录，请检查网络后重试。' });
          if (probe.state === 'expired') {
            if (!chaoxing) await output.message('请扫码登录，完成后继续选择课程。');
            output.assertActive();
            const session = chaoxing ? await loginToChaoxing(program, client, profile.name) : await loginWithQr(client, output, dataDir, profile.name, { variant: 'default' });
            output.set(null, '');
            if (!session.identityVerified) {
              output.assertActive();
              const verified = await client.auth.probe({ signal: output.signal });
              if (verified.state === 'indeterminate') throw new LearningError({ ...verified.error, message: '暂时无法核验登录，请检查网络后重试。' });
              if (verified.state !== 'valid') throw new CliError('AUTH_REQUIRED', '登录尚未完成，请重试。', 3);
            }
            await output.message(`已登录账号：${profile.name}`);
          }
        }
        output.assertActive();
        let title: string;
        let scopeLabel: string;
        let manualCount = 0;
        let incomplete = false;
        let resources: StudyResource[];
        const selectedKey = resourceKey ?? key;
        const cachedResource = selectedKey === undefined ? null : await runtime.state.get(resourceCacheKey(selectedKey));
        if (selectedKey !== undefined && (resourceKey !== undefined || cachedResource !== null)) {
          if (options.chapter !== undefined) throw new CliError('INVALID_INPUT', '请选择章节或单个资源，两者不能同时使用。', 2, ['chapter', 'resource']);
          const selected = await cachedStudyResource(runtime, selectedKey, profile.scope.profileId);
          title = await courseTitle(runtime, selected.ref.course);
          scopeLabel = '单个资源';
          resources = [selected];
          if (chaoxing) {
            const progress = unwrapResult(program, await client.catalog.progress(selected.ref, { signal: output.signal }));
            selected.maxPlaybackSpeed = progress.maxPlaybackSpeed;
          }
        } else {
          let course: CourseRef;
          if (key === undefined) {
            course = await chooseCourse(client, runtime, createPrompts(output.mode));
            run.processedArgs[0] = course.key;
          } else if (/^https:\/\//i.test(key)) course = await client.catalog.resolveCourse(key);
          else {
            const cachedCourse = await runtime.state.get(courseCacheKey(key));
            if (cachedCourse === null) throw new LearningError({ code: 'INVALID_INPUT', message: 'unknown course or resource; run courses and outline first', retryAfterMs: null, operationId: null });
            course = CourseSchema.parse(cachedCourse.value).ref;
          }
          if (course.scope.profileId !== profile.scope.profileId) throw new LearningError({ code: 'FORBIDDEN', message: 'course belongs to another profile', retryAfterMs: null, operationId: null });
          title = await courseTitle(runtime, course);
          scopeLabel = '整门课程';
          if (chaoxing) output.activity('正在读取超星章节和任务点…');
          const result = await client.catalog.outline(course, { signal: output.signal });
          const outline = result.value;
          if (outline.courseTitle) title = outline.courseTitle;
          await cacheResources(runtime, outline.roots);
          let nodes = outline.roots;
          if (chaoxing) {
            const chapters = nodes.flatMap(unit => unit.children);
            let chapter = options.chapter;
            if (chapter === undefined && !options.yes && output.mode.interactive) {
              const choices = chapters.filter(node => node.resources.length && /^\d+(?:\.\d+)*\s/.test(node.title));
              if (choices.length > 1) {
                const choice = String(await createPrompts(output.mode).ask({
                  name: 'chapter', message: '选择学习范围', initialValue: 'all',
                  options: [{ value: 'all', label: '整门课程的待完成章节' }, ...choices.map(node => ({
                    value: node.title.split(/\s/)[0]!, label: node.title,
                  }))],
                }));
                if (choice !== 'all') { chapter = choice; run.setOptionValueWithSource('chapter', chapter, 'prompt'); }
              }
            }
            if (chapter !== undefined) {
              nodes = chapters.filter(node => {
                const number = node.title.split(/\s/)[0];
                return number === chapter || number?.startsWith(chapter + '.');
              });
              if (!nodes.length) throw new CliError('INVALID_INPUT', '未找到该章节，请用 outline 查看章节编号。', 2, ['chapter']);
              scopeLabel = '章节 ' + chapter;
              const keys = new Set(nodes.flatMap(node => node.resources.map(resource => resource.ref.key)));
              const ids = new Set(nodes.map(node => node.id));
              result.warnings = result.warnings.filter(w =>
                (w.outlineNodeId === undefined || ids.has(w.outlineNodeId)) && (w.resourceKey === null || keys.has(w.resourceKey)));
            }
            manualCount = result.warnings.filter(w => w.code === 'MANUAL_DISCUSSION').length;
            incomplete = chapter === undefined ? outline.completeness !== 'complete' : result.warnings.some(w => w.code === 'INCOMPLETE_CHAPTER');
          }
          unwrapResult(program, result);
          resources = studyResources(nodes, profile.scope.platform === 'ykt' || chaoxing);
        }
        if (chaoxing && !resources.length) {
          if (manualCount || incomplete) throw new CliError('INTERACTION_REQUIRED', '所选范围没有可自动处理的任务点，请在章节页查看待办。', 3);
          printResult(program, { pending: 0 }, '所选范围没有待完成的视频或文档。');
          return;
        }
        if (resources.length === 0 || resources.some((resource) => resource.ref.course.scope.profileId !== profile.scope.profileId)) {
          throw new LearningError({ code: 'INVALID_INPUT', message: 'no study resources in this profile were selected', retryAfterMs: null, operationId: null });
        }
        const zhs = profile.scope.platform === 'zhs';
        const hike = zhs && resources.some(resource => resource.ref.native.kind === 'zhs-hike');
        if (hike && speed > 1.25) throw new LearningError({ code: 'INVALID_INPUT', message: 'ZHS hike speed cannot exceed 1.25', retryAfterMs: null, operationId: null });
        const limits = chaoxing ? resources.filter(r => r.kind === 'video').map(r => r.maxPlaybackSpeed ?? 1) : [];
        const choices = chaoxing ? chaoxingPlaybackSpeeds(limits) : null;
        if (choices) checkChaoxingSpeed(speed, choices);
        const maxSpeed = choices?.at(-1) ?? (hike ? 1.25 : zhs ? 1.5 : 5);
        const mixed = new Set(limits).size > 1;
        const settingFields: PromptField[] = [
          ...(choices?.length === 1 ? [] : [speedField(maxSpeed, choices, !zhs)]),
          { name: 'target', message: '目标进度（大于 0、不超过 1）', initialValue: '1', validate: value => Number(value) > 0 && Number(value) <= 1 ? undefined : '请输入有效的目标进度。' },
        ];
        const explicit = run.getOptionValueSource('speed') === 'cli' || run.getOptionValueSource('target') === 'cli';
        const canConfigure = !chaoxing || limits.length > 0;
        const interactiveRun = chaoxing && output.mode.interactive && !options.yes && !options.dryRun;
        if (output.mode.guided) {
          speed = maxSpeed;
          targetFraction = 1;
          const prompts = createPrompts(output.mode);
          const scopeGoal = scopeLabel === '整门课程' ? '完成整门课' : '完成本章';
          if (chaoxing) {
            await output.message([
              `${title} · ${scopeLabel}`,
              `视频：${limits.length} 个，文档：${resources.length - limits.length} 个`,
              ...(manualCount ? [`另有 ${manualCount} 个讨论需手动完成。`] : []),
              ...(incomplete ? ['部分任务点未能识别，请在章节页核对。'] : []),
            ].join('\n'));
          }
          let customized = false;
          for (;;) {
            const rate = mixed ? `逐个视频最高 ${speed} 倍速` : `${speed} 倍速`;
            const goal = targetFraction === 1 ? scopeGoal : `学到 ${Number((targetFraction * 100).toFixed(1))}%`;
            const choice = await prompts.ask({ name: 'preset', message: '开始学习', initialValue: 'start', options: [
              { value: 'start', label: canConfigure ? `按${customized ? '当前' : '默认'}设置开始（${rate}，${goal}）` : '开始处理文档' },
              ...(canConfigure ? [{ value: 'custom', label: '调整设置' }] : []),
            ] });
            if (choice === 'start') break;
            if (choices?.length !== 1) speed = Number(await prompts.ask({ ...settingFields[0]!, initialValue: String(speed) }));
            targetFraction = Number(await prompts.ask({ name: 'target', message: '目标进度（%）', initialValue: String(targetFraction * 100), validate: value => Number(value) > 0 && Number(value) <= 100 ? undefined : '请输入大于 0、不超过 100 的数字。' })) / 100;
            customized = true;
          }
          run.setOptionValueWithSource('speed', String(speed), 'prompt');
          run.setOptionValueWithSource('target', String(targetFraction), 'prompt');
        } else if (canConfigure && !explicit && (isWizard(program) || interactiveRun)) {
          const defaultLabel = chaoxing ? `默认配置（${mixed ? '逐个视频取最高档，至多 ' : ''}${maxSpeed}×，目标进度 100%）`
            : `默认配置（${maxSpeed} 倍速，${scopeLabel === '整门课程' ? '刷完整门课' : '完成这个资源'}）`;
          const preset = String(await createPrompts(output.mode).ask({ name: 'preset', message: '学习配置', options: [
            { value: 'default', label: defaultLabel },
            { value: 'custom', label: choices?.length === 1 ? '自定义视频目标进度（仅 1×）' : '自定义倍速和目标进度' },
          ], initialValue: 'default' }));
          if (preset === 'custom') await askDefaults(run, settingFields, true);
          else { run.setOptionValueWithSource('speed', String(maxSpeed), 'prompt'); run.setOptionValueWithSource('target', '1', 'prompt'); }
        } else {
          await askDefaults(run, settingFields, isWizard(program) && canConfigure);
        }
        if (run.getOptionValueSource('speed') === undefined && (!explicit || chaoxing)) run.setOptionValueWithSource('speed', String(maxSpeed), 'default');
        speed = Number(run.opts<{ speed?: string }>().speed ?? 1); targetFraction = Number(run.opts<{ target: string }>().target);
        const speedCounts = new Map<number, number>();
        for (const limit of limits) {
          const actual = Math.min(speed, limit);
          speedCounts.set(actual, (speedCounts.get(actual) ?? 0) + 1);
        }
        const speedSummary = [...speedCounts].sort(([a], [b]) => b - a).map(([rate, count]) => `${rate}× ${count} 个`);
        const videoCount = resources.filter(resource => resource.kind === 'video').length;
        const documentCount = resources.filter(resource => resource.kind === 'document').length;
        const otherCount = resources.length - videoCount - documentCount;
        output.activity(`正在核对 ${resources.length} 个资源的学习进度…`);
        const preview = await client.actions.prepare({ kind: 'study', resources: resources.map(resource => resource.ref), settings: { speed, targetFraction, questionMode: 'pause', maxDurationSeconds: 24 * 60 * 60 } }, { signal: output.signal });
        const skippedKeys = new Set(preview.warnings.filter(warning => warning.code === 'SKIPPED_UNKNOWN_DURATION').map(warning => warning.resourceKey));
        const skippedResources = resources.filter(resource => skippedKeys.has(resource.ref.key));
        const pendingSummary = skippedResources.length === 0 ? [] : [
          `暂不处理：${skippedResources.length} 个视频（未能读取时长）`,
          ...skippedResources.slice(0, 5).map(resource => `  · ${resource.title}`),
          ...(skippedResources.length > 5 ? [`  …另有 ${skippedResources.length - 5} 个`] : []),
          '请在官方网页播放后重试；这些视频尚未完成。',
        ];
        const summary = [
          `课程：${title}`,
          `账号：${profile.name}`,
          `范围：${scopeLabel}`,
          ...(videoCount > 0 ? [`视频：${videoCount} 个`] : []),
          ...(documentCount > 0 ? [`${chaoxing ? '文档' : '图文'}：${documentCount} 个`] : []),
          ...(manualCount > 0 ? [`需手动完成：${manualCount} 个讨论，不会自动发帖`] : []),
          ...(otherCount > 0 ? [`其他资源：${otherCount} 个`] : []),
          `本次可处理：${resources.length - skippedResources.length} / ${resources.length} 个资源`,
          ...pendingSummary,
          ...(!chaoxing || videoCount > 0 ? [
            `倍速：${speedSummary.length > 1 ? speedSummary.join('、') : speed + '×'}`,
            `目标进度：${Number((targetFraction * 100).toFixed(1))}%`,
          ] : []),
        ].join('\n');
        if (options.dryRun) {
          const data = chaoxing ? { ...preview, study: { title, scope: scopeLabel, videoCount, documentCount, manualCount, speed, speedCounts: Object.fromEntries(speedCounts), targetFraction, incomplete } } : preview;
          output.set(data, summary, 'preview');
          return;
        }
        output.set(preview, '', 'preview');
        if (output.mode.guided) { if (pendingSummary.length) await output.message(pendingSummary.join('\n')); }
        else await confirmAction(program, summary, options.yes);
        const execution = await executeAction(output, client, preview.id);
        if (execution.type !== 'job') throw new LearningError({ code: 'INTEGRITY', message: 'study action did not create a job', retryAfterMs: null, operationId: null });
        const job = await runJobForeground(client, runtime, execution.job.id, { study: { courseTitle: title, profileName: profile.name, speed, targetFraction } });
        if (job.status === 'uncertain') process.exitCode = 5;
        else if (job.status === 'partial' || job.status === 'succeeded' && (skippedResources.length > 0 || manualCount > 0 || incomplete)) process.exitCode = 4;
        else if (job.status !== 'succeeded') process.exitCode = 3;
        const reasons = [...new Set(job.items.flatMap((item) => item.state === 'needs-input' && item.message !== null ? [item.message] : []))];
        trackWorkflowEvent(output, {
          event: 'learning_run_completed',
          properties: { status: job.status, scope: scopeLabel === '单个资源' ? 'resource' : 'course', resource_count: resources.length, skipped_resource_count: skippedResources.length, speed, target_fraction: targetFraction },
        });
        printResult(program, job, [
          `课程：${title}`,
          `状态：${jobStates[job.status] ?? job.status}（${job.completed}/${job.total ?? '?'}）`,
          ...(output.mode.guided ? job.status === 'paused' ? ['可在「更多 → 任务记录」继续。'] : [] : [`任务 ID：${job.id}`]),
          ...pendingSummary,
          ...(manualCount > 0 ? [`另有 ${manualCount} 个讨论需手动完成。`] : []),
          ...reasons,
        ].join('\n'));
      } finally { await client.close(); }
    });
  });
}

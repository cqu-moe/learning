import { z } from 'zod';
import { md5Hex } from '../../crypto/md5.js';
import { LearningError } from '../../types/errors.js';
import type { ActionInput, ItemResult, Job, Progress, Receipt } from '../../types/models.js';
import type { ResourceRef } from '../../types/refs.js';
import type { SessionHttp } from '../../http/client.js';
import type { Clock } from '../../runtime/types.js';
import type { JobRunner } from '../../services/jobs.js';
import { cardUrl, fetchCard, invalid, protocol } from './catalog.js';
import type { ChaoxingCardDefaults, ChaoxingVideoCard, DocumentTask } from './catalog.js';

const CHAOXING_BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const CHAOXING_VIDEO_REFERER = 'https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=2025-0725-1842';

/** The selected rate is a ceiling. Videos with a lower limit use their own maximum. */
export function chaoxingPlaybackSpeeds(limits: readonly number[] = [2]): number[] {
  const max = Math.max(1, ...limits);
  return [0.75, 1, 1.25, 1.5, 2].filter(speed => speed <= max && (speed >= 1 || !limits.includes(1)));
}

export interface ChaoxingReportEncOptions {
  clazzId: string;
  userid: string;
  jobid: string;
  objectId: string;
  playingTime: number;
  duration: number;
}

export function chaoxingReportEnc(options: ChaoxingReportEncOptions): string {
  for (const value of [options.playingTime, options.duration]) {
    if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value)) throw invalid('Chaoxing progress time must be an integer');
  }
  return md5Hex(
    `[${options.clazzId}][${options.userid}][${options.jobid}][${options.objectId}]` +
    `[${options.playingTime * 1000}][d_yHJ!$pdA~5]` +
    `[${options.duration * 1000}][0_${options.duration}]`,
  );
}

export interface ChaoxingProgressUrlOptions extends ChaoxingReportEncOptions {
  cpi: string;
  dtoken: string;
  otherInfo: string;
  courseId: string;
  timestampMs: number;
  attDuration: number;
  attDurationEnc: string;
}

export function buildChaoxingProgressUrl(options: ChaoxingProgressUrlOptions): string {
  const enc = chaoxingReportEnc(options);
  const query = new URLSearchParams({
    clazzId: options.clazzId,
    playingTime: String(options.playingTime),
    duration: String(options.duration),
    clipTime: `0_${options.duration}`,
    objectId: options.objectId,
    otherInfo: options.otherInfo,
    courseId: options.courseId,
    jobid: options.jobid,
    userid: options.userid,
    isdrag: '3',
    view: 'pc',
    enc,
    rt: '0.9',
    dtype: 'Video',
    _t: String(options.timestampMs),
    attDuration: String(options.attDuration),
    attDurationEnc: options.attDurationEnc,
    courseEngineInfo: 'false',
  });
  return `https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/${options.cpi}/${encodeURIComponent(options.dtoken)}?${query.toString()}`;
}

type Observation = {
  defaults: ChaoxingCardDefaults;
  progress: Progress;
} & ({ kind: 'video'; video: ChaoxingVideoCard } | { kind: 'document'; document: DocumentTask });

async function observe(http: SessionHttp, clock: Clock, resource: ResourceRef, signal?: AbortSignal): Promise<Observation> {
  const native = resource.native;
  if (native.kind !== 'chaoxing' || resource.course.native.kind !== 'chaoxing' || native.task === 'discussion') {
    throw invalid('progress requires a Chaoxing video or document');
  }
  const card = await fetchCard(http, resource.course, native.knowledgeId, native.cardIndex, signal);
  const defaults = card.defaults;
  if (!defaults) throw protocol('requested task card is missing');
  const observedAtMs = clock.nowMs();
  if (native.task === 'document') {
    const document = card.documents?.find(item => item.property.objectid === native.objectId && item.jobid === native.jobid && item.mid === native.mid);
    if (!document) throw protocol('requested document is missing from its card');
    // The document viewer checks the matching job ID and the absence of a pending job flag.
    const done = document.isPassed ?? !document.job;
    return { kind: 'document', document, defaults, progress: {
      resource, observedAtMs, serverCompleted: done, serverFraction: done ? 1 : 0, serverSeconds: null, durationSeconds: null,
    } };
  }
  const video = card.videos.find(item => item.objectId === native.objectId && item.jobid === native.jobid && item.mid === native.mid);
  if (!video) throw protocol('requested video is missing from its card');
  const reportUrl = new URL(defaults.reportUrl);
  if (reportUrl.origin !== 'https://mooc1.chaoxing.com' || reportUrl.pathname !== `/mooc-ans/multimedia/log/a/${defaults.cpi}`) {
    throw protocol('card report URL is outside the allowlisted Chaoxing path');
  }
  const seconds = video.isPassed ? video.duration : video.serverSeconds ?? null;
  return { kind: 'video', video, defaults, progress: {
    resource, observedAtMs, serverCompleted: video.isPassed, serverSeconds: seconds, maxPlaybackSpeed: video.maxPlaybackSpeed,
    serverFraction: seconds === null ? null : seconds / video.duration, durationSeconds: video.duration,
  } };
}

export async function chaoxingReadProgress(http: SessionHttp, clock: Clock, resource: ResourceRef, signal?: AbortSignal): Promise<Progress> {
  return (await observe(http, clock, resource, signal)).progress;
}

const StatusSchema = z.object({
  status: z.literal('success'),
  dtoken: z.string().min(1),
  duration: z.number().refine(Number.isFinite).positive(),
}).passthrough();

async function readStatus(http: SessionHttp, video: Extract<Observation, { kind: 'video' }>, objectId: string, signal?: AbortSignal): Promise<{ dtoken: string; duration: number }> {
  const query = new URLSearchParams({ k: video.defaults.fid, flag: 'normal' });
  const response = await http.request({
    kind: 'read',
    method: 'GET',
    ...(signal ? { signal } : {}),
    url: `https://mooc1.chaoxing.com/ananas/status/${encodeURIComponent(objectId)}?${query.toString()}`,
    headers: {
      referer: CHAOXING_VIDEO_REFERER,
      'user-agent': CHAOXING_BROWSER_UA,
    },
  });
  if (response.status !== 200) throw protocol(`media status returned HTTP ${response.status}`);
  const parsed = StatusSchema.safeParse(await response.json());
  if (!parsed.success) throw protocol('media status is invalid');
  if (parsed.data.duration !== video.video.duration) throw protocol('media status duration differs from card duration');
  return parsed.data;
}

const ReportResponseSchema = z.object({
  isPassed: z.boolean(),
  videoTimeLimit: z.boolean(),
  hasJobLimit: z.boolean(),
}).passthrough();

const CursorSchema = z.object({
  resourceKey: z.string().min(1),
  seconds: z.number().int().nonnegative(),
  fraction: z.union([z.literal(0), z.literal(0.25), z.literal(0.5), z.literal(0.75)]).default(0),
  playbackSpeed: z.number().refine(speed => chaoxingPlaybackSpeeds().includes(speed)).default(1),
  sequence: z.number().int().positive(),
  lastReportAtMs: z.number().int().nonnegative(),
});

function parseCursor(raw: string | null) {
  if (raw === null) return null;
  try { return CursorSchema.parse(JSON.parse(raw)); }
  catch { throw protocol('invalid Chaoxing study checkpoint'); }
}

const documentAck = z.object({ status: z.boolean() });
const documentReferer = 'https://mooc1.chaoxing.com/ananas/modules/pdf/index.html?v=2026-1204-2000';

interface StudyInput {
  job: Job;
  action: Extract<ActionInput, { kind: 'study' }>;
  runner: JobRunner;
  http: SessionHttp;
  clock: Clock;
  userId: string | null;
}

export async function advanceChaoxingStudy(input: StudyInput & { clientStartedAtMs: number; signal?: AbortSignal }): Promise<Job> {
  const { job, action, runner, http, clock } = input;
  const next = action.resources.find(resource => !job.items.some(item => item.key === resource.key));
  if (!next) return runner.advance(job.id, async () => ({ completed: true }));
  const native = next.native;
  const course = next.course.native;
  if (native.kind !== 'chaoxing' || course.kind !== 'chaoxing' || native.task === 'discussion') throw invalid('invalid study resource');
  return runner.advance(job.id, async () => {
    const finish = (state: ItemResult['state'], message: string) => {
      const items: ItemResult[] = [...job.items, { key: next.key, state, message, artifacts: [] }];
      return { completed: items.length === action.resources.length, items, ...(state === 'needs-input' ? { status: 'needs-input' as const } : {}) };
    };
    const deadline = job.createdAtMs + action.settings.maxDurationSeconds * 1000;
    if (clock.nowMs() >= deadline) return finish('needs-input', '已到学习时限。');
    const observed = await observe(http, clock, next, input.signal).catch((error: unknown) => {
      if (error instanceof LearningError) return null;
      throw error;
    });
    if (input.signal?.aborted) { await runner.pause(job.id); return { completed: false }; }
    if (!observed) return finish('needs-input', '未能读取超星任务卡，请检查登录状态和章节访问权限。');
    const { progress, defaults } = observed;
    if (defaults.userid !== input.userId) return finish('needs-input', '超星任务卡与登录账号不一致。');
    if (progress.serverCompleted) return finish('succeeded', 'server completed');
    if (defaults.blocked || (observed.kind === 'video' && observed.video.requiresVerification)) {
      return finish('needs-input', '请在超星官方页面检查课程状态或完成验证。');
    }
    const playbackSpeed = observed.kind === 'video' ? Math.min(action.settings.speed, observed.video.maxPlaybackSpeed) : 1;
    if (observed.kind === 'video' && !chaoxingPlaybackSpeeds([observed.video.maxPlaybackSpeed]).includes(playbackSpeed)) {
      return finish('needs-input', '当前视频不支持所选倍速，请重新选择学习配置。');
    }
    await runner.emitProgress(job.id, next.key, progress.serverFraction, {
      title: observed.kind === 'video' ? observed.video.title : observed.document.property.name,
      ...(observed.kind === 'video' ? { playbackSpeed } : {}),
      durationSeconds: progress.durationSeconds, serverSeconds: progress.serverSeconds,
    });
    const previous = parseCursor((await runner.metadata(job.id)).cursor);
    const cursor = previous?.resourceKey === next.key ? previous : null;
    const sequence = (cursor?.sequence ?? 0) + 1;
    const operationId = `chaoxing-report:${job.id}:${next.key}:${sequence}`;
    let url: string;
    let referer: string;
    let seconds = 0;
    let fraction = 0;
    let target = 0;
    if (observed.kind === 'document') {
      const { jtoken, microTopicId } = observed.document;
      if (!jtoken) return finish('needs-input', '文档任务缺少有效凭据，请在超星页面查看。');
      const query = new URLSearchParams({ jobid: native.jobid, knowledgeid: native.knowledgeId, courseid: course.courseId,
        clazzid: course.clazzId, jtoken, checkMicroTopic: 'true', microTopicId: String(microTopicId ?? ''), courseEngineInfo: 'false' });
      url = 'https://mooc1.chaoxing.com/mooc-ans/job/document?' + query.toString();
      referer = documentReferer;
    } else {
      const { video } = observed;
      target = Math.ceil(video.duration * action.settings.targetFraction);
      const position = progress.serverSeconds ?? 0;
      if (position >= target && target < video.duration) return finish('succeeded', 'server target reached');
      // Only a scheduled, active wait can advance playback. Resume from the platform after suspension.
      const now = clock.nowMs();
      seconds = position;
      if (cursor && cursor.lastReportAtMs >= input.clientStartedAtMs &&
          job.status === 'waiting' && job.nextRunAtMs !== null && now >= job.nextRunAtMs && now - job.nextRunAtMs <= 5000) {
        // Credit only the scheduled interval, never time offline or a newly raised cap.
        const elapsedMs = Math.max(0, job.nextRunAtMs - cursor.lastReportAtMs);
        const quarters = Math.floor(elapsedMs * Math.min(cursor.playbackSpeed, playbackSpeed) / 250);
        const played = cursor.seconds + cursor.fraction + quarters / 4;
        const precise = Math.max(position, Math.min(target, played));
        seconds = Math.floor(precise);
        fraction = precise - seconds;
      }
      const status = await readStatus(http, observed, video.objectId, input.signal).catch(() => null);
      if (input.signal?.aborted) { await runner.pause(job.id); return { completed: false }; }
      if (!status) return finish('needs-input', '无法核对视频状态和时长，请在超星页面检查。');
      url = buildChaoxingProgressUrl({
        clazzId: course.clazzId, userid: defaults.userid, jobid: video.jobid, objectId: video.objectId,
        playingTime: seconds, duration: video.duration, cpi: defaults.cpi, dtoken: status.dtoken,
        otherInfo: video.otherInfo, courseId: course.courseId, timestampMs: clock.nowMs(),
        attDuration: video.duration, attDurationEnc: video.attDurationEnc,
      });
      referer = cardUrl(next.course, native.knowledgeId, native.cardIndex);
    }
    if ((await runner.get(job.id)).status !== 'running') return { completed: false };
    if (input.signal?.aborted) { await runner.pause(job.id); return { completed: false }; }
    const start = clock.nowMs();
    if (start >= deadline) return finish('needs-input', '已到学习时限。');
    await runner.setCursor(job.id, JSON.stringify({ resourceKey: next.key, seconds, fraction, playbackSpeed, sequence, lastReportAtMs: start }));
    await runner.setPendingOperation(job.id, operationId);
    try {
      const response = await http.request({ kind: 'write', method: 'GET', url, headers: { referer }, followRedirects: false });
      if (response.status !== 200) throw protocol('missing progress acknowledgement');
      const body = await response.json();
      if (observed.kind === 'video') {
        const ack = ReportResponseSchema.parse(body);
        if (ack.videoTimeLimit || ack.hasJobLimit) {
          await runner.setPendingOperation(job.id, null);
          return finish('needs-input', '超星要求人工处理学习限制，请查看官方页面。');
        }
        if (!ack.isPassed && seconds < target) {
          const wait = Math.min(defaults.reportTimeInterval * 1000, Math.ceil((target - seconds - fraction) * 1000 / playbackSpeed));
          await runner.setPendingOperation(job.id, null);
          return { completed: false, status: 'waiting' as const, nextRunAtMs: Math.min(deadline, start + wait) };
        }
      } else if (!documentAck.parse(body).status) {
        await runner.setPendingOperation(job.id, null);
        return finish('needs-input', '超星未接受文档任务，请在章节页处理。');
      }
      const after = await observe(http, clock, next);
      if (after.defaults.userid !== input.userId) throw protocol('Chaoxing identity changed');
      await runner.setPendingOperation(job.id, null);
      if (after.progress.serverCompleted) return finish('succeeded', 'server completed');
      if (observed.kind === 'video' && target < observed.video.duration && (after.progress.serverSeconds ?? 0) >= target) {
        return finish('succeeded', 'server target reached');
      }
      return finish('needs-input', '超星已响应，但任务卡尚未确认完成，请在章节页核对。');
    } catch {
      throw new LearningError({ code: 'UNCERTAIN', message: '超星上报结果未知，请先核对，勿重复发送。', retryAfterMs: null, operationId });
    }
  });
}

export async function reconcileChaoxingReport(input: StudyInput & { operationId: string }): Promise<Receipt> {
  const meta = await input.runner.metadata(input.job.id);
  const cursor = parseCursor(meta.cursor);
  if (meta.pendingOperationId !== input.operationId || cursor === null || input.job.status !== 'uncertain') {
    throw new LearningError({ code: 'PRECONDITION_CHANGED', message: 'job has no matching uncertain Chaoxing report', retryAfterMs: null, operationId: input.operationId });
  }
  const resource = input.action.resources.find((item) => item.key === cursor.resourceKey);
  if (resource === undefined) throw new LearningError({ code: 'INTEGRITY', message: 'Chaoxing cursor resource is missing', retryAfterMs: null, operationId: input.operationId });
  const observed = await observe(input.http, input.clock, resource);
  if (observed.defaults.userid !== input.userId) throw protocol('Chaoxing identity changed');
  if (!observed.progress.serverCompleted) {
    return { operationId: input.operationId, state: 'uncertain', message: 'server pass state is not visible; do not resend', result: { serverCompleted: false } };
  }
  await input.runner.confirmPendingAndPause(input.job.id, input.operationId);
  return { operationId: input.operationId, state: 'confirmed', message: 'Chaoxing pass state confirmed', result: { serverCompleted: true } };
}

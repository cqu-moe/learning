import { parse } from 'parse5';
import { z } from 'zod';
import type { Page, Warning, Result } from '../../types/errors.js';
import { LearningError } from '../../types/errors.js';
import type { Course, Outline, OutlineNode, Resource } from '../../types/models.js';
import type { CourseRef, Scope } from '../../types/refs.js';
import { keyOfCourse, keyOfResource } from '../../types/refs.js';
import type { SessionHttp } from '../../http/client.js';

const MAX_CARD_INDEX = 5;

export interface ChaoxingCourseIds {
  courseId: string;
  clazzId: string;
  cpi: string;
}

export function parseChaoxingCourseUrl(url: string): ChaoxingCourseIds {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid('course must be an HTTPS URL');
  }
  if (parsed.username || parsed.password || ![
    'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu',
    'https://mooc1.chaoxing.com/visit/stucoursemiddle',
  ].includes(parsed.origin + parsed.pathname)) {
    throw invalid('course URL host/path is not Chaoxing mooc2');
  }
  const raw = {
    courseId: parsed.searchParams.get('courseid') ?? parsed.searchParams.get('courseId'),
    clazzId: parsed.searchParams.get('clazzid') ?? parsed.searchParams.get('clazzId'),
    cpi: parsed.searchParams.get('cpi'),
  };
  const ids = {
    courseId: raw.courseId ?? '',
    clazzId: raw.clazzId ?? '',
    cpi: raw.cpi ?? '',
  };
  if (!Object.values(ids).every((value) => /^[1-9]\d*$/.test(value) && Number(value) <= Number.MAX_SAFE_INTEGER)) {
    throw invalid('course URL needs valid courseId, clazzId, and cpi');
  }
  return ids;
}

export function chaoxingCourseRef(scope: Scope, url: string): CourseRef {
  const ids = parseChaoxingCourseUrl(url);
  const native = { kind: 'chaoxing' as const, ...ids };
  return { scope, key: keyOfCourse({ scope, key: 'pending', native }), native };
}

interface ElementNode {
  nodeName: string;
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: Array<ElementNode | { nodeName: string; value?: string }>;
}

function isElement(node: unknown): node is ElementNode {
  return typeof node === 'object' && node !== null && 'tagName' in node && 'attrs' in node;
}

function attr(node: ElementNode, name: string): string | null {
  return node.attrs?.find((item) => item.name === name)?.value ?? null;
}

function classes(node: ElementNode): string[] {
  return (attr(node, 'class') ?? '').split(/\s+/).filter(Boolean);
}

function descendants(node: ElementNode): ElementNode[] {
  return (node.childNodes ?? []).filter(isElement).flatMap((child) => [child, ...descendants(child)]);
}

function elementText(node: ElementNode): string {
  return (node.childNodes ?? [])
    .flatMap((child) => (isElement(child) ? [elementText(child)] : 'value' in child && typeof child.value === 'string' ? [child.value] : []))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function checkPage(status: number, html: string): void {
  if (status === 401 || /passport2\.chaoxing\.com\/login|请登录/i.test(html)) throw authRequired();
  if (status !== 200) throw protocol(`Chaoxing returned HTTP ${status}`);
}

export async function chaoxingCourses(http: SessionHttp, scope: Scope): Promise<Page<Course>> {
  const response = await http.request({
    kind: 'read', method: 'POST', url: 'https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-requested-with': 'XMLHttpRequest' },
    body: new URLSearchParams({ courseType: '1', courseFolderId: '0', query: '', pageHeader: '-1', single: '0',
      superstarClass: '0', isFirefly: '0', courseLevelLabelId: '0', fid: '', from: '' }).toString(),
  });
  const html = await response.text();
  checkPage(response.status, html);
  const list = descendants(parse(html) as unknown as ElementNode).find(node => attr(node, 'id') === 'courseList');
  if (!list) throw protocol('Chaoxing student course list is missing');
  const nodes = descendants(list);
  const courses = new Map<string, Course>();
  for (const anchor of nodes.filter(node => node.tagName === 'a')) {
    const label = descendants(anchor).find(node => classes(node).includes('course-name'));
    const url = attr(anchor, 'href');
    if (!label || !url) continue;
    const title = elementText(label);
    if (!title || !url.startsWith('https://mooc1.chaoxing.com/visit/stucoursemiddle?')) continue;
    const ref = chaoxingCourseRef(scope, url);
    courses.set(ref.key, { ref, title, system: 'chaoxing-mooc', teachers: [], term: null, locked: null });
  }
  const count = nodes.filter(node => classes(node).includes('course')).length;
  const partial = count !== courses.size || nodes.some(node => attr(node, 'onclick')?.includes('intoFolder('));
  return { items: [...courses.values()], nextCursor: null, completeness: partial ? 'unknown' : 'complete',
    warnings: partial ? [{ code: 'INCOMPLETE_COURSES', message: '仅展示可识别的超星课程，其他课程可粘贴章节页链接。', resourceKey: null }] : [] };
}

export interface ChaoxingOutlineKnowledge {
  knowledgeId: string;
  title: string;
  jobCount: number;
}

export interface ChaoxingOutlineUnit {
  title: string;
  children: ChaoxingOutlineKnowledge[];
}

export function parseChaoxingOutlineHtml(html: string): ChaoxingOutlineUnit[] {
  const document = parse(html);
  const units = descendants(document as unknown as ElementNode).filter((node) => classes(node).includes('chapter_unit'));
  const result: ChaoxingOutlineUnit[] = [];
  for (const unit of units) {
    const unitFolder = descendants(unit).find((node) => classes(node).includes('catalog_title'));
    const unitTitle = unitFolder === undefined
      ? undefined
      : descendants(unitFolder).find((node) => classes(node).includes('clicktitle'));
    const title = unitTitle === undefined ? '' : elementText(unitTitle);
    const children: ChaoxingOutlineKnowledge[] = [];
    for (const item of descendants(unit)) {
      const id = attr(item, 'id') ?? '';
      if (item.tagName !== 'div' || !/^cur[1-9]\d*$/.test(id)) continue;
      const knowledgeId = id.slice(3);
      const titleLink = descendants(item).find((node) => node.tagName === 'a' && classes(node).includes('clicktitle'));
      const jobRaw = descendants(item).find((node) => classes(node).includes('knowledgeJobCount'));
      const jobCount = jobRaw === undefined ? 0 : Number(attr(jobRaw, 'value') ?? 0);
      if (!/^[1-9]\d*$/.test(knowledgeId) || !Number.isSafeInteger(jobCount) || jobCount < 0) {
        throw protocol('outline contains an invalid knowledge node');
      }
      const knowledgeTitle = titleLink === undefined ? '' : elementText(titleLink);
      if (knowledgeTitle === '') throw protocol('outline knowledge node has no title');
      children.push({ knowledgeId, title: knowledgeTitle, jobCount });
    }
    if (title === '') throw protocol('outline unit has no title');
    result.push({ title, children });
  }
  if (result.length === 0) throw protocol('outline has no chapter units');
  return result;
}

// Video module index.js and videojs-ext, 2026-12. A school may override the
// task toggle (2 means inherit). Only expose enabled rates on known menus.
const speedToggle = z.union([z.literal(0), z.literal(1), z.literal('0'), z.literal('1')]);
const DefaultsSchema = z.object({
  schooldoublespeed: z.union([speedToggle, z.literal(2), z.literal('2')]).optional(),
  cFid: z.union([z.string(), z.number().int()]).optional(),
  courseid: z.number().int().positive().optional(),
  clazzId: z.number().int().positive().optional(),
  knowledgeid: z.number().int().positive().optional(),
  isFiled: z.number().optional(),
  state: z.number().optional(),
  fid: z.string().min(1),
  userid: z.string().regex(/^[1-9]\d*$/),
  cpi: z.union([z.string().regex(/^[1-9]\d*$/), z.number().refine(Number.isSafeInteger).positive()]),
  reportUrl: z.string().url(),
  reportTimeInterval: z.number().refine(Number.isSafeInteger).positive(),
});

const VideoAttachmentSchema = z.object({
  type: z.literal('video'),
  job: z.boolean().optional(),
  playTime: z.number().nonnegative().optional(),
  headOffset: z.number().nonnegative().optional(),
  randomFaceCaptureTimeList: z.array(z.unknown()).optional(),
  otherInfo: z.string().min(1),
  mid: z.string().min(1),
  jobid: z.string().min(1),
  attDurationEnc: z.string().min(1),
  attDuration: z.number().int().positive(),
  objectId: z.string().min(1),
  property: z.object({
    name: z.string().min(1),
    doublespeed: speedToggle.optional(),
  }).passthrough(),
  isPassed: z.boolean().optional().default(false),
}).passthrough();

const DocumentSchema = z.object({
  type: z.literal('document'), mid: z.string().min(1), jobid: z.string().min(1),
  job: z.boolean().optional(), isPassed: z.boolean().optional(), jtoken: z.string().min(1).optional(),
  microTopicId: z.union([z.string(), z.number().int()]).optional(),
  property: z.object({ name: z.string().min(1), objectid: z.string().min(1) }),
});
export type DocumentTask = z.infer<typeof DocumentSchema>;
const DiscussionSchema = z.object({
  job: z.boolean(),
  mid: z.string().min(1), jobid: z.string().min(1),
  property: z.object({ module: z.literal('insertbbs'), title: z.string().min(1) }),
});
type DiscussionTask = z.infer<typeof DiscussionSchema>;

const CardSchema = z.object({
  control: z.boolean().optional(),
  coursename: z.string().optional(),
  attachments: z.array(z.unknown()),
  defaults: DefaultsSchema,
  knowledgename: z.string(),
}).passthrough();

export interface ChaoxingVideoCard {
  maxPlaybackSpeed: number;
  otherInfo: string;
  mid: string;
  jobid: string;
  attDurationEnc: string;
  duration: number;
  objectId: string;
  title: string;
  isPassed: boolean;
  serverSeconds?: number;
  requiresVerification?: boolean;
}

export interface ChaoxingCardDefaults {
  fid: string;
  userid: string;
  cpi: string;
  reportUrl: string;
  reportTimeInterval: number;
  blocked?: boolean;
}

export interface ChaoxingCard {
  title: string;
  videos: ChaoxingVideoCard[];
  documents?: DocumentTask[];
  discussions?: DiscussionTask[];
  courseTitle?: string;
  defaults: ChaoxingCardDefaults | null;
}

function balancedJsonObject(text: string, from: number): unknown {
  const start = from;
  if (text[start] !== '{') throw protocol('card mArg is not a JSON object');
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '\\') index += 1;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1)) as unknown;
        } catch {
          throw protocol('card mArg JSON is invalid');
        }
      }
    }
  }
  throw protocol('card mArg is truncated');
}

export function parseChaoxingCardsHtml(html: string, expected?: ChaoxingCourseIds & { knowledgeId: string }): ChaoxingCard {
  const assignment = [...html.matchAll(/\bmArg\s*=\s*(?!=)/g)].at(-1);
  if (!assignment) throw protocol('card mArg is missing');
  const start = assignment.index + assignment[0].length;
  if (/^(?:""|\$mArg)\s*;/.test(html.slice(start, start + 24))) return { title: '', videos: [], defaults: null };
  const result = CardSchema.safeParse(balancedJsonObject(html, start));
  if (!result.success) throw protocol('invalid Chaoxing card');
  const parsed = result.data;
  const d = parsed.defaults;
  if (expected && (String(d.cpi) !== expected.cpi ||
    (d.courseid !== undefined && String(d.courseid) !== expected.courseId) ||
    (d.clazzId !== undefined && String(d.clazzId) !== expected.clazzId) ||
    (d.knowledgeid !== undefined && String(d.knowledgeid) !== expected.knowledgeId))) {
    throw protocol('card belongs to a different course or chapter');
  }
  const videos: ChaoxingVideoCard[] = [];
  const documents: DocumentTask[] = [];
  const discussions: DiscussionTask[] = [];
  for (const attachment of parsed.attachments) {
    const doc = DocumentSchema.safeParse(attachment);
    if (doc.success) { documents.push(doc.data); continue; }
    const discussion = DiscussionSchema.safeParse(attachment);
    if (discussion.success && discussion.data.job) { discussions.push(discussion.data); continue; }
    const video = VideoAttachmentSchema.safeParse(attachment);
    if (!video.success) {
      if ((attachment as { type?: unknown } | null)?.type === 'video') throw protocol('video attachment is incomplete');
      continue;
    }
    if (video.data.job === false && !video.data.isPassed) continue;
    const school = d.schooldoublespeed;
    const enabled = school === undefined || Number(school) === 2
      ? Number(video.data.property.doublespeed) === 1
      : Number(school) === 1;
    videos.push({
      maxPlaybackSpeed: !enabled ? 1 : String(d.cFid) === '259036' ? 1.5 : 2,
      otherInfo: video.data.otherInfo.split('&', 1)[0] ?? video.data.otherInfo,
      mid: video.data.mid,
      jobid: video.data.jobid,
      attDurationEnc: video.data.attDurationEnc,
      duration: video.data.attDuration,
      objectId: video.data.objectId,
      title: video.data.property.name,
      isPassed: video.data.isPassed,
      ...(video.data.randomFaceCaptureTimeList?.length ? { requiresVerification: true } : {}),
      ...(video.data.playTime !== undefined || video.data.headOffset !== undefined
        ? { serverSeconds: Math.min(video.data.attDuration, Math.floor((video.data.playTime ?? video.data.headOffset ?? 0) / 1000)) } : {}),
    });
  }
  return {
    title: parsed.knowledgename,
    videos,
    ...(documents.length ? { documents } : {}),
    ...(discussions.length ? { discussions } : {}),
    ...(parsed.coursename ? { courseTitle: parsed.coursename } : {}),
    defaults: {
      ...(parsed.control === false || d.isFiled === 1 || d.state === 1 ? { blocked: true } : {}),
      fid: parsed.defaults.fid,
      userid: parsed.defaults.userid,
      cpi: String(parsed.defaults.cpi),
      reportUrl: parsed.defaults.reportUrl,
      reportTimeInterval: parsed.defaults.reportTimeInterval,
    },
  };
}

export function cardUrl(course: CourseRef, knowledgeId: string, index: number): string {
  if (course.native.kind !== 'chaoxing') throw invalid('course is not a Chaoxing course');
  const query = new URLSearchParams({
    clazzid: course.native.clazzId,
    courseid: course.native.courseId,
    knowledgeid: knowledgeId,
    num: String(index),
    ut: 's',
    cpi: course.native.cpi,
    v: '2025-0424-1038-3',
    mooc2: '1',
  });
  return `https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?${query.toString()}`;
}

export async function fetchCard(http: SessionHttp, course: CourseRef, knowledgeId: string, index: number, signal?: AbortSignal): Promise<ChaoxingCard> {
  const response = await http.request({ kind: 'read', method: 'GET', url: cardUrl(course, knowledgeId, index), ...(signal ? { signal } : {}) });
  const html = await response.text();
  checkPage(response.status, html);
  if (course.native.kind !== 'chaoxing') throw invalid('course is not a Chaoxing course');
  return parseChaoxingCardsHtml(html, { ...course.native, knowledgeId });
}

export async function chaoxingOutline(http: SessionHttp, ref: CourseRef, signal?: AbortSignal): Promise<Result<Outline>> {
  if (ref.native.kind !== 'chaoxing') throw invalid('outline requires a Chaoxing course');
  const query = new URLSearchParams({
    courseid: ref.native.courseId,
    clazzid: ref.native.clazzId,
    cpi: ref.native.cpi,
    ut: 's',
  });
  const response = await http.request({
    kind: 'read',
    method: 'GET',
    ...(signal ? { signal } : {}),
    url: `https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?${query.toString()}`,
  });
  const html = await response.text();
  checkPage(response.status, html);
  const warnings: Warning[] = [];
  const units = parseChaoxingOutlineHtml(html);
  const roots: OutlineNode[] = [];
  let courseTitle: string | undefined;
  let order = 0;
  let complete = true;
  for (const [unitIndex, unit] of units.entries()) {
    const children: OutlineNode[] = [];
    for (const knowledge of unit.children) {
      const outlineNodeId = `chaoxing:${unitIndex}:${knowledge.knowledgeId}`;
      const resources: Resource[] = [];
      if (knowledge.jobCount > 0) {
        for (let index = 0; index <= MAX_CARD_INDEX; index += 1) {
          const card = await fetchCard(http, ref, knowledge.knowledgeId, index, signal);
          if (card.defaults === null) break;
          courseTitle ??= card.courseTitle;
          const add = (task: 'video' | 'document' | 'discussion', objectId: string | null, mid: string, jobid: string, title: string, durationSeconds: number | null, maxPlaybackSpeed?: number) => {
            const native = { kind: 'chaoxing' as const, knowledgeId: knowledge.knowledgeId, cardIndex: index,
              objectId, jobid, mid, task };
            const key = keyOfResource({ course: ref, key: 'pending', native });
            resources.push({ ref: { course: ref, key, native }, title, kind: task,
              ...(maxPlaybackSpeed === undefined ? {} : { maxPlaybackSpeed }),
              path: [unit.title, knowledge.title, card.title], order: order++, durationSeconds, locked: card.defaults?.blocked ?? null });
            if (task === 'discussion') warnings.push({ code: 'MANUAL_DISCUSSION', resourceKey: key, message: `${knowledge.title} 的讨论需手动完成：${title}` });
          };
          for (const v of card.videos) if (!v.isPassed) add('video', v.objectId, v.mid, v.jobid, v.title, v.duration, v.maxPlaybackSpeed);
          for (const doc of card.documents ?? []) if (doc.job && !doc.isPassed) add('document', doc.property.objectid, doc.mid, doc.jobid, doc.property.name, null);
          for (const bbs of card.discussions ?? []) add('discussion', null, bbs.mid, bbs.jobid, bbs.property.title, null);
        }
      }
      if (resources.length !== knowledge.jobCount) {
        complete = false;
        warnings.push({ code: 'INCOMPLETE_CHAPTER', resourceKey: null, outlineNodeId,
          message: `${knowledge.title} 显示 ${knowledge.jobCount} 个待完成任务点，识别出 ${resources.length} 个，请在章节页核对。` });
      }
      children.push({
        id: outlineNodeId,
        title: knowledge.title,
        children: [],
        resources,
      });
    }
    roots.push({ id: `chaoxing-unit:${unitIndex}`, title: unit.title, children, resources: [] });
  }
  return { value: { course: ref, roots, ...(courseTitle ? { courseTitle } : {}), completeness: complete ? 'complete' : 'unknown' }, warnings };
}

export function invalid(message: string): LearningError {
  return new LearningError({ code: 'INVALID_INPUT', message, retryAfterMs: null, operationId: null });
}

export function protocol(message: string): LearningError {
  return new LearningError({ code: 'PROTOCOL', message, retryAfterMs: null, operationId: null });
}

function authRequired(): LearningError {
  return new LearningError({ code: 'AUTH_REQUIRED', message: 'Chaoxing login is required', retryAfterMs: null, operationId: null });
}

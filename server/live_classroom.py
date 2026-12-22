"""App-owned tools, photo context, and receipts for native voice classrooms."""

import asyncio
from collections import OrderedDict
import html
import time

from .classroom_runtime import ClassroomRuntime
from .curriculum_map import teaching_references, detect_subject
from .diagnostics import report_failure
from .lesson import apply_lesson, empty_lesson, lesson_state, validate_lesson
from .photo_context import current_observation, photo_excerpt, photo_reference, read_photo_observation, stamp_observation
from .providers import ProviderError
from .tutor import validate_student_output, validate_visible_text
from .work_lifecycle import CURRENT_WORK
from .teaching_context import practice_context
from .teaching_cards import teaching_cards
from .learning_practice import ASSISTANCE, PHASES, ATTEMPT_FIELDS, validate_attempt


def tool(name, description, properties=None, required=None):
    return {'name': name, 'description': description,
            'inputSchema': {'type': 'object', 'additionalProperties': False,
                'properties': properties or {}, 'required': required or []}}


VERSION = {'context_version': {'type': 'string'}}
READ_ONLY_TOOLS = {'get_lesson_context', 'get_photo_observation'}
BACKGROUND_PHOTO_REUSE_SECONDS = 10

HOMEWORK_TASK_SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'properties': {
        'id': {'type': 'string', 'description': '簡短英數字、底線或連字號識別碼，例如 math-1、english-worksheet（1-40 字元）。'},
        'title': {'type': 'string', 'description': '學生可讀的作業項目名稱。'},
        'status': {'type': 'string', 'enum': ['todo', 'done']},
        'evidence_quote': {'type': 'string', 'description': '標記 done 時必須引用本次學生原話；todo 時可留空。'},
    },
    'required': ['id', 'title', 'status', 'evidence_quote'],
}
HOMEWORK_LESSON_TOOL_SCHEMA = {
    'type': 'object', 'additionalProperties': False,
    'properties': {
        'tasks': {'type': 'array', 'items': HOMEWORK_TASK_SCHEMA},
        'confirmation_quote': {'type': 'string', 'description': '學生明確確認清單時填入本次原話；尚未確認留空。'},
        'signal': {'type': 'string', 'enum': ['none', 'completed_step', 'repeated_correction']},
        'focus': {'type': 'string'},
        'confidence': {'type': 'string', 'enum': ['low', 'high']},
    },
    'required': ['tasks', 'confirmation_quote'],
}
ATTEMPT_DESCRIPTIONS = {
    'subject': '科目，例如 數學、國語文、英語文。',
    'concept': '本次練習的核心概念名稱。',
    'question': '本次讓學生作答的題目內容。',
    'response': '必須引用本次學生實際文字或語音轉錄原話。',
    'assistance': '本次作答時的協助程度：none/read_prompt/hint/worked_example/full_solution。',
    'phase': '檢查階段：initial/practice/immediate_check/delayed_check（delayed_check 須跨堂且相隔至少一天並填 previous_attempt_id）。',
    'previous_attempt_id': '關聯前一次練習紀錄的 id；無關聯時留空字串。',
    'answer_basis': '核對依據說明，不自動判定學生已掌握。',
}

ATTEMPT_PROPERTIES = {
    key: {'type': 'string', 'description': ATTEMPT_DESCRIPTIONS[key]} for key in ATTEMPT_FIELDS
}
ATTEMPT_PROPERTIES['assistance']['enum'] = list(ASSISTANCE)
ATTEMPT_PROPERTIES['phase']['enum'] = list(PHASES)

TOOLS = [
    tool('get_lesson_context', '取得正式課程、版本、最新照片索引、說話者及本次原話；修改前必須取得。'),
    tool('get_photo_observation', '依目前課堂提供的照片索引，讀取已提交的照片觀察短文。',
         {'ref': {'type': 'string', 'description': 'context.photo.ref 的 obs:// 索引。'}}, ['ref']),
    tool('inspect_homework_photo', '請獨立看圖模型核對目前照片或補拍新照片，只有文字回傳；看到模糊、截斷、翻頁或孩子改完字時使用。',
         {'question': {'type': 'string', 'description': '要看圖模型特別核對的題目或細節，用自然語言描述。'},
          'fresh': {'type': 'boolean', 'description': '是否先透過相機補拍最新照片再辨識。'}}, ['question', 'fresh']),
    tool('update_whiteboard', '真的更新白板後才能向學生說更新完成；只寫學生要看的內容。',
         {**VERSION, 'capture_id': {'type': 'string', 'description': '本回合讀過照片後寫白板須填 context.photo.capture_id，未讀照片或收起時留空。'},
          'lines': {'type': 'array', 'items': {'type': 'string'}, 'description': '純文字步驟清單；若同時提供 html 則以 html 為主。'},
          'photo_ref': {'type': 'string', 'description': '本回合讀過照片後寫白板須填該次 obs:// 引用，未讀照片或收起時可留空。'},
          'html': {'type':'string','description':'選填；需要圖形、表格、互動或圖片時使用隔離白板的內嵌 HTML/CSS/JS/SVG，也可直接嵌入公開 https:// 教學圖片（<img src="https://..." alt="...">），無須全部手繪；不可存取本機檔案或父視窗。'},
          'close': {'type': 'boolean', 'description': '是否收起白板；單純關閉白板時設為 true 並將 lines 設為 []。'}}, ['context_version', 'capture_id', 'lines', 'close']),
    tool('update_homework_plan', '提交畫面作業清單；完成與確認引用本次原話，不能以照片推定完成。',
         {**VERSION, 'lesson': HOMEWORK_LESSON_TOOL_SCHEMA}, ['context_version', 'lesson']),
    tool('set_teaching_interaction', '依學生原話設定先聽完或恢復教學，不因沉默恢復。',
         {**VERSION, 'mode': {'type': 'string', 'enum': ['normal', 'listening', 'closing']},
          'quote': {'type': 'string', 'description': '引用本次原話作為切換依據。'}}, ['context_version', 'mode', 'quote']),
    tool('record_learning_help', '保存本次明確求助的課綱證據；只用 context 的候選 code 和本次原話。',
         {**VERSION, 'code': {'type': 'string'}, 'quote': {'type': 'string'}, 'reason': {'type': 'string'}},
         ['context_version', 'code', 'quote', 'reason']),
    tool('record_learning_attempt', '家長啟用短檢查（practice_checks.enabled=true）且說話者為 student 時，保存本次學生作答供家長核對；不自動判對錯或掌握。',
         {**VERSION, **ATTEMPT_PROPERTIES}, ['context_version', *ATTEMPT_FIELDS]),
]


class LiveClassroomRuntime(ClassroomRuntime):
    def __init__(self, session, teacher, observer, emit, persist, photo_workspace=None):
        super().__init__(session, teacher, observer, emit, persist, photo_workspace)
        self.tool_lock = asyncio.Lock()
        self.receipts = OrderedDict()
        self.latest_user = ''
        self.speaker_epoch = 0
        self.photo_update_task = None
        self.photo_update_pending = False
        self.photo_updates_closed = False
        self.published_photo = None

    def on_speaker_change(self):
        super().on_speaker_change()
        self.speaker_epoch += 1
        self.latest_user = ''

    def same_speaker(self, speaker, epoch):
        return speaker == self.session.input_speaker and epoch == self.speaker_epoch

    def remember_typed_text(self, text, speaker):
        entry = {'role': 'user', 'text': text, 'speaker': speaker}
        self.session.heard_history.append(entry)
        self.session.heard_history = self.session.heard_history[-60:]
        self.session.native_history.append({**entry, 'delivery': 'typed_text', 'playback_verified': False})
        self.session.native_history = self.session.native_history[-30:]
        self.persist('student_utterance', {'text': text, 'speaker': speaker, 'source': 'typed_text'})

    def defer_background_observation(self):
        # Independent vision may complete while the teacher is using its own session.
        return False

    def current_photo(self):
        return current_observation(self.session, self.frame, self.camera_epoch)

    def context(self, work=None, learning=None):
        observation = self.current_photo()
        text = work.request if work else self.latest_user
        refs = teaching_references(self.session.grade, text, self.session.notes, self.session.tasks,
            [observation.get('text','')] if observation else None)
        reviewed = self.session.reviewed_teaching_cards
        cards = teaching_cards(self.session.grade, text, allowed_ids=reviewed)
        if not cards and not detect_subject(text):
            cards = (teaching_cards(self.session.grade, ' '.join(r['summary'][:220] for r in refs), allowed_ids=reviewed)
                     or teaching_cards(self.session.grade, self.session.notes, allowed_ids=reviewed))
        practice_checks = (learning['practice_checks'] if learning is not None
                           else practice_context(self.session))
        newer_capture_pending = bool(
            observation and self.frame
            and self.frame.get('camera_epoch') == self.camera_epoch
            and self.frame.get('id') != observation.get('capture_id')
        )
        return {'context_version': f'{self.session.generation}:{self.session.direction_revision}:{self.session.plan_revision}',
            'lesson': lesson_state(self.session), 'interaction_mode': self.session.interaction_mode,
            'speaker': work.speaker if work else self.session.input_speaker,
            'current_utterance': text, 'capture_id': observation['capture_id'] if observation else '',
            'photo': photo_reference(observation),
            'newer_capture_pending': newer_capture_pending,
            'practice_checks': practice_checks,
            'teaching_cards': [{**card,'review':'parent_confirmed_for_this_student'} for card in cards],
            'curriculum_candidates': [{'code': r['code'], 'subject': r['subject'],
                'label': r['summary'][:120], 'page': r['page'],
                'source_title':r.get('source_title',''), 'source_url':r.get('source_url',''),
                'extraction':r.get('quality','automatic_unreviewed'),
                'basis':'自動擷取候選，未逐條人工核對；不是課本答案或實際進度。',
                'prerequisite':r.get('prerequisite',False)} for r in refs]}

    async def sync_context(self):
        """Adapters may refresh authoritative background without creating a teaching reply."""

    def prepare_observation(self, frame, observation):
        return stamp_observation(frame, observation)

    async def observe_natural(self, frame, *args, selected=False, **kwargs):
        result = await super().observe_natural(frame, *args, selected=selected, **kwargs)
        if result and CURRENT_WORK.get() is None:
            if selected or not self.frame or frame['id'] == self.frame['id']:
                self.queue_photo_update()
        return result

    def queue_photo_update(self):
        if self.photo_updates_closed or not self.session.active:
            return
        self.photo_update_pending = True
        if self.photo_update_task is None or self.photo_update_task.done():
            # Photo state belongs to the classroom, not the requesting turn.
            token = CURRENT_WORK.set(None)
            try:
                self.photo_update_task = asyncio.create_task(self.publish_photo_updates())
            finally:
                CURRENT_WORK.reset(token)

    async def publish_photo_updates(self):
        try:
            while self.photo_update_pending and self.session.active and not self.photo_updates_closed:
                self.photo_update_pending = False
                photo = photo_reference(self.current_photo())
                if photo != self.published_photo:
                    self.published_photo = photo
                    await self.send({'type': 'photo_observation_ready' if photo else 'photo_observation_withdrawn',
                                     'photo': photo})
                if not self.photo_update_pending:
                    await self.sync_photo_reference(photo)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            report_failure('publish_photo_updates', error)

    async def sync_photo_reference(self, photo):
        """Give the active voice adapter the current short reference, or its withdrawal."""

    def accept_frame(self, *args, **kwargs):
        accepted = super().accept_frame(*args, **kwargs)
        if accepted and self.current_photo() is None:
            self.queue_photo_update()
        return accepted

    def accept_background_frame(self, image, capture_meta):
        task = self.observations.task
        if self.directed_inspections or (task and not task.done()):
            return False
        photo = self.current_photo()
        if photo and time.monotonic() - photo['recognized_monotonic'] < BACKGROUND_PHOTO_REUSE_SECONDS:
            return False
        return self.accept_frame(image, capture_meta=capture_meta)

    def set_camera(self, enabled, preserve_photo=False):
        super().set_camera(enabled, preserve_photo)
        self.queue_photo_update()

    def withdraw_observation(self):
        super().withdraw_observation()
        self.queue_photo_update()

    async def update_lesson(self, action, task_id=None):
        await super().update_lesson(action, task_id)
        self.queue_photo_update()

    async def close_photo_updates(self):
        self.photo_updates_closed = True
        if self.photo_update_task:
            self.photo_update_task.cancel()
            await asyncio.gather(self.photo_update_task, return_exceptions=True)

    async def close(self):
        if not self.photo_updates_closed:
            await self.close_photo_updates()
        return await super().close()

    async def dispatch_tool(self, key, work, name, args):
        """Apply a proposal after the adapter has acquired tool_lock and verified the turn."""
        _, turn_id, call_id = key
        cacheable = all(isinstance(part, str) and part for part in key)
        success, data = False, {'committed': False, 'reason': '操作已過期或欄位無效，請重新核對。'}
        read_only = isinstance(name, str) and name in READ_ONLY_TOOLS
        if (not self.photo_updates_closed and work and work.session is self.session
                and work.source_id == turn_id and work.valid()
                and cacheable and isinstance(name, str) and isinstance(args, dict)):
            if not read_only and key in self.receipts:
                cached_name, cached_success, cached_data = self.receipts[key]
                if name != cached_name:
                    return False, data
                if name == 'inspect_homework_photo' and cached_success:
                    inspected = cached_data.get('inspected_photo')
                    if inspected and inspected != photo_reference(self.current_photo()):
                        return False, data
                return cached_success, cached_data
            try:
                with work.bind():
                    data = await self.apply_tool(name, args, work)
                    success = True
            except ValueError as error:
                work.discard()
                current_ctx = self.context(work)
                data = {
                    'committed': False,
                    'reason': (str(error).strip() or '操作已過期或欄位無效，請重新核對。')[:300],
                    'context_version': current_ctx['context_version'],
                    'photo': current_ctx['photo'],
                }
            except (KeyError, TypeError, TimeoutError, ProviderError):
                work.discard()
            if not read_only:
                self.receipts[key] = (name, success, data)
                while len(self.receipts) > 256:
                    self.receipts.popitem(last=False)
        self.persist('native_tool', {'tool': name, 'call_id': call_id, 'success': success,
            'generation': self.session.generation, 'plan_revision': self.session.plan_revision})
        return success, data

    async def apply_tool(self, name, args, work):
        definition = next((t for t in TOOLS if t['name'] == name), None)
        if (not definition or not set(definition['inputSchema']['required'])<=set(args)
                or not set(args)<=set(definition['inputSchema']['properties'])):
            raise ValueError('工具欄位無效')
        if name == 'get_lesson_context':
            return self.context(work)
        if name == 'get_photo_observation':
            if not isinstance(args['ref'], str) or not 1 <= len(args['ref']) <= 140:
                raise ValueError('照片索引無效')
            result = read_photo_observation(self.current_photo(), args['ref'])
            if result['available']:
                work.photo_ref = result['photo']['ref']
            return result
        if name == 'inspect_homework_photo':
            if not isinstance(args['question'], str) or not args['question'].strip() or len(args['question']) > 2000 or type(args['fresh']) is not bool:
                raise ValueError('照片請求無效')
            work.observation = None
            result = await self.inspect_photo(args['question'], args['fresh'])
            if not work.valid():
                raise ValueError('照片已過期')
            inspected = photo_reference(work.observation)
            if not inspected:
                work.discard()
                return {'committed': False, **photo_excerpt(result), **self.context(work), 'inspected_photo': None}
            if not work.commit():
                raise ValueError('照片已過期')
            work.photo_ref = inspected['ref']
            self.queue_photo_update()
            return {'committed': True, **photo_excerpt(result), **self.context(work), 'inspected_photo': inspected}
        context = self.context(work)
        if args['context_version'] != context['context_version']:
            raise ValueError('課程版本已改變')
        if name == 'update_whiteboard':
            lines = args['lines']
            markup=args.get('html','')
            capture_id = args['capture_id']
            photo_ref = args.get('photo_ref', '')
            if not isinstance(capture_id, str) or not isinstance(photo_ref, str):
                raise ValueError('照片索引無效')
            has_markup = isinstance(markup, str) and bool(markup.strip())
            if (not isinstance(lines, list) or len(lines) > 16
                    or any(not isinstance(x, str) or not 1 <= len(x.strip()) <= 500 or len(x) > 500 for x in lines)
                    or not isinstance(markup,str) or len(markup)>100_000
                    or type(args['close']) is not bool or (not lines and not has_markup and not args['close'])):
                raise ValueError('白板欄位無效')
            if args['close'] and (lines or has_markup):
                raise ValueError('收起白板時請勿同時傳入內容')
            if not has_markup:
                markup = ''
            closing_only = args['close'] and not lines and not has_markup
            if not closing_only:
                if work.photo_ref and photo_ref != work.photo_ref:
                    raise ValueError('請提供本回合核對的照片索引')
                if capture_id or photo_ref:
                    current = context['photo']
                    if not current or capture_id != current['capture_id'] or photo_ref != current['ref']:
                        raise ValueError('照片結果已更新，請重新核對')
            validate_visible_text('\n'.join(lines))
            validate_student_output({'board_html':markup,'speech':''})
            if not work.commit():
                raise ValueError('白板已過期')
            self.board_revision += 1
            board = markup or '<main style="font-size:28px;line-height:1.7;padding:24px">' + ''.join('<p>' + html.escape(x) + '</p>' for x in lines) + '</main>'
            await self.send({'type': 'board', 'html': board, 'close': args['close'], 'revision': self.board_revision})
            self.persist('native_board', {'revision': self.board_revision, 'lines': lines, 'html':markup,
                'close': args['close'], 'capture_id': args['capture_id']})
        elif name == 'update_homework_plan':
            raw_lesson = args['lesson']
            if not isinstance(raw_lesson, dict):
                raise ValueError('無效課程狀態')
            lesson = {**empty_lesson(), **raw_lesson}
            if 'tasks' not in raw_lesson or 'confirmation_quote' not in raw_lesson:
                raise ValueError('缺少作業清單或確認引文欄位')
            validate_lesson(lesson)
            if not lesson['tasks']:
                raise ValueError('作業清單不可空白')
            if not work.commit():
                raise ValueError('課程已過期')
            if apply_lesson(self.session, lesson, work.request if work.speaker == 'student' else ''):
                self.session.plan_revision += 1
                self.cancel_capture_requests()
                work.plan_revision = self.session.plan_revision
                self.queue_photo_update()
                state = lesson_state(self.session)
                self.persist('lesson_state', state)
                await self.send({'type': 'lesson', **state})
        elif name == 'set_teaching_interaction':
            if (args['mode'] not in ('normal', 'listening', 'closing') or not isinstance(args['quote'], str)
                    or not args['quote'] or args['quote'] not in work.request):
                raise ValueError('對話節奏缺少本次原話')
            if not work.commit():
                raise ValueError('對話節奏已過期')
            await self.apply_interaction({'mode': args['mode'], 'reason': args['quote']}, work)
        elif name == 'record_learning_help':
            if any(not isinstance(args[k], str) or len(args[k]) > 500 for k in ('code', 'quote', 'reason')):
                raise ValueError('學習證據無效')
            if (not args['quote'].strip() or args['quote'] not in work.request or not args['reason'].strip()
                    or args['code'] not in {r['code'] for r in context['curriculum_candidates']}):
                raise ValueError('學習證據缺少本次原話或課綱來源')
            if not work.commit():
                raise ValueError('學習證據已過期')
            origin = 'provider_transcript' if work.source == 'native_voice' else 'student_utterance'
            self.remember_help({'curriculum_candidates': context['curriculum_candidates'],
                'learning': [{k: args[k] for k in ('code', 'quote', 'reason')}]}, work.request, origin=origin, work=work)
        elif name == 'record_learning_attempt':
            item = validate_attempt({key:args[key] for key in ATTEMPT_FIELDS})
            if (not self.session.practice_checks_enabled or work.speaker != 'student'
                    or work.source not in ('typed_text','native_voice')
                    or not item['response'] or item['response'] not in work.request):
                raise ValueError('練習紀錄缺少已啟用設定或可追溯的學生原話')
            if not work.valid():raise ValueError('練習紀錄已過期')
            self.persist('learning_attempt', {**item,
                'origin':'typed_text' if work.source=='typed_text' else 'provider_transcript',
                'source_id':getattr(work,'evidence_source_id',None) or work.source_id or work.id})
            if not work.commit():raise ValueError('練習紀錄已過期')
        if self.collaboration:
            self.collaboration.checkpoint(immediate=True)
        if name == 'record_learning_help' and work.speaker != 'student':
            return {'committed': False, 'reason': '說話者不是已指定的學生，只保留候選，未寫入學習證據。', **context}
        return {'committed': True, **self.context(work)}
